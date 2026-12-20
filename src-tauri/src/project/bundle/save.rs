//! Keep the clickable document and its project.json mirror consistent.
//! This handles overlapping MONOLITH writers and reported I/O failures;
//! two directory entries cannot be updated atomically across a power loss.
use super::Folder;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

type Outcome<T> = Result<T, String>;

#[cfg(not(windows))]
type Lock = File;
#[cfg(windows)]
type Lock = std::os::windows::io::OwnedHandle;

pub(crate) struct Writer<'a> {
    pub(crate) folder: Folder<'a>,
    _guard: Lock,
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "android"))]
fn exclusive_writer(folder: &Folder<'_>) -> io::Result<Lock> {
    use std::os::fd::AsRawFd;
    let dir = File::open(folder.path)?;
    // SAFETY: dir keeps this descriptor open until the save guard is dropped.
    if unsafe { libc::flock(dir.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(dir)
}

#[cfg(windows)]
fn exclusive_writer(folder: &Folder<'_>) -> io::Result<Lock> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::{
        Foundation::{GetLastError, SetLastError, ERROR_ALREADY_EXISTS, ERROR_SUCCESS},
        System::Threading::CreateMutexW,
    };
    // Never hold an open file in a directory that Trash must rename. The
    // kernel object is keyed by the physical folder, not by its changing
    // path. Its lifetime, not thread ownership, supplies a try-lock even
    // for nested writers on one thread. The OS closes it on process exit.
    let key = format!("Global\\MONOLITH-Bundle-{}\0", folder.key);
    let wide: Vec<u16> = key.encode_utf16().collect();
    // SAFETY: the UTF-16 string is NUL-terminated and live for this call.
    // No security descriptor or thread ownership is requested.
    let (raw, status) = unsafe {
        SetLastError(ERROR_SUCCESS);
        let raw = CreateMutexW(std::ptr::null(), 0, wide.as_ptr());
        (raw, GetLastError())
    };
    if raw.is_null() {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    // SAFETY: CreateMutexW returned an owned handle, closed exactly once.
    let guard = unsafe { Lock::from_raw_handle(raw) };
    if status == ERROR_ALREADY_EXISTS {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    Ok(guard)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "android", windows)))]
fn exclusive_writer(_folder: &Folder<'_>) -> io::Result<Lock> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Project locking is not supported.",
    ))
}

pub(crate) fn writer(root: &Path) -> Outcome<Writer<'_>> {
    let folder = Folder::open(root)?;
    let guard = exclusive_writer(&folder).map_err(|error| {
        if matches!(
            error.kind(),
            io::ErrorKind::AlreadyExists | io::ErrorKind::WouldBlock
        ) {
            "This project is being saved in another window or moved. Try again when it finishes."
                .into()
        } else {
            format!("Cannot lock this project. Check folder access and try again: {error}")
        }
    })?;
    folder.verify()?;
    Ok(Writer {
        folder,
        _guard: guard,
    })
}

fn regular(path: &Path) -> Outcome<bool> {
    match path.symlink_metadata() {
        #[cfg(windows)]
        Ok(meta) if meta.is_file() && meta.permissions().readonly() => Err(format!(
            "Cannot save over a read-only file: {}",
            path.display()
        )),
        Ok(meta) if meta.is_file() => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Ok(_) => Err(format!(
            "Cannot save over a folder or link: {}",
            path.display()
        )),
        Err(error) => Err(format!("Cannot access {}: {error}", path.display())),
    }
}

fn temporary(dir: &Path) -> PathBuf {
    static SEQ: AtomicU32 = AtomicU32::new(0);
    dir.join(format!(
        "save-{:x}-{:x}-{:x}.tmp",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ))
}

struct Staged {
    path: PathBuf,
    owned: bool,
}

impl Staged {
    fn write(dir: &Path, mut contents: impl Read) -> Outcome<Self> {
        let path = temporary(dir);
        let mut output =
            File::create_new(&path).map_err(|e| format!("Cannot stage project file: {e}"))?;
        let staged = Self { path, owned: true };
        let written = io::copy(&mut contents, &mut output).and_then(|_| output.sync_all());
        drop(output);
        written.map_err(|e| format!("Cannot write project file: {e}"))?;
        Ok(staged)
    }

