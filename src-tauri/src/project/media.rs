//! Shared validation and independent copies of media referenced by a bundle.
//! Recovery imposes a file budget; explicit templates do not inherit that limit.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::time::UNIX_EPOCH;

type Outcome<T> = Result<T, String>;

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Media {
    pub(super) relative: String,
    pub(super) bytes: u64,
    pub(super) modified_ns: u64,
    pub(super) digest: [u8; 32],
}

pub(super) fn relative(name: &str, kind: &str) -> Outcome<String> {
    let clean = name.replace('\\', "/");
    let mut components = clean.split('/');
    if components.next() != Some(kind)
        || clean.len() > 512
        || clean.bytes().any(|b| b == b':' || b < 32)
        || components.any(|n| n.is_empty() || n.ends_with(['.', ' ']))
        || !clean.contains('/')
    {
        return Err(
            "This copy requires media inside this project's audio and peaks folders.".into(),
        );
    }
    Ok(clean)
}

// Do not publish a "complete" copy if a stale/older client omitted a
// reference from its media list or tried to resolve media outside the bundle.
fn check_references(doc: &Value, listed: &HashSet<String>) -> Outcome<()> {
    let check = |file: &Value, kind: &str| -> Outcome<()> {
        if file.is_null() || file == "" {
            return Ok(());
        }
        let name = relative(file.as_str().ok_or("Invalid audio reference.")?, kind)?;
        if !listed.contains(&name) {
            return Err(format!("Media is not in this project's file list: {name}"));
        }
        Ok(())
    };
    visit_references(doc, check)
}

fn visit_references(
    doc: &Value,
    mut check: impl FnMut(&Value, &str) -> Outcome<()>,
) -> Outcome<()> {
    for region in doc["regions"].as_array().into_iter().flatten() {
        let takes = region["takeFolder"]["takes"]
            .as_array()
            .into_iter()
            .flatten();
        for clip in std::iter::once(region).chain(takes) {
            check(&clip["wavPath"], "audio")?;
            check(&clip["peakCachePath"], "peaks")?;
        }
    }
    for beat in doc["sourceBeats"].as_array().into_iter().flatten() {
        check(&beat["wavRelativePath"], "audio")?;
    }
    if doc["referenceTrack"]["loaded"] == true {
        check(&doc["referenceTrack"]["filePath"], "audio")?;
    }
    Ok(())
}

pub(super) fn media_plan(
    doc: &Value,
    bundle: Option<&Path>,
    max_files: Option<usize>,
) -> Outcome<Vec<Media>> {
    let mut seen = HashSet::new();
    let mut files = vec![];
    for kind in ["audio", "peaks"] {
        let paths = doc["directories"][kind]
            .as_array()
            .ok_or("Missing project media list.")?;
        for item in paths {
            let path = relative(item.as_str().ok_or("Invalid media path.")?, kind)?;
            if !seen.insert(path.clone()) {
                continue;
            }
            if max_files.is_some_and(|limit| seen.len() > limit) {
                return Err("Too many files for local recovery.".into());
            }
            let bundle = bundle.ok_or("Project media has no source folder.")?;
            let file = bundle.join(&path);
            if kind == "peaks" && !file.exists() {
                continue;
            } // optional cache
            let meta =
                fs::symlink_metadata(&file).map_err(|e| format!("Cannot read {path}: {e}"))?;
            let base = bundle.canonicalize().map_err(|e| e.to_string())?;
            if !meta.is_file()
                || !file
                    .canonicalize()
                    .is_ok_and(|p| p.starts_with(base.join(kind)))
            {
                return Err(format!("Media must be a local project file: {path}"));
            }
            files.push(Media {
                relative: path,
                bytes: meta.len(),
                modified_ns: stamp(&meta),
                digest: [0; 32],
            });
        }
    }
    check_references(doc, &seen)?;
    Ok(files)
}

// Bind the published media to the files that were staged without reading
// or hashing every PCM sample again when an import is about to open.
pub(crate) fn import_media_receipt(doc: &Value, bundle: &Path) -> Outcome<String> {
    let mut files = media_plan(doc, Some(bundle), None)?;
    files.sort_unstable_by(|a, b| a.relative.cmp(&b.relative));
    let files = files.iter().map(|file| {
        let identity = super::bundle::file_identity(&bundle.join(&file.relative))
            .map_err(|e| format!("Cannot verify {}: {e}", file.relative))?;
        Ok((&file.relative, file.bytes, file.modified_ns, identity))
    }).collect::<Outcome<Vec<_>>>()?;
    let encoded = serde_json::to_string(&files).map_err(|e| e.to_string())?;
    Ok(super::bundle::manifest_revision(&encoded))
}

