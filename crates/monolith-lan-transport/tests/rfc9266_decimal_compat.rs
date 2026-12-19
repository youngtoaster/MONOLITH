//! Synthetic compatibility probe. No socket, pairing, session, identity
//! enrollment, renderer, persisted keys, or product authorization is provided.
//! Trust anchor and exact expected peer certs are supplied out of band by the
//! fixture. A match does not prove first-use device authentication.
use std::{io::Cursor, sync::Arc};

use rcgen::{BasicConstraints, CertificateParams, ExtendedKeyUsagePurpose, IsCa, KeyPair, KeyUsagePurpose};
use rustls::{
    client::Resumption, pki_types::{CertificateDer, PrivatePkcs8KeyDer, ServerName},
    server::{NoServerSessionStorage, WebPkiClientVerifier},
    ClientConfig, ClientConnection, Connection, RootCertStore, ServerConfig, ServerConnection,
};

type Cert = CertificateDer<'static>;
const TTL_MILLIS: u64 = 90_000;
const WIDTH: usize = 78;
const GROUP: usize = 6;

// Reversible base-10 display encoding only. No digest, truncation or custom
// key derivation. The algorithm preserves all 256 bits and leading zeroes.
fn decimal_groups(bytes: [u8; 32]) -> String {
    let mut digits = [0u8; WIDTH];
    for byte in bytes {
        let mut carry = u16::from(byte);
        for digit in digits.iter_mut().rev() {
            let x = u16::from(*digit) * 256 + carry;
            *digit = (x % 10) as u8;
            carry = x / 10;
        }
        assert_eq!(carry, 0, "32 bytes must fit in 78 decimal digits");
    }
    let mut code = String::with_capacity(WIDTH + WIDTH / GROUP - 1);
    for (i, digit) in digits.into_iter().enumerate() {
        if i != 0 && i % GROUP == 0 { code.push(' '); }
        code.push(char::from(b'0' + digit));
    }
    code
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Endpoint { Host, Guest }

struct NativeEvidence {
    role: Endpoint,
    // This is the specific peer credential that rustls authenticated. Kept
    // within the fixture/native state, never returned in presentation fields.
    peer: Cert,
    // The entire locally derived code. No inbound value can set this field.
    code: String,
    starts: u64,
}

impl NativeEvidence {
    fn view(&self, now: u64) -> Option<&str> {
        (now.checked_sub(self.starts)? < TTL_MILLIS).then_some(self.code.as_str())
    }
}

struct TestChannel {
    tls: Connection,
    role: Endpoint,
    expected_peer: Cert,
    // One Rust-owned TLS connection can feed at most one fixture ceremony;
    // refused or expired attempts must use a fresh handshake instead.
    claimed: bool,
}

impl TestChannel {
    fn claim_once(&mut self, started: u64) -> Option<NativeEvidence> {
        if self.claimed || self.tls.is_handshaking() { return None; }
        self.claimed = true; // Fail closed; can't retry a rejected completed connection.
        let first = self.tls.peer_certificates()?.first()?.clone().into_owned();
        if first != self.expected_peer { return None; }
        let exported = self.tls.export_keying_material(
            [0u8; 32], b"EXPORTER-Channel-Binding", Some(b""),
        ).ok()?;
        Some(NativeEvidence{role:self.role,peer:first,code:decimal_groups(exported),starts:started})
    }
}

struct Fixtures {
    client: Arc<ClientConfig>,
    server: Arc<ServerConfig>,
    client_cert: Cert,
    server_cert: Cert,
}

impl Fixtures {
    fn pair(&self) -> (TestChannel, TestChannel) {
        let client = ClientConnection::new(
            self.client.clone(), ServerName::try_from("monolink-qa.invalid").unwrap(),
        ).unwrap();
        let server = ServerConnection::new(self.server.clone()).unwrap();
        (
            TestChannel{tls:Connection::Client(client),role:Endpoint::Guest,expected_peer:self.server_cert.clone(),claimed:false},
            TestChannel{tls:Connection::Server(server),role:Endpoint::Host,expected_peer:self.client_cert.clone(),claimed:false},
        )
    }
}

fn fixtures() -> Fixtures {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let ca_key = KeyPair::generate().unwrap();
    let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    let ca = ca_params.self_signed(&ca_key).unwrap();
    let server_key = KeyPair::generate().unwrap();
    let mut server_params = CertificateParams::new(vec!["monolink-qa.invalid".to_owned()]).unwrap();
    server_params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    server_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    let server_cert = server_params.signed_by(&server_key, &ca, &ca_key).unwrap().der().clone();
    let client_key = KeyPair::generate().unwrap();
    let mut client_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    client_params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    client_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ClientAuth];
    let client_cert = client_params.signed_by(&client_key, &ca, &ca_key).unwrap().der().clone();
    let mut roots = RootCertStore::empty();
    roots.add(ca.der().clone()).unwrap();
    let client_verifier = WebPkiClientVerifier::builder_with_provider(
        Arc::new(roots.clone()), provider.clone(),
    ).build().unwrap();
    let mut server = ServerConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13]).unwrap()
        .with_client_cert_verifier(client_verifier)
        .with_single_cert(vec![server_cert.clone()], PrivatePkcs8KeyDer::from(server_key.serialize_der()).into())
        .unwrap();
    server.session_storage = Arc::new(NoServerSessionStorage {});
    server.send_tls13_tickets = 0;
    server.max_early_data_size = 0;
    let mut client = ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13]).unwrap()
        .with_root_certificates(roots)
        .with_client_auth_cert(vec![client_cert.clone()], PrivatePkcs8KeyDer::from(client_key.serialize_der()).into())
        .unwrap();
    client.resumption = Resumption::disabled();
    client.enable_early_data = false;
    Fixtures{client:Arc::new(client),server:Arc::new(server),client_cert,server_cert}
}

