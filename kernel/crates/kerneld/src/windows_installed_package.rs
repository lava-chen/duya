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
            .is_some_and(|n| n.eq_ignore_ascii_case(name)))
            .ok_or_else(|| io::Error::other("missing signed package runtime file"));
        let bridge_path = exact("duya-model-provider-bridge.exe")?.path().to_path_buf();
        // The verified native bridge starts on the retained volume GUID path.
        // Node's Windows process loader rejects that spelling; supply only
        // the tracked file's same-identity ordinary fixed-drive alias.
        let node_path = exact("node.exe")?.verified_dos_launch_alias()?;
        let worker_path = exact(match layout {
            PackageLayout::Desktop => "provider-worker.cjs",
            PackageLayout::Cli => "provider-worker.js",
        })?.verified_dos_launch_alias()?;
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
    /// Fixture bridge from already publisher-verified Node bytes to the
    /// regulated LPAC stage. Never supplies an approval decision for the
    /// Harness bundle; the caller must bind the independently approved digest.
    #[cfg(all(test, feature = "windows-runtime-fixture"))]
    pub(crate) fn prepare_lpac_fixture_stage(
        &self, parent: &Path, bundle: &WindowsInstallFile<'_>, bundle_digest: [u8; 32],
    ) -> io::Result<kernel_environment::trusted_config::WindowsLpacStage> {
        use sha2::{Digest, Sha256};
        use std::os::windows::fs::FileExt;
        let node = self._files.iter().find(|file| file.path().file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("node.exe")))
            .ok_or_else(|| io::Error::other("signed Node file proof missing"))?;
        let len = node.file().metadata()?.len();
        if len == 0 || len > 160 * 1024 * 1024 {
            return Err(io::Error::other("signed Node size invalid"));
        }
        // Read the exact retained signed handle, never a second path open.
        let mut hash = Sha256::new();
        let mut offset = 0;
        let mut chunk = vec![0_u8; 64 * 1024];
        while offset < len {
            let want = chunk.len().min((len - offset) as usize);
            let n = node.file().seek_read(&mut chunk[..want], offset)?;
            if n == 0 { return Err(io::Error::other("signed Node truncated")); }
            hash.update(&chunk[..n]);
            offset += n as u64;
        }
        kernel_environment::trusted_config::WindowsLpacStage::prepare(
            parent, node, hash.finalize().into(), bundle, bundle_digest,
        )
    }

    /// Construct command only from retained verified fixed artifacts. The
    /// process generation retains the proof until it is destroyed; no caller
    /// may substitute an executable, Node binary, worker or environment.
    pub(crate) fn launch(self) -> io::Result<VerifiedProviderBridge<'a>> {
        // Confirm the same global/local aliases immediately before creating
        // the retained bridge process, in addition to the earlier byte proof.
        for expected in [&self.node_path, &self.worker_path] {
            let name = expected.file_name().ok_or_else(|| io::Error::other("missing signed launch name"))?;
            let held = self._files.iter().find(|file| file.path().file_name() == Some(name))
                .ok_or_else(|| io::Error::other("missing retained Node launch file"))?;
            if held.verified_dos_launch_alias()? != *expected {
                return Err(io::Error::other("signed Node launch alias changed"));
            }
        }
        let mut command = Command::new(&self.bridge_path);
        command.arg(&self.node_path).arg(&self.worker_path).env_clear().stdout(Stdio::null());
        #[cfg(test)]
        command.stderr(Stdio::inherit()); // test-only native path diagnostics, fixture credentials
        #[cfg(not(test))]
        command.stderr(Stdio::null()); // never relay model-worker stderr in product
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

/// Install an exact private model descriptor only from the retained publisher
/// proof and the selected verified state snapshot. Generic provider protocol
/// registration remains closed on Windows. A fresh proof is checked for each
/// generation, then retained through model transport and process teardown.
pub(crate) async fn install_verified_model(
    registry: &kernel_drivers::ProviderRegistry,
    package: std::sync::Arc<InstalledProviderRoot>,
    build_commit: &str,
    approved: Vec<PublisherFingerprint>,
    snapshot: std::sync::Arc<kernel_drivers::model_service_routes::WindowsDirectModelSnapshot>,
) -> Result<(), duya_protocol::KernelError> {
    use duya_protocol::{KernelError, KernelErrorCode};
    package.verify_signed(Some(build_commit), &approved).map_err(|_| KernelError::new(
        KernelErrorCode::CapabilityDenied, "Windows model package publisher or byte proof failed",
    ))?;
    let commit = build_commit.to_string();
    let bound = snapshot.clone();
    let invoke: kernel_drivers::ReverseInvokeFn = std::sync::Arc::new(move |resource, action, args, ctx| {
        let package = package.clone();
        let commit = commit.clone();
        let approved = approved.clone();
        let snapshot = bound.clone();
        Box::pin(async move {
            if resource != snapshot.resource() || action != "complete" || ctx.actor_epoch.is_none() {
                return Err(KernelError::new(KernelErrorCode::CapabilityDenied, "Windows model binding mismatch"));
            }
            // Hashing and Authenticode verification may block. Keep both the
            // proof and the child in this dedicated blocking worker; native
            // IO remains on the existing async runtime.
            let runtime = tokio::runtime::Handle::current();
            tokio::task::spawn_blocking(move || {
                if ctx.cancel.is_cancelled() {
                    return Err(KernelError::new(KernelErrorCode::Cancelled, "Windows model actor revoked"));
                }
                let proof = package.verify_signed(Some(&commit), &approved).map_err(|_| KernelError::new(
                    KernelErrorCode::CapabilityDenied, "Windows model package publisher or byte proof failed",
                ))?;
                let mut generation = proof.launch().map_err(|_| KernelError::new(
                    KernelErrorCode::DriverError, "verified Windows model worker could not start",
                ))?;
                runtime.block_on(invoke_private_model(generation.bridge(), &snapshot, args, ctx))
            }).await.map_err(|_| KernelError::new(KernelErrorCode::EffectUnknown, "Windows model generation stopped without receipt"))?
        })
    });
    registry.install_host_windows_model(&snapshot, invoke).await
}

