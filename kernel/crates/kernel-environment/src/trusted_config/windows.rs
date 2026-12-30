pub mod lpac;
pub mod harness_store;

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
        BY_HANDLE_FILE_INFORMATION, CREATE_NEW, CreateDirectoryW, CreateFileW, FILE_APPEND_DATA,
        FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_SHARE_READ,
        FILE_TYPE_DISK, FILE_WRITE_DATA, GetDriveTypeW, GetFileInformationByHandle, GetFileType,
        GetFinalPathNameByHandleW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        READ_CONTROL, VOLUME_NAME_GUID, VOLUME_NAME_DOS,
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

/// Existing, application-private root. Retains the volume and every opened
/// ancestor with sharing that denies replacement. This is not yet an
/// authorization token for mutable paths *below* the root.
pub struct WindowsStateRoot {
    path: PathBuf,
    _chain: Vec<File>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ProvisionMode {
    Existing,
    IfMissing,
    Fresh,
}

impl WindowsStateRoot {
    /// Open an existing root. No directory, configuration or database is
    /// created before endpoint admission. Strictly reject unfamiliar layouts.
    pub fn acquire(path: &Path) -> io::Result<Self> {
        Self::open(path, ProvisionMode::Existing)
    }

    /// Provision only the final missing directory with a private protected
    /// ACL, after all existing parents have been verified and retained.
    /// Existing directories are never rewritten to force admission.
    pub fn acquire_or_create(path: &Path) -> io::Result<Self> {
        Self::open(path, ProvisionMode::IfMissing)
    }

    /// Create a fresh final directory, refusing any pre-existing directory.
    /// This is intended for isolated diagnostics that must not open or write
    /// an existing user's database, even if it has a valid private ACL.
    pub fn create_new(path: &Path) -> io::Result<Self> {
        Self::open(path, ProvisionMode::Fresh)
    }

    fn open(path: &Path, provision: ProvisionMode) -> io::Result<Self> {
        Self::open_with_policy(path, provision, AclPolicy::StateDirectory)
    }

    fn open_with_policy(
        path: &Path,
        provision: ProvisionMode,
        leaf_policy: AclPolicy,
    ) -> io::Result<Self> {
        let (drive, names) = state_components(path)?;
        let volume = PathBuf::from(format!("{}:\\", char::from(drive)));
        let root = open_directory(&volume, AclPolicy::Ancestor)?;

        // Resolve a drive letter to its stable volume GUID using the held
        // object, not a second path lookup. A substituted/mapped directory
        // must not be treated as a drive root with unchecked ancestors.
        let mut canonical = final_volume_path(&root)?;
        let canonical_text = canonical.as_os_str().to_string_lossy();
        if !canonical_text.starts_with(r"\\?\Volume{")
            || !canonical_text.ends_with("}\\")
            || canonical_text.matches('\\').count() != 4
        {
            return Err(denied("state root must originate at a real volume root"));
        }
        let mut chain = vec![root];
        for (i, name) in names.iter().enumerate() {
            canonical.push(name);
            let leaf = i + 1 == names.len();
            let policy = if leaf {
                leaf_policy
            } else {
                AclPolicy::Ancestor
            };
            let dir = match open_directory(&canonical, policy) {
                Ok(_) if leaf && provision == ProvisionMode::Fresh => {
                    return Err(io::Error::new(
                        io::ErrorKind::AlreadyExists,
                        "diagnostic state root already exists",
                    ));
                }
                Err(error)
                    if leaf
                        && provision != ProvisionMode::Existing
                        && error.kind() == io::ErrorKind::NotFound =>
                {
                    // A competing creator is not trusted by its success: always
                    // reopen and inspect the actual resulting object.
                    match create_private_directory(&canonical) {
                        Ok(()) => {}
                        Err(e)
                            if provision == ProvisionMode::IfMissing
                                && e.kind() == io::ErrorKind::AlreadyExists => {}
                        Err(e) => return Err(e),
                    }
                    open_directory(&canonical, policy)?
                }
                result => result?,
            };
            // Reject short-name/normalization aliases and retain only an
            // ordinary directory at the exact component we intended.
            if final_volume_path(&dir)? != canonical {
                return Err(denied(
                    "state-root component is not its canonical directory",
                ));
            }
            chain.push(dir);
        }
        Ok(Self {
            path: canonical,
            _chain: chain,
        })
    }

