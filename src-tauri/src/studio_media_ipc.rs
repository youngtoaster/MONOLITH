use crate::project::{
    collab_media::{StudioWavProof, StudioWavReceipt, MAX_CHUNK_BYTES},
    studio_wav_leases::{PreparedStudioWav, StudioWavLeases},
};
use std::{path::PathBuf, sync::{Arc, Mutex}, time::{Duration, Instant}};
use tauri::{ipc::{InvokeBody, Request, Response}, State};

pub(crate) struct StudioMedia(pub(crate) Arc<Mutex<StudioWavLeases>>);

impl Default for StudioMedia {
    fn default() -> Self { Self(Arc::new(Mutex::new(StudioWavLeases::default()))) }
}

impl StudioMedia {
    pub(crate) fn watch_expiry(&self) {
        let weak = Arc::downgrade(&self.0);
        tauri::async_runtime::spawn(async move {
            let mut ticks = tokio::time::interval(Duration::from_secs(15));
            loop {
                ticks.tick().await;
                let Some(state) = weak.upgrade() else { break; };
                // Keep file cleanup off the audio thread and don't block the
                // async executor if a different native worker holds the lock.
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(mut table) = state.try_lock() { table.reap(Instant::now()); }
                }).await;
            }
        });
    }
}

async fn task<T: Send + 'static>(
    state: Arc<Mutex<StudioWavLeases>>,
    action: impl FnOnce(&mut StudioWavLeases) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(move || {
        action(&mut *state.lock().map_err(|_| "Studio Session media worker is unavailable.")?)
    }).await.map_err(|_| "Studio Session media worker stopped.")?
}

#[tauri::command]
pub(crate) async fn studio_wav_prepare(
    state: State<'_, StudioMedia>, draft_dir: PathBuf, draft_receipt: String, local_audio: String,
) -> Result<PreparedStudioWav, String> {
    task(state.0.clone(), move |table| table.prepare(&draft_dir, &draft_receipt, &local_audio)).await
}

#[tauri::command]
pub(crate) async fn studio_wav_read(
    state: State<'_, StudioMedia>, token: String, offset: usize, length: usize,
) -> Result<Response, String> {
    task(state.0.clone(), move |table| table.read(&token, offset, length)).await.map(Response::new)
}

#[tauri::command]
pub(crate) async fn studio_wav_reserve(
    state: State<'_, StudioMedia>, draft_dir: PathBuf, draft_receipt: String, proof: StudioWavProof,
) -> Result<String, String> {
    task(state.0.clone(), move |table| table.reserve(&draft_dir, &draft_receipt, proof)).await
}

#[tauri::command]
pub(crate) async fn studio_wav_write(
    state: State<'_, StudioMedia>, request: Request<'_>,
) -> Result<u64, String> {
    let header = |name| request.headers().get(name).and_then(|value| value.to_str().ok())
        .ok_or_else(|| "Invalid Studio Session WAV frame.".to_string());
    let token = header("x-monolith-studio-lease")?;
    if token.len() != 32 { return Err("Invalid Studio Session WAV frame.".into()); }
    let token = token.to_owned();
    let offset = header("x-monolith-studio-offset")?.parse::<u64>()
        .map_err(|_| "Invalid Studio Session WAV offset.")?;
    let InvokeBody::Raw(body) = request.body() else { return Err("Expected binary Studio Session audio.".into()); };
    if body.is_empty() || body.len() > MAX_CHUNK_BYTES { return Err("Invalid Studio Session WAV frame.".into()); }
    let bytes = body.clone();
    task(state.0.clone(), move |table| table.write(&token, offset, &bytes)).await
}

#[tauri::command]
pub(crate) async fn studio_wav_finish(
    state: State<'_, StudioMedia>, token: String,
) -> Result<StudioWavReceipt, String> {
    task(state.0.clone(), move |table| table.finish(&token)).await
}

#[tauri::command]
pub(crate) async fn studio_wav_retire(state: State<'_, StudioMedia>, token: String) -> Result<(), String> {
    task(state.0.clone(), move |table| { table.retire(&token); Ok(()) }).await
}
