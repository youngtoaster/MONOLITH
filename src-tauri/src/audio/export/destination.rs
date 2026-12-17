//! Encode into a private sibling first. A master is published as one file;
//! stems as one directory, never by replacing files in an existing folder.
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use super::ExportScope;
use crate::project::publication::{move_exclusive, BundleStage};

fn safe_part(name: &str) -> String {
    // Leave room for a second component, scope, suffix and extension even if
    // an imported track identifier exceeds the filesystem's component limit.
    let cleaned: String = name
        .chars()
        .take(80)
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    match cleaned.trim_matches('_') {
        "" => "Monolith_Export".into(),
        stem => stem.to_string(),
    }
}

fn numbered(stem: &str, suffix: &str, n: usize) -> String {
    if n == 1 {
        format!("{stem}{suffix}")
    } else {
        format!("{stem}_{n}{suffix}")
    }
}

fn publish_unique(
    dir: &Path,
    stem: &str,
    suffix: &str,
    mut commit: impl FnMut(&Path) -> io::Result<()>,
) -> Result<PathBuf, String> {
    // Case-fold the ASCII names even on case-sensitive volumes so these
    // exports can subsequently share a Windows folder. This is a naming
    // hint only: the atomic, exclusive move is the authority on conflicts.
    let lower = stem.to_ascii_lowercase();
    let mut occupied = HashSet::new();
    for item in fs::read_dir(dir).map_err(|e| format!("Cannot list the export folder: {e}"))? {
        let name = item
            .map_err(|e| format!("Cannot read the export folder: {e}"))?
            .file_name()
            .to_string_lossy()
            .to_ascii_lowercase();
        if name.starts_with(&lower) {
            occupied.insert(name);
        }
    }
    for n in 1..=10_000 {
        let name = numbered(stem, suffix, n);
        if occupied.contains(&name.to_ascii_lowercase()) {
            continue;
        }
        let destination = dir.join(name);
        match commit(&destination) {
            Ok(()) => return Ok(destination),
            Err(e)
                if e.kind() == io::ErrorKind::AlreadyExists
                    || fs::symlink_metadata(&destination).is_ok() =>
            {
                continue
            }
            Err(e) => return Err(format!("Could not publish the export: {e}")),
        }
    }
    Err("Too many exports share this name. Choose another file prefix.".into())
}

pub(super) struct ExportBatch {
    dir: PathBuf,
    stage: BundleStage,
    destination: String,
    prefix: Option<String>,
    extension: String,
    names: HashSet<String>,
    files: Vec<(PathBuf, String)>,
}

impl ExportBatch {
    pub(super) fn new(
        dir: PathBuf,
        scope: &ExportScope,
        base: &str,
        ext: &str,
    ) -> Result<Self, String> {
        if dir.as_os_str().is_empty() {
            return Err("Choose an export folder first.".into());
        }
        let base = safe_part(base);
        let (destination, prefix) = match scope {
            ExportScope::MasterMix => (format!("{base}_Master"), None),
            ExportScope::TrackStems => {
                (format!("{base}_Track_Stems"), Some(format!("{base}_STEM")))
            }
            ExportScope::BusStems => (format!("{base}_Bus_Stems"), Some(format!("{base}_BUS"))),
        };
        let stage =
            BundleStage::new(&dir).map_err(|why| format!("Cannot stage the export. {why}"))?;
        Ok(Self {
            dir,
            stage,
            destination,
            prefix,
            extension: format!(".{ext}"),
            names: HashSet::new(),
            files: Vec::new(),
        })
    }

    pub(super) fn next_file(&mut self, id: &str) -> PathBuf {
        // Short, app-owned temporary paths are also used for ffmpeg's WAV
        // input. No user-supplied name or existing file is used as scratch.
        let scratch = self
            .stage
            .path()
            .join(format!("part{}{}", self.files.len(), self.extension));
        let stem = match &self.prefix {
            Some(prefix) => format!("{prefix}_{}", safe_part(id)),
            None => self.destination.clone(),
        };
        let mut n = 1;
        let name = loop {
            let name = numbered(&stem, &self.extension, n);
            if self.names.insert(name.to_ascii_lowercase()) {
                break name;
            }
            n += 1;
        };
        self.files.push((scratch.clone(), name));
        scratch
    }

