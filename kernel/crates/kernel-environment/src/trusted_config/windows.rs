use std::{
    ffi::c_void,
    fs::{File, OpenOptions},
    io,
    mem::{offset_of, size_of},
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Component, Path, PathBuf, Prefix},
    ptr::{NonNull, null_mut},
};

use windows_sys::Win32::{
    Foundation::{
        ERROR_INSUFFICIENT_BUFFER, GENERIC_EXECUTE, GENERIC_READ, GENERIC_WRITE,
        INVALID_HANDLE_VALUE, LocalFree,
    },
    Security::{
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            GetSecurityInfo, SDDL_REVISION_1, SE_FILE_OBJECT,
        },
        DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetTokenInformation, INHERIT_ONLY_ACE,
        IsValidAcl, IsValidSid, IsWellKnownSid, OWNER_SECURITY_INFORMATION, PSID,
        SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser, WinBuiltinAdministratorsSid,
        WinLocalSystemSid,
    },
    Storage::FileSystem::{
        CREATE_NEW, CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_SHARE_READ,
        FILE_TYPE_DISK, GetDriveTypeW, GetFileType, MOVEFILE_REPLACE_EXISTING,
        MOVEFILE_WRITE_THROUGH, MoveFileExW, READ_CONTROL,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

const ALLOW_ACE: u8 = 0; // ACCESS_ALLOWED_ACE_TYPE
const DENY_ACE: u8 = 1; // ACCESS_DENIED_ACE_TYPE
const FIXED_DRIVE: u32 = 3; // DRIVE_FIXED
const READ_ONLY_RIGHTS: u32 =
    FILE_GENERIC_READ | FILE_GENERIC_EXECUTE | GENERIC_READ | GENERIC_EXECUTE;

fn denied(reason: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, reason)
}

struct SecurityDescriptor(NonNull<c_void>);

impl Drop for SecurityDescriptor {
    fn drop(&mut self) {
        // SAFETY: The original non-null allocation came from GetSecurityInfo.
        unsafe { LocalFree(self.0.as_ptr()) };
    }
}

fn fixed_volume_path(path: &Path) -> io::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    let drive = match absolute.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
            _ => {
                return Err(denied(
                    "model configuration must be on a local fixed volume",
                ));
            }
        },
        _ => {
            return Err(denied(
                "model configuration must be on a local fixed volume",
            ));
        }
    };
    let root = [u16::from(drive), b':' as u16, b'\\' as u16, 0];
    // SAFETY: root is a valid NUL-terminated drive-root name.
    if unsafe { GetDriveTypeW(root.as_ptr()) } != FIXED_DRIVE {
        return Err(denied(
            "model configuration must be on a local fixed volume",
        ));
    }
    Ok(absolute)
}

pub(super) fn open_regular(path: &Path) -> io::Result<File> {
    let absolute = fixed_volume_path(path)?;
    let file = OpenOptions::new()
        .read(true)
        .access_mode(GENERIC_READ | READ_CONTROL)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&absolute)?;
    let stat = file.metadata()?;
    // SAFETY: the file handle remains valid throughout this call.
    let kind = unsafe { GetFileType(file.as_raw_handle()) };
    if kind != FILE_TYPE_DISK
        || !stat.is_file()
        || stat.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(denied(
            "expected an ordinary non-reparse model configuration file",
        ));
    }
    Ok(file)
}

pub(super) fn open(path: &Path) -> io::Result<File> {
    let file = open_regular(path)?;
    check_descriptor(&file, false)?;
    Ok(file)
}

pub(super) fn open_private(path: &Path) -> io::Result<File> {
    let file = open_regular(path)?;
    check_descriptor(&file, true)?;
    Ok(file)
}

fn wide_path(path: &Path) -> io::Result<Vec<u16>> {
    let path = fixed_volume_path(path)?;
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    wide.push(0);
    Ok(wide)
}

