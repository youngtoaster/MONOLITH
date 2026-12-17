use super::*;
use std::fs;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicU32, Ordering},
    Barrier,
};

struct Studio(PathBuf);
impl Studio {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let path = std::env::temp_dir().join(format!(
            "monolith-in-place-{}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for Studio {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn revision(lyrics: &str) -> String {
    serde_json::json!({
        "format":"monolith.project.bundle", "schemaVersion":1,
        "session":{"title":"Session","notebook":{"lyrics":lyrics}},
        "tracks":[], "regions":[], "directories":{"audio":[],"peaks":[]}
    })
    .to_string()
}

#[test]
fn rotating_a_backup_does_not_write_through_a_hardlinked_snapshot() {
    let studio = Studio::new();
    let song = studio.0.join("Session.mono");
    let backup = studio.0.join("Snapshot.mono");
    fs::create_dir(&backup).unwrap();
    let (one, two, three) = (revision("verse"), revision("chorus"), revision("bridge"));
    save_mono_bundle(&song, &one).unwrap();
    save_mono_bundle(&song, &two).unwrap();
    for name in ["session.monolith", "project.json", "project.json.bak"] {
        fs::hard_link(song.join(name), backup.join(name)).unwrap();
    }
    save_mono_bundle(&song, &three).unwrap();
    assert_eq!(load_mono_bundle(&song).unwrap(), three);
    assert_eq!(
        fs::read_to_string(song.join("project.json.bak")).unwrap(),
        two
    );
    assert_eq!(load_mono_bundle(&backup).unwrap(), two);
    assert_eq!(
        fs::read_to_string(backup.join("project.json")).unwrap(),
        two
    );
    assert_eq!(
        fs::read_to_string(backup.join("project.json.bak")).unwrap(),
        one
    );
}

#[test]
fn a_blocked_clickable_entry_never_updates_a_legacy_manifest_or_its_backup() {
    let studio = Studio::new();
    let folder = &studio.0;
    fs::create_dir(folder.join("session.monolith")).unwrap();
    let (saved, prior) = (revision("previous"), revision("older"));
    fs::write(folder.join("project.json"), &saved).unwrap();
    fs::write(folder.join("project.json.bak"), &prior).unwrap();
    assert_eq!(load_mono_bundle(folder).unwrap(), saved);
    assert!(save_mono_bundle(folder, &revision("not saved")).is_err());
    assert_eq!(load_mono_bundle(folder).unwrap(), saved);
    assert_eq!(
        fs::read_to_string(folder.join("project.json.bak")).unwrap(),
        prior
    );
    assert!(folder.join("session.monolith").is_dir());
}

#[test]
fn concurrent_windows_cannot_split_the_manifest_and_clickable_document() {
    let studio = Studio::new();
    let folder = &studio.0;
    let one = revision("first window");
    let two = revision("second window");
    save_mono_bundle(folder, &one).unwrap();
    for _ in 0..16 {
        let start = Barrier::new(2);
        let write = |raw: &str| {
            start.wait();
            save_mono_bundle(folder, raw)
        };
        std::thread::scope(|scope| {
            let a = scope.spawn(|| write(&one));
            let b = scope.spawn(|| write(&two));
            let first = a.join().unwrap();
            let second = b.join().unwrap();
            assert!(first.is_ok() || second.is_ok(), "{first:?} {second:?}");
            let manifest = fs::read_to_string(folder.join("project.json")).unwrap();
            assert_eq!(load_mono_bundle(folder).unwrap(), manifest);
            assert!(if manifest == one {
                first.is_ok()
            } else {
                manifest == two && second.is_ok()
            });
        });
    }
}

fn interrupted() -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        "simulated Windows entry lock",
    ))
}

fn temp_files(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|p| p.extension().is_some_and(|ext| ext == "tmp"))
        .collect()
}

#[test]
fn late_entry_failure_rolls_back_the_filename_both_documents_and_older_backup() {
    let studio = Studio::new();
    let dir = &studio.0;
    let (first, second, third) = (revision("first"), revision("second"), revision("third"));
    save_mono_bundle(dir, &first).unwrap();
    save_mono_bundle(dir, &second).unwrap();
    let prior = dir.join("session.monolith");
    let next = dir.join("renamed.monolith");
    let audio = dir.join("audio/preserved.wav");
    fs::write(&audio, b"recorded").unwrap();
    let error = save::save_pair(
        &Folder::open(dir).unwrap(),
        &prior,
        &next,
        &third,
        interrupted,
    )
    .unwrap_err();
    assert!(error.contains("simulated Windows entry lock"), "{error}");
    assert_eq!(load_mono_bundle(dir).unwrap(), second);
    assert_eq!(fs::read_to_string(&prior).unwrap(), second);
    assert!(!next.exists());
    assert_eq!(
        fs::read_to_string(dir.join("project.json")).unwrap(),
        second
    );
    assert_eq!(
        fs::read_to_string(dir.join("project.json.bak")).unwrap(),
        first
    );
    assert_eq!(fs::read(&audio).unwrap(), b"recorded");
    assert!(temp_files(dir).is_empty());
    save_mono_bundle(dir, &third).unwrap();
    assert_eq!(load_mono_bundle(dir).unwrap(), third);
    assert_eq!(
        fs::read_to_string(dir.join("project.json.bak")).unwrap(),
        second
    );
}