    /// Stable volume path; valid only while the root object is retained.
    /// Callers still need a checked child-path API before opening state files.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Hold a private exclusive lease beneath the retained root. No data is
    /// written to the lock file and it is never unlinked on release.
    pub fn acquire_instance_lease(&self) -> io::Result<WindowsStateLease<'_>> {
        let path = self.path.join(".kernel.lock");
        let file = match create_state_lock(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(&path)?,
            Err(e) => return Err(e),
        };
        check_state_file(&file, &path)?;
        Ok(WindowsStateLease {
            root: self,
            _file: file,
        })
    }
    /// Transfer the verified root and duplicated exclusive lock into one
    /// owned native generation. Borrowed per-operation handles cannot
    /// outlive the owned lease; no second process can acquire the root.
    pub fn into_instance_lease(self)->io::Result<WindowsOwnedStateLease>{
        let held=self.acquire_instance_lease()?;
        let file=held._file.try_clone()?;
        drop(held);
        Ok(WindowsOwnedStateLease{root:self,file})
    }

}

/// A state writer owns both the retained root and the OS-exclusive lock.
/// No alternative path or caller-supplied suffix is used for SQLite.
pub struct WindowsOwnedStateLease{root:WindowsStateRoot,file:File}
impl WindowsOwnedStateLease{
    pub fn borrow(&self)->io::Result<WindowsStateLease<'_>>{
        Ok(WindowsStateLease{root:&self.root,_file:self.file.try_clone()?})
    }
    pub fn path(&self)->&Path{self.root.path()}
}

pub struct WindowsStateLease<'a> {
    root: &'a WindowsStateRoot,
    _file: File,
}

impl WindowsStateLease<'_> {
    /// Provision exactly one fresh direct-model inventory and route file
    /// within the held state root. Caller validates protocol/endpoint/profile
    /// first. Publish routes last: any interrupted partial inventory cannot
    /// activate a model, and no existing secret or route is overwritten.
    pub fn create_direct_model_config(&self,profiles:&[u8],routes:&[u8])->io::Result<()> {
        if profiles.is_empty()||profiles.len()>1024*1024||routes.is_empty()||routes.len()>128*1024{return Err(denied("invalid direct model configuration size"));}
        for name in ["models.json","model-services.toml"] {
            match open_regular_at(&self.root.path.join(name)){
                Err(e) if e.kind()==io::ErrorKind::NotFound=>{},_=>return Err(denied("existing or partial direct model configuration; no overwrite")),
            }
        }
        use std::io::Write;
        for (name,bytes) in [("models.json",profiles),("model-services.toml",routes)]{
            let path=self.root.path.join(name);
            let mut file=create_state_lock(&path)?;
            check_state_file(&file,&path)?;
            file.write_all(bytes)?;file.sync_all()?;
        }
        Ok(())
    }

    /// The configured model route file is a fixed child of the retained root.
    /// Hold its verified private handle while reading, and never resolve a
    /// path or executable from an untrusted route request.
    pub fn open_model_services_config(&self) -> io::Result<File> {
        self.open_fixed_private("model-services.toml")
    }

    /// Read only the fixed model profile inventory while the state owner is
    /// live. This is not an arbitrary file reader or an account store mount.
    pub fn open_model_profiles_config(&self) -> io::Result<File> {
        self.open_fixed_private("models.json")
    }

    fn open_fixed_private(&self, name: &'static str) -> io::Result<File> {
        let path = self.root.path.join(name);
        let file = open_regular_at(&path)?;
        check_state_file(&file, &path)?;
        Ok(file)
    }

    /// Inspect all fixed existing database/sidecar files before SQLite opens
    /// them. Inspection denies concurrent writer/delete sharing; after the
    /// read handles close, the held root, private inherited ACL, and instance
    /// lease still exclude other untrusted principals and other daemons.
    ///
    /// Current-user and OS administrators are trusted by this policy; this
    /// does not attempt to confine arbitrary same-user code.
    pub fn checked_sqlite_path(&self) -> io::Result<PathBuf> {
        for name in [
            "kernel.db",
            "kernel.db-wal",
            "kernel.db-shm",
            "kernel.db-journal",
        ] {
            let path = self.root.path.join(name);
            match open_regular_at(&path) {
                Ok(file) => check_state_file(&file, &path)?,
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        Ok(self.root.path.join("kernel.db"))
    }
}

fn check_state_file(file: &File, expected: &Path) -> io::Result<()> {
    check_regular_identity(file, expected, AclPolicy::StateFile)
}

/// An existing installation root checked by opened handles. Read/execute
/// rights to untrusted principals are acceptable; mutation rights are not.
/// This proves only filesystem ownership and identity, not publisher signing.
pub struct WindowsInstallRoot {
    retained: WindowsStateRoot,
}

impl WindowsInstallRoot {
    pub fn acquire(path: &Path) -> io::Result<Self> {
        Ok(Self {
            retained: WindowsStateRoot::open_with_policy(
                path,
                ProvisionMode::Existing,
                AclPolicy::InstallDirectory,
            )?,
        })
    }

    pub fn path(&self) -> &Path {
        self.retained.path()
    }

    /// Check every directory below the retained install root, then open and
    /// retain a regular local file with exactly one hard link. Hold the returned
    /// object through hashing and native launch; never reopen via a second path.
    pub fn acquire_file(&self, relative: &Path) -> io::Result<WindowsInstallFile<'_>> {
        let names = normal_components(relative.components())?;
        if names.is_empty() {
            return Err(denied("missing installed artifact"));
        }
        let mut canonical = self.path().to_path_buf();
        let mut chain = Vec::new();
        for name in &names[..names.len() - 1] {
            canonical.push(name);
            let dir = open_directory(&canonical, AclPolicy::InstallDirectory)?;
            if final_volume_path(&dir)? != canonical {
                return Err(denied("installed directory is not its canonical path"));
            }
            chain.push(dir);
        }
        canonical.push(names.last().unwrap());
        let file = open_regular_at(&canonical)?;
        check_regular_identity(&file, &canonical, AclPolicy::InstallFile)?;
        Ok(WindowsInstallFile {
            _root: self,
            _chain: chain,
            path: canonical,
            file,
        })
    }
}