async fn invoke_private_model(
    bridge: &mut TrustedBridge,
    snapshot: &kernel_drivers::model_service_routes::WindowsDirectModelSnapshot,
    args: duya_protocol::JsonValue,
    ctx: kernel_drivers::DispatchContext,
) -> Result<kernel_drivers::DriverOutcome, duya_protocol::KernelError> {
    use duya_protocol::{KernelError, KernelErrorCode, UsageTotals, WireFrame};
    use kernel_local_ipc::windows::{LocalRequestError, request_frame_from_child, request_model_stream_from_child};
    use std::time::Duration;
    use tokio::time::Instant;

    let epoch = ctx.actor_epoch.ok_or_else(|| KernelError::new(
        KernelErrorCode::CapabilityDenied, "Windows model actor epoch not verified",
    ))?;
    let deadline = Instant::now() + Duration::from_millis(ctx.timeout_ms.unwrap_or(120_000).clamp(1, 120_000));
    let configure = snapshot.configure_call("configure").map_err(|_| KernelError::new(
        KernelErrorCode::CapabilityDenied, "invalid Windows model snapshot",
    ))?;
    let call = WireFrame::Call {
        id: ctx.call_id.clone(), epoch: Some(epoch), op: "provider.invoke".into(),
        payload: serde_json::json!({
            "actor_id": ctx.actor_id, "resource": snapshot.resource(), "action": "complete",
            "required_model_endpoint": snapshot.endpoint(), "stream": ctx.stream, "args": args,
        }),
    };
    let cancel = ctx.cancel.clone();
    let future = async {
        let (suffix, child) = bridge.connection_parts();
        let ready = request_frame_from_child(suffix, child, &configure, deadline).await.map_err(|_| KernelError::new(
            KernelErrorCode::DriverError, "Windows model configure receipt missing",
        ))?;
        if !matches!(ready, WireFrame::Reply { ok:true, result:Some(result), .. }
            if result["protocol_version"]==2 && result["resource"]==snapshot.resource()) {
            return Err(KernelError::new(KernelErrorCode::CapabilityDenied, "Windows model configure mismatch"));
        }
        let (suffix, child) = bridge.connection_parts();
        let receipt = request_model_stream_from_child(suffix, child, &call, deadline, |_sequence,data| {
            if cancel.is_cancelled() { return Err(io::Error::other("model lease revoked")); }
            if let Some(tx) = &ctx.delta_tx {
                tx.send(data).map_err(|_| io::Error::other("model consumer closed"))?;
            }
            Ok(())
        }).await.map_err(|err| match err {
            LocalRequestError::NotSent(_) => KernelError::new(KernelErrorCode::DriverError, "Windows model invocation was not sent"),
            LocalRequestError::ReceiptUnknown(_) => KernelError::new(KernelErrorCode::EffectUnknown, "Windows model invocation receipt unknown"),
        })?;
        match receipt {
            WireFrame::Reply { ok:true, result:Some(result), .. } => {
                let output = result.get("output").cloned().ok_or_else(|| KernelError::new(
                    KernelErrorCode::EffectUnknown, "Windows model receipt is missing output",
                ))?;
                let usage: UsageTotals = serde_json::from_value(result["usage"].clone()).map_err(|_| KernelError::new(
                    KernelErrorCode::EffectUnknown, "Windows model receipt is missing usage",
                ))?;
                Ok(kernel_drivers::DriverOutcome { output, usage, read_bytes: 0 })
            }
            WireFrame::Reply { ok:false, error:Some(error), .. } => Err(error),
            _ => Err(KernelError::new(KernelErrorCode::EffectUnknown, "Windows model terminal receipt invalid")),
        }
    };
    tokio::select! {
        biased;
        _ = ctx.cancel.cancelled() => Err(KernelError::new(KernelErrorCode::Cancelled, "Windows model actor revoked")),
        result = future => result,
    }
}