fn stamp(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |elapsed| elapsed.as_nanos() as u64)
}

fn copy_media(src: &Path, dst: &Path, expected: u64) -> Outcome<[u8; 32]> {
    let mut input = File::open(src).map_err(|e| format!("Cannot read project media: {e}"))?;
    let mut output = File::create_new(dst).map_err(|e| format!("Cannot create media copy: {e}"))?;
    let mut digest = Sha256::new();
    let mut bytes = 0u64;
    let mut buffer = vec![0; 128 * 1024];
    loop {
        let n = input.read(&mut buffer).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        bytes += n as u64;
        if bytes > expected {
            break;
        }
        output
            .write_all(&buffer[..n])
            .map_err(|e| format!("Cannot copy project media: {e}"))?;
        digest.update(&buffer[..n]);
    }
    if bytes != expected {
        return Err("Media changed while copying. Try again when editing has stopped.".into());
    }
    output
        .sync_all()
        .map_err(|e| format!("Cannot finalize media copy: {e}"))?;
    Ok(digest.finalize().into())
}

// Byte identity cannot be inferred from size + modification time. Always
// re-read the source and create an independent file, even for repeated takes.
pub(super) fn stage_media(files: &mut [Media], source: Option<&Path>, dest: &Path) -> Outcome<()> {
    for media in files {
        let path = &media.relative;
        let kind = if path.starts_with("audio/") {
            "audio"
        } else {
            "peaks"
        };
        relative(path, kind)?;
        let target = dest.join(path);
        fs::create_dir_all(target.parent().ok_or("Missing media folder.")?)
            .map_err(|e| e.to_string())?;
        let source = source.ok_or("Missing project media.")?;
        let original = source.join(path);
        let base = source.canonicalize().map_err(|e| e.to_string())?;
        if !original
            .canonicalize()
            .is_ok_and(|p| p.starts_with(base.join(kind)))
        {
            return Err(format!("Missing or invalid media: {path}"));
        }
        media.digest = copy_media(&original, &target, media.bytes)?;
        let latest = fs::symlink_metadata(&original).map_err(|e| e.to_string())?;
        if !latest.is_file() || latest.len() != media.bytes || stamp(&latest) != media.modified_ns {
            return Err(format!("Media changed while copying {path}. Try again."));
        }
    }
    Ok(())
}

/// Do not recursively copy unused takes or stale files from the source folder.
pub(crate) fn copy_template_media(doc: &Value, source: Option<&Path>, dest: &Path) -> Outcome<()> {
    let mut media = media_plan(doc, source, None)?;
    stage_media(&mut media, source, dest)
}

/// A new project opened from a template must contain playable media. Check
/// staged bytes before publication, without treating peak caches as audio.
pub(crate) fn copy_playable_template_media(doc: &Value, source: &Path, dest: &Path) -> Outcome<()> {
    let mut files = media_plan(doc, Some(source), None)?;
    stage_media(&mut files, Some(source), dest)?;
    check_staged_audio(&files, dest, "Restore the template audio or choose another template.")
}

// A failed, zero-byte take is not a recording. Missing or empty peak
// caches can instead be regenerated when importing a manifest.
pub(crate) fn copy_manifest_media(doc: &Value, source: &Path, dest: &Path) -> Outcome<()> {
    let mut files = media_plan(doc, Some(source), None)?;
    for file in &files {
        if file.bytes == 0 && file.relative.starts_with("audio/") {
            return Err(format!("Restore the empty audio file {} and try again.", file.relative));
        }
    }
    files.retain(|file| file.bytes > 0);
    stage_media(&mut files, Some(source), dest)?;
    check_staged_audio(&files, dest, "Restore the recording and try again.")
}

fn check_staged_audio(files: &[Media], dest: &Path, next_step: &str) -> Outcome<()> {
    // Check the bytes about to be published, not a second read of a
    // potentially changing source. A valid header alone is not audio.
    for file in files.iter().filter(|file| file.relative.starts_with("audio/")) {
        crate::audio::decode::check_audio_start(&dest.join(&file.relative))
            .map_err(|e| format!("Cannot play {}: {e}. {next_step}", file.relative))?;
    }
    Ok(())
}

