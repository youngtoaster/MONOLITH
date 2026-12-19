//! A lease watchdog revokes the socket on any failed/changed route snapshot.
//! This is independent of renderer events; real platform probes must be bounded.
use std::{
    io,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread::{self, Thread},
    time::{Duration, Instant},
};

const POLL_INTERVAL: Duration = Duration::from_millis(250);
const PROBE_DEADLINE: Duration = Duration::from_millis(1500);

pub struct LinkMonitor {
    revoked: Arc<AtomicBool>,
    revoke: Arc<dyn Fn() + Sync + Send>,
    worker: Thread,
    fuse: Thread,
}

fn revoke_now(revoked: &AtomicBool, revoke: &dyn Fn()) {
    if !revoked.swap(true, Ordering::AcqRel) {
        revoke();
    }
}

impl LinkMonitor {
    pub fn start(
        validate_current_route: impl Fn() -> io::Result<()> + Send + 'static,
        revoke_link: impl Fn() + Sync + Send + 'static,
    ) -> io::Result<Self> {
        let revoked = Arc::new(AtomicBool::new(false));
        let revoke: Arc<dyn Fn() + Sync + Send> = Arc::new(revoke_link);
        let last = Arc::new(Mutex::new(Instant::now()));
        let active = Arc::clone(&revoked);
        let close = Arc::clone(&revoke);
        let heartbeat = Arc::clone(&last);
        let (ready, result) = mpsc::sync_channel(1);
        let worker = thread::Builder::new()
            .name("MONOLITH LAN link lease".into())
            .spawn(move || {
                let mut initial = Some(ready);
                while !active.load(Ordering::Acquire) {
                    if let Err(error) = validate_current_route() {
                        revoke_now(&active, close.as_ref());
                        if let Some(ready) = initial.take() {
                            let _ = ready.send(Err(error));
                        }
                        return;
                    }
                    if let Ok(mut stamp) = heartbeat.lock() {
                        *stamp = Instant::now();
                    } else {
                        revoke_now(&active, close.as_ref());
                        return;
                    }
                    if let Some(ready) = initial.take() {
                        let _ = ready.send(Ok(()));
                    }
                    thread::park_timeout(POLL_INTERVAL);
                }
            })
            .map_err(|error| {
                revoke_now(&revoked, revoke.as_ref());
                error
            })?;
        match result.recv_timeout(PROBE_DEADLINE) {
            Ok(Ok(())) => (),
            result => {
                revoke_now(&revoked, revoke.as_ref());
                worker.thread().unpark();
                return Err(match result {
                    Ok(Err(e)) => e,
                    _ => io::Error::new(
                        io::ErrorKind::TimedOut,
                        "Initial LAN route validation did not finish",
                    ),
                });
            }
        };
        let active = Arc::clone(&revoked);
        let close = Arc::clone(&revoke);
        let fuse = thread::Builder::new()
            .name("MONOLITH LAN route deadline".into())
            .spawn(move || {
                while !active.load(Ordering::Acquire) {
                    if last
                        .lock()
                        .map(|stamp| stamp.elapsed() >= PROBE_DEADLINE)
                        .unwrap_or(true)
                    {
                        revoke_now(&active, close.as_ref());
                        return;
                    }
                    thread::park_timeout(POLL_INTERVAL);
                }
            })
            .map_err(|error| {
                revoke_now(&revoked, revoke.as_ref());
                worker.thread().unpark();
                error
            })?;
        Ok(Self {
            revoked,
            revoke,
            worker: worker.thread().clone(),
            fuse: fuse.thread().clone(),
        })
    }
    pub fn stop(&self) {
        revoke_now(&self.revoked, self.revoke.as_ref());
        self.worker.unpark();
        self.fuse.unpark();
    }
    pub fn is_revoked(&self) -> bool {
        self.revoked.load(Ordering::Acquire)
    }
}
impl Drop for LinkMonitor {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{atomic::AtomicUsize, mpsc};
    #[test]
    fn changed_link_revokes_once_without_renderer_or_io() {
        let good = Arc::new(AtomicBool::new(true));
        let link = good.clone();
        let closes = Arc::new(AtomicUsize::new(0));
        let hit = closes.clone();
        let (send, receive) = mpsc::channel();
        let monitor = LinkMonitor::start(
            move || {
                if link.load(Ordering::Acquire) {
                    Ok(())
                } else {
                    Err(crate::denied())
                }
            },
            move || {
                hit.fetch_add(1, Ordering::Relaxed);
                let _ = send.send(());
            },
        )
        .unwrap();
        good.store(false, Ordering::Release);
        receive.recv_timeout(Duration::from_secs(1)).unwrap();
        monitor.stop();
        assert!(monitor.is_revoked());
        drop(monitor);
        assert_eq!(closes.load(Ordering::Relaxed), 1);
    }
    #[test]
    fn stalled_probe_cannot_extend_socket_lease() {
        let step = AtomicUsize::new(0);
        let (send, receive) = mpsc::channel();
        let monitor = LinkMonitor::start(
            move || {
                if step.fetch_add(1, Ordering::AcqRel) > 0 {
                    thread::sleep(Duration::from_secs(2));
                }
                Ok(())
            },
            move || {
                let _ = send.send(());
            },
        )
        .unwrap();
        receive.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(monitor.is_revoked());
    }
    #[test]
    fn missing_initial_route_cannot_start_monitor() {
        let called = Arc::new(AtomicBool::new(false));
        let hit = called.clone();
        assert!(LinkMonitor::start(
            || Err(crate::denied()),
            move || hit.store(true, Ordering::Release)
        )
        .is_err());
        assert!(called.load(Ordering::Acquire));
    }
}
