//! Only the owning window and this exact bounce can request cancellation.
//! The export worker owns every child process and private file. UI commands
//! change just one atomic state, never touching a running DSP graph or file.
use serde::Serialize;
use std::collections::HashMap;
use std::process::{Child, ExitStatus};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};

const ACTIVE: u8 = 0;
const STOP: u8 = 1;
const PUBLISH: u8 = 2;
const DONE: u8 = 3;
const CANCELLED: &str = "Export cancelled. No files published.";

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(tag = "stage", rename_all = "camelCase")]
pub(crate) enum Stage {
    Preparing,
    Rendering { percent: u8 },
    Encoding { file: usize, total: usize },
    Publishing,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportProgress {
    pub job_id: String,
    #[serde(flatten)]
    pub step: Stage,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CancelReply {
    Requested,
    Publishing,
    Inactive,
}

#[derive(Default)]
struct Gate {
    id: String,
    state: AtomicU8,
}

#[derive(Default, Clone)]
pub(crate) struct ExportJobs(Arc<Mutex<HashMap<String, Arc<Gate>>>>);

impl ExportJobs {
    pub fn start(
        &self,
        owner: &str,
        report: impl Fn(ExportProgress) + Send + 'static,
    ) -> Result<ExportJob, String> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let mut jobs = self
            .0
            .lock()
            .map_err(|_| "Export controls are unavailable.")?;
        if jobs.contains_key(owner) {
            return Err("An export is already running in this window.".into());
        }
        let gate = Arc::new(Gate {
            id: NEXT.fetch_add(1, Ordering::Relaxed).to_string(),
            ..Gate::default()
        });
        jobs.insert(owner.to_owned(), gate.clone());
        Ok(ExportJob {
            owner: Some((self.clone(), owner.to_owned())),
            gate,
            report: Some(Box::new(report)),
        })
    }

    pub fn cancel(&self, owner: &str, id: &str) -> Result<CancelReply, String> {
        let jobs = self
            .0
            .lock()
            .map_err(|_| "Export controls are unavailable.")?;
        let Some(job) = jobs.get(owner).filter(|job| job.id == id) else {
            return Ok(CancelReply::Inactive);
        };
        Ok(
            match job
                .state
                .compare_exchange(ACTIVE, STOP, Ordering::AcqRel, Ordering::Acquire)
            {
                Ok(_) | Err(STOP) => CancelReply::Requested,
                Err(PUBLISH) => CancelReply::Publishing,
                _ => CancelReply::Inactive,
            },
        )
    }
}

#[derive(Default)]
pub(crate) struct ExportJob {
    owner: Option<(ExportJobs, String)>,
    gate: Arc<Gate>,
    report: Option<Box<dyn Fn(ExportProgress) + Send>>,
}

impl Drop for ExportJob {
    fn drop(&mut self) {
        if let Some((jobs, owner)) = self.owner.take() {
            if let Ok(mut active) = jobs.0.lock() {
                active.remove(&owner);
            }
        }
    }
}

impl ExportJob {
    pub fn check(&self) -> Result<(), String> {
        if self.gate.state.load(Ordering::Acquire) == STOP {
            return Err(CANCELLED.into());
        }
        Ok(())
    }

    pub fn progress(&self, step: Stage) -> Result<(), String> {
        if let Some(report) = &self.report {
            report(ExportProgress {
                job_id: self.gate.id.clone(),
                step,
            });
        }
        self.check()
    }

    /// Exactly one of cancellation and committing the complete batch can win.
    /// Once committed to publishing, report the real success or error.
    pub fn begin_publish(&self) -> Result<(), String> {
        self.gate
            .state
            .compare_exchange(ACTIVE, PUBLISH, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| CANCELLED.to_owned())?;
        self.progress(Stage::Publishing)
    }

    /// Return the cancellation marker only after cleanup, never on the early
    /// cancel request itself. Preserve actual I/O and child-process errors.
    pub fn finish<T>(self, result: Result<T, String>) -> Result<Option<T>, String> {
        let state = self.gate.state.swap(DONE, Ordering::AcqRel);
        match result {
            Err(why) if state == STOP && why == CANCELLED => Ok(None),
            other => other.map(Some),
        }
    }

