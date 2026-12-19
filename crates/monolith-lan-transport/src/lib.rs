//! MONOLITH private IPv4 LAN transport. Platform code must supply a current,
//! explicitly selected physical LAN address/prefix and revoke on route changes.
//! No discovery, DNS, relay, UPnP, or knowledge of project paths.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rcgen::CertifiedKey;
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{verify_tls12_signature, verify_tls13_signature, WebPkiSupportedAlgorithms},
    pki_types::{CertificateDer, PrivatePkcs8KeyDer, ServerName, UnixTime},
    ClientConfig, ClientConnection, DigitallySignedStruct, ServerConfig, ServerConnection,
    SignatureScheme, StreamOwned,
};
use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};
use std::{
    io::{self, Read, Write},
    net::{Ipv4Addr, Shutdown, SocketAddr, SocketAddrV4, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;

#[cfg(target_os = "android")]
pub mod android;
#[cfg(all(windows, feature = "windows-discovery-qa", not(debug_assertions)))]
compile_error!("Windows discovery is reserved for isolated debug QA.");
#[cfg(all(windows, feature = "windows-discovery-qa", debug_assertions))]
mod announcement;
pub mod lifecycle;
pub mod monitor;
pub mod product_wire;
pub mod registry;
#[cfg(target_os = "windows")]
pub mod windows;
#[cfg(all(windows, feature = "windows-discovery-dryrun-qa", debug_assertions))]
pub use windows::discovery_plan::WindowsDiscoveryPlan;

const TLS_NAME: &str = "monolith-lan.invalid";
const ALPN: &[u8] = b"monolith-lan/1";
const MAX_FRAME: usize = 64 * 1024;
const IO_LIMIT: Duration = Duration::from_secs(5);
const APPROVAL_LIMIT: Duration = Duration::from_secs(30);
const INVITE_LIMIT: Duration = Duration::from_secs(90);

fn invalid(msg: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}
fn denied() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "LAN pairing refused")
}
fn elapsed() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "LAN deadline expired")
}
fn stopped() -> io::Error {
    io::Error::new(io::ErrorKind::NotConnected, "LAN session closed")
}
fn data_error(_: serde_json::Error) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid LAN frame")
}

#[derive(Clone, Copy)]
pub struct PrivateInterface {
    ip: Ipv4Addr,
    prefix: u8,
}
impl PrivateInterface {
    pub fn selected(ip: Ipv4Addr, prefix: u8) -> io::Result<Self> {
        Self::check(ip, prefix, false)
    }
    fn check(ip: Ipv4Addr, prefix: u8, fixture: bool) -> io::Result<Self> {
        if !(16..=30).contains(&prefix) || !(ip.is_private() || fixture && ip.is_loopback()) {
            return Err(invalid(
                "Select a private IPv4 LAN interface between /16 and /30",
            ));
        }
        let iface = Self { ip, prefix };
        if !iface.usable(ip) {
            return Err(invalid("LAN address is a subnet boundary"));
        }
        Ok(iface)
    }
    pub fn ip(self) -> Ipv4Addr {
        self.ip
    }
    fn mask(self) -> u32 {
        u32::MAX << (32 - self.prefix)
    }
    fn usable(self, ip: Ipv4Addr) -> bool {
        let host = u32::from(ip) & !self.mask();
        host != 0 && host != !self.mask()
    }
    pub fn permits(self, ip: Ipv4Addr) -> bool {
        (ip.is_private() || self.ip.is_loopback() && ip.is_loopback())
            && ip != self.ip
            && self.usable(ip)
            && (u32::from(ip) & self.mask()) == (u32::from(self.ip) & self.mask())
    }
}

