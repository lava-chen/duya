//! Read-only validation of the provider payload beside an installed daemon.
//!
//! A stage receipt verifies packaging integrity and source binding, not
//! Authenticode, a private state root, or authorization to execute other files.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

use serde::Deserialize;
use sha2::{Digest, Sha256};

const MANIFEST_CAP: u64 = 16 * 1024;
const MIB: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageLayout {
    Desktop,
    Cli,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    schema: u32,
    architecture: String,
    commit: String,
    files: ManifestFiles,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ManifestFiles {
    daemon: FileRecord,
    bridge: FileRecord,
    node: FileRecord,
    node_license: FileRecord,
    worker: FileRecord,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileRecord {
    bytes: u64,
    sha256: String,
}

#[cfg(windows)]
pub fn verify_current_executable(build_commit: Option<&str>) -> io::Result<PackageLayout> {
    verify_current_executable_from_handles(build_commit, open_regular_file)
}

/// Validate package content using handles supplied from the trusted host's
/// retained installation-root capability. This only validates bytes and the
/// build tuple; it never attests the caller's opener or a publisher.
#[cfg(windows)]
pub fn verify_current_executable_from_handles(
    build_commit: Option<&str>,
    open: impl FnMut(&Path) -> io::Result<File>,
) -> io::Result<PackageLayout> {
    let commit =
        build_commit.ok_or_else(|| invalid("Windows daemon lacks a build-time source commit"))?;
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return Err(invalid("unsupported Windows daemon architecture")),
    };
    let executable = std::env::current_exe()?;
    check_local_fixed_path(&executable)?;
    verify_package_from_handles(&executable, arch, commit, open)
}

#[cfg(test)]
fn verify_package(executable: &Path, arch: &str, commit: &str) -> io::Result<PackageLayout> {
    verify_package_from_handles(executable, arch, commit, open_regular_file)
}

/// Read the exact fixed package tuple through a caller-owned retained
/// installation handle opener. This is a byte verifier, not itself publisher
/// authentication; a signed manifest proof must precede product launch.
pub fn verify_package_from_handles(
    executable: &Path,
    arch: &str,
    commit: &str,
    mut open: impl FnMut(&Path) -> io::Result<File>,
) -> io::Result<PackageLayout> {
    if !hex_string(commit, 40) || !matches!(arch, "x64" | "arm64") {
        return Err(invalid("invalid Windows daemon build identity"));
    }
    if !executable.is_absolute()
        || !named(executable, "duya-kerneld.exe")
        || executable
            .components()
            .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(invalid(
            "Windows diagnostics require the installed daemon executable",
        ));
    }
    let runtime = executable
        .parent()
        .ok_or_else(|| invalid("missing Windows runtime directory"))?;
    let (layout, worker) = if named(runtime, "bin")
        && runtime
            .parent()
            .is_some_and(|parent| named(parent, "resources"))
    {
        (PackageLayout::Desktop, runtime.join("provider-worker.cjs"))
    } else if named(runtime, "runtime") {
        let install = runtime
            .parent()
            .ok_or_else(|| invalid("missing CLI install directory"))?;
        (
            PackageLayout::Cli,
            install.join("app/packages/client/dist/host/provider-worker.js"),
        )
    } else {
        return Err(invalid("unsupported Windows provider installation layout"));
    };

    let mut bytes = Vec::new();
    open(&runtime.join("provider-runtime.json"))?
        .take(MANIFEST_CAP + 1)
        .read_to_end(&mut bytes)?;
    if bytes.is_empty() || bytes.len() as u64 > MANIFEST_CAP {
        return Err(invalid("invalid Windows provider manifest size"));
    }
    let manifest: Manifest = serde_json::from_slice(&bytes)
        .map_err(|_| invalid("invalid Windows provider manifest schema"))?;
    if manifest.schema != 1 || manifest.architecture != arch || manifest.commit != commit {
        return Err(invalid(
            "Windows provider manifest does not match the running build",
        ));
    }

    for (file, record, limit, executable) in [
        (
            executable.to_path_buf(),
            manifest.files.daemon,
            512 * MIB,
            true,
        ),
        (
            runtime.join("duya-model-provider-bridge.exe"),
            manifest.files.bridge,
            128 * MIB,
            true,
        ),
        (
            runtime.join("node.exe"),
            manifest.files.node,
            512 * MIB,
            true,
        ),
        (
            runtime.join("NODE-LICENSE"),
            manifest.files.node_license,
            4 * MIB,
            false,
        ),
        (worker, manifest.files.worker, 64 * MIB, false),
    ] {
        verify_file(open(&file)?, &record, limit, executable.then_some(arch))?;
    }
    Ok(layout)
}

fn named(path: &Path, expected: &str) -> bool {
    path.file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case(expected))
}

