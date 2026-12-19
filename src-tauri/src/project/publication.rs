//! Commit a new bundle as one directory move, never replacing another writer.
//! std::fs::rename can replace an empty directory on Unix and cannot provide
//! the required "no replace" contract across the platforms we support.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

pub(crate) struct BundleStage {
    private: PathBuf,
    inner: PathBuf,
    published: bool,
}

impl BundleStage {
    pub(crate) fn new(parent: &Path) -> Result<Self, String> {
        static SEQUENCE: AtomicU32 = AtomicU32::new(0);
        fs::create_dir_all(parent)
            .map_err(|e| format!("Cannot access {}: {e}", parent.display()))?;
        let token = format!(
            ".monolith-stage-{:016x}{:08x}{:08x}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default(),
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        );
        let private = parent.join(token);
        // Only a successfully created, private directory belongs to this operation.
        fs::create_dir(&private).map_err(|e| format!("Cannot stage bundle: {e}"))?;
        // The library scans only direct children of Projects/Templates. Even a
        // crash after writing project.json cannot expose this unpublished song.
        let inner = private.join("bundle");
        if let Err(error) = fs::create_dir(&inner) {
            let _ = fs::remove_dir(&private);
            return Err(format!("Cannot stage bundle: {error}"));
        }
        Ok(Self {
            private,
            inner,
            published: false,
        })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.inner
    }

    pub(crate) fn publish(&mut self, target: &Path) -> io::Result<()> {
        move_exclusive(&self.inner, target)?;
        self.published = true;
        Ok(())
    }
}

impl Drop for BundleStage {
    fn drop(&mut self) {
        if !self.published {
            let _ = fs::remove_dir_all(&self.inner);
        }
        // Do not remove any sibling or previously abandoned stage.
        let _ = fs::remove_dir(&self.private);
    }
}

#[cfg(windows)]
pub(crate) fn move_exclusive(source: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
    let encode = |path: &Path| -> io::Result<Vec<u16>> {
        // Rust returns a verbatim Windows/UNC parent. Preserve that prefix
        // for long studio paths, without resolving a competing destination.
        let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "Invalid bundle path");
        let parent = path.parent().ok_or_else(invalid)?.canonicalize()?;
        let full = parent.join(path.file_name().ok_or_else(invalid)?);
        let mut wide: Vec<_> = full.as_os_str().encode_wide().collect();
        if wide.contains(&0) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid path"));
        }
        wide.push(0);
        Ok(wide)
    };
    let source = encode(source)?;
    let target = encode(target)?;
    // SAFETY: both UTF-16 buffers are NUL-terminated and live for this call.
    // Flags 0 prohibit replacement and any cross-volume copy fallback.
    if unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "macos", target_os = "android"))]
pub(crate) fn move_exclusive(source: &Path, target: &Path) -> io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let source = CString::new(source.as_os_str().as_bytes())?;
    let target = CString::new(target.as_os_str().as_bytes())?;
    // SAFETY: both paths are valid NUL-terminated buffers for the duration of
    // this call. No clobbering fallback on filesystems lacking exclusive rename.
    let result = unsafe {
        #[cfg(target_os = "linux")]
        {
            libc::renameat2(
                libc::AT_FDCWD,
                source.as_ptr(),
                libc::AT_FDCWD,
                target.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        }
        #[cfg(target_os = "android")]
        {
            libc::syscall(
                libc::SYS_renameat2, libc::AT_FDCWD, source.as_ptr(),
                libc::AT_FDCWD, target.as_ptr(), 1_u32, // RENAME_NOREPLACE
            ) as libc::c_int
        }
        #[cfg(target_os = "macos")]
        {
            libc::renameatx_np(
                libc::AT_FDCWD,
                source.as_ptr(),
                libc::AT_FDCWD,
                target.as_ptr(),
                libc::RENAME_EXCL,
            )
        }
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos", target_os = "android")))]
pub(crate) fn move_exclusive(_: &Path, _: &Path) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Exclusive bundle publication is unavailable.",
    ))
}