/// Contains a bearer secret. Deliberately not Debug or Display.
pub struct PairingCode {
    addr: SocketAddrV4,
    fingerprint: [u8; 32],
    token: [u8; 32],
}
impl PairingCode {
    pub fn expose(&self) -> String {
        format!(
            "ML1|{}|{}|{}",
            self.addr,
            URL_SAFE_NO_PAD.encode(self.fingerprint),
            URL_SAFE_NO_PAD.encode(self.token)
        )
    }
    pub fn parse(raw: &str) -> io::Result<Self> {
        Self::decode(raw, false)
    }
    fn decode(raw: &str, fixture: bool) -> io::Result<Self> {
        let bad = || invalid("Invalid MONOLITH LAN pairing code");
        if raw.len() > 128 || !raw.is_ascii() {
            return Err(bad());
        }
        let mut fields = raw.split('|');
        if fields.next() != Some("ML1") {
            return Err(bad());
        }
        let addr: SocketAddrV4 = fields.next().ok_or_else(bad)?.parse().map_err(|_| bad())?;
        if addr.port() == 0 || !(addr.ip().is_private() || fixture && addr.ip().is_loopback()) {
            return Err(bad());
        }
        let fingerprint = decode32(fields.next().ok_or_else(bad)?)?;
        let token = decode32(fields.next().ok_or_else(bad)?)?;
        if fields.next().is_some() {
            return Err(bad());
        }
        Ok(Self {
            addr,
            fingerprint,
            token,
        })
    }
    pub fn address(&self) -> SocketAddrV4 {
        self.addr
    }
}
fn decode32(s: &str) -> io::Result<[u8; 32]> {
    if s.len() != 43 {
        return Err(invalid("Invalid LAN credential"));
    }
    URL_SAFE_NO_PAD
        .decode(s)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| invalid("Invalid LAN credential"))
}
fn fingerprint(cert: &[u8]) -> [u8; 32] {
    digest::digest(&digest::SHA256, cert)
        .as_ref()
        .try_into()
        .unwrap()
}
fn new_token() -> io::Result<[u8; 32]> {
    let mut token = [0; 32];
    SystemRandom::new()
        .fill(&mut token)
        .map_err(|_| io::Error::other("Secure random generator unavailable"))?;
    Ok(token)
}

#[derive(Debug)]
struct PinnedCertificate {
    fingerprint: [u8; 32],
    algorithms: WebPkiSupportedAlgorithms,
}
impl ServerCertVerifier for PinnedCertificate {
    fn verify_server_cert(
        &self,
        end: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if chain.is_empty() && bool::from(fingerprint(end.as_ref()).ct_eq(&self.fingerprint)) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General(
                "Wrong MONOLITH pairing certificate".into(),
            ))
        }
    }
    fn verify_tls12_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(msg, cert, sig, &self.algorithms)
    }
    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(msg, cert, sig, &self.algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
enum Wire {
    Hello {
        token: String,
        #[serde(rename = "deviceName")]
        device_name: String,
    },
    Pending,
    Accepted {
        channel: String,
    },
    Payload {
        channel: String,
        payload: serde_json::Value,
    },
}
fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    // Use the established ring implementation for this platform-private
    // short-lived TLS 1.3 connection; no post-quantum claim is made.
    #[allow(deprecated)]
    Arc::new(rustls::crypto::ring::default_provider())
}
fn tls_err(_: rustls::Error) -> io::Error {
    denied()
}
fn check_name(name: &str) -> io::Result<String> {
    let name = name.trim();
    if name.is_empty()
        || name.len() > 64
        || name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err(invalid("Choose a device name of up to 64 bytes"));
    }
    Ok(name.to_owned())
}

// rustls can make multiple internal reads in complete_io. Enforce the same
// absolute deadline on every one rather than merely setting a per-read limit.
struct TimedSocket<'a>(&'a mut TcpStream, Instant);
impl Read for TimedSocket<'_> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.0.set_read_timeout(Some(remaining(self.1)?))?;
        self.0.read(bytes)
    }
}
impl Write for TimedSocket<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.set_write_timeout(Some(remaining(self.1)?))?;
        self.0.write(bytes)
    }
    fn flush(&mut self) -> io::Result<()> {
        remaining(self.1)?;
        self.0.flush()
    }
}