pub(super) fn create_private(path: &Path) -> io::Result<File> {
    let wide = wide_path(path)?;
    let token = token_user_buffer()?;
    // SAFETY: TokenUser initialized the aligned buffer, kept alive across both conversions.
    let user = unsafe { (*token.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    if user.is_null() || unsafe { IsValidSid(user) } == 0 {
        return Err(denied("invalid Windows process user SID"));
    }
    let mut sid = null_mut();
    // SAFETY: the checked SID and the output pointer remain valid.
    if unsafe { ConvertSidToStringSidW(user, &mut sid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let sid_allocation = SecurityDescriptor(
        NonNull::new(sid.cast()).ok_or_else(|| denied("missing Windows process user SID"))?,
    );
    // SAFETY: conversion produced an allocated, NUL-terminated SID string.
    let mut len = 0;
    while unsafe { *sid.add(len) } != 0 {
        len += 1;
    }
    let sid = String::from_utf16(unsafe { std::slice::from_raw_parts(sid, len) })
        .map_err(|_| denied("invalid Windows process user SID string"))?;
    if !sid.starts_with("S-1-") || !sid[2..].bytes().all(|b| b == b'-' || b.is_ascii_digit()) {
        return Err(denied("unexpected Windows process user SID string"));
    }
    drop(sid_allocation);
    let sddl: Vec<u16> = format!("O:{sid}D:P(A;;FA;;;{sid})(A;;FA;;;SY)(A;;FA;;;BA)")
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut descriptor = null_mut();
    // SAFETY: SDDL string is NUL terminated and its output pointer is writable.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let descriptor = SecurityDescriptor(
        NonNull::new(descriptor).ok_or_else(|| denied("missing private settings ACL"))?,
    );
    let attrs = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0.as_ptr(),
        bInheritHandle: 0,
    };
    // SAFETY: path and security attributes outlive this synchronous CREATE_NEW call.
    // There is no interval during which the file inherits a permissive DACL.
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_WRITE | READ_CONTROL,
            0,
            &attrs,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: a successful CreateFileW transfers the real OS handle to File.
    let file = unsafe { File::from_raw_handle(raw) };
    // Some fixed volumes do not enforce NTFS-style ACLs. Verify the DACL on
    // the new handle before returning a writer for credentials or other data.
    if let Err(error) = check_descriptor(&file, true) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(error);
    }
    Ok(file)
}

pub(super) fn replace_private(source: &Path, destination: &Path) -> io::Result<()> {
    let source = wide_path(source)?;
    let destination = wide_path(destination)?;
    // SAFETY: both paths are valid NUL-terminated strings. No cross-volume copy
    // flag is supplied; the public wrapper confines this to a sibling rename.
    if unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn token_user_buffer() -> io::Result<Vec<usize>> {
    let mut raw = null_mut();
    // SAFETY: the output pointer is valid and GetCurrentProcess supplies a live pseudo-handle.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let raw = NonNull::new(raw).ok_or_else(|| denied("missing Windows process token"))?;
    // SAFETY: OpenProcessToken transferred ownership of this real token handle.
    let token = unsafe { OwnedHandle::from_raw_handle(raw.as_ptr()) };
    let mut size = 0;
    // SAFETY: a null buffer and zero size query the required aligned allocation.
    let probe =
        unsafe { GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut size) };
    if probe != 0
        || io::Error::last_os_error().raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32)
        || (size as usize) < size_of::<TOKEN_USER>()
        || size > 64 * 1024
    {
        return Err(denied("cannot obtain Windows process user"));
    }
    let mut buf = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    // SAFETY: aligned storage is writable for at least size bytes; the token is live.
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            buf.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    if (size as usize) < size_of::<TOKEN_USER>() {
        return Err(denied("invalid Windows process user"));
    }
    Ok(buf)
}