    // Pin the current version only for the duration of this transaction.
    // Our new documents AND the published .bak are always independent files.
    fn undo(dir: &Path, destination: &Path) -> Outcome<Option<Self>> {
        if !regular(destination)? {
            return Ok(None);
        }
        let path = temporary(dir);
        if fs::hard_link(destination, &path).is_ok() {
            return Ok(Some(Self { path, owned: true }));
        }
        let previous = File::open(destination)
            .map_err(|e| format!("Cannot preserve the previous project file: {e}"))?;
        Self::write(dir, previous).map(Some)
    }

    fn publish(&mut self, path: &Path) -> io::Result<()> {
        fs::rename(&self.path, path)?;
        self.owned = false;
        Ok(())
    }
}
impl Drop for Staged {
    fn drop(&mut self) {
        if self.owned {
            let _ = fs::remove_file(&self.path);
        }
    }
}

// Keep rollback files until every subsequent step has succeeded. If even
// rollback fails, retain the previous bytes and tell the user where they are.
fn replace_then(
    folder: &Folder<'_>,
    dest: &Path,
    mut staged: Staged,
    finish: impl FnOnce() -> Outcome<()>,
) -> Outcome<()> {
    let previous = Staged::undo(folder.path, dest)?;
    folder.verify()?;
    staged
        .publish(dest)
        .map_err(|e| format!("Cannot update {}: {e}", dest.display()))?;
    if let Err(mut message) = finish() {
        // Never roll back onto a different occupant if a non-cooperating
        // external application moved the directory during the transaction.
        folder.verify()?;
        if let Some(mut old) = previous {
            if let Err(error) = old.publish(dest) {
                old.owned = false;
                message.push_str(&format!(
                    " Could not restore {} ({error}). Its previous version is at {}.",
                    dest.display(),
                    old.path.display()
                ));
            }
        } else if let Err(error) = fs::remove_file(dest) {
            message.push_str(&format!(
                " Could not roll back the new file {}: {error}.",
                dest.display()
            ));
        }
        return Err(message);
    }
    Ok(())
}

pub(super) fn publish(
    folder: &Folder<'_>,
    previous: &Path,
    entry: &Path,
    body: &str,
) -> Outcome<()> {
    let mut next = Staged::write(folder.path, body.as_bytes())?;
    save_pair(folder, previous, entry, body, || next.publish(entry))
}

pub(super) fn save_pair(
    folder: &Folder<'_>,
    previous: &Path,
    entry: &Path,
    body: &str,
    finish: impl FnOnce() -> io::Result<()>,
) -> Outcome<()> {
    let dir = folder.path;
    let move_name = previous != entry && regular(previous)?;
    regular(entry)?;
    let manifest = dir.join("project.json");
    let backup = dir.join("project.json.bak");
    let mirror = Staged::write(dir, body.as_bytes())?;
    let commit = || {
        replace_then(folder, &manifest, mirror, || {
            folder.verify()?;
            // Keep just one clickable entry, including case-only changes on Windows.
            if move_name {
                fs::rename(previous, entry).map_err(|e| {
                    format!("Cannot rename project file to {}: {e}", entry.display())
                })?;
            }
            if let Err(error) = finish() {
                let mut message = format!("Cannot save {}: {error}", entry.display());
                if move_name {
                    if let Err(e) = fs::rename(entry, previous) {
                        message.push_str(&format!(" Could not restore the prior filename: {e}."));
                    }
                }
                return Err(message);
            }
            Ok(())
        })
    };
    if regular(&manifest)? {
        let prior =
            File::open(&manifest).map_err(|e| format!("Cannot preserve project.json: {e}"))?;
        let copy = Staged::write(dir, prior)?;
        replace_then(folder, &backup, copy, commit)
    } else {
        commit()
    }
}