/// A file identity capability. Opened file and directory handles exclude
/// concurrent writes/replacement; the borrowed root cannot outlive this file.
pub struct WindowsInstallFile<'a> {
    _root: &'a WindowsInstallRoot,
    _chain: Vec<File>,
    path: PathBuf,
    file: File,
}

impl WindowsInstallFile<'_> {
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn file(&self) -> &File {
        &self.file
    }

    /// Some Windows runtime loaders reject volume-GUID application names.
    /// Derive an ordinary short local drive spelling *from this retained
    /// handle*, not from a caller or environment. Both its logon-visible
    /// spelling and the existing system-global drive object must reopen the
    /// exact same canonical file identity. A non-administrator cannot define
    /// a local DOS device whose name already exists globally; the retained
    /// root/ancestor/file sharing rules still exclude filesystem substitution.
    /// Keep this proof alive for the complete launch and worker lifetime.
    pub fn verified_dos_launch_alias(&self) -> io::Result<PathBuf> {
        let mut buffer = vec![0_u16; 32768];
        let count = unsafe { GetFinalPathNameByHandleW(
            self.file.as_raw_handle(), buffer.as_mut_ptr(), buffer.len() as u32, VOLUME_NAME_DOS,
        ) };
        if count == 0 {
            return Err(io::Error::last_os_error());
        }
        let count = count as usize;
        // Expected actual prefix is \?\, with no UNC/network or device alias.
        let prefix = [b'\\' as u16,b'\\' as u16,b'?' as u16,b'\\' as u16];
        if count >= buffer.len() || count <= prefix.len() || !buffer[..count].starts_with(&prefix) {
            return Err(denied("installed runtime lacks a verified ordinary drive alias"));
        }
        use std::os::windows::ffi::OsStringExt;
        let dos = PathBuf::from(std::ffi::OsString::from_wide(&buffer[prefix.len()..count]));
        let _ = state_components(&dos)?;
        // Conventional Node execution needs an ordinary, unambiguous short
        // path. Reject unsupported long names rather than dropping verbatim
        // path validation or choosing an alternate binary.
        if dos.as_os_str().encode_wide().count() >= 260 {
            return Err(denied("verified Node launch path exceeds ordinary Win32 limit"));
        }
        let mut global = vec![92_u16, 92, 63, 92]; // Win32 GLOBALROOT escape
        global.extend("GLOBALROOT".encode_utf16());
        global.push(92);
        global.extend("GLOBAL??".encode_utf16());
        global.push(92);
        global.extend(dos.as_os_str().encode_wide());
        let global = PathBuf::from(std::ffi::OsString::from_wide(&global));
        let expected = native_file_id(&self.file)?;
        for alias in [&dos, &global] {
            let handle = open_regular_at(alias)?;
            check_regular_identity(&handle, &self.path, AclPolicy::InstallFile)?;
            if native_file_id(&handle)? != expected {
                return Err(denied("installed launch alias changed file identity"));
            }
        }
        Ok(dos)
    }
}