fn check_descriptor(file: &File, private: bool) -> io::Result<()> {
    let token = token_user_buffer()?;
    // SAFETY: a successful TokenUser call initialized this aligned structure.
    let user = unsafe { (*token.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    let mut descriptor = null_mut();
    let mut owner: PSID = null_mut();
    let mut dacl: *mut ACL = null_mut();
    // SAFETY: all used outputs are writable; unused outputs are intentionally omitted.
    let status = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor,
        )
    };
    if status != 0 {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let _descriptor = SecurityDescriptor(
        NonNull::new(descriptor).ok_or_else(|| denied("missing file security descriptor"))?,
    );
    // SAFETY: user and owner are checked non-null before the Win32 SID operations;
    // both backing allocations live to the end of this function.
    if user.is_null() || owner.is_null() || unsafe { EqualSid(user, owner) } == 0 {
        return Err(denied(
            "model configuration is not owned by the Kernel user",
        ));
    }
    // A null DACL would grant full access. An unfamiliar ACL is rejected as well.
    // SAFETY: GetSecurityInfo returned the ACL within the live descriptor.
    if dacl.is_null() || unsafe { IsValidAcl(dacl) } == 0 {
        return Err(denied("model configuration has no valid discretionary ACL"));
    }
    // SAFETY: the validated ACL is initialized and remains live.
    let count = unsafe { (*dacl).AceCount };
    for index in 0..u32::from(count) {
        let mut ace: *mut c_void = null_mut();
        // SAFETY: index is bounded by the validated ACL's ACE count.
        if unsafe { GetAce(dacl, index, &mut ace) } == 0 || ace.is_null() {
            return Err(denied("cannot inspect model configuration access rules"));
        }
        // SAFETY: a successful GetAce returns an initialized header in the live ACL.
        let header = unsafe { &*ace.cast::<ACE_HEADER>() };
        if u32::from(header.AceFlags) & INHERIT_ONLY_ACE != 0 || header.AceType == DENY_ACE {
            continue;
        }
        let sid_offset = offset_of!(ACCESS_ALLOWED_ACE, SidStart);
        if header.AceType != ALLOW_ACE || usize::from(header.AceSize) < sid_offset + 8 {
            return Err(denied("unsupported model configuration access rule"));
        }
        // SAFETY: the size check ensures the fixed ACE fields and SID header are readable.
        let (mask, sid) = unsafe {
            (
                (*ace.cast::<ACCESS_ALLOWED_ACE>()).Mask,
                ace.cast::<u8>().add(sid_offset),
            )
        };
        // SAFETY: prior check covers the eight-byte SID header including SubAuthorityCount.
        let sid_len = 8 + 4 * usize::from(unsafe { *sid.add(1) });
        if sid_offset + sid_len > usize::from(header.AceSize) {
            return Err(denied("truncated model configuration principal"));
        }
        let sid: PSID = sid.cast();
        // SAFETY: the SID and its declared subauthorities fit the ACE; all operands are live.
        let trusted = unsafe {
            if IsValidSid(sid) == 0 {
                return Err(denied("invalid model configuration principal"));
            }
            EqualSid(user, sid) != 0
                || IsWellKnownSid(sid, WinLocalSystemSid) != 0
                || IsWellKnownSid(sid, WinBuiltinAdministratorsSid) != 0
        };
        if private && !trusted && mask != 0 {
            return Err(denied("private settings grant non-owner file access"));
        }
        if !allow_mask(trusted, mask) {
            return Err(denied(
                "model configuration grants non-owner file modification",
            ));
        }
    }
    Ok(())
}

fn allow_mask(trusted: bool, mask: u32) -> bool {
    trusted || mask & !READ_ONLY_RIGHTS == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::{
        Foundation::{GENERIC_ALL, GENERIC_WRITE},
        Storage::FileSystem::{DELETE, FILE_WRITE_DATA, WRITE_DAC, WRITE_OWNER},
    };

    #[test]
    fn private_file_creation_and_replacement_keep_credentials_confidential() {
        use std::io::{Read, Write};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let staging = dir.path().join("settings.tmp");
        let mut file = create_private(&path).unwrap();
        file.write_all(b"old private contents").unwrap();
        file.sync_all().unwrap();
        drop(file);
        assert_eq!(
            create_private(&path).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        let mut file = create_private(&staging).unwrap();
        file.write_all(b"new private contents").unwrap();
        file.sync_all().unwrap();
        drop(file);
        super::super::replace_private_host_file(&staging, &path).unwrap();
        assert!(!staging.exists());
        let mut content = String::new();
        open_private(&path)
            .unwrap()
            .read_to_string(&mut content)
            .unwrap();
        assert_eq!(content, "new private contents");
    }

    #[test]
    fn untrusted_access_allows_read_but_not_content_or_acl_changes() {
        assert!(allow_mask(false, FILE_GENERIC_READ));
        assert!(allow_mask(false, FILE_GENERIC_EXECUTE));
        for unsafe_right in [
            FILE_WRITE_DATA,
            GENERIC_WRITE,
            GENERIC_ALL,
            DELETE,
            WRITE_DAC,
            WRITE_OWNER,
        ] {
            assert!(!allow_mask(false, FILE_GENERIC_READ | unsafe_right));
            assert!(allow_mask(true, unsafe_right));
        }
    }
}
