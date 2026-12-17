//! A per-take write fence, independent of the bounded transport queue.
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::time::{Duration, Instant};

const WRITING: u8 = 1;
const CLOSED: u8 = 2;

const UNKNOWN_BEAT: u64 = u64::MAX;

pub struct RecordingGate {
    flags: AtomicU8,
    capture_start: AtomicU64,
}

impl Default for RecordingGate {
    fn default() -> Self {
        Self { flags: AtomicU8::new(0), capture_start: AtomicU64::new(UNKNOWN_BEAT) }
    }
}

pub(super) struct WriteLease<'a> { gate: &'a RecordingGate }

impl RecordingGate {
    // The real-time owner may only claim a block before Stop closes the gate.
    // No waiting, allocation or filesystem work on the callback.
    pub(super) fn begin_write(&self) -> Option<WriteLease<'_>> {
        self.flags.compare_exchange(0, WRITING, Ordering::Acquire, Ordering::Relaxed)
            .ok().map(|_| WriteLease { gate: self })
    }

    pub(super) fn close(&self) {
        self.flags.fetch_or(CLOSED, Ordering::AcqRel);
    }

    // The control thread only reads this after the last write lease drains.
    pub(super) fn capture_start_beat(&self) -> Option<f64> {
        let bits = self.capture_start.load(Ordering::Relaxed);
        (bits != UNKNOWN_BEAT).then(|| f64::from_bits(bits))
    }

    pub(super) fn is_closed(&self) -> bool {
        self.flags.load(Ordering::Acquire) & CLOSED != 0
    }

    pub(super) fn wait_for_drain(&self, budget: Duration) -> bool {
        let start = Instant::now();
        loop {
            // Acquire pairs with the last writer's release of its block.
            if self.flags.load(Ordering::Acquire) == CLOSED { return true; }
            if start.elapsed() >= budget { return false; }
            std::thread::sleep(Duration::from_millis(1).min(budget.saturating_sub(start.elapsed())));
        }
    }
}

impl WriteLease<'_> {
    pub(super) fn mark_capture_start(&self, beat: f64) {
        // Record once, from the producer that owns the first WAV frame.
        let _ = self.gate.capture_start.compare_exchange(
            UNKNOWN_BEAT, beat.to_bits(), Ordering::Relaxed, Ordering::Relaxed,
        );
    }
}

impl Drop for WriteLease<'_> {
    fn drop(&mut self) {
        self.gate.flags.fetch_and(!WRITING, Ordering::Release);
    }
}