fn native_file_id(file: &File) -> io::Result<(u32,u32,u32)> {
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow))
}

fn check_regular_identity(file: &File, expected: &Path, policy: AclPolicy) -> io::Result<()> {
    let stat = file.metadata()?;
    if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK
        || !stat.is_file()
        || stat.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || final_volume_path(file)? != expected
    {
        return Err(denied("state file is not an ordinary canonical local file"));
    }
    // Even a valid-looking private file must not alias an outside file.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if info.nNumberOfLinks != 1 {
        return Err(denied("state file must have exactly one filesystem link"));
    }
    check_descriptor(file, policy)
}

fn private_descriptor(directory: bool) -> io::Result<SecurityDescriptor> {
    let sid = current_user_sid_text()?;
    let flags = if directory { "OICI" } else { "" };
    let sddl: Vec<u16> =
        format!("O:{sid}D:P(A;{flags};FA;;;{sid})(A;{flags};FA;;;SY)(A;{flags};FA;;;BA)")
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
    let mut raw = null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut raw,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(SecurityDescriptor(NonNull::new(raw).ok_or_else(|| {
        denied("missing private state descriptor")
    })?))
}

fn root_child_wide(path: &Path) -> io::Result<Vec<u16>> {
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    if wide.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    wide.push(0);
    Ok(wide)
}

fn create_private_directory(path: &Path) -> io::Result<()> {
    let wide = root_child_wide(path)?;
    let descriptor = private_descriptor(true)?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0.as_ptr(),
        bInheritHandle: 0,
    };
    if unsafe { CreateDirectoryW(wide.as_ptr(), &attributes) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn create_state_lock(path: &Path) -> io::Result<File> {
    let wide = root_child_wide(path)?;
    let descriptor = private_descriptor(false)?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0.as_ptr(),
        bInheritHandle: 0,
    };
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ | GENERIC_WRITE | READ_CONTROL,
            0,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            null_mut(),
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_handle(raw) })
}

fn state_components(path: &Path) -> io::Result<(u8, Vec<std::ffi::OsString>)> {
    let mut components = path.components();
    let drive = match components.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(drive) => drive,
            _ => return Err(denied("expected an ordinary local drive path")),
        },
        _ => return Err(denied("expected an absolute local drive path")),
    };
    if components.next() != Some(Component::RootDir) {
        return Err(denied("expected an absolute local drive path"));
    }
    let drive_root = [u16::from(drive), b':' as u16, b'\\' as u16, 0];
    if unsafe { GetDriveTypeW(drive_root.as_ptr()) } != FIXED_DRIVE {
        return Err(denied("state root must be on a local fixed drive"));
    }
    let names = normal_components(components)?;
    if names.is_empty() {
        return Err(denied("a filesystem volume is not an application state root"));
    }
    Ok((drive, names))
}

fn normal_components(components: std::path::Components<'_>) -> io::Result<Vec<std::ffi::OsString>> {
    let mut names = Vec::new();
    for component in components {
        let Component::Normal(name) = component else {
            return Err(denied("state path may not contain parent components"));
        };
        let units: Vec<u16> = name.encode_wide().collect();
        if units.is_empty()
            || units.iter().any(|c| {
                *c < 32
                    || [
                        b':' as u16,
                        b'<' as u16,
                        b'>' as u16,
                        b'"' as u16,
                        b'|' as u16,
                        b'?' as u16,
                        b'*' as u16,
                    ]
                    .contains(c)
            })
            || [b'.' as u16, b' ' as u16].contains(units.last().unwrap())
        {
            return Err(denied("state path is not a canonical Windows component"));
        }
        names.push(name.to_owned());
    }
    Ok(names)
}

fn open_directory(path: &Path, policy: AclPolicy) -> io::Result<File> {
    let file = OpenOptions::new()
        // Metadata-only opens do not reliably participate in sharing checks.
        // Request real directory read/list access so deny-write/delete sharing
        // is enforced for the lifetime of the retained handle.
        .access_mode(GENERIC_READ | READ_CONTROL)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = file.metadata()?;
    if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK
        || !metadata.is_dir()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(denied("state-root component must be an ordinary directory"));
    }
    check_descriptor(&file, policy)
        .map_err(|e| io::Error::new(e.kind(), format!("state-root directory {:?}: {e}", path)))?;
    Ok(file)
}

