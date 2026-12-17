//! Opt-in local edit recovery. Independent of both the real project and the
//! updater's scratch recovery file. Only committed version directories count.
use super::bundle::{save_staged_mono_bundle, Folder};
use super::media::{media_plan, stage_media, Media};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::{
    atomic::{AtomicU32, Ordering},
    Mutex, OnceLock,
};

const VERSION_LIMIT: usize = 3;
const TOTAL_LIMIT: usize = 12;
const DATA_LIMIT: u64 = 2 * 1024 * 1024 * 1024;
const JSON_LIMIT: u64 = 8 * 1024 * 1024;
const FILE_LIMIT: usize = 4096;

type Outcome<T> = Result<T, String>;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: String,
    pub title: String,
    pub saved_at: String,
    pub bytes: u64,
    pub tracks: usize,
    pub regions: usize,
    pub unreadable: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct Entry {
    summary: Summary,
    owner: String,
    project_hash: [u8; 32],
    files: Vec<Media>,
}

fn id() -> String {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    format!(
        "{:016x}{:08x}{:08x}",
        Utc::now().timestamp_nanos_opt().unwrap_or_default(),
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

fn is_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn owner(session: &str) -> Outcome<String> {
    static LAUNCH: OnceLock<String> = OnceLock::new();
    if !is_id(session) {
        return Err("Invalid edit session.".into());
    }
    // A previous launch is never eligible for automatic rotation, even
    // when a user reopens a song at the same path with the same title.
    Ok(format!("{}-{}", LAUNCH.get_or_init(id), session))
}

fn locked<T>(root: &Path, work: impl FnOnce() -> Outcome<T>) -> Outcome<T> {
    static WRITER: Mutex<()> = Mutex::new(());
    let _guard = WRITER.lock().map_err(|_| "Recovery store unavailable.")?;
    fs::create_dir_all(root).map_err(|e| format!("Cannot open recovery folder: {e}"))?;
    let mut lock = OpenOptions::new();
    lock.create(true).read(true).write(true).truncate(false);
    // Multiple app windows/processes must not rotate the same version.
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        lock.share_mode(0);
    }
    let _handle = lock
        .open(root.join(".writer"))
        .map_err(|e| format!("Local recovery is busy or unavailable: {e}"))?;
    work()
}

fn read_small(path: &Path) -> Outcome<String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > JSON_LIMIT {
        return Err("Invalid recovery data.".into());
    }
    fs::read_to_string(path).map_err(|e| e.to_string())
}

fn read_entry(root: &Path, key: &str) -> Outcome<Entry> {
    if !is_id(key) {
        return Err("Invalid recovery version.".into());
    }
    let path = root.join(key);
    if !fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir()) {
        return Err("Recovery version not found.".into());
    }
    let entry: Entry = serde_json::from_str(&read_small(&path.join("index.json"))?)
        .map_err(|_| "Unreadable recovery index.")?;
    if entry.summary.id != key || entry.files.len() > FILE_LIMIT || entry.summary.bytes > DATA_LIMIT
    {
        return Err("Recovery index does not match this version.".into());
    }
    Ok(entry)
}

fn entries(root: &Path) -> Outcome<Vec<Entry>> {
    let mut found = Vec::new();
    for dir in fs::read_dir(root).map_err(|e| e.to_string())? {
        let dir = dir.map_err(|e| e.to_string())?;
        let key = dir.file_name().to_string_lossy().to_string();
        if !is_id(&key) || !dir.file_type().is_ok_and(|meta| meta.is_dir()) {
            continue;
        }
        let entry = read_entry(root, &key).unwrap_or_else(|_| Entry {
            summary: Summary {
                id: key,
                title: "Unreadable recovery".into(),
                saved_at: String::new(),
                bytes: 0,
                tracks: 0,
                regions: 0,
                unreadable: true,
            },
            owner: String::new(),
            project_hash: [0; 32],
            files: vec![],
        });
        found.push(entry);
    }
    found.sort_by(|a, b| b.summary.id.cmp(&a.summary.id));
    Ok(found)
}