fn hex_string(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn open_regular_file(path: &Path) -> io::Result<File> {
    // Diagnostics do not need to access user configuration or arbitrary path
    // references. A platform-private root and protection against raceable
    // ancestor replacement are separate prerequisites for *launching*.
    let mut cursor = PathBuf::new();
    for part in path.components() {
        cursor.push(part);
        if !matches!(part, std::path::Component::Normal(_)) {
            continue;
        }
        let metadata = fs::symlink_metadata(&cursor)?;
        if metadata.file_type().is_symlink() {
            return Err(invalid("symlink in Windows provider installation path"));
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(invalid(
                    "reparse point in Windows provider installation path",
                ));
            }
        }
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        options
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    // Refuse special files before a normal read access could block on them.
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(invalid("expected a regular Windows provider file"));
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(invalid("expected a regular Windows provider file"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(invalid("reparse provider artifact"));
        }
    }
    Ok(file)
}

#[cfg(windows)]
fn check_local_fixed_path(path: &Path) -> io::Result<()> {
    use std::path::{Component, Prefix};
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    let drive = match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
            _ => {
                return Err(invalid(
                    "Windows provider installation is not a local drive",
                ));
            }
        },
        _ => {
            return Err(invalid(
                "Windows provider installation is not a local drive",
            ));
        }
    };
    let root = [u16::from(drive), u16::from(b':'), u16::from(b'\\'), 0];
    // SAFETY: root is a live, NUL-terminated drive root.
    if unsafe { GetDriveTypeW(root.as_ptr()) } != 3 {
        return Err(invalid(
            "Windows provider installation is not on a fixed drive",
        ));
    }
    Ok(())
}

fn verify_file(mut file: File, record: &FileRecord, max: u64, arch: Option<&str>) -> io::Result<()> {
    if record.bytes == 0 || record.bytes > max || !hex_string(&record.sha256, 64) {
        return Err(invalid("invalid Windows provider artifact record"));
    }
    if file.metadata()?.len() != record.bytes {
        return Err(invalid(
            "Windows provider artifact size differs from staged bytes",
        ));
    }
    if let Some(arch) = arch {
        verify_pe(&mut file, record.bytes, arch)?;
        file.seek(SeekFrom::Start(0))?;
    }
    let mut state = Sha256::new();
    let mut reader = file.take(record.bytes + 1);
    let mut buffer = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = reader.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        state.update(&buffer[..n]);
        total += n as u64;
    }
    if total != record.bytes || format!("{:x}", state.finalize()) != record.sha256 {
        return Err(invalid(
            "Windows provider artifact hash differs from staged bytes",
        ));
    }
    Ok(())
}

