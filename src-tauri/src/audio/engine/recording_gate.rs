//! A per-take write fence, independent of the bounded transport queue.
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};

const WRITING: u8 = 1;
const CLOSED: u8 = 2;

#[derive(Default)]
pub struct RecordingGate(AtomicU8);

pub(super) struct WriteLease<'a> { gate: &'a RecordingGate }

impl RecordingGate {
    // The real-time owner may only claim a block before Stop closes the gate.
    // No waiting, allocation or filesystem work on the callback.
    pub(super) fn begin_write(&self) -> Option<WriteLease<'_>> {
        self.0.compare_exchange(0, WRITING, Ordering::Acquire, Ordering::Relaxed)
            .ok().map(|_| WriteLease { gate: self })
    }

    pub(super) fn close(&self) {
        self.0.fetch_or(CLOSED, Ordering::AcqRel);
    }

    pub(super) fn is_closed(&self) -> bool {
        self.0.load(Ordering::Acquire) & CLOSED != 0
    }

    pub(super) fn wait_for_drain(&self, budget: Duration) -> bool {
        let start = Instant::now();
        loop {
            // Acquire pairs with the last writer's release of its block.
            if self.0.load(Ordering::Acquire) == CLOSED { return true; }
            if start.elapsed() >= budget { return false; }
            std::thread::sleep(Duration::from_millis(1).min(budget.saturating_sub(start.elapsed())));
        }
    }
}

impl Drop for WriteLease<'_> {
    fn drop(&mut self) {
        self.gate.0.fetch_and(!WRITING, Ordering::Release);
    }
}