    pub fn wait_for_encoder(&self, child: &mut Child) -> Result<ExitStatus, String> {
        loop {
            if let Err(cancelled) = self.check() {
                // The child can exit between checking and kill. Always reap it
                // before cleaning the encoder's temporary input/output paths.
                let _ = child.kill();
                child
                    .wait()
                    .map_err(|e| format!("Cannot finish stopping the MP3 encoder: {e}"))?;
                return Err(cancelled);
            }
            match child.try_wait() {
                Ok(Some(status)) => return Ok(status),
                Ok(None) => {
                    // Poll only this owned process on the blocking export worker.
                    // Elapsed time never cancels an export.
                    std::thread::sleep(std::time::Duration::from_millis(40));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("Cannot check the MP3 encoder: {e}"));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use std::sync::Barrier;

    #[test]
    fn cancel_uses_both_owner_and_current_id_including_after_retry() {
        let jobs = ExportJobs::default();
        let a = jobs.start("a", |_| {}).unwrap();
        let b = jobs.start("b", |_| {}).unwrap();
        let id = a.gate.id.clone();
        assert!(jobs.start("a", |_| {}).is_err());
        assert_eq!(jobs.cancel("b", &id).unwrap(), CancelReply::Inactive);
        assert_eq!(jobs.cancel("a", &b.gate.id).unwrap(), CancelReply::Inactive);
        a.check().unwrap();
        b.check().unwrap();
        for _ in 0..2 {
            assert_eq!(jobs.cancel("a", &id).unwrap(), CancelReply::Requested);
        }
        let refused = a.begin_publish();
        assert_eq!(a.finish(refused).unwrap(), None);
        let retry = jobs.start("a", |_| {}).unwrap();
        assert_ne!(retry.gate.id, id);
        assert_eq!(jobs.cancel("a", &id).unwrap(), CancelReply::Inactive);
        retry.check().unwrap();
        b.begin_publish().unwrap();
        assert_eq!(
            jobs.cancel("b", &b.gate.id).unwrap(),
            CancelReply::Publishing
        );
        assert_eq!(b.finish(Ok(27)).unwrap(), Some(27));
        assert_eq!(
            retry.finish::<()>(Err("Disk full".into())).unwrap_err(),
            "Disk full"
        );
    }

    #[test]
    fn cancel_and_publish_have_exactly_one_winner() {
        let jobs = ExportJobs::default();
        for _ in 0..32 {
            let gate = Arc::new(Barrier::new(2));
            let other = gate.clone();
            let job = jobs.start("main", |_| {}).unwrap();
            let id = job.gate.id.clone();
            let registry = jobs.clone();
            let cancel = std::thread::spawn(move || {
                other.wait();
                registry.cancel("main", &id).unwrap()
            });
            gate.wait();
            let begin = job.begin_publish();
            let reply = cancel.join().unwrap();
            assert!(matches!(
                (reply, begin.is_ok()),
                (CancelReply::Publishing, true) | (CancelReply::Requested, false)
            ));
            assert_eq!(
                job.finish(begin).unwrap().is_some(),
                reply == CancelReply::Publishing
            );
        }
    }

    #[test]
    fn test_encoder_waits_for_parent_pipe() {
        if std::env::var_os("MONOLITH_ENCODER_CHILD").is_some() {
            use std::io::Read;
            let _ = std::io::stdin().read(&mut [0u8]);
        }
    }

    #[test]
    fn cancelled_encoder_is_reaped_without_touching_another_process() {
        let jobs = ExportJobs::default();
        let job = jobs.start("owner", |_| {}).unwrap();
        let run = || {
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "audio::export::job::tests::test_encoder_waits_for_parent_pipe",
                ])
                .env("MONOLITH_ENCODER_CHILD", "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .spawn()
                .unwrap()
        };
        let mut own = run();
        let mut separate = run();
        jobs.cancel("owner", &job.gate.id).unwrap();
        let result = job.wait_for_encoder(&mut own);
        assert!(own.try_wait().unwrap().is_some());
        assert!(job.finish(result).unwrap().is_none());
        assert!(separate.try_wait().unwrap().is_none());
        // Normal wait closes stdin, allowing this unrelated helper to exit.
        assert!(separate.wait().unwrap().success());
    }
}