fn final_volume_path(file: &File) -> io::Result<PathBuf> {
    let mut buf = vec![0u16; 32768];
    let count = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            VOLUME_NAME_GUID,
        )
    };
    if count == 0 {
        return Err(io::Error::last_os_error());
    }
    if count as usize >= buf.len() {
        return Err(denied("state-root canonical path exceeds the Win32 limit"));
    }
    use std::os::windows::ffi::OsStringExt;
    Ok(PathBuf::from(std::ffi::OsString::from_wide(
        &buf[..count as usize],
    )))
}

pub(super) fn open_regular(path: &Path) -> io::Result<File> {
    open_regular_at(&fixed_volume_path(path)?)
}

fn open_regular_at(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .access_mode(GENERIC_READ | READ_CONTROL)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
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
    check_descriptor(&file, AclPolicy::Config)?;
    Ok(file)
}

pub(super) fn open_private(path: &Path) -> io::Result<File> {
    let file = open_regular(path)?;
    check_descriptor(&file, AclPolicy::Private)?;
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

fn current_user_sid_text() -> io::Result<String> {
    let token = token_user_buffer()?;
    // SAFETY: TokenUser initialized the aligned buffer, kept alive across both conversions.
    let user = unsafe { (*token.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    sid_text(user)
}

fn sid_text(user: PSID) -> io::Result<String> {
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
    Ok(sid)
}

pub(super) fn create_private(path: &Path) -> io::Result<File> {
    let wide = wide_path(path)?;
    let sid = current_user_sid_text()?;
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
    if let Err(error) = check_descriptor(&file, AclPolicy::Private) {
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

#[derive(Clone, Copy)]
enum AclPolicy {
    Config,
    Private,
    StateDirectory,
    StateFile,
    InstallDirectory,
    InstallFile,
    Ancestor,
}

impl AclPolicy {
    fn allows_untrusted(self, mask: u32) -> bool {
        match self {
            Self::Config => allow_mask(false, mask),
            Self::Private | Self::StateDirectory | Self::StateFile => mask == 0,
            Self::InstallDirectory | Self::InstallFile => mask & !READ_ONLY_RIGHTS == 0,
            // Directory creation rights on the system volume do not confer
            // authority over existing children. For a retained ancestor
            // handle, we additionally deny write/delete sharing, so an
            // untrusted principal cannot open the directory for reparse/data
            // modification or rename while we use it.
            Self::Ancestor => mask & !(READ_ONLY_RIGHTS | FILE_WRITE_DATA | FILE_APPEND_DATA) == 0,
        }
    }
}

// The verified Windows system volume is commonly owned by the Windows
// Modules Installer service (TrustedInstaller), a system-administrator
// principal. Match only the literal service SID, never a localized name
// or arbitrary service account. It is accepted only for system ancestors
// and installed package objects, not private user state.
fn is_trusted_installer(sid: PSID) -> bool {
    sid_text(sid)
        .is_ok_and(|s| s == "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464")
}

fn check_descriptor(file: &File, policy: AclPolicy) -> io::Result<()> {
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
    if user.is_null()
        || owner.is_null()
        || unsafe { IsValidSid(user) } == 0
        || unsafe { IsValidSid(owner) } == 0
        || unsafe {
            EqualSid(user, owner) == 0
                && !(matches!(policy, AclPolicy::Ancestor | AclPolicy::StateFile | AclPolicy::InstallDirectory | AclPolicy::InstallFile)
                    && (IsWellKnownSid(owner, WinLocalSystemSid) != 0
                        || IsWellKnownSid(owner, WinBuiltinAdministratorsSid) != 0))
                && !(matches!(policy, AclPolicy::Ancestor | AclPolicy::InstallDirectory | AclPolicy::InstallFile) && is_trusted_installer(owner))
        }
    {
        return Err(denied("host path is not owned by an approved principal"));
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
        // A root directory must also prevent unsafe inherited rights on
        // children created later by SQLite or other host code. A nominally
        // private directory with a permissive inherit-only ACE is not safe.
        let inherit_only = u32::from(header.AceFlags) & INHERIT_ONLY_ACE != 0;
        if (inherit_only && !matches!(policy, AclPolicy::StateDirectory | AclPolicy::InstallDirectory))
            || header.AceType == DENY_ACE
        {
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
                || (matches!(policy, AclPolicy::Ancestor | AclPolicy::InstallDirectory | AclPolicy::InstallFile) && is_trusted_installer(sid))
        };
        if !trusted && !policy.allows_untrusted(mask) {
            return Err(denied("host path grants unauthorized access rights"));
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

    fn make_directory(path: &Path, extra_ace: &str) {
        use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;
        let sid = current_user_sid_text().unwrap();
        let sddl: Vec<u16> =
            format!("O:{sid}D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA){extra_ace}")
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
        let mut raw = null_mut();
        assert_ne!(
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut raw,
                    null_mut(),
                )
            },
            0
        );
        let descriptor = SecurityDescriptor(NonNull::new(raw).unwrap());
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0.as_ptr(),
            bInheritHandle: 0,
        };
        let wide = wide_path(path).unwrap();
        assert_ne!(
            unsafe { CreateDirectoryW(wide.as_ptr(), &attributes) },
            0,
            "create directory: {}",
            io::Error::last_os_error()
        );
    }

    fn canonical_local_path(path: &Path) -> PathBuf {
        let path = path.canonicalize().unwrap();
        let raw = path.to_str().unwrap();
        PathBuf::from(raw.strip_prefix(r"\\?\").unwrap_or(raw))
    }

    fn fixture_parent() -> (tempfile::TempDir, PathBuf) {
        let base = std::env::var_os("LOCALAPPDATA").expect("native user profile");
        let fixture = tempfile::Builder::new()
            .prefix("duya-state-root-")
            .tempdir_in(base)
            .unwrap();
        let path = canonical_local_path(fixture.path());
        (fixture, path)
    }

    #[test]
    fn state_root_retains_each_ancestor_and_allows_ordinary_child_io() {
        let (_fixture, parent) = fixture_parent();
        let private_parent = parent.join("private");
        make_directory(&private_parent, "");
        let state = private_parent.join("state");
        assert!(WindowsStateRoot::acquire(&state).is_err());
        let root =
            WindowsStateRoot::acquire_or_create(&state).expect("provision private state root");
        assert!(
            root.path()
                .as_os_str()
                .to_string_lossy()
                .starts_with(r"\\?\Volume{")
        );
        assert!(std::fs::rename(&private_parent, parent.join("replaced")).is_err());
        assert!(std::fs::rename(&state, private_parent.join("moved")).is_err());
        assert!(
            OpenOptions::new()
                .access_mode(FILE_WRITE_DATA)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                .open(&state)
                .is_err()
        );
        std::fs::write(root.path().join("fixture"), b"state").unwrap();
        assert_eq!(std::fs::read(state.join("fixture")).unwrap(), b"state");
        // Exercise real SQLite file creation and WAL operations while every
        // ancestor remains locked. This is a fresh fixture, not validation of
        // arbitrary pre-existing databases or redirected sidecars.
        let lease = root
            .acquire_instance_lease()
            .expect("private instance lease");
        let second = WindowsStateRoot::acquire(&state).expect("same root can be checked");
        assert!(
            second.acquire_instance_lease().is_err(),
            "duplicate writer admitted"
        );
        let db = lease.checked_sqlite_path().unwrap();
        let conn = rusqlite::Connection::open(&db).unwrap();
        let mode: String = conn
            .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
        conn.execute_batch("CREATE TABLE proof (v INTEGER); INSERT INTO proof VALUES (23)")
            .unwrap();
        assert!(root.path().join("kernel.db-wal").is_file());
        assert!(root.path().join("kernel.db-shm").is_file());
        let read = rusqlite::Connection::open(&db).unwrap();
        let actual: i64 = read
            .query_row("SELECT v FROM proof", [], |row| row.get(0))
            .unwrap();
        assert_eq!(actual, 23);
        drop(read);
        drop(conn);
        // Verify the existing DB rather than assuming a safe fresh fixture.
        assert_eq!(lease.checked_sqlite_path().unwrap(), db);
        drop(lease);
        let restarted = second
            .acquire_instance_lease()
            .expect("released instance lease");
        assert_eq!(restarted.checked_sqlite_path().unwrap(), db);
        drop(restarted);
        drop(second);
        drop(root);
        std::fs::rename(&private_parent, parent.join("released")).unwrap();
    }

    #[test]
    fn state_root_rejects_untrusted_leaf_and_ancestor_rights() {
        let (_fixture, parent) = fixture_parent();
        let public_leaf = parent.join("public-leaf");
        make_directory(&public_leaf, "(A;;FR;;;WD)");
        let err = WindowsStateRoot::acquire(&public_leaf)
            .err()
            .unwrap()
            .to_string();
        assert!(
            err.contains("public-leaf") && err.contains("unauthorized access rights"),
            "{err}"
        );
        let inherited_leaf = parent.join("inherited-leaf");
        make_directory(&inherited_leaf, "(A;OICIIO;FA;;;WD)");
        let err = WindowsStateRoot::acquire(&inherited_leaf)
            .err()
            .unwrap()
            .to_string();
        assert!(
            err.contains("inherited-leaf") && err.contains("unauthorized access rights"),
            "{err}"
        );

        let public_parent = parent.join("public-parent");
        make_directory(&public_parent, "(A;;FA;;;WD)");
        let private_leaf = public_parent.join("private-leaf");
        make_directory(&private_leaf, "");
        let err = WindowsStateRoot::acquire(&private_leaf)
            .err()
            .unwrap()
            .to_string();
        assert!(
            err.contains("public-parent")
                && !err.contains("private-leaf")
                && err.contains("unauthorized access rights"),
            "{err}"
        );
        let missing_leaf = public_parent.join("must-not-create");
        assert!(WindowsStateRoot::acquire_or_create(&missing_leaf).is_err());
        assert!(!missing_leaf.exists());

        for forbidden in [
            FILE_WRITE_DATA,
            GENERIC_WRITE,
            GENERIC_ALL,
            DELETE,
            WRITE_DAC,
            WRITE_OWNER,
        ] {
            assert!(!AclPolicy::Private.allows_untrusted(forbidden));
        }
        assert!(!AclPolicy::Ancestor.allows_untrusted(DELETE | WRITE_DAC | WRITE_OWNER));
    }

    #[test]
    fn state_root_rejects_directory_junction_in_ancestry() {
        let (_fixture, parent) = fixture_parent();
        let target = parent.join("target");
        make_directory(&target, "");
        let state = target.join("state");
        make_directory(&state, "");
        let alias = parent.join("junction");
        let output = std::process::Command::new("cmd.exe")
            .args(["/D", "/C", "mklink", "/J"])
            .arg(&alias)
            .arg(&target)
            .output()
            .unwrap();
        assert!(output.status.success(), "{:?}", output);
        for path in [&alias, &alias.join("state")] {
            let error = WindowsStateRoot::acquire(path).err().unwrap().to_string();
            assert!(error.contains("ordinary directory"), "{error}");
        }
    }

    #[test]
    fn state_lease_rejects_hardlinks_redirected_sidecars_and_nonprivate_db() {
        let (_fixture, parent) = fixture_parent();
        let state = parent.join("state");
        drop(WindowsStateRoot::acquire_or_create(&state).unwrap());
        let outside = parent.join("outside");
        std::fs::write(&outside, b"do not touch").unwrap();
        let db = state.join("kernel.db");
        std::fs::hard_link(&outside, &db).unwrap();
        {
            let root = WindowsStateRoot::acquire(&state).unwrap();
            let lease = root.acquire_instance_lease().unwrap();
            let err = lease.checked_sqlite_path().unwrap_err().to_string();
            assert!(
                err.contains("filesystem link") || err.contains("ordinary canonical"),
                "{err}"
            );
        }
        std::fs::remove_file(&db).unwrap();
        assert_eq!(std::fs::read(&outside).unwrap(), b"do not touch");

        // A directory or junction under the sidecar name cannot be accepted.
        let sidecar = state.join("kernel.db-wal");
        std::fs::create_dir(&sidecar).unwrap();
        {
            let root = WindowsStateRoot::acquire(&state).unwrap();
            let lease = root.acquire_instance_lease().unwrap();
            assert!(lease.checked_sqlite_path().is_err());
        }
        std::fs::remove_dir(&sidecar).unwrap();

        // The private root itself is not authority for an existing file whose
        // DACL was deliberately changed by a trusted owner.
        std::fs::write(&db, b"not a database").unwrap();
        let output = std::process::Command::new("icacls.exe")
            .arg(&db)
            .args(["/grant", "*S-1-1-0:(R)"])
            .output()
            .unwrap();
        assert!(output.status.success(), "{:?}", output);
        {
            let root = WindowsStateRoot::acquire(&state).unwrap();
            let lease = root.acquire_instance_lease().unwrap();
            let err = lease.checked_sqlite_path().unwrap_err().to_string();
            assert!(err.contains("unauthorized access rights"), "{err}");
        }
        std::fs::remove_file(&db).unwrap();
        let root = WindowsStateRoot::acquire(&state).unwrap();
        assert!(
            root.acquire_instance_lease()
                .unwrap()
                .checked_sqlite_path()
                .is_ok()
        );
    }

    #[test]
    fn install_root_retains_package_files_and_rejects_unsafe_children() {
        use std::io::Read;

        let (_fixture, parent) = fixture_parent();
        let install = parent.join("installed");
        make_directory(&install, "(A;OICI;GRGX;;;WD)");
        let bin = install.join("resources");
        std::fs::create_dir(&bin).unwrap();
        let artifact = bin.join("payload.bin");
        std::fs::write(&artifact, b"approved bytes").unwrap();

        let linked = bin.join("linked.bin");
        let outside = parent.join("outside");
        std::fs::write(&outside, b"outside").unwrap();
        std::fs::hard_link(&outside, &linked).unwrap();
        let mutable = bin.join("mutable.bin");
        std::fs::write(&mutable, b"untrusted write").unwrap();
        let output = std::process::Command::new("icacls.exe")
            .arg(&mutable)
            .args(["/grant", "*S-1-1-0:(W)"])
            .output().unwrap();
        assert!(output.status.success(), "{output:?}");

        let root = WindowsInstallRoot::acquire(&install).unwrap();
        let file = root.acquire_file(Path::new("resources/payload.bin")).unwrap();
        let mut bytes = Vec::new();
        let mut opened = file.file();
        opened.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"approved bytes");
        assert!(OpenOptions::new().write(true).open(&artifact).is_err());
        assert!(std::fs::rename(&artifact, bin.join("replaced.bin")).is_err());
        assert!(std::fs::rename(&bin, install.join("other")).is_err());
        let err = root.acquire_file(Path::new("resources/linked.bin")).err().unwrap().to_string();
        assert!(err.contains("filesystem link") || err.contains("ordinary canonical"), "{err}");
        let err = root.acquire_file(Path::new("resources/mutable.bin")).err().unwrap().to_string();
        assert!(err.contains("unauthorized access rights"), "{err}");
        for bad in [r"..\outside", r"C:\payload", r"resources\payload.bin:alt", r"resources\payload.bin."] {
            assert!(root.acquire_file(Path::new(bad)).is_err(), "{bad}");
        }
        drop(file);
        drop(root);
        assert_eq!(std::fs::read(&outside).unwrap(), b"outside");
        std::fs::rename(&artifact, bin.join("replaced.bin")).unwrap();
    }

    #[test]
    fn install_child_launch_fixture() {
        if std::env::var_os("DUYA_NATIVE_PINNED_LAUNCH_FIXTURE").is_some() {
            println!("retained Windows image launched");
        }
    }

    #[test]
    fn launches_native_image_via_retained_volume_identity() {
        let (_fixture, parent) = fixture_parent();
        let install = parent.join("native installed");
        make_directory(&install, "(A;OICI;GRGX;;;WD)");
        let executable = install.join("fixture.exe");
        std::fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
        let root = WindowsInstallRoot::acquire(&install).unwrap();
        let image = root.acquire_file(Path::new("fixture.exe")).unwrap();
        // The actual command uses the GUID-backed checked path, no second
        // drive-letter resolution, while all verified handles remain held.
        let output = std::process::Command::new(image.path())
            .args(["--exact", "trusted_config::windows::tests::install_child_launch_fixture", "--nocapture"])
            .env("DUYA_NATIVE_PINNED_LAUNCH_FIXTURE", "1")
            .output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert!(String::from_utf8_lossy(&output.stdout).contains("retained Windows image launched"));
        let dos = image.verified_dos_launch_alias().unwrap();
        let output = std::process::Command::new(&dos)
            .args(["--exact", "trusted_config::windows::tests::install_child_launch_fixture", "--nocapture"])
            .env("DUYA_NATIVE_PINNED_LAUNCH_FIXTURE", "1")
            .output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert!(String::from_utf8_lossy(&output.stdout).contains("retained Windows image launched"));
        assert!(std::fs::rename(&executable, install.join("replaced.exe")).is_err());
    }

    #[test]
    fn state_root_rejects_non_absolute_remote_or_parent_paths() {
        for invalid in [
            r"relative\state",
            r"C:state",
            r"\\remote\share\state",
            r"\\?\C:\state",
            r"C:\",
            r"C:\dir\..\state",
            r"C:\state:stream",
        ] {
            assert!(
                WindowsStateRoot::acquire(Path::new(invalid)).is_err(),
                "{invalid}"
            );
        }
    }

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
