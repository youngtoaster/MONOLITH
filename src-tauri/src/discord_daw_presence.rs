//! Opt-in Windows desktop Rich Presence for local DAW use. No Discord auth or Studio required.
use serde_json::{json, Value};
use std::{future::Future, io, sync::Mutex, time::Duration};
use tokio::{io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt}, sync::watch, time::timeout};

const APP_ID: &str = "1583610062252015788";
const HANDSHAKE: u32 = 0;
const FRAME: u32 = 1;
const CLOSE: u32 = 2;
const PING: u32 = 3;
const PONG: u32 = 4;
const FRAME_LIMIT: usize = 64 * 1024;
const DEADLINE: Duration = Duration::from_millis(950);
const UNAVAILABLE: &str = "Discord Rich Presence is not configured for this build.";

fn app_id() -> Option<&'static str> {
    // Stable uses only Discord's documented local RPC. Studio Beta has its
    // own presence writer; never register a second writer for the same process.
    if cfg!(windows) && option_env!("MONOLITH_BUILD_STUDIO_BETA") != Some("1") {
        Some(APP_ID)
    } else {
        None
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Desired { Off, On, Exit }

fn activity(desired: Desired, nonce: &str) -> Value {
    let value = match desired {
        Desired::On => json!({"type":0, "details":"Using MONOLITH"}),
        _ => Value::Null,
    };
    json!({"cmd":"SET_ACTIVITY", "nonce":nonce, "args":{"pid":std::process::id(), "activity":value}})
}

#[derive(Default)]
pub(crate) struct DawDiscordPresence(Mutex<Slot>);
#[derive(Default)]
struct Slot { stopped: bool, worker: Option<Worker> }
struct Worker { send: watch::Sender<Desired>, done: watch::Receiver<bool> }

#[tauri::command]
pub(crate) fn get_discord_daw_presence_capability() -> bool { app_id().is_some() }

#[tauri::command]
pub(crate) fn set_discord_daw_presence(
    state: tauri::State<'_, DawDiscordPresence>, active: bool,
) -> Result<(), String> {
    let desired = if active { Desired::On } else { Desired::Off };
    let Some(id) = app_id() else {
        return if active { Err(UNAVAILABLE.into()) } else { Ok(()) };
    };
    let mut slot = state.0.lock().map_err(|_| UNAVAILABLE.to_owned())?;
    if slot.stopped { return if active { Err(UNAVAILABLE.into()) } else { Ok(()) }; }
    if let Some(worker) = &slot.worker {
        worker.send.send(desired).map_err(|_| UNAVAILABLE.to_owned())?;
    } else if active {
        let (send, recv) = watch::channel(desired);
        let (finished, done) = watch::channel(false);
        tauri::async_runtime::spawn(async move {
            #[cfg(windows)]
            drive(move || connect(id), recv).await;
            #[cfg(not(windows))]
            let _ = (id, recv);
            finished.send_replace(true);
        });
        slot.worker = Some(Worker { send, done });
    }
    Ok(())
}

impl DawDiscordPresence {
    pub(crate) async fn shutdown(&self) {
        let worker = self.0.lock().ok().and_then(|mut slot| {
            slot.stopped = true;
            slot.worker.take()
        });
        if let Some(Worker { send, mut done }) = worker {
            send.send_replace(Desired::Exit);
            let _ = timeout(Duration::from_millis(3300), done.changed()).await;
        }
    }
}

fn invalid() -> io::Error { io::ErrorKind::InvalidData.into() }

struct Wire<S> { io: S, buffered: Vec<u8> }
impl<S: AsyncRead + AsyncWrite + Unpin> Wire<S> {
    fn new(io: S) -> Self { Self { io, buffered: vec![] } }
    async fn write(&mut self, op: u32, data: &[u8]) -> io::Result<()> {
        if data.len() > FRAME_LIMIT { return Err(invalid()); }
        self.io.write_all(&op.to_le_bytes()).await?;
        self.io.write_all(&(data.len() as u32).to_le_bytes()).await?;
        self.io.write_all(data).await?;
        self.io.flush().await
    }
    async fn send(&mut self, op: u32, data: Value) -> io::Result<()> {
        self.write(op, &serde_json::to_vec(&data).map_err(|_| invalid())?).await
    }
    async fn read(&mut self) -> io::Result<(u32, Vec<u8>)> {
        // Tokio read() is cancellation safe. Preserve partial frames when a
        // settings change wins the select over a pending Discord packet.
        loop {
            if self.buffered.len() >= 8 {
                let op = u32::from_le_bytes(self.buffered[..4].try_into().unwrap());
                let len = u32::from_le_bytes(self.buffered[4..8].try_into().unwrap()) as usize;
                if len > FRAME_LIMIT { return Err(invalid()); }
                if self.buffered.len() >= 8 + len {
                    let body = self.buffered[8..8 + len].to_vec();
                    self.buffered.drain(..8 + len);
                    return Ok((op, body));
                }
            }
            let mut chunk = [0; 4096];
            let read = self.io.read(&mut chunk).await?;
            if read == 0 { return Err(io::ErrorKind::UnexpectedEof.into()); }
            self.buffered.extend_from_slice(&chunk[..read]);
        }
    }
    async fn step(&mut self, op: u32, data: &[u8]) -> io::Result<Option<Value>> {
        match op {
            FRAME => serde_json::from_slice(data).map(Some).map_err(|_| invalid()),
            PING => { self.write(PONG, data).await?; Ok(None) }
            PONG => Ok(None),
            CLOSE => Err(io::ErrorKind::BrokenPipe.into()),
            _ => Err(invalid()),
        }
    }
    async fn ready(&mut self, id: &str) -> io::Result<()> {
        self.send(HANDSHAKE, json!({"v":1, "client_id":id})).await?;
        loop {
            let (op, data) = self.read().await?;
            if let Some(reply) = self.step(op, &data).await? {
                return if reply["cmd"] == "DISPATCH" && reply["evt"] == "READY" { Ok(()) } else { Err(invalid()) };
            }
        }
    }
    async fn apply(&mut self, target: Desired, nonce: &str) -> io::Result<()> {
        self.send(FRAME, activity(target, nonce)).await?;
        loop {
            let (op, data) = self.read().await?;
            if let Some(reply) = self.step(op, &data).await? {
                if reply["nonce"] != nonce { continue; }
                return if reply["cmd"] == "SET_ACTIVITY" && reply.get("evt") == Some(&Value::Null) {
                    Ok(())
                } else {
                    // Do not try to authenticate or find another route when a
                    // real Discord client refuses the command.
                    Err(io::ErrorKind::PermissionDenied.into())
                };
            }
        }
    }
}

#[cfg(windows)]
async fn connect(id: &str) -> io::Result<Wire<tokio::net::windows::named_pipe::NamedPipeClient>> {
    use tokio::net::windows::named_pipe::ClientOptions;
    for i in 0..10 {
        if let Ok(pipe) = ClientOptions::new().open(format!(r"\\?\pipe\discord-ipc-{i}")) {
            let mut wire = Wire::new(pipe);
            if matches!(timeout(Duration::from_millis(300), wire.ready(id)).await, Ok(Ok(()))) { return Ok(wire); }
        }
    }
    Err(io::ErrorKind::NotConnected.into())
}

#[cfg(any(windows, test))]
async fn drive<S, C, F>(mut open: C, mut desired: watch::Receiver<Desired>)
where
    S: AsyncRead + AsyncWrite + Unpin,
    C: FnMut() -> F,
    F: Future<Output = io::Result<Wire<S>>>,
{
    let (mut socket, mut prior) = (None, Desired::Off);
    let (mut possibly_published, mut clears, mut counter) = (false, 0_u8, 0_u64);
    loop {
        let target = *desired.borrow_and_update();
        let turning_off = target != Desired::On;
        if turning_off && (!possibly_published || (clears >= 3 && target != Desired::Exit)) {
            if target == Desired::Exit || desired.changed().await.is_err() { break; }
            continue;
        }
        if socket.is_none() {
            let opened = tokio::select! {
                opened = timeout(Duration::from_millis(1300), open()) => opened,
                changed = desired.changed() => { if changed.is_err() { break; } continue; }
            };
            if let Ok(Ok(opened)) = opened {
                socket = Some(opened);
                prior = Desired::Off;
                if *desired.borrow() != target { continue; }
            } else {
                if target == Desired::Exit { break; }
                if turning_off { clears += 1; }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(if turning_off { 2 } else { 15 })) => {},
                    changed = desired.changed() => if changed.is_err() { break; },
                }
                continue;
            }
        }
        let wire = socket.as_mut().unwrap();
        if target != prior || turning_off {
            counter = counter.wrapping_add(1);
            let nonce = format!("monolith-{}-{counter}", std::process::id());
            let had_activity = possibly_published;
            if !turning_off { possibly_published = true; clears = 0; }
            match timeout(DEADLINE, wire.apply(target, &nonce)).await {
                Ok(Ok(())) => {
                    prior = target;
                    if turning_off {
                        possibly_published = false;
                        socket = None;
                    }
                }
                outcome => {
                    socket = None;
                    if target == Desired::Exit { break; }
                    if turning_off { clears += 1; }
                    if !turning_off && matches!(&outcome, Ok(Err(error)) if error.kind() == io::ErrorKind::PermissionDenied) {
                        possibly_published = had_activity;
                        if desired.changed().await.is_err() { break; }
                    } else {
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_secs(if turning_off { 2 } else { 15 })) => {},
                            changed = desired.changed() => if changed.is_err() { break; },
                        }
                    }
                }
            }
            continue;
        }
        tokio::select! {
            changed = desired.changed() => if changed.is_err() { break; },
            packet = wire.read() => {
                let ok = match packet {
                    Ok((op, body)) => matches!(timeout(DEADLINE, wire.step(op, &body)).await, Ok(Ok(_))),
                    _ => false,
                };
                if !ok { socket = None; }
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    async fn assert_wire<S: AsyncRead + AsyncWrite + Unpin>(
        fixture: S, handle: &watch::Sender<Desired>, clear_with: Desired,
    ) {
        let mut fixture = Wire::new(fixture);
        let (op, hello) = fixture.read().await.unwrap();
        assert_eq!(op, HANDSHAKE);
        assert_eq!(serde_json::from_slice::<Value>(&hello).unwrap(),
            json!({"v":1, "client_id":"1583610062252015788"}));
        fixture.send(FRAME, json!({"cmd":"DISPATCH","evt":"READY"})).await.unwrap();

        let (op, body) = fixture.read().await.unwrap();
        assert_eq!(op, FRAME);
        let body = serde_json::from_slice::<Value>(&body).unwrap();
        let nonce = body["nonce"].as_str().unwrap();
        // Independent exact expected JSON: no external sharing, join or DAW fields.
        assert_eq!(body, json!({"cmd":"SET_ACTIVITY","nonce":nonce,
            "args":{"pid":std::process::id(),"activity":{"type":0,"details":"Using MONOLITH"}}}));
        fixture.write(PING,b"loopalive").await.unwrap();
        assert_eq!(fixture.read().await.unwrap(), (PONG,b"loopalive".to_vec()));
        fixture.send(FRAME,json!({"cmd":"SET_ACTIVITY","evt":null,"nonce":nonce})).await.unwrap();
        handle.send_replace(clear_with);

        let (op, body) = fixture.read().await.unwrap();
        assert_eq!(op, FRAME);
        let body = serde_json::from_slice::<Value>(&body).unwrap();
        let nonce = body["nonce"].as_str().unwrap();
        assert_eq!(body,json!({"cmd":"SET_ACTIVITY","nonce":nonce,
            "args":{"pid":std::process::id(),"activity":null}}));
        fixture.send(FRAME,json!({"cmd":"SET_ACTIVITY","evt":null,"nonce":nonce})).await.unwrap();
        // The worker closes the pipe on the ACK, including on ordinary opt-out.
        assert!(matches!(fixture.read().await.unwrap_err().kind(), io::ErrorKind::UnexpectedEof | io::ErrorKind::BrokenPipe));
        handle.send_replace(Desired::Exit);
    }

    #[tokio::test]
    async fn drives_generic_presence_and_clears_on_opt_out() {
        timeout(Duration::from_secs(5), async {
            let (client, fixture) = tokio::io::duplex(512);
            let mut client = Some(client);
            let (tx, rx) = watch::channel(Desired::On);
            tokio::join!(
                drive(move || {
                    let client = client.take().unwrap();
                    async move {
                        let mut wire = Wire::new(client);
                        wire.ready(APP_ID).await?;
                        Ok(wire)
                    }
                }, rx),
                assert_wire(fixture, &tx, Desired::Off),
            );
        }).await.unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_named_pipe_presence_and_exit_clear() {
        use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
        let path = format!(r"\\.\pipe\monolith-daw-presence-test-{}", std::process::id());
        let fixture = ServerOptions::new().first_pipe_instance(true).create(&path).unwrap();
        let (tx, rx) = watch::channel(Desired::On);
        timeout(Duration::from_secs(5), async {
            tokio::join!(
                drive(move || {
                    let path = path.clone();
                    async move {
                        let client = ClientOptions::new().open(path)?;
                        let mut wire = Wire::new(client);
                        wire.ready(APP_ID).await?;
                        Ok(wire)
                    }
                }, rx),
                async {
                    fixture.connect().await.unwrap();
                    assert_wire(fixture, &tx, Desired::Exit).await;
                },
            );
        }).await.unwrap();
        println!("PASS isolated Windows Discord DAW pipe: exact application ID, generic activity only, acknowledged clear");
    }

    #[tokio::test]
    async fn disabled_worker_never_opens_pipe() {
        let (tx, rx) = watch::channel(Desired::Off);
        async fn do_not_open() -> io::Result<Wire<tokio::io::DuplexStream>> {
            panic!("Discord connection attempted while opted out");
        }
        let task = tokio::spawn(drive(do_not_open, rx));
        tokio::task::yield_now().await;
        tx.send_replace(Desired::Exit);
        timeout(Duration::from_secs(2), task).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn rejects_auth_error_and_oversize_frame() {
        let (client, fixture) = tokio::io::duplex(512);
        tokio::join!(async {
            assert_eq!(Wire::new(client).apply(Desired::On, "nonce").await.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        }, async {
            let mut fixture = Wire::new(fixture);
            fixture.read().await.unwrap();
            fixture.send(FRAME, json!({"cmd":"SET_ACTIVITY","evt":"ERROR","nonce":"nonce","data":{"code":4006}})).await.unwrap();
        });
        let (client, mut fixture) = tokio::io::duplex(512);
        fixture.write_all(&FRAME.to_le_bytes()).await.unwrap();
        fixture.write_all(&((FRAME_LIMIT + 1) as u32).to_le_bytes()).await.unwrap();
        assert_eq!(Wire::new(client).read().await.unwrap_err().kind(), io::ErrorKind::InvalidData);
    }
}