fn verify_pe(file: &mut File, size: u64, arch: &str) -> io::Result<()> {
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos)?;
    let header = u64::from(u32::from_le_bytes(
        dos[60..64].try_into().expect("DOS header field"),
    ));
    if &dos[0..2] != b"MZ" || header < 64 || header + 26 > size {
        return Err(invalid("invalid Windows provider executable header"));
    }
    file.seek(SeekFrom::Start(header))?;
    let mut pe = [0u8; 26];
    file.read_exact(&mut pe)?;
    let machine = u16::from_le_bytes([pe[4], pe[5]]);
    let optional_size = u64::from(u16::from_le_bytes([pe[20], pe[21]]));
    let flags = u16::from_le_bytes([pe[22], pe[23]]);
    let optional_magic = u16::from_le_bytes([pe[24], pe[25]]);
    let expected_machine = if arch == "x64" { 0x8664 } else { 0xaa64 };
    if &pe[0..4] != b"PE\0\0"
        || machine != expected_machine
        || optional_size < 2
        || header + 24 + optional_size > size
        || optional_magic != 0x20b
        || flags & 0x0002 == 0
        || flags & 0x2000 != 0
    {
        return Err(invalid(
            "Windows provider executable has the wrong architecture or type",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const COMMIT: &str = "abcdef0123456789abcdef0123456789abcdef01";

    #[test]
    fn manifest_and_artifact_hashes_are_read_through_supplied_handles() {
        let dir = tempfile::tempdir().unwrap();
        let executable = fixture(dir.path(), PackageLayout::Desktop, 0xaa64);
        let runtime = executable.parent().unwrap();
        let mut names = Vec::new();
        let result = verify_package_from_handles(&executable, "arm64", COMMIT, |path| {
            assert_eq!(path.parent(), Some(runtime));
            names.push(path.file_name().unwrap().to_string_lossy().into_owned());
            open_regular_file(path)
        }).unwrap();
        assert_eq!(result, PackageLayout::Desktop);
        assert_eq!(names, [
            "provider-runtime.json", "duya-kerneld.exe", "duya-model-provider-bridge.exe",
            "node.exe", "NODE-LICENSE", "provider-worker.cjs"
        ]);
    }


    fn pe(machine: u16) -> Vec<u8> {
        let mut bytes = vec![0; 512];
        bytes[0..2].copy_from_slice(b"MZ");
        bytes[60..64].copy_from_slice(&128u32.to_le_bytes());
        bytes[128..132].copy_from_slice(b"PE\0\0");
        bytes[132..134].copy_from_slice(&machine.to_le_bytes());
        bytes[148..150].copy_from_slice(&240u16.to_le_bytes());
        bytes[150..152].copy_from_slice(&2u16.to_le_bytes());
        bytes[152..154].copy_from_slice(&0x20bu16.to_le_bytes());
        bytes
    }

    fn fixture(root: &Path, layout: PackageLayout, bridge_machine: u16) -> PathBuf {
        let (runtime, worker) = match layout {
            PackageLayout::Desktop => (
                root.join("resources/bin"),
                root.join("resources/bin/provider-worker.cjs"),
            ),
            PackageLayout::Cli => (
                root.join("runtime"),
                root.join("app/packages/client/dist/host/provider-worker.js"),
            ),
        };
        fs::create_dir_all(&runtime).unwrap();
        fs::create_dir_all(worker.parent().unwrap()).unwrap();
        let names = [
            ("daemon", runtime.join("duya-kerneld.exe"), pe(0xaa64)),
            (
                "bridge",
                runtime.join("duya-model-provider-bridge.exe"),
                pe(bridge_machine),
            ),
            ("node", runtime.join("node.exe"), pe(0xaa64)),
            (
                "nodeLicense",
                runtime.join("NODE-LICENSE"),
                b"fixture license".to_vec(),
            ),
            ("worker", worker, b"fixture worker".to_vec()),
        ];
        let mut files = serde_json::Map::new();
        for (role, file, bytes) in names {
            fs::write(file, &bytes).unwrap();
            files.insert(
                role.into(),
                json!({ "bytes": bytes.len(), "sha256": format!("{:x}", Sha256::digest(&bytes)) }),
            );
        }
        fs::write(
            runtime.join("provider-runtime.json"),
            json!({
                "schema": 1, "architecture": "arm64", "commit": COMMIT, "files": files,
            })
            .to_string(),
        )
        .unwrap();
        runtime.join("duya-kerneld.exe")
    }

    #[test]
    fn validates_fixed_desktop_and_cli_layouts_and_pinned_commit() {
        for layout in [PackageLayout::Desktop, PackageLayout::Cli] {
            let tmp = tempfile::tempdir().unwrap();
            let exe = fixture(&fs::canonicalize(tmp.path()).unwrap(), layout, 0xaa64);
            assert_eq!(verify_package(&exe, "arm64", COMMIT).unwrap(), layout);
            assert!(verify_package(&exe, "arm64", &"0".repeat(40)).is_err());
            assert!(verify_package(&exe, "x64", COMMIT).is_err());
        }
    }

    #[test]
    fn rejects_wrong_pe_even_with_matching_hash_and_valid_manifest() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = fixture(
            &fs::canonicalize(tmp.path()).unwrap(),
            PackageLayout::Desktop,
            0x8664,
        );
        assert!(
            verify_package(&exe, "arm64", COMMIT)
                .unwrap_err()
                .to_string()
                .contains("architecture")
        );
    }

    #[test]
    fn rejects_replaced_same_length_worker_and_oversized_manifest() {
        let tmp = tempfile::tempdir().unwrap();
        let exe = fixture(
            &fs::canonicalize(tmp.path()).unwrap(),
            PackageLayout::Desktop,
            0xaa64,
        );
        let runtime = exe.parent().unwrap();
        fs::write(runtime.join("provider-worker.cjs"), b"altered worker").unwrap();
        assert!(
            verify_package(&exe, "arm64", COMMIT)
                .unwrap_err()
                .to_string()
                .contains("hash")
        );
        fs::write(
            runtime.join("provider-runtime.json"),
            vec![b'0'; MANIFEST_CAP as usize + 1],
        )
        .unwrap();
        assert!(
            verify_package(&exe, "arm64", COMMIT)
                .unwrap_err()
                .to_string()
                .contains("size")
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_traversing_an_install_symlink() {
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        let install = root.join("real");
        let exe = fixture(&install, PackageLayout::Desktop, 0xaa64);
        let alias = root.join("alias");
        std::os::unix::fs::symlink(&install, &alias).unwrap();
        let alias_exe = alias.join(exe.strip_prefix(install).unwrap());
        assert!(
            verify_package(&alias_exe, "arm64", COMMIT)
                .unwrap_err()
                .to_string()
                .contains("symlink")
        );
    }
}