enum WireStream {
    Host(StreamOwned<ServerConnection, TcpStream>),
    Guest(StreamOwned<ClientConnection, TcpStream>),
}
impl WireStream {
    fn socket(&self) -> &TcpStream {
        match self {
            Self::Host(s) => &s.sock,
            Self::Guest(s) => &s.sock,
        }
    }
    fn handshake(&mut self) -> io::Result<()> {
        let deadline = Instant::now() + IO_LIMIT;
        loop {
            self.socket().set_read_timeout(Some(remaining(deadline)?))?;
            self.socket()
                .set_write_timeout(Some(remaining(deadline)?))?;
            let done = match self {
                Self::Host(s) => {
                    s.conn
                        .complete_io(&mut TimedSocket(&mut s.sock, deadline))?;
                    !s.conn.is_handshaking()
                }
                Self::Guest(s) => {
                    s.conn
                        .complete_io(&mut TimedSocket(&mut s.sock, deadline))?;
                    !s.conn.is_handshaking()
                }
            };
            if done {
                break;
            }
        }
        let alpn = match self {
            Self::Host(s) => s.conn.alpn_protocol(),
            Self::Guest(s) => s.conn.alpn_protocol(),
        };
        if alpn != Some(ALPN) {
            return Err(denied());
        }
        Ok(())
    }
    fn frame(&mut self, limit: Duration) -> io::Result<Wire> {
        let deadline = Instant::now() + limit;
        let mut len = [0u8; 4];
        self.read_exact_bounded(&mut len, deadline)?;
        self.frame_body(len, deadline)
    }
    #[cfg_attr(not(any(windows, target_os = "android", test)), allow(dead_code))]
    fn try_frame(&mut self, idle: Duration) -> io::Result<Option<Wire>> {
        let mut len = [0u8; 4];
        self.socket().set_read_timeout(Some(idle))?;
        let result = match self {
            Self::Host(s) => s.read(&mut len[..1]),
            Self::Guest(s) => s.read(&mut len[..1]),
        };
        match result {
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                return Ok(None)
            }
            Ok(0) => return Err(stopped()),
            Err(e) => return Err(e),
            Ok(_) => (),
        }
        // A timeout after the first plaintext framing byte is a failure.
        let deadline = Instant::now() + IO_LIMIT;
        self.read_exact_bounded(&mut len[1..], deadline)?;
        self.frame_body(len, deadline).map(Some)
    }
    fn frame_body(&mut self, len: [u8; 4], deadline: Instant) -> io::Result<Wire> {
        let len = u32::from_be_bytes(len) as usize;
        if len == 0 || len > MAX_FRAME {
            return Err(invalid("LAN frame too large"));
        }
        let mut bytes = vec![0; len];
        self.read_exact_bounded(&mut bytes, deadline)?;
        serde_json::from_slice(&bytes).map_err(data_error)
    }
    fn read_exact_bounded(&mut self, mut bytes: &mut [u8], deadline: Instant) -> io::Result<()> {
        while !bytes.is_empty() {
            self.socket().set_read_timeout(Some(remaining(deadline)?))?;
            let count = match self {
                Self::Host(s) => s.read(bytes),
                Self::Guest(s) => s.read(bytes),
            }?;
            if count == 0 {
                return Err(stopped());
            }
            bytes = &mut bytes[count..];
        }
        Ok(())
    }
    fn send(&mut self, frame: &Wire) -> io::Result<()> {
        let data = serde_json::to_vec(frame).map_err(data_error)?;
        if data.len() > MAX_FRAME {
            return Err(invalid("LAN frame too large"));
        }
        let mut bytes = Vec::with_capacity(4 + data.len());
        bytes.extend_from_slice(&(data.len() as u32).to_be_bytes());
        bytes.extend_from_slice(&data);
        let deadline = Instant::now() + IO_LIMIT;
        let mut offset = 0;
        while offset < bytes.len() {
            self.socket()
                .set_write_timeout(Some(remaining(deadline)?))?;
            let count = match self {
                Self::Host(s) => s.write(&bytes[offset..]),
                Self::Guest(s) => s.write(&bytes[offset..]),
            }?;
            if count == 0 {
                return Err(stopped());
            }
            offset += count;
        }
        match self {
            Self::Host(s) => s.flush(),
            Self::Guest(s) => s.flush(),
        }
    }
}
fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(elapsed)
}

struct Life {
    stopped: AtomicBool,
    socket: Mutex<Option<TcpStream>>,
}
impl Life {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            stopped: AtomicBool::new(false),
            socket: Mutex::new(None),
        })
    }
    fn active(&self) -> io::Result<()> {
        if self.stopped.load(Ordering::Acquire) {
            Err(stopped())
        } else {
            Ok(())
        }
    }
    fn attach(&self, sock: &TcpStream) -> io::Result<()> {
        let mut handle = self.socket.lock().map_err(|_| stopped())?;
        self.active()?;
        *handle = Some(sock.try_clone()?);
        Ok(())
    }
    fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        if let Ok(mut handle) = self.socket.lock() {
            if let Some(sock) = handle.take() {
                let _ = sock.shutdown(Shutdown::Both);
            }
        }
    }
}

