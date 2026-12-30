//! Exact installed-layout package bytes read from retained filesystem handles.
//! Legacy byte diagnostics plus a publisher-verified retained launch primitive.
//! No product Serve caller is enabled by this module.

use std::{io::{self, Seek, SeekFrom}, path::{Path, PathBuf}, process::{Command, Stdio}};
use kernel_environment::trusted_config::{WindowsInstallFile, WindowsInstallRoot};
use kernel_local_ipc::{
    windows_bootstrap::TrustedBridge,
    windows_provider_package::{self, PackageLayout},
    windows_publisher::{PublisherFingerprint, verify_pinned_catalog_manifest},
};

fn install_root(executable: &Path) -> io::Result<&Path> {
    let runtime = executable.parent().ok_or_else(|| io::Error::other("missing installed runtime"))?;
    let named = |path: &Path, name: &str| path.file_name().is_some_and(|n| n.eq_ignore_ascii_case(name));
    if named(runtime, "bin") && runtime.parent().is_some_and(|p| named(p, "resources")) {
        runtime.parent().and_then(Path::parent).ok_or_else(|| io::Error::other("missing Desktop installation root"))
    } else if named(runtime, "runtime") {
        runtime.parent().ok_or_else(|| io::Error::other("missing CLI installation root"))
    } else {
        Err(io::Error::other("unsupported installed runtime layout"))
    }
}

/// Open and retain the actual installation hierarchy, manifest and every
/// fixed payload file; hash those exact handles, not a second path open.
/// A future trusted launch must keep this guard through authenticated startup;
/// this diagnostic does not launch anything and makes no publisher claim.
pub fn verify_retained(build_commit: Option<&str>) -> io::Result<PackageLayout> {
    let executable = std::env::current_exe()?;
    let root_path = install_root(&executable)?;
    let root = WindowsInstallRoot::acquire(root_path)?;
    let mut held: Vec<WindowsInstallFile<'_>> = Vec::new();

    let layout = windows_provider_package::verify_current_executable_from_handles(build_commit, |path| {
        let relative = path.strip_prefix(root_path).map_err(|_| io::Error::other("package file escaped retained root"))?;
        let proof = root.acquire_file(relative)?;
        let handle = proof.file().try_clone()?;
        held.push(proof);
        Ok(handle)
    })?;
    if held.len() != 6 {
        return Err(io::Error::other("incomplete retained package proof"));
    }
    // Ensure every proof was retained until after all hashes were checked.
    drop(held);
    drop(root);
    Ok(layout)
}

/// Retains the actual installation hierarchy for the whole validation and
/// bridge generation. Construct from the executable selected by trusted host
/// code, not any profile-provided path. Production Serve has no caller yet.
pub(crate) struct InstalledProviderRoot {
    executable: PathBuf,
    original_root: PathBuf,
    root: WindowsInstallRoot,
}

impl InstalledProviderRoot {
    #[allow(dead_code)]
    pub(crate) fn acquire_current() -> io::Result<Self> {
        Self::acquire(&std::env::current_exe()?)
    }

    pub(crate) fn acquire(executable: &Path) -> io::Result<Self> {
        let original_root = install_root(executable)?.to_path_buf();
        let root = WindowsInstallRoot::acquire(&original_root)?;
        Ok(Self { executable: executable.to_path_buf(), original_root, root })
    }

    /// The pin must be approved outside the untrusted installation. The
    /// catalog is held with the JSON and all exact payload files through later
    /// process start; the manifest read for hashes is the same signed handle.
    pub(crate) fn verify_signed(
        &self,
        build_commit: Option<&str>,
        approved: &[PublisherFingerprint],
    ) -> io::Result<VerifiedProviderPackage<'_>> {
        let commit = build_commit.ok_or_else(|| io::Error::other("missing package build commit"))?;
        let arch = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            _ => return Err(io::Error::other("unsupported provider architecture")),
        };
        let relative = |path: &Path| path.strip_prefix(&self.original_root)
            .map(Path::to_path_buf)
            .map_err(|_| io::Error::other("package path escaped checked installation"));
        let runtime = self.executable.parent().ok_or_else(|| io::Error::other("missing package runtime"))?;
        let manifest_path = runtime.join("provider-runtime.json");
        let manifest = self.root.acquire_file(&relative(&manifest_path)?)?;
        let catalog = self.root.acquire_file(&relative(&runtime.join("provider-runtime.cat"))?)?;
        let publisher = verify_pinned_catalog_manifest(catalog.file(), manifest.file(), approved)?;
        let mut held = Vec::new();
        let layout = windows_provider_package::verify_package_from_handles(
            &self.executable, arch, commit, |path| {
                if path == manifest_path {
                    let mut handle = manifest.file().try_clone()?;
                    handle.seek(SeekFrom::Start(0))?;
                    return Ok(handle);
                }
                let proof = self.root.acquire_file(&relative(path)?)?;
                let handle = proof.file().try_clone()?;
                held.push(proof);
                Ok(handle)
            },
        )?;
        if held.len() != 5 {
            return Err(io::Error::other("incomplete signed package payload proof"));
        }
        let exact = |name: &str| held.iter().find(|file| file.path().file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case(name))).map(|file| file.path().to_path_buf())
            .ok_or_else(|| io::Error::other("missing signed package runtime file"));
        let bridge_path = exact("duya-model-provider-bridge.exe")?;
        let node_path = exact("node.exe")?;
        let worker_path = exact(match layout {
            PackageLayout::Desktop => "provider-worker.cjs",
            PackageLayout::Cli => "provider-worker.js",
        })?;
        Ok(VerifiedProviderPackage {
            layout, publisher, bridge_path, node_path, worker_path,
            _manifest: manifest, _catalog: catalog, _files: held,
        })
    }
}

/// Opaque exact installation artifact proof. All borrowed retained file
/// handles exclude replacement through bridge execution.
pub(crate) struct VerifiedProviderPackage<'a> {
    pub(crate) layout: PackageLayout,
    pub(crate) publisher: PublisherFingerprint,
    bridge_path: PathBuf,
    node_path: PathBuf,
    worker_path: PathBuf,
    _manifest: WindowsInstallFile<'a>,
    _catalog: WindowsInstallFile<'a>,
    _files: Vec<WindowsInstallFile<'a>>,
}

impl<'a> VerifiedProviderPackage<'a> {
    /// Construct command only from retained verified fixed artifacts. The
    /// process generation retains the proof until it is destroyed; no caller
    /// may substitute an executable, Node binary, worker or environment.
    pub(crate) fn launch(self) -> io::Result<VerifiedProviderBridge<'a>> {
        let mut command = Command::new(&self.bridge_path);
        command.arg(&self.node_path).arg(&self.worker_path).env_clear()
            .stdout(Stdio::null()).stderr(Stdio::null());
        for (key, value) in std::env::vars_os() {
            if matches!(key.to_string_lossy().to_ascii_lowercase().as_str(),
                "systemroot" | "windir" | "temp" | "tmp" | "userprofile" | "localappdata" | "appdata") {
                command.env(key, value);
            }
        }
        let bridge = TrustedBridge::spawn(command)?;
        Ok(VerifiedProviderBridge { bridge, _package: self })
    }
}

pub(crate) struct VerifiedProviderBridge<'a> {
    // Drop native process before releasing retained file and directory handles.
    bridge: TrustedBridge,
    _package: VerifiedProviderPackage<'a>,
}

impl VerifiedProviderBridge<'_> {
    pub(crate) fn bridge(&mut self) -> &mut TrustedBridge {
        &mut self.bridge
    }
}