#[test]
fn late_failure_does_not_leave_a_partial_new_manifest_or_backup() {
    let studio = Studio::new();
    let dir = &studio.0;
    let entry = dir.join("session.monolith");
    let manifest = dir.join("project.json");
    let backup = dir.join("project.json.bak");
    let old = revision("old");
    let partial = revision("new");
    let fail = || {
        save::save_pair(
            &Folder::open(dir).unwrap(),
            &entry,
            &entry,
            &partial,
            interrupted,
        )
    };
    assert!(fail().is_err());
    assert!(!entry.exists() && !manifest.exists() && !backup.exists());
    fs::write(&manifest, &old).unwrap();
    assert!(fail().is_err());
    assert_eq!(fs::read_to_string(&manifest).unwrap(), old);
    assert!(!entry.exists() && !backup.exists());
    assert!(temp_files(dir).is_empty());
}

#[test]
fn an_unrecoverable_rollback_exposes_the_retained_previous_version() {
    let studio = Studio::new();
    let dir = &studio.0;
    let original = revision("keep");
    save_mono_bundle(dir, &original).unwrap();
    let entry = dir.join("session.monolith");
    let manifest = dir.join("project.json");
    let err = save::save_pair(
        &Folder::open(dir).unwrap(),
        &entry,
        &entry,
        &revision("new"),
        || {
            fs::rename(&manifest, dir.join("blocked"))?;
            fs::create_dir(&manifest)?;
            interrupted()
        },
    )
    .unwrap_err();
    let retained = temp_files(dir);
    assert_eq!(retained.len(), 1);
    assert!(err.contains(retained[0].to_str().unwrap()), "{err}");
    assert_eq!(fs::read_to_string(&retained[0]).unwrap(), original);
    assert_eq!(fs::read_to_string(&entry).unwrap(), original);
    assert!(manifest.is_dir());
}

#[test]
fn another_writer_blocks_only_this_project_until_it_releases_the_lock() {
    let studio = Studio::new();
    let song = studio.0.join("Session.mono");
    let alternate = studio.0.join("Other.mono");
    let old = revision("old");
    let edits = revision("new");
    save_mono_bundle(&song, &old).unwrap();
    let guard = save::writer(&song).unwrap();
    assert!(save_mono_bundle(&song, &edits).is_err());
    assert_eq!(load_mono_bundle(&song).unwrap(), old);
    save_mono_bundle(&alternate, &edits).unwrap();
    drop(guard);
    save_mono_bundle(&song, &edits).unwrap();
    assert_eq!(load_mono_bundle(&song).unwrap(), edits);
    assert!(!song.join(".monolith-save.lock").exists());
}

#[cfg(windows)]
#[test]
fn a_preexisting_marker_is_never_adopted_or_removed() {
    let studio = Studio::new();
    let existing = studio.0.join(".monolith-save.lock");
    fs::write(&existing, b"not ours").unwrap();
    save_mono_bundle(&studio.0, &revision("marker is unrelated")).unwrap();
    assert_eq!(fs::read(&existing).unwrap(), b"not ours");
}

#[cfg(unix)]
#[test]
fn a_linked_backup_or_clickable_document_cannot_change_the_other_folder() {
    let studio = Studio::new();
    let src = studio.0.join("Session.mono");
    let outside = studio.0.join("outside.wav");
    fs::write(&outside, b"unrelated").unwrap();
    let original = revision("saved");
    save_mono_bundle(&src, &original).unwrap();
    let bak = src.join("project.json.bak");
    std::os::unix::fs::symlink(&outside, &bak).unwrap();
    assert!(save_mono_bundle(&src, &revision("changed")).is_err());
    assert_eq!(load_mono_bundle(&src).unwrap(), original);
    assert_eq!(fs::read(&outside).unwrap(), b"unrelated");
    assert!(bak.is_symlink());
    fs::remove_file(&bak).unwrap();
    let entry = src.join("session.monolith");
    fs::rename(&entry, src.join("original")).unwrap();
    std::os::unix::fs::symlink(&outside, &entry).unwrap();
    assert!(save_mono_bundle(&src, &revision("changed")).is_err());
    assert!(entry.is_symlink());
    assert_eq!(fs::read(&outside).unwrap(), b"unrelated");
    assert_eq!(
        fs::read_to_string(src.join("project.json")).unwrap(),
        original
    );
    assert!(temp_files(&src).is_empty());
}