pub fn list(root: &Path) -> Outcome<Vec<Summary>> {
    if !root.exists() {
        return Ok(vec![]);
    }
    locked(root, || {
        Ok(entries(root)?.into_iter().map(|e| e.summary).collect())
    })
}

pub fn remove(root: &Path, key: &str) -> Outcome<()> {
    locked(root, || {
        if !is_id(key) || !entries(root)?.iter().any(|e| e.summary.id == key) {
            return Err("Recovery version not found.".into());
        }
        fs::remove_dir_all(root.join(key)).map_err(|e| format!("Cannot remove recovery copy: {e}"))
    })
}

fn validate_project(raw: &str) -> Outcome<Value> {
    if raw.len() as u64 > JSON_LIMIT {
        return Err("The session manifest exceeds the 8 MiB recovery limit.".into());
    }
    let doc: Value =
        serde_json::from_str(raw).map_err(|e| format!("Invalid project document: {e}"))?;
    if doc["format"] != "monolith.project.bundle"
        || doc["schemaVersion"] != 1
        || !doc["session"]["title"].is_string()
        || !doc["tracks"].is_array()
        || !doc["regions"].is_array()
    {
        return Err("Unsupported recovery document.".into());
    }
    Ok(doc)
}

fn write_new(path: &Path, data: &[u8]) -> Outcome<()> {
    let mut file = File::create_new(path).map_err(|e| e.to_string())?;
    file.write_all(data)
        .and_then(|_| file.sync_all())
        .map_err(|e| e.to_string())
}

fn payload_size(json_bytes: u64, files: &[Media]) -> Outcome<u64> {
    let bytes = files
        .iter()
        .try_fold(json_bytes, |n, m| n.checked_add(m.bytes))
        .ok_or("Session is too large for recovery.")?;
    if bytes > DATA_LIMIT {
        return Err("This project exceeds the 2 GiB local recovery limit.".into());
    }
    Ok(bytes)
}

pub fn save(
    root: &Path,
    session: &str,
    bundle: Option<&Path>,
    raw: &str,
    expected_revision: Option<&str>,
) -> Outcome<Summary> {
    let source = Folder::source(bundle, expected_revision)?;
    let owner = owner(session)?;
    let doc = validate_project(raw)?;
    let files = media_plan(&doc, bundle, Some(FILE_LIMIT))?;
    let bytes = payload_size(raw.len() as u64, &files)?;
    locked(root, || {
        let existing = entries(root)?;
        if existing.iter().any(|e| e.summary.unreadable) {
            return Err(
                "Remove the unreadable copy in Projects > Recovery before continuing.".into(),
            );
        }
        let own = existing
            .iter()
            .filter(|e| e.owner == owner)
            .collect::<Vec<_>>();
        let total: u64 = existing.iter().map(|e| e.summary.bytes).sum();
        let rotate = if own.len() >= VERSION_LIMIT
            || existing.len() >= TOTAL_LIMIT
            || total + bytes > DATA_LIMIT
        {
            own.last().copied()
        } else {
            None
        };
        if existing.len() + 1 - usize::from(rotate.is_some()) > TOTAL_LIMIT
            || total + bytes - rotate.map_or(0, |e| e.summary.bytes) > DATA_LIMIT
        {
            return Err(
                "Local recovery is full. Remove an older copy in Projects > Recovery.".into(),
            );
        }
        let key = id();
        let summary = Summary {
            id: key.clone(),
            title: doc["session"]["title"].as_str().unwrap_or("").to_owned(),
            saved_at: Utc::now().to_rfc3339(),
            bytes,
            tracks: doc["tracks"].as_array().map_or(0, Vec::len),
            regions: doc["regions"].as_array().map_or(0, Vec::len),
            unreadable: false,
        };
        let mut entry = Entry {
            summary: summary.clone(),
            owner,
            project_hash: Sha256::digest(raw.as_bytes()).into(),
            files,
        };
        let staging = root.join(".pending");
        if staging.exists() {
            fs::remove_dir_all(&staging).map_err(|e| e.to_string())?;
        }
        fs::create_dir(&staging).map_err(|e| e.to_string())?;
        let result = (|| {
            if let Some(source) = &source {
                source.verify()?;
            }
            stage_media(&mut entry.files, bundle, &staging)?;
            write_new(&staging.join("project.json"), raw.as_bytes())?;
            let index = serde_json::to_vec(&entry).map_err(|e| e.to_string())?;
            if index.len() as u64 > JSON_LIMIT {
                return Err("Recovery index too large.".into());
            }
            write_new(&staging.join("index.json"), &index)?;
            if let Some(source) = &source {
                source.verify()?;
            }
            fs::rename(&staging, root.join(&key))
                .map_err(|e| format!("Cannot publish recovery: {e}"))?;
            if let Some(old) = rotate {
                fs::remove_dir_all(root.join(&old.summary.id)).map_err(|e| {
                    format!("Copy saved but the older version could not be rotated: {e}")
                })?;
            }
            Ok(summary)
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&staging);
        }
        result
    })
}