fn pass(from: &mut Connection, to: &mut Connection) {
    if !from.wants_write() { return; }
    let mut bytes = Vec::new();
    from.write_tls(&mut bytes).unwrap();
    let mut read = Cursor::new(bytes);
    while read.position() < read.get_ref().len() as u64 {
        to.read_tls(&mut read).unwrap();
        to.process_new_packets().unwrap();
    }
}
fn handshake(client: &mut TestChannel, server: &mut TestChannel) {
    for _ in 0..12 {
        pass(&mut client.tls, &mut server.tls);
        pass(&mut server.tls, &mut client.tls);
        if !client.tls.is_handshaking() && !server.tls.is_handshaking() {
            assert_eq!(client.tls.protocol_version(), Some(rustls::ProtocolVersion::TLSv1_3));
            assert_eq!(server.tls.protocol_version(), Some(rustls::ProtocolVersion::TLSv1_3));
            return;
        }
    }
    panic!("Synthetic handshake failed to complete");
}

#[test]
fn same_completed_mutual_tls_connection_displays_exactly_the_same_full_value() {
    let f = fixtures(); let (mut guest, mut host) = f.pair();
    assert!(guest.claim_once(0).is_none() && host.claim_once(0).is_none());
    handshake(&mut guest,&mut host);
    let left=guest.claim_once(1).expect("guest evidence");
    let right=host.claim_once(1).expect("host evidence");
    assert!(left.role==Endpoint::Guest && right.role==Endpoint::Host);
    assert!(left.peer==f.server_cert && right.peer==f.client_cert && left.peer!=right.peer);
    assert!(left.view(2)==right.view(2),"RFC 9266 full values differ");
    assert_eq!(left.view(2).unwrap().split(' ').count(), 13);
    assert_eq!(left.view(2).unwrap().bytes().filter(u8::is_ascii_digit).count(),78);
    assert!(left.view(0).is_none()); // Monotonic clock regression.
    assert!(left.view(1+TTL_MILLIS).is_none());
    assert!(guest.claim_once(3).is_none() && host.claim_once(3).is_none());
}

#[test]
fn independent_full_handshakes_with_same_credentials_do_not_reuse_display() {
    let f=fixtures();
    let (mut left,mut right)=f.pair(); handshake(&mut left,&mut right);
    let one=left.claim_once(1).unwrap();
    drop(left); drop(right);
    let (mut left,mut right)=f.pair(); handshake(&mut left,&mut right);
    let two=left.claim_once(2).unwrap();
    assert!(one.peer == two.peer && one.view(2)!=two.view(2));
    assert!(two.view(2)==right.claim_once(2).unwrap().view(2));
}

#[test]
fn wrong_exact_peer_never_yields_numeric_display_even_if_ca_trusted() {
    let f=fixtures(); let (mut guest,mut host)=f.pair();
    host.expected_peer=f.server_cert.clone(); // CA valid, actual client is different.
    handshake(&mut guest,&mut host);
    assert!(host.claim_once(1).is_none());
    host.expected_peer=f.client_cert;
    assert!(host.claim_once(2).is_none(),"failed attempt reused a completed connection");
}

#[test]
fn display_is_lossless_and_never_drops_leading_zero_groups() {
    assert_eq!(decimal_groups([0;32]),vec!["000000";13].join(" "));
    let mut lowest=[0;32]; lowest[31]=1;
    assert!(decimal_groups(lowest).ends_with(" 000001"));
    assert_eq!(decimal_groups([255;32]),"115792 089237 316195 423570 985008 687907 853269 984665 640564 039457 584007 913129 639935");
    for bit in 0..256 {
        let mut bytes=[0;32]; bytes[bit/8] = 1 << (bit % 8);
        assert!(decimal_groups(bytes)!=decimal_groups([0;32]));
    }
}
