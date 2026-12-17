//! Session receipts are kept in memory, never in the project or its media.
//! The path alone cannot distinguish an open project from another bundle
//! subsequently moved into its place, even with identical project documents.
use super::manifest_revision;
use std::io;
use std::path::Path;

type Outcome<T> = Result<T, String>;

const DISPLACED: &str = "The original project folder moved or was replaced. Restore it and retry, or check Projects > Recovery for a copy.";

#[cfg(unix)]
fn physical_id(path: &Path, directory: bool) -> io::Result<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = path.metadata()?;
    if meta.is_dir() != directory || meta.ino() == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid project directory",
        ));
    }
    // Creation time, when available, also distinguishes a reused inode.
    // Neither mtime nor ctime is stable across writes to the same project.
    let created = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos());
    Ok(format!("unix:{}:{}:{created:?}", meta.dev(), meta.ino()))
}

#[cfg(windows)]
fn physical_id(path: &Path, directory: bool) -> io::Result<String> {
    use std::mem::{size_of, MaybeUninit};
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandleEx, FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_INFO,
        FILE_READ_ATTRIBUTES,
    };
    // The legacy 64-bit file index is not guaranteed unique on ReFS.
    let dir = std::fs::File::options()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    let metadata = dir.metadata()?;
    if metadata.is_dir() != directory {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid project directory",
        ));
    }
    let mut info = MaybeUninit::<FILE_ID_INFO>::uninit();
    // SAFETY: The live file or directory handle supplies a synchronous call; this
    // buffer has the exact size and alignment of the requested structure.
    if unsafe {
        GetFileInformationByHandleEx(
            dir.as_raw_handle(),
            FileIdInfo,
            info.as_mut_ptr().cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: The successful call above initialized the entire FILE_ID_INFO.
    let info = unsafe { info.assume_init() };
    if info.FileId.Identifier == [0; 16] {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Missing project directory ID",
        ));
    }
    if !directory {
        // NTFS name tunneling can give a staged restart file the previous
        // draft's creation time during rename. Bind its receipt to the
        // original volume and file ID, which survive the same-volume move.
        return Ok(format!(
            "win:{}:{:x?}",
            info.VolumeSerialNumber, info.FileId.Identifier
        ));
    }
    Ok(format!(
        "win:{}:{:x?}:{}",
        info.VolumeSerialNumber,
        info.FileId.Identifier,
        metadata.creation_time()
    ))
}

#[cfg(not(any(unix, windows)))]
fn physical_id(_path: &Path, _: bool) -> io::Result<String> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "Project folder identity is unavailable",
    ))
}

// Restart backups have no enclosing project folder. A newly published
// file can have the exact same bytes without belonging to an old window.
pub(crate) fn file_identity(path: &Path) -> io::Result<String> {
    physical_id(path, false).map(|id| manifest_revision(&id))
}

pub(crate) struct Folder<'a> {
    pub(crate) path: &'a Path,
    pub(super) key: String,
}

impl<'a> Folder<'a> {
    pub(crate) fn open(path: &'a Path) -> Outcome<Self> {
        let identity = physical_id(path, true).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound || !path.is_dir() {
                DISPLACED.into()
            } else {
                format!("Cannot verify the original project folder. Check folder access or reopen the original project: {error}")
            }
        })?;
        Ok(Self {
            path,
            key: manifest_revision(&identity),
        })
    }

    pub(crate) fn verify(&self) -> Outcome<()> {
        if Self::open(self.path)?.key != self.key {
            return Err(DISPLACED.into());
        }
        Ok(())
    }

    pub(crate) fn receipt(&self, raw: &str) -> String {
        format!("{}:{}", self.key, manifest_revision(raw))
    }

    pub(super) fn expected_hash<'b>(&self, expected: Option<&'b str>) -> Outcome<&'b str> {
        let Some((key, revision)) = expected.and_then(|s| s.split_once(':')) else {
            return Err("Cannot verify the original project folder. Reopen the original project or use Projects > Recovery.".into());
        };
        if key != self.key
            || revision.len() != 64
            || !revision.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(DISPLACED.into());
        }
        Ok(revision)
    }

    // A newer document in the same directory still permits saving an
    // independent version, but never use a different folder's same-named WAVs.
    pub(crate) fn source(path: Option<&'a Path>, expected: Option<&str>) -> Outcome<Option<Self>> {
        match path {
            Some(path) => {
                let folder = Self::open(path)?;
                folder.expected_hash(expected)?;
                Ok(Some(folder))
            }
            None if expected.is_some() => Err(DISPLACED.into()),
            None => Ok(None),
        }
    }
}