/// Single one-use invitation and one guest. Rotate by stopping and starting a
/// new host; a declined, accepted or expired invite never resumes.
pub struct Host {
    listener: Mutex<Option<TcpListener>>,
    tls: Arc<ServerConfig>,
    interface: PrivateInterface,
    expires_at: Instant,
    token: Mutex<Option<[u8; 32]>>,
    life: Arc<Life>,
    accepting: Mutex<()>,
    authenticated_peer: Mutex<Option<Ipv4Addr>>,
    peer_guard: Box<dyn Fn(Ipv4Addr) -> io::Result<()> + Send + Sync>,
}
impl Host {
    pub fn start(interface: PrivateInterface) -> io::Result<(Self, PairingCode)> {
        Self::start_guarded(interface, |_| Ok(()))
    }
    pub fn start_guarded(
        interface: PrivateInterface,
        peer_guard: impl Fn(Ipv4Addr) -> io::Result<()> + Send + Sync + 'static,
    ) -> io::Result<(Self, PairingCode)> {
        let listener = TcpListener::bind(SocketAddrV4::new(interface.ip(), 0))?;
        listener.set_nonblocking(true)?;
        let SocketAddr::V4(addr) = listener.local_addr()? else {
            return Err(denied());
        };
        let CertifiedKey { cert, key_pair } =
            rcgen::generate_simple_self_signed(vec![TLS_NAME.to_owned()])
                .map_err(|_| io::Error::other("Could not create ephemeral LAN identity"))?;
        let der = cert.der().clone();
        let pin = fingerprint(der.as_ref());
        let ring = provider();
        let mut tls = ServerConfig::builder_with_provider(ring)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(tls_err)?
            .with_no_client_auth()
            .with_single_cert(
                vec![der],
                PrivatePkcs8KeyDer::from(key_pair.serialize_der()).into(),
            )
            .map_err(tls_err)?;
        tls.alpn_protocols.push(ALPN.to_vec());
        tls.send_tls13_tickets = 0;
        let token = new_token()?;
        Ok((
            Self {
                listener: Mutex::new(Some(listener)),
                tls: Arc::new(tls),
                interface,
                expires_at: Instant::now() + INVITE_LIMIT,
                token: Mutex::new(Some(token)),
                life: Life::new(),
                accepting: Mutex::new(()),
                authenticated_peer: Mutex::new(None),
                peer_guard: Box::new(peer_guard),
            },
            PairingCode {
                addr,
                fingerprint: pin,
                token,
            },
        ))
    }
    /// Nonblocking listener with a bounded handshake on accept. Invoke off the UI thread.
    pub fn try_accept(&self) -> io::Result<Option<PendingHost>> {
        let _serialized = self
            .accepting
            .try_lock()
            .map_err(|_| invalid("Host is already processing a connection"))?;
        self.life.active()?;
        if let Err(error) = remaining(self.expires_at) {
            self.stop();
            return Err(error);
        }
        if self.token.lock().map_err(|_| stopped())?.is_none() {
            return Err(denied());
        }
        let accepted = self
            .listener
            .lock()
            .map_err(|_| stopped())?
            .as_ref()
            .ok_or_else(stopped)?
            .accept();
        let (socket, peer) = match accepted {
            Ok(pair) => pair,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(None),
            Err(e) => return Err(e),
        };
        let SocketAddr::V4(peer) = peer else {
            return Err(denied());
        };
        if !self.interface.permits(*peer.ip()) || socket.local_addr()?.ip() != self.interface.ip() {
            return Err(denied());
        }
        (self.peer_guard)(*peer.ip())?;
        // Winsock accept inherits the listener's nonblocking mode. Only the
        // listener is polled; accepted TLS sockets use explicit I/O deadlines.
        socket.set_nonblocking(false)?;
        self.life.attach(&socket)?;
        let mut stream = WireStream::Host(StreamOwned::new(
            ServerConnection::new(self.tls.clone()).map_err(tls_err)?,
            socket,
        ));
        let result = (|| {
            stream.handshake()?;
            let Wire::Hello { token, device_name } = stream.frame(IO_LIMIT)? else {
                return Err(denied());
            };
            let supplied = decode32(&token).map_err(|_| denied())?;
            let name = check_name(&device_name).map_err(|_| denied())?;
            let mut token = self.token.lock().map_err(|_| stopped())?;
            self.life.active()?;
            remaining(self.expires_at)?;
            let accepted = token
                .as_ref()
                .is_some_and(|expected| bool::from(expected.ct_eq(&supplied)));
            if !accepted {
                return Err(denied());
            }
            *token = None;
            drop(token);
            *self.authenticated_peer.lock().map_err(|_| stopped())? = Some(*peer.ip());
            // A paired socket is enough; do not continue listening while
            // awaiting approval or operating an approved session.
            self.listener.lock().map_err(|_| stopped())?.take();
            stream.send(&Wire::Pending)?;
            Ok(name)
        })();
        match result {
            Ok(device_name) => Ok(Some(PendingHost {
                stream: Some(stream),
                device_name,
                deadline: Instant::now() + APPROVAL_LIMIT,
                life: self.life.clone(),
            })),
            Err(e) => {
                if let Ok(mut handle) = self.life.socket.lock() {
                    if let Some(sock) = handle.take() {
                        let _ = sock.shutdown(Shutdown::Both);
                    }
                }
                Err(e)
            }
        }
    }
    pub fn authenticated_peer(&self) -> Option<Ipv4Addr> {
        self.authenticated_peer.lock().ok().and_then(|entry| *entry)
    }
    pub fn stop(&self) {
        self.life.stop();
        if let Ok(mut listener) = self.listener.lock() {
            listener.take();
        }
        if let Ok(mut token) = self.token.lock() {
            token.take();
        }
    }
}
impl Drop for Host {
    fn drop(&mut self) {
        self.stop();
    }
}

