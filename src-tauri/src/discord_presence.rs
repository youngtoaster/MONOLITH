//! Opt-in Discord desktop IPC. Never carries project/user names or join credentials.
use serde_json::{json, Value};
use std::{io, sync::Mutex, time::Duration};
use tokio::{io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt}, sync::watch, time::timeout};

const CAPACITY: u8 = 6;
const HANDSHAKE: u32 = 0;
const FRAME: u32 = 1;
const CLOSE: u32 = 2;
const PING: u32 = 3;
const PONG: u32 = 4;
const FRAME_LIMIT: usize = 64 * 1024;
const DEADLINE: Duration = Duration::from_millis(950);
const UNAVAILABLE: &str = "Discord Rich Presence is not configured for this build.";

fn valid_id(id: &str) -> Option<&str> {
    if !(17..=20).contains(&id.len()) || id.starts_with('0') ||
        !id.bytes().all(|c| c.is_ascii_digit()) { return None; }
    (id.parse::<u64>().ok()? > 0).then_some(id)
}

fn app_id() -> Option<&'static str> {
    #[cfg(windows)]
    if crate::is_studio_beta_build() && !crate::discord_social::requested() {
        return option_env!("MONOLITH_DISCORD_APPLICATION_ID").and_then(valid_id);
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Desired { Off, On(u8), Exit }

fn request(active: bool, occupancy: u8) -> Result<Desired, String> {
    if !active { Ok(Desired::Off) }
    else if (1..=CAPACITY).contains(&occupancy) { Ok(Desired::On(occupancy)) }
    else { Err("Invalid Studio Session occupancy.".into()) }
}

fn activity(desired: Desired, nonce: &str) -> Value {
    let value = match desired {
        Desired::On(n) => json!({"type":0, "details":"MONOLITH Studio Session", "state":format!("{n}/{CAPACITY} collaborators")}),
        _ => Value::Null,
    };
    json!({"cmd":"SET_ACTIVITY", "nonce":nonce, "args":{"pid":std::process::id(), "activity":value}})
}

#[derive(Default)]
pub(crate) struct DiscordPresence(Mutex<Slot>);
#[derive(Default)]
struct Slot { stopped: bool, worker: Option<Worker> }
struct Worker { send: watch::Sender<Desired>, done: watch::Receiver<bool> }

#[tauri::command]
pub(crate) fn get_discord_presence_capability() -> bool { app_id().is_some() }

#[tauri::command]
pub(crate) fn set_discord_studio_presence(
    state: tauri::State<'_, DiscordPresence>, active: bool, occupancy: u8,
) -> Result<(), String> {
    let desired = request(active, occupancy)?;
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
            drive(id, recv).await;
            finished.send_replace(true);
        });
        slot.worker = Some(Worker { send, done });
    }
    Ok(())
}

impl DiscordPresence {
    pub(crate) async fn shutdown(&self) {
        let worker = self.0.lock().ok().and_then(|mut slot| {
            slot.stopped = true;
            slot.worker.take()
        });
        if let Some(Worker { send, mut done }) = worker {
            send.send_replace(Desired::Exit);
            let _ = timeout(Duration::from_millis(2800), done.changed()).await;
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

#[cfg(windows)]
async fn drive(id: &str, mut desired: watch::Receiver<Desired>) {
    let (mut socket, mut prior) = (None, Desired::Off);
    let (mut possibly_published, mut clears, mut counter) = (false, 0, 0_u64);
    loop {
        let target = *desired.borrow_and_update();
        let turning_off = !matches!(target, Desired::On(_));
        if turning_off && (!possibly_published || clears == 3) {
            if target == Desired::Exit || desired.changed().await.is_err() { break; }
            continue;
        }
        if socket.is_none() {
            let opened = tokio::select! {
                opened = timeout(Duration::from_millis(1300), connect(id)) => opened,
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
#[cfg(not(windows))]
async fn drive(_id: &str, _desired: watch::Receiver<Desired>) {}

#[cfg(test)]
mod tests {
    use super::*;

    async fn roundtrip<S: AsyncRead + AsyncWrite + Unpin, R: AsyncRead + AsyncWrite + Unpin>(
        client: S, fixture: R, id: &str,
    ) {
        timeout(Duration::from_secs(4), async {
            tokio::join!(async {
                let mut connection = Wire::new(client);
                connection.ready(id).await.unwrap();
                connection.apply(Desired::On(4), "active").await.unwrap();
                connection.apply(Desired::Off, "clear").await.unwrap();
            }, async {
                let mut fixture = Wire::new(fixture);
                let (op, hello) = fixture.read().await.unwrap();
                assert_eq!(op, HANDSHAKE);
                assert_eq!(serde_json::from_slice::<Value>(&hello).unwrap(), json!({"v":1, "client_id":id}));
                fixture.send(FRAME, json!({"cmd":"DISPATCH","evt":"READY"})).await.unwrap();
                for (nonce, desired) in [("active", Desired::On(4)), ("clear", Desired::Off)] {
                    let (opcode, body) = fixture.read().await.unwrap();
                    assert_eq!(opcode, FRAME);
                    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), activity(desired, nonce));
                    fixture.write(PING, b"ping").await.unwrap();
                    assert_eq!(fixture.read().await.unwrap(), (PONG, b"ping".to_vec()));
                    fixture.send(FRAME, json!({"cmd":"SET_ACTIVITY","evt":null,"nonce":nonce})).await.unwrap();
                }
            });
        }).await.unwrap();
    }

    #[tokio::test]
    async fn ipc_frame_ack_generic_occupancy_and_clear() {
        let (client, fixture) = tokio::io::duplex(512);
        roundtrip(client, fixture, "120000000000000000").await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_named_pipe_round_trip() {
        use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
        let Some(id) = app_id() else { return; };
        let path = format!(r"\\.\pipe\monolith-discord-presence-test-{}", std::process::id());
        let pipe = ServerOptions::new().first_pipe_instance(true).create(&path).unwrap();
        let client = ClientOptions::new().open(&path).unwrap();
        pipe.connect().await.unwrap();
        roundtrip(client, pipe, id).await;
        println!("PASS isolated Discord RPC pipe: exact application ID, generic occupancy, explicit clear");
    }

    #[tokio::test]
    async fn rejects_auth_error_and_oversize_frame() {
        let (client, fixture) = tokio::io::duplex(512);
        tokio::join!(async {
            assert_eq!(Wire::new(client).apply(Desired::On(1), "nonce").await.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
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

    #[test]
    fn validates_metadata_and_excludes_private_fields() {
        assert!(valid_id("1583610062252015788").is_some());
        for bad in ["123", "01", " 1583610062252015788", "18446744073709551616", "not-an-id"] { assert!(valid_id(bad).is_none()); }
        assert_eq!(request(false, 255).unwrap(), Desired::Off);
        assert!(request(true, 0).is_err());
        assert!(request(true, 7).is_err());
        assert_eq!(activity(Desired::On(6), "t")["args"]["activity"],
            json!({"type":0,"details":"MONOLITH Studio Session","state":"6/6 collaborators"}));
        assert!(activity(Desired::Exit, "t")["args"]["activity"].is_null());
    }
}