#[test]
fn writer_exclusion_applies_across_app_processes() {
    const CHILD: &str = "MONOLITH_SAVE_WRITER_TEST_CHILD";
    if std::env::var_os(CHILD).is_some() {
        let root = std::env::current_dir().unwrap();
        assert!(root
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("monolith-in-place-"));
        assert!(
            save::writer(&root).is_err(),
            "Another app process already holds the lock"
        );
        return;
    }
    let studio = Studio::new();
    let guard = save::writer(&studio.0).unwrap();
    let probe = std::process::Command::new(std::env::current_exe().unwrap())
        .env(CHILD, "1")
        .current_dir(&studio.0)
        .arg("--exact")
        .arg("project::bundle::save_tests::writer_exclusion_applies_across_app_processes")
        .output()
        .unwrap();
    assert!(probe.status.success(), "{probe:?}");
    let report = String::from_utf8_lossy(&probe.stdout);
    assert!(report.contains("1 passed"), "{report}");
    drop(guard);
    assert!(save::writer(&studio.0).is_ok());
}

#[test]
fn checked_save_advances_only_on_success_and_never_ignores_a_newer_window() {
    let studio = Studio::new();
    let dir = &studio.0;
    let (first, second, third) = (revision("one"), revision("two"), revision("new"));
    let (r1, r2) = (
        project_revision(dir, &first).unwrap(),
        project_revision(dir, &second).unwrap(),
    );
    save_mono_bundle(dir, &first).unwrap();
    let lock = save::writer(dir).unwrap();
    assert!(save_existing_mono_bundle(dir, &second, Some(&r1)).is_err());
    assert_eq!(load_mono_bundle(dir).unwrap(), first);
    assert!(!dir.join("project.json.bak").exists());
    drop(lock);
    let (_, next) = save_existing_mono_bundle(dir, &second, Some(&r1)).unwrap();
    assert_eq!(next, r2);
    for stale in [None, Some(""), Some(r1.as_str())] {
        let error = save_existing_mono_bundle(dir, &third, stale).unwrap_err();
        if stale == Some(r1.as_str()) {
            assert!(error.contains("Save As"), "{error}");
        } else {
            assert!(error.contains("original project"), "{error}");
        }
        assert_eq!(load_mono_bundle(dir).unwrap(), second);
        assert_eq!(
            fs::read_to_string(dir.join("project.json")).unwrap(),
            second
        );
        assert_eq!(
            fs::read_to_string(dir.join("project.json.bak")).unwrap(),
            first
        );
        assert!(temp_files(dir).is_empty());
    }
    save_existing_mono_bundle(dir, &third, Some(&r2)).unwrap();
    assert_eq!(load_mono_bundle(dir).unwrap(), third);
    assert_eq!(
        fs::read_to_string(dir.join("project.json.bak")).unwrap(),
        second
    );
}

#[test]
fn exactly_one_writer_can_advance_the_same_accepted_revision() {
    let studio = Studio::new();
    let initial = revision("start");
    let dir = &studio.0;
    let expected = project_revision(dir, &initial).unwrap();
    save_mono_bundle(dir, &initial).unwrap();
    let barrier = Barrier::new(2);
    let attempt = |line| {
        barrier.wait();
        save_existing_mono_bundle(dir, &revision(line), Some(&expected))
    };
    std::thread::scope(|scope| {
        let a = scope.spawn(|| attempt("window A"));
        let b = scope.spawn(|| attempt("window B"));
        let a = a.join().unwrap();
        let b = b.join().unwrap();
        assert_ne!(a.is_ok(), b.is_ok(), "{a:?} {b:?}");
        let accepted = revision(if a.is_ok() { "window A" } else { "window B" });
        assert_eq!(load_mono_bundle(dir).unwrap(), accepted);
        assert_eq!(
            fs::read_to_string(dir.join("project.json")).unwrap(),
            accepted
        );
        assert_eq!(
            fs::read_to_string(dir.join("project.json.bak")).unwrap(),
            initial
        );
    });
}

#[test]
fn even_a_single_divergent_document_is_not_overwritten() {
    let studio = Studio::new();
    let dir = &studio.0;
    let (old, other) = (revision("A"), revision("B"));
    let expected = project_revision(dir, &old).unwrap();
    save_mono_bundle(dir, &old).unwrap();
    let json = dir.join("project.json");
    let entry = dir.join("session.monolith");
    for file in [&json, &entry] {
        fs::write(file, &other).unwrap();
        let error = save_existing_mono_bundle(dir, &revision("C"), Some(&expected)).unwrap_err();
        assert!(error.contains("changed"), "{error}");
        assert_eq!(fs::read_to_string(file).unwrap(), other);
        assert!(!dir.join("project.json.bak").exists());
        fs::write(file, &old).unwrap();
    }
    fs::remove_file(&entry).unwrap();
    save_existing_mono_bundle(dir, &other, Some(&expected)).unwrap();
    assert_eq!(fs::read_to_string(&entry).unwrap(), other);
}