pub struct PendingHost {
    stream: Option<WireStream>,
    device_name: String,
    deadline: Instant,
    life: Arc<Life>,
}
impl PendingHost {
    pub fn device_name(&self) -> &str {
        &self.device_name
    }
    pub fn approve(mut self) -> io::Result<Session> {
        self.life.active()?;
        remaining(self.deadline)?;
        let channel = new_token()?;
        let mut stream = self.stream.take().ok_or_else(stopped)?;
        if let Err(e) = stream.send(&Wire::Accepted {
            channel: URL_SAFE_NO_PAD.encode(channel),
        }) {
            self.life.stop();
            return Err(e);
        }
        Ok(Session {
            stream,
            life: self.life.clone(),
            channel,
        })
    }
}
impl Drop for PendingHost {
    fn drop(&mut self) {
        if self.stream.is_some() {
            self.life.stop();
        }
    }
}

/// Connect only through the IPv4 source that the platform Wi-Fi check approved.
/// The platform must also pin its Android network handle to the socket before
/// connect, using the supplied callback; pass no-op only for a socket fixture.
pub fn connect_pending(
    interface: PrivateInterface,
    code: &PairingCode,
    device_name: &str,
    bind_platform_network: impl FnOnce(&Socket) -> io::Result<()>,
) -> io::Result<PendingGuest> {
    DialControl::new().connect(interface, code, device_name, bind_platform_network)
}