// The host and native editor look up third-party instances by insert ID.
// A restored project must load the saved preset, even when the original
// is still open with newer knob positions. Automation, sidechains and mix
// snapshots reference tracks, not these host keys.
fn isolate_restored_plugins(doc: &mut Value) {
    for track in doc["tracks"].as_array_mut().into_iter().flatten() {
        let Some(inserts) = track.get_mut("inserts").and_then(Value::as_array_mut) else {
            continue;
        };
        for slot in inserts {
            if slot["kind"] == "external" {
                slot["id"] = format!("recovered-{}", id()).into();
            }
        }
    }
}

pub fn restore(root: &Path, key: &str, projects: &Path) -> Outcome<(String, String, String)> {
    locked(root, || {
        let entry = read_entry(root, key)?;
        let source = root.join(key);
        let raw = read_small(&source.join("project.json"))?;
        if Sha256::digest(raw.as_bytes()).as_slice() != entry.project_hash {
            return Err("The recovery document is damaged. Try another version.".into());
        }
        let mut doc = validate_project(&raw)?;
        let mut media = media_plan(&doc, Some(&source), Some(FILE_LIMIT))?;
        if payload_size(raw.len() as u64, &media)? != entry.summary.bytes
            || media.len() != entry.files.len()
            || media
                .iter()
                .zip(&entry.files)
                .any(|(a, b)| a.relative != b.relative || a.bytes != b.bytes)
        {
            return Err("Incomplete recovery media. Try another version.".into());
        }
        fs::create_dir_all(projects).map_err(|e| e.to_string())?;
        let token = id();
        let name: String = entry
            .summary
            .title
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == ' ')
            .take(40)
            .collect();
        let folder = format!("Recovered - {} - {}.mono", name.trim(), &token[..16]);
        let target = projects.join(&folder);
        let pending = projects.join(format!(".recover-{token}"));
        fs::create_dir(&pending).map_err(|e| e.to_string())?;
        let result = (|| {
            stage_media(&mut media, Some(&source), &pending)?;
            if media
                .iter()
                .zip(&entry.files)
                .any(|(a, b)| a.digest != b.digest)
            {
                return Err("The recovery audio is damaged. Try another version.".into());
            }
            isolate_restored_plugins(&mut doc);
            doc["session"]["title"] = format!("Recovered - {}", entry.summary.title).into();
            doc["bundleName"] = folder.into();
            doc["savedAt"] = Utc::now().to_rfc3339().into();
            let document = serde_json::to_string(&doc).map_err(|e| e.to_string())?;
            let (_, receipt) = save_staged_mono_bundle(&pending, &document)?;
            if target.exists() {
                return Err("The recovery destination already exists. Try again.".into());
            }
            fs::rename(&pending, &target)
                .map_err(|e| format!("Cannot publish restored project: {e}"))?;
            Folder::source(Some(&target), Some(&receipt))?;
            Ok((target.to_string_lossy().into_owned(), document, receipt))
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&pending);
        }
        result
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::decode::{decode_audio_file, write_stereo_wav_24};
    use crate::project::bundle::{load_mono_bundle, save_mono_bundle};
    use crate::project::media::relative;
    use serde_json::json;
    use std::path::PathBuf;

    // The ordinary recovery fixtures begin with an already-open source.
    fn save(root: &Path, session: &str, bundle: Option<&Path>, raw: &str) -> Outcome<Summary> {
        let receipt = bundle.map(|path| crate::project::bundle::project_revision(path, raw)).transpose()?;
        super::save(root, session, bundle, raw, receipt.as_deref())
    }

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("monolith-recovery-{}", id()));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn song(lyric: &str, audio: bool) -> String {
        json!({
            "format": "monolith.project.bundle", "schemaVersion": 1,
            "session": { "title": "Song", "notebook": { "lyrics": lyric } },
            "tracks": [{"id": "one"}],
            "regions": if audio { vec![json!({"wavPath": "audio/take.wav", "peakCachePath": "peaks/take.peak"})] } else { vec![] },
            "directories": {
                "audio": if audio { vec!["audio/take.wav"] } else { vec![] },
                "peaks": if audio { vec!["peaks/take.peak"] } else { vec![] }
            }
        })
        .to_string()
    }

    #[test]
    fn restores_get_independent_hosts_without_changing_presets_or_mix_bindings() {
        let tmp = Temp::new();
        let recovery = tmp.0.join("edits");
        let original = tmp.0.join("Live.mono");
        let mut doc: Value = serde_json::from_str(&song("Preset", false)).unwrap();
        doc["tracks"] = json!([{
            "id": "vocal", "outputBusId": "aux", "sends": [{"id":"s","targetBusId":"aux"}],
            "automationLanes": [{"param":"send1","points":[{"id":"p","beat":2,"value":0.5}]}],
            "inserts": [
                {"id":"stock","kind":"gain","params":{"gainDb":-3}},
                {"id":"live","kind":"external","externalUid":"gain","externalFormat":"CLAP",
                 "stateChunkB64":"YWJj","externalParams":{"7":0.1875},"sidechainSourceId":"aux"},
                {"id":"missing","kind":"external","bypass":true,"logicRecall":"unmatched",
                 "externalPath":"Missing.vst3","externalUid":"lost","stateChunkB64":"ZGVm"}
            ]
        }, {"id":"aux","inserts":[]}]);
        doc["session"]["notebook"]["mixes"] = json!([{"channels":[{"id":"vocal","pan":0.2}]}]);
        doc["regions"] = json!([{"id":"clip","trackId":"vocal"}]);
        let raw = doc.to_string();
        save_mono_bundle(&original, &raw).unwrap();
        let checkpoint = save(&recovery, &id(), Some(&original), &raw).unwrap();
        let snapshot = recovery.join(&checkpoint.id).join("project.json");
        let mut keys = std::collections::HashSet::new();
        for _ in 0..2 {
            let (folder, restored, _) = restore(&recovery, &checkpoint.id, &tmp.0).unwrap();
            assert_eq!(load_mono_bundle(Path::new(&folder)).unwrap(), restored);
            let mut copy: Value = serde_json::from_str(&restored).unwrap();
            for index in [1, 2] {
                let slot = &mut copy["tracks"][0]["inserts"][index];
                let key = slot["id"].as_str().unwrap();
                assert!(!["live", "missing", "stock"].contains(&key));
                assert!(keys.insert(key.to_owned()));
                slot["id"] = doc["tracks"][0]["inserts"][index]["id"].clone();
            }
            assert_eq!(copy["tracks"], doc["tracks"]);
            assert_eq!(copy["regions"], doc["regions"]);
            assert_eq!(copy["session"]["notebook"], doc["session"]["notebook"]);
        }
        assert_eq!(load_mono_bundle(&original).unwrap(), raw);
        assert_eq!(fs::read_to_string(snapshot).unwrap(), raw);
    }

    #[test]
    fn restore_replays_independent_audio_after_the_source_scratch_was_moved() {
        let tmp = Temp::new();
        let root = tmp.0.join("edits");
        let original = tmp.0.join("Original.mono");
        let saved = song("On disk", true);
        save_mono_bundle(&original, &saved).unwrap();
        let wav = original.join("audio/take.wav");
        let left: Vec<_> = (0..2048).map(|i| (i as f32 * 0.2).sin() * 0.4).collect();
        let right: Vec<_> = left.iter().map(|v| -v).collect();
        write_stereo_wav_24(&wav, &left, &right, 48000).unwrap();
        fs::write(original.join("peaks/take.peak"), b"MNPK").unwrap();
        fs::write(original.join("audio/unrelated.wav"), b"not in use").unwrap();
        let before = decode_audio_file(&wav, 48000).unwrap();
        let session = id();
        let first = save(&root, &session, Some(&original), &song("First draft", true)).unwrap();
        let second = save(&root, &session, Some(&original), &song("New chorus", true)).unwrap();
        assert_eq!(load_mono_bundle(&original).unwrap(), saved);
        assert!(!root.join(&first.id).join("audio/unrelated.wav").exists());
        assert_eq!(
            fs::read(root.join(&second.id).join("peaks/take.peak")).unwrap(),
            b"MNPK"
        );
        fs::write(&wav, b"source replaced").unwrap();
        fs::rename(&original, tmp.0.join("Moved.mono")).unwrap();
        let recovered = PathBuf::from(restore(&root, &second.id, &tmp.0).unwrap().0);
        let restored: Value = serde_json::from_str(&load_mono_bundle(&recovered).unwrap()).unwrap();
        assert_eq!(restored["session"]["title"], "Recovered - Song");
        assert_eq!(restored["session"]["notebook"]["lyrics"], "New chorus");
        let after = decode_audio_file(&recovered.join("audio/take.wav"), 48000).unwrap();
        assert_eq!(before.left, after.left);
        assert_eq!(before.right, after.right);
        fs::write(recovered.join("audio/take.wav"), b"restored copy edited").unwrap();
        let duplicate = PathBuf::from(restore(&root, &second.id, &tmp.0).unwrap().0);
        assert_ne!(duplicate, recovered);
        assert_eq!(
            decode_audio_file(&duplicate.join("audio/take.wav"), 48000)
                .unwrap()
                .left,
            before.left
        );
        assert_eq!(list(&root).unwrap().len(), 2);
        assert_eq!(load_mono_bundle(&tmp.0.join("Moved.mono")).unwrap(), saved);
    }

    #[test]
    fn displaced_media_cannot_enter_recovery_or_replace_a_verified_copy() {
        let tmp = Temp::new();
        let root = tmp.0.join("edits");
        let original = tmp.0.join("Original.mono");
        let raw = song("Viewed in both windows", true);
        save_mono_bundle(&original, &raw).unwrap();
        fs::write(original.join("audio/take.wav"), b"the original take").unwrap();
        let receipt = crate::project::bundle::project_revision(&original, &raw).unwrap();
        let session = id();
        let capture = |revision| super::save(&root, &session, Some(&original), &raw, revision);
        assert!(capture(None).is_err());
        let first = capture(Some(&receipt)).unwrap();
        fs::rename(&original, tmp.0.join("Moved.mono")).unwrap();
        save_mono_bundle(&original, &raw).unwrap();
        fs::write(original.join("audio/take.wav"), b"a different take").unwrap();
        assert!(capture(Some(&receipt)).unwrap_err().contains("original project folder"));
        let saved = list(&root).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].id, first.id);
        let (restored, recovered, receipt) = restore(&root, &first.id, &tmp.0.join("Projects")).unwrap();
        let (_, current, actual) = crate::project::bundle::load_open_project(Path::new(&restored)).unwrap();
        assert_eq!((recovered, receipt), (current, actual));
        assert_eq!(fs::read(Path::new(&restored).join("audio/take.wav")).unwrap(), b"the original take");
        assert_eq!(fs::read(original.join("audio/take.wav")).unwrap(), b"a different take");
    }

    #[test]
    fn same_timestamp_and_size_never_reuse_old_or_corrupted_audio() {
        let tmp = Temp::new();
        let root = tmp.0.join("edits");
        let session = id();
        let wav = tmp.0.join("audio/take.wav");
        let raw = song("Keep takes separate", true);
        write_stereo_wav_24(&wav, &[0.25; 512], &[-0.25; 512], 48000).unwrap();
        let original = fs::read(&wav).unwrap();
        let modified = fs::metadata(&wav).unwrap().modified().unwrap();
        let first = save(&root, &session, Some(&tmp.0), &raw).unwrap();

        // Replacing a WAV can preserve *both* its size and mtime.
        write_stereo_wav_24(&wav, &[-0.75; 512], &[0.75; 512], 48000).unwrap();
        File::options()
            .write(true)
            .open(&wav)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        let updated = fs::read(&wav).unwrap();
        assert_eq!(updated.len(), original.len());
        assert_ne!(updated, original);
        assert_eq!(fs::metadata(&wav).unwrap().modified().unwrap(), modified);
        let second = save(&root, &session, Some(&tmp.0), &raw).unwrap();
        let backup = |copy: &Summary| root.join(&copy.id).join("audio/take.wav");
        assert_eq!(fs::read(backup(&first)).unwrap(), original);
        assert_eq!(fs::read(backup(&second)).unwrap(), updated);

        // A damaged earlier backup cannot contaminate the next capture.
        let old = backup(&second);
        let stamp = fs::metadata(&old).unwrap().modified().unwrap();
        fs::write(&old, vec![0; updated.len()]).unwrap();
        File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
        let third = save(&root, &session, Some(&tmp.0), &raw).unwrap();
        let projects = tmp.0.join("Projects");
        assert!(restore(&root, &second.id, &projects).is_err());
        let recovered = PathBuf::from(restore(&root, &third.id, &projects).unwrap().0);
        assert_eq!(fs::read(recovered.join("audio/take.wav")).unwrap(), updated);
        assert_eq!(fs::read(backup(&first)).unwrap(), original);
    }

    #[test]
    fn rotating_three_versions_never_removes_a_different_session_or_the_updater_backup() {
        let tmp = Temp::new();
        let root = tmp.0.join("edits");
        let legacy = tmp.0.join("scratch_recovery.mono.json");
        fs::write(&legacy, b"updater").unwrap();
        let older = save(&root, &id(), None, &song("Older session", false)).unwrap();
        let session = id();
        for n in 1..=5 {
            save(&root, &session, None, &song(&n.to_string(), false)).unwrap();
        }
        let versions = list(&root).unwrap();
        assert_eq!(versions.len(), 4);
        assert_eq!(versions.last().unwrap().id, older.id);
        let lyrics = versions
            .iter()
            .map(|v| {
                let s = read_small(&root.join(&v.id).join("project.json")).unwrap();
                let doc = validate_project(&s).unwrap();
                doc["session"]["notebook"]["lyrics"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect::<Vec<_>>();
        assert_eq!(lyrics, ["5", "4", "3", "Older session"]);
        assert_eq!(fs::read(&legacy).unwrap(), b"updater");
        remove(&root, &versions[1].id).unwrap();
        assert_eq!(list(&root).unwrap().len(), 3);
        assert!(remove(&root, &versions[1].id).is_err());
    }

    #[test]
    fn a_full_store_preserves_other_sessions_and_reports_how_to_free_space() {
        let tmp = Temp::new();
        let root = tmp.0.join("edits");
        for _ in 0..TOTAL_LIMIT {
            save(&root, &id(), None, &song("Keep", false)).unwrap();
        }
        let before = list(&root)
            .unwrap()
            .into_iter()
            .map(|s| s.id)
            .collect::<Vec<_>>();
        assert!(save(&root, &id(), None, &song("New", false))
            .unwrap_err()
            .contains("full"));
        assert_eq!(
            before,
            list(&root)
                .unwrap()
                .into_iter()
                .map(|s| s.id)
                .collect::<Vec<_>>()
        );
        remove(&root, &before[0]).unwrap();
        save(&root, &id(), None, &song("New", false)).unwrap();
        assert_eq!(list(&root).unwrap().len(), TOTAL_LIMIT);
    }

    #[test]
    fn unexpected_or_oversized_files_never_replace_the_last_usable_version() {
        let tmp = Temp::new();
        let root = tmp.0.join("edits");
        let session = id();
        let first = save(&root, &session, None, &song("Safe", false)).unwrap();
        for path in [
            "../other.wav",
            "audio/../other.wav",
            "audio/c:/X.wav",
            "audio//wav",
            "\\\\server\\a",
        ] {
            assert!(relative(path, "audio").is_err());
        }
        assert!(save(&root, &session, None, &song("Missing file", true)).is_err());
        assert!(save(&root, &session, None, "invalid").is_err());
        assert!(save(&root, "../", None, &song("Invalid", false)).is_err());
        assert!(remove(&root, "../").is_err());
        assert!(restore(&root, "../", &tmp.0).is_err());
        let huge = Media {
            relative: "audio/large.wav".into(),
            bytes: DATA_LIMIT,
            modified_ns: 0,
            digest: [0; 32],
        };
        assert!(payload_size(1, &[huge]).unwrap_err().contains("2 GiB"));
        assert_eq!(list(&root).unwrap()[0].id, first.id);
        assert_eq!(list(&root).unwrap().len(), 1);
    }

    #[test]
    fn incomplete_or_external_media_references_are_rejected_before_publication() {
        let tmp = Temp::new();
        let root = tmp.0.join("edits");
        let mut doc: Value = serde_json::from_str(&song("Test", false)).unwrap();
        for (field, value) in [
            ("regions", json!([{"wavPath": "audio/missing.wav"}])),
            (
                "regions",
                json!([{"takeFolder": {"takes": [{"wavPath": "audio/../other.wav"}]}}]),
            ),
            ("regions", json!([{"peakCachePath": "/var/tmp/other.peak"}])),
            (
                "sourceBeats",
                json!([{"wavRelativePath": "audio/lost.wav"}]),
            ),
            (
                "referenceTrack",
                json!({"loaded":true, "filePath": "C:/other.wav"}),
            ),
        ] {
            let before = doc[field].clone();
            doc[field] = value;
            assert!(save(&root, &id(), None, &doc.to_string()).is_err());
            doc[field] = before;
        }
        assert!(list(&root).unwrap().is_empty());
    }

    #[test]
    fn missing_and_corrupt_media_or_document_cannot_publish_a_half_restored_song() {
        let tmp = Temp::new();
        let root = tmp.0.join("edits");
        let projects = tmp.0.join("projects");
        let session = id();
        fs::create_dir(tmp.0.join("audio")).unwrap();
        fs::write(tmp.0.join("audio/take.wav"), b"good").unwrap();
        let copy = save(&root, &session, Some(&tmp.0), &song("Verse", true)).unwrap();
        fs::write(root.join(&copy.id).join("audio/take.wav"), b"oops").unwrap();
        assert!(restore(&root, &copy.id, &projects)
            .unwrap_err()
            .contains("damaged"));
        assert_eq!(fs::read_dir(&projects).unwrap().count(), 0);
        fs::remove_file(root.join(&copy.id).join("audio/take.wav")).unwrap();
        assert!(restore(&root, &copy.id, &projects).is_err());
        fs::write(root.join(&copy.id).join("project.json"), b"broken").unwrap();
        assert!(restore(&root, &copy.id, &projects)
            .unwrap_err()
            .contains("damaged"));
        assert_eq!(fs::read_dir(&projects).unwrap().count(), 0);
        assert_eq!(list(&root).unwrap().len(), 1);
    }

    #[test]
    fn a_stale_partial_checkpoint_is_not_listed_or_used_for_restore() {
        let tmp = Temp::new();
        let root = tmp.0.join("edits");
        fs::create_dir_all(root.join(".pending")).unwrap();
        fs::write(root.join(".pending/project.json"), b"half written").unwrap();
        assert!(list(&root).unwrap().is_empty());
        assert!(restore(&root, ".pending", &tmp.0).is_err());
        let fresh = save(&root, &id(), None, &song("New", false)).unwrap();
        assert!(!root.join(".pending").exists());
        assert_eq!(list(&root).unwrap()[0].id, fresh.id);
    }
}
