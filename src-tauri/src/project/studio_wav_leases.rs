//! Process-local capabilities for the installed Studio Sessions renderer.
//! File/folder arguments are supplied by local UI actions at lease creation,
//! never by signaling or data-channel packets.
use super::collab_media::{StudioWavProof, StudioWavReceipt, StudioWavReceive, StudioWavSend};
use serde::Serialize;
use std::{path::Path, time::{Duration, Instant}};

type Result<T> = std::result::Result<T, String>;
const IDLE: Duration = Duration::from_secs(45);
const LIFETIME: Duration = Duration::from_secs(600);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreparedStudioWav {
    pub(crate) token: String,
    pub(crate) proof: StudioWavProof,
}

struct Lease<T> {
    key: String,
    started: Instant,
    activity: Instant,
    value: T,
}

impl<T> Lease<T> {
    fn new(value: T) -> Result<Self> {
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).map_err(|_| "Studio Session capabilities are unavailable.")?;
        let key = nonce.iter().map(|b| format!("{b:02x}")).collect();
        let now = Instant::now();
        Ok(Self { key, started: now, activity: now, value })
    }

    fn expired(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.activity) >= IDLE
            || now.saturating_duration_since(self.started) >= LIFETIME
    }

    fn ensure_key(&mut self, key: &str) -> Result<()> {
        if !valid_key(key) || key != self.key {
            return Err("Studio Session audio capability is not live.".into());
        }
        self.activity = Instant::now();
        Ok(())
    }
}

fn valid_key(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Default)]
pub(crate) struct StudioWavLeases {
    send: Option<Lease<StudioWavSend>>,
    receive: Option<Lease<StudioWavReceive>>,
}

impl StudioWavLeases {
    pub(crate) fn reap(&mut self, now: Instant) {
        if self.send.as_ref().is_some_and(|lease| lease.expired(now)) { self.send.take(); }
        if self.receive.as_ref().is_some_and(|lease| lease.expired(now)) { self.receive.take(); }
    }

    pub(crate) fn prepare(&mut self, dir: &Path, receipt: &str, audio: &str) -> Result<PreparedStudioWav> {
        self.reap(Instant::now());
        if self.send.is_some() { return Err("Another Studio Session WAV is still prepared.".into()); }
        let send = Lease::new(StudioWavSend::prepare(dir, receipt, audio)?)?;
        let ready = PreparedStudioWav { token: send.key.clone(), proof: send.value.proof.clone() };
        self.send = Some(send);
        Ok(ready)
    }

    pub(crate) fn read(&mut self, key: &str, offset: usize, length: usize) -> Result<Vec<u8>> {
        self.reap(Instant::now());
        let lease = self.send.as_mut().ok_or("Studio Session audio capability expired.")?;
        lease.ensure_key(key)?;
        Ok(lease.value.read(offset, length)?.to_vec())
    }

    pub(crate) fn reserve(&mut self, dir: &Path, receipt: &str, proof: StudioWavProof) -> Result<String> {
        self.reap(Instant::now());
        if self.receive.is_some() { return Err("Another Studio Session WAV is already receiving.".into()); }
        let receive = Lease::new(StudioWavReceive::begin(dir, receipt, proof)?)?;
        let key = receive.key.clone();
        self.receive = Some(receive);
        Ok(key)
    }

    pub(crate) fn write(&mut self, key: &str, offset: u64, bytes: &[u8]) -> Result<u64> {
        self.reap(Instant::now());
        let lease = self.receive.as_mut().ok_or("Studio Session audio capability expired.")?;
        lease.ensure_key(key)?;
        let wrote = lease.value.write(offset, bytes);
        // A malformed or partial write can never be retried using the same stage.
        if wrote.is_err() { self.receive.take(); }
        wrote
    }

    pub(crate) fn finish(&mut self, key: &str) -> Result<StudioWavReceipt> {
        self.reap(Instant::now());
        self.receive.as_mut().ok_or("Studio Session audio capability expired.")?.ensure_key(key)?;
        self.receive.take().expect("verified live receive lease").value.finish()
    }

    pub(crate) fn retire(&mut self, key: &str) {
        self.reap(Instant::now());
        if !valid_key(key) { return; }
        if self.send.as_ref().is_some_and(|lease| lease.key == key) { self.send.take(); }
        if self.receive.as_ref().is_some_and(|lease| lease.key == key) { self.receive.take(); }
    }
}