#[derive(Clone)]
pub(crate) struct DialControl(Arc<Life>);
impl DialControl {
    pub(crate) fn new() -> Self {
        Self(Life::new())
    }
    #[cfg_attr(not(any(windows, target_os = "android", test)), allow(dead_code))]
    pub(crate) fn cancel(&self) {
        self.0.stop();
    }
    pub(crate) fn connect(
        &self,
        interface: PrivateInterface,
        code: &PairingCode,
        device_name: &str,
        bind_platform_network: impl FnOnce(&Socket) -> io::Result<()>,
    ) -> io::Result<PendingGuest> {
        let life = self.0.clone();
        life.active()?;
        let device_name = check_name(device_name)?;
        if !interface.permits(*code.addr.ip()) {
            return Err(denied());
        }
        let socket = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))?;
        bind_platform_network(&socket)?;
        socket.bind(&SocketAddrV4::new(interface.ip(), 0).into())?;
        let interrupt: TcpStream = socket.try_clone()?.into();
        life.attach(&interrupt)?;
        life.active()?;
        socket.connect_timeout(&code.addr.into(), IO_LIMIT)?;
        life.active()?;
        let socket: TcpStream = socket.into();
        socket.set_nonblocking(false)?;
        if socket.local_addr()?.ip() != interface.ip()
            || socket.peer_addr()? != SocketAddr::V4(code.addr)
        {
            return Err(denied());
        }
        let provider = provider();
        let verifier = Arc::new(PinnedCertificate {
            fingerprint: code.fingerprint,
            algorithms: provider.signature_verification_algorithms,
        });
        let mut tls = ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .map_err(tls_err)?
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth();
        tls.alpn_protocols.push(ALPN.to_vec());
        tls.resumption = rustls::client::Resumption::disabled();
        let name = ServerName::try_from(TLS_NAME).map_err(|_| denied())?;
        let mut stream = WireStream::Guest(StreamOwned::new(
            ClientConnection::new(Arc::new(tls), name).map_err(tls_err)?,
            socket,
        ));
        stream.handshake()?;
        life.active()?;
        stream.send(&Wire::Hello {
            token: URL_SAFE_NO_PAD.encode(code.token),
            device_name,
        })?;
        if !matches!(stream.frame(IO_LIMIT)?, Wire::Pending) {
            return Err(denied());
        }
        life.active()?;
        Ok(PendingGuest {
            stream: Some(stream),
            life,
        })
    }
}
pub struct PendingGuest {
    stream: Option<WireStream>,
    life: Arc<Life>,
}
impl PendingGuest {
    pub fn revoker(&self) -> Revoker {
        Revoker(self.life.clone())
    }
    pub fn finish(mut self) -> io::Result<Session> {
        let mut stream = self.stream.take().ok_or_else(stopped)?;
        let channel = match stream.frame(APPROVAL_LIMIT) {
            Ok(Wire::Accepted { channel }) => decode32(&channel),
            _ => Err(denied()),
        };
        match channel {
            Ok(channel) => Ok(Session {
                stream,
                life: self.life.clone(),
                channel,
            }),
            Err(e) => {
                self.life.stop();
                Err(e)
            }
        }
    }
}
impl Drop for PendingGuest {
    fn drop(&mut self) {
        if self.stream.is_some() {
            self.life.stop();
        }
    }
}
#[derive(Clone)]
pub struct Revoker(Arc<Life>);
impl Revoker {
    pub fn stop(&self) {
        self.0.stop();
    }
}
pub struct Session {
    stream: WireStream,
    life: Arc<Life>,
    // A fresh post-approval token causes any pre-approval pipelined payload
    // to fail closed, even when it has reached the TLS receive buffer.
    channel: [u8; 32],
}
impl Session {
    pub fn revoker(&self) -> Revoker {
        Revoker(self.life.clone())
    }
    pub fn send(&mut self, payload: serde_json::Value) -> io::Result<()> {
        self.life.active()?;
        if !payload.is_object() {
            return Err(invalid("LAN payload must be an object"));
        }
        self.stream
            .send(&Wire::Payload {
                channel: URL_SAFE_NO_PAD.encode(self.channel),
                payload,
            })
            .inspect_err(|_| self.life.stop())
    }
    #[cfg_attr(not(any(windows, target_os = "android", test)), allow(dead_code))]
    pub(crate) fn try_receive(&mut self, idle: Duration) -> io::Result<Option<serde_json::Value>> {
        self.life.active()?;
        let parsed = self.stream.try_frame(idle).and_then(|frame| match frame {
            None => Ok(None),
            Some(Wire::Payload { channel, payload })
                if payload.is_object()
                    && decode32(&channel).is_ok_and(|got| bool::from(got.ct_eq(&self.channel))) =>
            {
                Ok(Some(payload))
            }
            _ => Err(denied()),
        });
        parsed.inspect_err(|_| self.life.stop())
    }
    /// Bounded receive. On timeout or malformed/partial frame, close instead of
    /// attempting to resynchronize against an ambiguous offset.
    pub fn receive(&mut self, limit: Duration) -> io::Result<serde_json::Value> {
        self.life.active()?;
        match self.stream.frame(limit.min(APPROVAL_LIMIT)) {
            Ok(Wire::Payload { channel, payload })
                if payload.is_object()
                    && decode32(&channel).is_ok_and(|got| bool::from(got.ct_eq(&self.channel))) =>
            {
                Ok(payload)
            }
            Err(e) => {
                self.life.stop();
                Err(e)
            }
            _ => {
                self.life.stop();
                Err(denied())
            }
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.life.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::thread;

    fn iface(n: u8) -> PrivateInterface {
        PrivateInterface::check(Ipv4Addr::new(127, 44, 2, n), 24, true).unwrap()
    }
    fn next(host: &Host) -> io::Result<PendingHost> {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            remaining(deadline)?;
            if let Some(request) = host.try_accept()? {
                return Ok(request);
            }
            thread::sleep(Duration::from_millis(2));
        }
    }
    #[test]
    fn public_loopback_link_local_subnet_boundary_and_other_subnets_refused() {
        for ip in [
            "8.8.8.8",
            "127.0.0.1",
            "169.254.0.2",
            "100.64.0.2",
            "192.168.1.0",
            "192.168.1.255",
        ] {
            assert!(
                PrivateInterface::selected(ip.parse().unwrap(), 24).is_err(),
                "{ip}"
            );
        }
        let private = PrivateInterface::selected("192.168.1.10".parse().unwrap(), 24).unwrap();
        assert!(private.permits("192.168.1.11".parse().unwrap()));
        for peer in [
            "192.168.1.10",
            "192.168.2.11",
            "172.16.0.5",
            "8.8.8.8",
            "192.168.1.255",
        ] {
            assert!(!private.permits(peer.parse().unwrap()), "{peer}");
        }
        let bogus = format!(
            "ML1|8.8.8.8:9999|{}|{}",
            URL_SAFE_NO_PAD.encode([0; 32]),
            URL_SAFE_NO_PAD.encode([0; 32])
        );
        assert!(PairingCode::parse(&bogus).is_err());
    }
    #[test]
    fn accepted_tcp_waits_for_delayed_tls_within_deadline() {
        let (accepted, delay_start) = std::sync::mpsc::sync_channel(1);
        let (host, code) = Host::start_guarded(iface(1), move |_| {
            accepted.send(()).map_err(|_| stopped())
        })
        .unwrap();

        thread::scope(|scope| {
            let client = scope.spawn(move || {
                let socket = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP)).unwrap();
                socket
                    .bind(&SocketAddrV4::new(iface(2).ip(), 0).into())
                    .unwrap();
                socket.connect_timeout(&code.addr.into(), IO_LIMIT).unwrap();
                let socket: TcpStream = socket.into();
                socket.set_nonblocking(false).unwrap();
                // The server is already past accept. Do not send ClientHello
                // while the server could still be polling its listener.
                delay_start.recv_timeout(Duration::from_secs(2)).unwrap();
                thread::sleep(Duration::from_millis(150));

                let provider = provider();
                let verifier = Arc::new(PinnedCertificate {
                    fingerprint: code.fingerprint,
                    algorithms: provider.signature_verification_algorithms,
                });
                let mut config = ClientConfig::builder_with_provider(provider)
                    .with_protocol_versions(&[&rustls::version::TLS13])
                    .unwrap()
                    .dangerous()
                    .with_custom_certificate_verifier(verifier)
                    .with_no_client_auth();
                config.alpn_protocols.push(ALPN.to_vec());
                config.resumption = rustls::client::Resumption::disabled();
                let name = ServerName::try_from(TLS_NAME).unwrap();
                let mut client = WireStream::Guest(StreamOwned::new(
                    ClientConnection::new(Arc::new(config), name).unwrap(),
                    socket,
                ));
                client.handshake().unwrap();
                client
                    .send(&Wire::Hello {
                        token: URL_SAFE_NO_PAD.encode(code.token),
                        device_name: "Delayed fixture".into(),
                    })
                    .unwrap();
                assert!(matches!(client.frame(IO_LIMIT).unwrap(), Wire::Pending));
                let Wire::Accepted { channel } = client.frame(IO_LIMIT).unwrap() else {
                    panic!("host never explicitly approved the delayed TLS peer");
                };
                client
                    .send(&Wire::Payload {
                        channel,
                        payload: json!({"version":1,"type":"fixture"}),
                    })
                    .unwrap();
            });
            let pending = next(&host).unwrap();
            assert_eq!(pending.device_name(), "Delayed fixture");
            assert!(host.try_accept().is_err(), "invite was not consumed");
            let mut session = pending.approve().unwrap();
            assert_eq!(session.receive(IO_LIMIT).unwrap()["type"], "fixture");
            client.join().unwrap();
            host.stop();
            assert!(session.receive(IO_LIMIT).is_err());
        });
    }

    #[test]
    fn pairing_pin_approval_bidirectional_transfer_replay_and_revocation() {
        let (host, original) = Host::start(iface(1)).unwrap();
        let raw = original.expose();
        assert!(PairingCode::parse(&raw).is_err());
        let code = PairingCode::decode(&raw, true).unwrap();
        thread::scope(|scope| {
            let guest = scope.spawn(|| {
                let guest = connect_pending(iface(2), &code, "Galaxy Fold", |_| Ok(())).unwrap();
                let mut guest = guest.finish().unwrap();
                guest.send(json!({"type":"request","version":1})).unwrap();
                let response = guest.receive(Duration::from_secs(3)).unwrap();
                assert_eq!(response["type"], "snapshot");
                assert!(guest.receive(Duration::from_secs(3)).is_err());
            });
            let pending = next(&host).unwrap();
            assert_eq!(pending.device_name(), "Galaxy Fold");
            assert!(
                host.try_accept().is_err(),
                "one-use invite must already be consumed before approval"
            );
            let mut session = pending.approve().unwrap();
            assert_eq!(
                session.receive(Duration::from_secs(3)).unwrap()["type"],
                "request"
            );
            session
                .send(json!({"type":"snapshot","revision":1}))
                .unwrap();
            host.stop();
            assert!(session.send(json!({"type":"snapshot"})).is_err());
            assert!(host.try_accept().is_err());
            guest.join().unwrap();
            assert!(TcpStream::connect_timeout(&code.addr.into(), Duration::from_secs(1)).is_err());
        });
    }
    #[test]
    fn failed_certificate_and_wrong_token_do_not_consume_valid_invite() {
        let (host, code) = Host::start(iface(1)).unwrap();
        thread::scope(|scope| {
            let mut bad = PairingCode::decode(&code.expose(), true).unwrap();
            bad.fingerprint[0] ^= 1;
            let cert = scope.spawn(move || {
                connect_pending(iface(2), &bad, "Wrong certificate", |_| Ok(())).is_err()
            });
            assert!(next(&host).is_err());
            assert!(cert.join().unwrap());
            let mut bad = PairingCode::decode(&code.expose(), true).unwrap();
            bad.token[0] ^= 1;
            let token = scope
                .spawn(move || connect_pending(iface(2), &bad, "Wrong token", |_| Ok(())).is_err());
            assert!(next(&host).is_err());
            assert!(token.join().unwrap());
            let valid = scope.spawn(|| {
                connect_pending(iface(2), &code, "Correct", |_| Ok(()))
                    .unwrap()
                    .finish()
                    .is_err()
            });
            drop(next(&host).unwrap());
            assert!(
                valid.join().unwrap(),
                "dropping approval rejects the valid guest"
            );
            assert!(host.try_accept().is_err());
        });
    }
    #[test]
    fn concurrent_guests_cannot_both_consume_invite() {
        let (host, code) = Host::start(iface(1)).unwrap();
        thread::scope(|scope| {
            let guest = |address, name, result: std::sync::mpsc::Sender<&str>| {
                if let Ok(mut session) = connect_pending(iface(address), &code, name, |_| Ok(()))
                    .and_then(PendingGuest::finish)
                {
                    session.send(json!({"winner": name})).unwrap();
                    result.send(name).unwrap();
                }
            };
            let (send, receive) = std::sync::mpsc::channel();
            let a = send.clone();
            scope.spawn(move || guest(2, "A", a));
            scope.spawn(move || guest(3, "B", send));
            let pending = next(&host).unwrap();
            let name = pending.device_name().to_owned();
            let mut winner = pending.approve().unwrap();
            assert_eq!(
                winner.receive(Duration::from_secs(3)).unwrap()["winner"],
                name
            );
            assert_eq!(receive.recv_timeout(Duration::from_secs(3)).unwrap(), name);
            host.stop();
            drop(winner);
            assert!(receive.recv_timeout(Duration::from_secs(3)).is_err());
        });
    }
    #[test]
    fn guest_cannot_pipeline_payload_before_receiving_approval_channel() {
        let (host, code) = Host::start(iface(1)).unwrap();
        thread::scope(|scope| {
            let (send, receive) = std::sync::mpsc::channel();
            let guest = scope.spawn(move || {
                let mut guest = connect_pending(iface(2), &code, "Phone", |_| Ok(())).unwrap();
                guest
                    .stream
                    .as_mut()
                    .unwrap()
                    .send(&Wire::Payload {
                        channel: URL_SAFE_NO_PAD.encode([0; 32]),
                        payload: json!({"type": "command"}),
                    })
                    .unwrap();
                send.send(()).unwrap();
                let _ = guest.finish();
            });
            let pending = next(&host).unwrap();
            receive.recv_timeout(Duration::from_secs(3)).unwrap();
            let mut host_session = pending.approve().unwrap();
            assert!(host_session.receive(Duration::from_secs(3)).is_err());
            guest.join().unwrap();
        });
    }
    #[test]
    fn expired_invite_stops_listening_and_refuses_reuse() {
        let (mut host, code) = Host::start(iface(1)).unwrap();
        host.expires_at = Instant::now() - Duration::from_millis(1);
        assert_eq!(
            host.try_accept().err().unwrap().kind(),
            io::ErrorKind::TimedOut
        );
        assert!(TcpStream::connect_timeout(&code.addr.into(), Duration::from_secs(1)).is_err());
    }

    #[test]
    fn network_gate_refusal_happens_before_connect() {
        let (host, code) = Host::start(iface(1)).unwrap();
        assert!(connect_pending(iface(2), &code, "Phone", |_| Err(denied())).is_err());
        assert!(host.try_accept().unwrap().is_none());
    }
}
