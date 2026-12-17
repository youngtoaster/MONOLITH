//! PCM is owned by the graphs, exports and waveform jobs using it, not by
//! every session visited since launch. This module runs off the audio thread.

use super::{decode_audio_file, DecodedAudio};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};

// Reserve a short handoff between import/recording and the next engine sync.
// Larger batches are already on disk and can be read through the normal path.
const MAX_PRELOAD_BYTES: usize = 256 * 1024 * 1024;
const MAX_PRELOAD_COUNT: usize = 256;

type Key = (PathBuf, u32);
type Slot = Arc<Mutex<Weak<DecodedAudio>>>;

#[derive(Default)]
pub(super) struct DecodedAudioCache(Mutex<Cache>);

#[derive(Default)]
struct Cache {
    files: HashMap<Key, Slot>,
    preloads: VecDeque<Arc<DecodedAudio>>,
    preload_bytes: usize,
    reference_limit: Option<(Weak<DecodedAudio>, f32)>,
}

fn bytes(pcm: &DecodedAudio) -> usize {
    (pcm.left.capacity() + pcm.right.capacity()) * std::mem::size_of::<f32>()
}

impl DecodedAudioCache {
    pub(super) fn resolve(&self, path: PathBuf, sr: u32) -> Option<Arc<DecodedAudio>> {
        self.load((path.clone(), sr), || decode_audio_file(&path, sr).ok())
    }

    fn load(
        &self,
        key: Key,
        decode: impl FnOnce() -> Option<DecodedAudio>,
    ) -> Option<Arc<DecodedAudio>> {
        // A waveform and an opening session can request the same stem at
        // once. Serialize only that file/rate pair, never all disk reads.
        let slot = self.0.lock().ok()?.files.entry(key).or_default().clone();
        let mut cached = slot.lock().ok()?;
        if let Some(pcm) = cached.upgrade() {
            return Some(pcm);
        }
        let pcm = Arc::new(decode()?);
        *cached = Arc::downgrade(&pcm);
        Some(pcm)
    }

    // Cache one measured ceiling by immutable PCM identity, not by path.
    // Keep no audio alive here and never hold the cache lock while metering.
    pub(super) fn reference_limit_db(&self, audio: &Arc<DecodedAudio>) -> f32 {
        let key = Arc::downgrade(audio);
        if let Ok(cache) = self.0.lock() {
            if let Some((old, limit)) = &cache.reference_limit {
                if old.ptr_eq(&key) {
                    return *limit;
                }
            }
        }
        let limit = crate::audio::reference::match_ceiling_db(audio);
        if let Ok(mut cache) = self.0.lock() {
            cache.reference_limit = Some((key, limit));
        }
        limit
    }

    pub(super) fn warm(&self, path: PathBuf, audio: DecodedAudio) {
        self.preload(path, audio, MAX_PRELOAD_BYTES);
    }

    fn preload(&self, path: PathBuf, audio: DecodedAudio, limit: usize) {
        let pcm = Arc::new(audio);
        let size = bytes(&pcm);
        let key = (path, pcm.sample_rate);
        let mut retired = Vec::new();
        let Ok(mut cache) = self.0.lock() else { return };
        if size > limit {
            cache.files.remove(&key);
            return;
        }
        while cache.preload_bytes + size > limit || cache.preloads.len() >= MAX_PRELOAD_COUNT {
            let Some(old) = cache.preloads.pop_front() else {
                break;
            };
            cache.preload_bytes -= bytes(&old);
            retired.push(old);
        }
        cache
            .files
            .insert(key, Arc::new(Mutex::new(Arc::downgrade(&pcm))));
        cache.preload_bytes += size;
        cache.preloads.push_back(pcm);
        drop(cache);
        drop(retired);
    }

    // Hold only imports already submitted when this sync started. Imports
    // completing in parallel remain warm for the following graph.
    pub(super) fn begin_session(&self) -> VecDeque<Arc<DecodedAudio>> {
        let Ok(mut cache) = self.0.lock() else {
            return VecDeque::new();
        };
        cache.files.retain(|_, slot| {
            Arc::strong_count(slot) > 1 || slot.try_lock().is_ok_and(|pcm| pcm.strong_count() > 0)
        });
        cache.preload_bytes = 0;
        std::mem::take(&mut cache.preloads)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn reference_limits_follow_pcm_identity_without_retaining_it() {
        let cache = DecodedAudioCache::default();
        let silent = Arc::new(DecodedAudio {
            sample_rate: 48_000,
            left: vec![0.0; 48_000],
            right: vec![0.0; 48_000],
            duration_seconds: 1.0,
        });
        let weak = Arc::downgrade(&silent);
        assert_eq!(cache.reference_limit_db(&silent), 0.0);
        assert_eq!(cache.reference_limit_db(&silent), 0.0);
        drop(silent);
        assert!(weak.upgrade().is_none());
        let mut loud = clip();
        loud.left.fill(1.0);
        assert!(cache.reference_limit_db(&Arc::new(loud)) < 0.0);
    }

    fn clip() -> DecodedAudio {
        DecodedAudio {
            sample_rate: 48_000,
            left: vec![0.25; 64],
            right: vec![-0.5; 64],
            duration_seconds: 64.0 / 48_000.0,
        }
    }

    #[test]
    fn parallel_readers_share_one_decode_and_can_retry_failures() {
        let cache = DecodedAudioCache::default();
        let count = AtomicUsize::new(0);
        let key = (PathBuf::from("voice.wav"), 48_000);
        assert!(cache.load(key.clone(), || None).is_none());
        let barrier = std::sync::Barrier::new(8);
        let readers = std::thread::scope(|scope| {
            let tasks: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        cache
                            .load(key.clone(), || {
                                count.fetch_add(1, Ordering::Relaxed);
                                Some(clip())
                            })
                            .unwrap()
                    })
                })
                .collect();
            tasks
                .into_iter()
                .map(|task| task.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(count.load(Ordering::Relaxed), 1);
        assert!(readers.iter().all(|r| Arc::ptr_eq(r, &readers[0])));
        drop(readers);
        drop(cache.begin_session());
        assert!(cache.0.lock().unwrap().files.is_empty());
    }

    #[test]
    fn preloads_are_bounded_and_new_imports_survive_an_in_progress_graph() {
        let cache = DecodedAudioCache::default();
        let one = bytes(&clip());
        let a = (PathBuf::from("a.wav"), 48_000);
        let b = (PathBuf::from("b.wav"), 48_000);
        cache.preload(a.0.clone(), clip(), one);
        cache.preload(b.0.clone(), clip(), one);
        assert!(cache.load(a.clone(), || None).is_none());
        let handoff = cache.begin_session();
        assert!(cache.load(b.clone(), || None).is_some());
        cache.preload(a.0.clone(), clip(), one);
        drop(handoff);
        assert!(cache.load(b, || None).is_none());
        assert!(cache.load(a.clone(), || None).is_some());
        drop(cache.begin_session());
        assert!(cache.load(a, || None).is_none());
    }
}