    pub(super) fn publish(mut self) -> Result<(String, Vec<String>), String> {
        if self.files.is_empty() {
            return Err("No matching tracks to export. Choose a different bounce scope.".into());
        }
        for (path, _) in &self.files {
            if !fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0) {
                return Err("The encoder did not produce a complete export file.".into());
            }
        }
        if self.prefix.is_none() {
            let path = publish_unique(&self.dir, &self.destination, &self.extension, |target| {
                move_exclusive(&self.files[0].0, target)
            })?;
            return Ok((
                self.dir.to_string_lossy().into_owned(),
                vec![path.to_string_lossy().into_owned()],
            ));
        }

        for (path, name) in &self.files {
            move_exclusive(path, &self.stage.path().join(name))
                .map_err(|why| format!("Could not prepare the stem set: {why}"))?;
        }
        let folder = publish_unique(&self.dir, &self.destination, "", |target| {
            self.stage.publish(target)
        })?;
        let files = self
            .files
            .iter()
            .map(|(_, name)| folder.join(name).to_string_lossy().into_owned())
            .collect();
        Ok((folder.to_string_lossy().into_owned(), files))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    fn sandbox(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "monolith-export-{label}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        ));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn concurrent_masters_cannot_replace_a_case_alias_or_each_other() {
        let dir = sandbox("masters");
        fs::write(dir.join("MIX_MASTER.WAV"), b"original").unwrap();
        let barrier = Barrier::new(2);
        let save = |level: u8| {
            let mut batch =
                ExportBatch::new(dir.clone(), &ExportScope::MasterMix, "Mix", "wav").unwrap();
            fs::write(batch.next_file(""), [level]).unwrap();
            barrier.wait();
            let (folder, files) = batch.publish().unwrap();
            assert_eq!(Path::new(&folder), dir);
            assert_eq!(fs::read(&files[0]).unwrap(), [level]);
            files
        };
        let (a, b) = std::thread::scope(|scope| {
            let first = scope.spawn(|| save(1));
            let second = scope.spawn(|| save(2));
            (first.join().unwrap(), second.join().unwrap())
        });
        assert_ne!(a, b);
        assert_eq!(fs::read(dir.join("MIX_MASTER.WAV")).unwrap(), b"original");
        assert!(dir.join("Mix_Master_2.wav").is_file() && dir.join("Mix_Master_3.wav").is_file());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 3);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn final_move_protects_a_competitor_arriving_after_name_selection() {
        let dir = sandbox("late");
        let source = dir.join("private");
        fs::write(&source, b"render").unwrap();
        let chosen = publish_unique(&dir, "Take", ".wav", |target| {
            if target.ends_with("Take.wav") {
                fs::write(target, b"other window").unwrap();
            }
            move_exclusive(&source, target)
        })
        .unwrap();
        assert!(chosen.ends_with("Take_2.wav"));
        assert_eq!(fs::read(&chosen).unwrap(), b"render");
        assert_eq!(fs::read(dir.join("Take.wav")).unwrap(), b"other window");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unsafe_repeated_and_long_stem_ids_get_distinct_files_in_one_new_folder() {
        let dir = sandbox("stems");
        let old = dir.join("Album_Track_Stems");
        fs::create_dir(&old).unwrap();
        fs::write(old.join("old.wav"), b"prior").unwrap();
        let mut batch =
            ExportBatch::new(dir.clone(), &ExportScope::TrackStems, "../Album", "wav").unwrap();
        let long = "x".repeat(500);
        for (i, id) in ["Lead Vocal", "lead_vocal", r"..\LEAD:VOCAL", &long, &long]
            .iter()
            .enumerate()
        {
            fs::write(batch.next_file(id), [i as u8]).unwrap();
        }
        assert!(!dir.join("Album_Track_Stems_2").exists());
        let (folder, files) = batch.publish().unwrap();
        assert_eq!(Path::new(&folder), dir.join("Album_Track_Stems_2"));
        assert_eq!(fs::read(old.join("old.wav")).unwrap(), b"prior");
        assert_eq!(files.len(), 5);
        assert_eq!(fs::read_dir(&folder).unwrap().count(), files.len());
        let mut folded = HashSet::new();
        for (i, file) in files.iter().enumerate() {
            assert_eq!(Path::new(file).parent(), Some(Path::new(&folder)));
            assert!(folded.insert(file.to_ascii_lowercase()));
            assert_eq!(fs::read(file).unwrap(), [i as u8]);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_incomplete_encoder_result_publishes_no_partial_set() {
        let dir = sandbox("short");
        let mut batch =
            ExportBatch::new(dir.clone(), &ExportScope::BusStems, "Mix", "mp3").unwrap();
        fs::write(batch.next_file("aux"), b"complete").unwrap();
        fs::write(batch.next_file("master"), []).unwrap();
        assert!(batch.publish().is_err());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        fs::remove_dir_all(dir).unwrap();
    }
}