// Save As and Save Copy include alternate takes and unlisted media, unlike
// an explicit template. Check before making folders, even for a typed path
// whose last components do not exist yet.
pub(crate) fn check_copy_parent(source: &Path, parent: &Path) -> Outcome<()> {
    let existing = parent
        .ancestors()
        .find(|path| path.exists())
        .unwrap_or(Path::new(""));
    let ancestor = if existing.as_os_str().is_empty() {
        Path::new(".")
    } else {
        existing
    };
    let destination = ancestor
        .canonicalize()
        .map_err(|e| format!("Cannot access destination: {e}"))?
        .join(parent.strip_prefix(existing).map_err(|e| e.to_string())?);
    let base = source
        .canonicalize()
        .map_err(|e| format!("Cannot locate the original project folder: {e}"))?;
    for kind in ["audio", "peaks"] {
        let folder = base.join(kind);
        if destination.starts_with(folder.canonicalize().unwrap_or(folder)) {
            return Err(
                "Choose a folder outside the open project's audio and peaks folders.".into(),
            );
        }
    }
    Ok(())
}

fn required_audio(doc: &Value) -> Outcome<HashSet<String>> {
    let mut required = HashSet::new();
    // Older manifests sometimes lack a complete file list. Check both
    // that list and every live clip, comp take, beat and reference.
    if let Some(files) = doc["directories"].get("audio") {
        for item in files.as_array().ok_or("Invalid project audio list.")? {
            required.insert(relative(
                item.as_str().ok_or("Invalid audio path.")?,
                "audio",
            )?);
        }
    }
    visit_references(doc, |path, kind| {
        if kind == "audio" && !path.is_null() && path != "" {
            required.insert(relative(path.as_str().ok_or("Invalid audio path.")?, kind)?);
        }
        Ok(())
    })?;
    Ok(required)
}

fn check_audio(root: Option<&Path>, files: &HashSet<String>) -> Outcome<()> {
    for file in files {
        if !root.is_some_and(|base| {
            base.join(file)
                .symlink_metadata()
                .is_ok_and(|m| m.is_file() && m.len() > 0)
        }) {
            return Err(format!(
                "Cannot copy {file}. Restore the missing or empty audio file and try again."
            ));
        }
    }
    Ok(())
}

fn linked_entry(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        // A Windows junction need not be reported as a symbolic link.
        if meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

/// Only writes below the newly reserved, empty staging folder. Failure
/// prevents publication; don't skip unreadable entries or follow links.
pub(crate) fn copy_project_media(doc: &Value, source: Option<&Path>, stage: &Path) -> Outcome<()> {
    let required = required_audio(doc)?;
    check_audio(source, &required)?;
    let Some(source) = source else { return Ok(()) };
    // Recheck the resolved path now that all destination directories exist.
    check_copy_parent(source, stage)?;
    let mut pending = Vec::new();
    for kind in ["audio", "peaks"] {
        let from = source.join(kind);
        match from.symlink_metadata() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(meta) if meta.is_dir() && !linked_entry(&meta) => {
                pending.push((from, stage.join(kind)))
            }
            _ => {
                return Err(format!(
                    "Cannot copy {kind}. Use a local project folder, not a link."
                ))
            }
        }
    }
    while let Some((from, to)) = pending.pop() {
        fs::create_dir(&to).map_err(|e| format!("Cannot create media folder: {e}"))?;
        let entries =
            fs::read_dir(&from).map_err(|e| format!("Cannot read {}: {e}", from.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("Cannot list {}: {e}", from.display()))?;
            let src = entry.path();
            let dst = to.join(entry.file_name());
            let meta = src
                .symlink_metadata()
                .map_err(|e| format!("Cannot read {}: {e}", src.display()))?;
            if linked_entry(&meta) || (!meta.is_file() && !meta.is_dir()) {
                return Err(format!(
                    "Use a local file or folder instead of a link: {}",
                    src.display()
                ));
            }
            if meta.is_dir() {
                pending.push((src, dst));
                continue;
            }
            let input =
                File::open(&src).map_err(|e| format!("Cannot read {}: {e}", src.display()))?;
            let mut output =
                File::create_new(&dst).map_err(|e| format!("Cannot create media copy: {e}"))?;
            let bytes = std::io::copy(&mut input.take(meta.len()), &mut output)
                .map_err(|e| format!("Cannot copy {}: {e}", src.display()))?;
            let after = src.symlink_metadata().map_err(|e| e.to_string())?;
            if bytes != meta.len()
                || !after.is_file()
                || after.len() != bytes
                || stamp(&after) != stamp(&meta)
            {
                return Err(format!(
                    "{} changed. Try again when editing has stopped.",
                    src.display()
                ));
            }
        }
    }
    // A missing peak cache can be regenerated. A missing take cannot.
    check_audio(Some(stage), &required)
}
