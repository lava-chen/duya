//! The approved Windows Harness profile: LPAC with exactly registryRead.
//! No ordinary-AppContainer or unsandboxed fallback exists. A staged bundle
//! is not schedulable until the native process proof is admitted by the host.
use super::*;
mod process;
pub use process::{PrivateConsoleProof, WindowsLpacChild};
use sha2::{Digest, Sha256};
use std::{io::Write, os::windows::fs::FileExt};

const MAX_NODE: u64 = 160 * 1024 * 1024;
const MAX_BUNDLE: u64 = 64 * 1024 * 1024;
const BOOTSTRAP: &[u8] = br#"import { readFileSync } from 'node:fs';
try {
  readFileSync(new URL('./aap-control.txt', import.meta.url));
  process.exit(126);
} catch (error) {
  if (error?.code !== 'EACCES' && error?.code !== 'EPERM') process.exit(126);
}
await import('./harness.mjs');
"#;
const AAP_CONTROL: &[u8] = b"Duya isolated LPAC access-control sentinel\n";

#[repr(C)]
struct SidAndAttributes {
    sid: PSID,
    attributes: u32,
}
#[link(name = "kernelbase", kind = "raw-dylib")]
unsafe extern "system" {
    fn DeriveCapabilitySidsFromName(
        name: *const u16, groups: *mut *mut PSID, group_count: *mut u32,
        caps: *mut *mut PSID, cap_count: *mut u32,
    ) -> i32;
}
#[link(name = "advapi32")]
unsafe extern "system" {
    fn FreeSid(sid: PSID) -> *mut c_void;
    fn GetLengthSid(sid: PSID) -> u32;
}
#[link(name = "userenv")]
unsafe extern "system" {
    fn CreateAppContainerProfile(
        name: *const u16, title: *const u16, description: *const u16,
        capabilities: *const SidAndAttributes, count: u32, sid: *mut PSID,
    ) -> i32;
    fn DeleteAppContainerProfile(name: *const u16) -> i32;
}
#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptGenRandom(algorithm: *mut c_void, bytes: *mut u8, len: u32, flags: u32) -> i32;
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

struct OwnedSid(Vec<usize>);
impl OwnedSid {
    fn copy(raw: PSID) -> io::Result<Self> {
        if raw.is_null() || unsafe { IsValidSid(raw) } == 0 {
            return Err(denied("invalid native sandbox SID"));
        }
        let len = unsafe { GetLengthSid(raw) } as usize;
        if !(8..=68).contains(&len) {
            return Err(denied("invalid native sandbox SID length"));
        }
        let mut result = vec![0usize; len.div_ceil(size_of::<usize>())];
        // Native SID length was checked; aligned storage remains owned.
        unsafe { std::ptr::copy_nonoverlapping(raw.cast::<u8>(), result.as_mut_ptr().cast::<u8>(), len) };
        Ok(Self(result))
    }
    fn ptr(&self) -> PSID {
        self.0.as_ptr().cast_mut().cast()
    }
    fn text(&self) -> io::Result<String> {
        let mut raw = null_mut();
        if unsafe { ConvertSidToStringSidW(self.ptr(), &mut raw) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let _allocation = SecurityDescriptor(NonNull::new(raw.cast()).ok_or_else(|| denied("missing SID string"))?);
        let mut n = 0;
        while unsafe { *raw.add(n) } != 0 && n < 256 { n += 1; }
        if n == 256 { return Err(denied("SID text too long")); }
        String::from_utf16(unsafe { std::slice::from_raw_parts(raw,n) })
            .map_err(|_| denied("invalid SID text"))
    }
}

struct DerivedSids { array: *mut PSID, count: u32 }
impl Drop for DerivedSids {
    fn drop(&mut self) {
        if !self.array.is_null() {
            for i in 0..self.count as usize {
                unsafe { LocalFree((*self.array.add(i)).cast()) };
            }
            unsafe { LocalFree(self.array.cast()) };
        }
    }
}

fn registry_read_sid() -> io::Result<OwnedSid> {
    let mut groups = DerivedSids {array:null_mut(), count:0};
    let mut caps = DerivedSids {array:null_mut(), count:0};
    if unsafe { DeriveCapabilitySidsFromName(wide("registryRead").as_ptr(),&mut groups.array,&mut groups.count,&mut caps.array,&mut caps.count) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if caps.count != 1 || caps.array.is_null() {
        return Err(denied("registryRead did not resolve to exactly one app capability"));
    }
    let cap = OwnedSid::copy(unsafe { *caps.array })?;
    if !cap.text()?.starts_with("S-1-15-3-") {
        return Err(denied("registryRead is not an application capability SID"));
    }
    Ok(cap)
}

/// An exact freshly created disposable profile. Only registryRead is
/// granted; a profile collision is refused, never reused.
struct Profile {
    name: String,
    package_sid: OwnedSid,
    registry_read: OwnedSid,
}
impl Profile {
    fn new() -> io::Result<Self> {
        let registry_read = registry_read_sid()?;
        let mut random = [0u8;16];
        if unsafe { BCryptGenRandom(null_mut(),random.as_mut_ptr(),random.len() as u32,2) } != 0 {
            return Err(io::Error::other("Windows profile nonce generation failed"));
        }
        let name = format!("Duya.Harness.{}", random.iter().map(|b| format!("{b:02x}")).collect::<String>());
        let w = wide(&name);
        let capability = SidAndAttributes {sid:registry_read.ptr(),attributes:4};
        let mut raw = null_mut();
        let hr = unsafe { CreateAppContainerProfile(w.as_ptr(),w.as_ptr(),wide("Duya isolated Harness").as_ptr(),&capability,1,&mut raw) };
        if hr != 0 { return Err(io::Error::other(format!("fresh AppContainer profile HRESULT {hr:#x}"))); }
        let package_sid = OwnedSid::copy(raw);
        if !raw.is_null() { unsafe { FreeSid(raw) }; }
        let package_sid = match package_sid {
            Ok(value) => value,
            Err(e) => { unsafe { DeleteAppContainerProfile(w.as_ptr()) }; return Err(e); }
        };
        let profile = Self {name, package_sid, registry_read};
        if !profile.package_sid.text()?.starts_with("S-1-15-2-") {
            return Err(denied("invalid AppContainer package SID"));
        }
        Ok(profile)
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        // Exact newly created profile only. No shared profile ever adopted.
        unsafe { DeleteAppContainerProfile(wide(&self.name).as_ptr()) };
    }
}

fn stage_descriptor(reader: &str) -> io::Result<SecurityDescriptor> {
    let user=current_user_sid_text()?;
    let sddl=wide(&format!("O:{user}D:P(A;;FA;;;{user})(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;{reader})"));
    let mut raw=null_mut();
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(),SDDL_REVISION_1,&mut raw,null_mut()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(SecurityDescriptor(NonNull::new(raw).ok_or_else(|| denied("missing stage descriptor"))?))
}

fn fresh_stage_directory(path: &Path, package_sid: &str) -> io::Result<()> {
    let descriptor=stage_descriptor(package_sid)?;
    let attrs=SECURITY_ATTRIBUTES {
        nLength:size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor:descriptor.0.as_ptr(),bInheritHandle:0,
    };
    if unsafe { CreateDirectoryW(root_child_wide(path)?.as_ptr(),&attrs) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn fresh_stage_file(path:&Path,reader:&str)->io::Result<File>{
    let descriptor=stage_descriptor(reader)?;
    let attrs=SECURITY_ATTRIBUTES {
        nLength:size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor:descriptor.0.as_ptr(),bInheritHandle:0,
    };
    let handle=unsafe { CreateFileW(root_child_wide(path)?.as_ptr(),GENERIC_READ|GENERIC_WRITE|READ_CONTROL,0,&attrs,CREATE_NEW,FILE_ATTRIBUTE_NORMAL|FILE_FLAG_OPEN_REPARSE_POINT,null_mut()) };
    if handle==INVALID_HANDLE_VALUE {return Err(io::Error::last_os_error());}
    Ok(unsafe {File::from_raw_handle(handle)})
}

fn copy_exact(source:&File, max:u64, expected:[u8;32], mut output:File)->io::Result<()>{
    let len=source.metadata()?.len();
    if len==0||len>max {return Err(denied("approved Harness artifact exceeds bounded file size"));}
    let mut digest=Sha256::new();
    let mut offset=0;
    let mut chunk=vec![0;64*1024];
    while offset<len {
        let want=((len-offset) as usize).min(chunk.len());
        let n=source.seek_read(&mut chunk[..want],offset)?;
        if n==0 {return Err(denied("approved artifact truncated during staging"));}
        digest.update(&chunk[..n]);output.write_all(&chunk[..n])?;
        offset+=n as u64;
    }
    let actual:[u8;32]=digest.finalize().into();
    if actual!=expected||source.metadata()?.len()!=len {return Err(denied("approved artifact digest mismatch"));}
    output.sync_all()
}
fn fixed_file(path:&Path,reader:&str,bytes:&[u8])->io::Result<()>{
    let mut f=fresh_stage_file(path,reader)?;
    f.write_all(bytes)?;
    f.sync_all()
}

/// Prepared files are copied from retained approved source handles, not
/// caller-chosen commands. This layer cannot itself approve a bundle digest.
/// The host must obtain the signed Node digest and explicit user-approved
/// entry digest. A fresh stage holds no API keys, model config, or lease.
pub struct WindowsLpacStage {
    root:Option<WindowsInstallRoot>,
    profile:Profile,
    ordinary:PathBuf,
    node_digest:[u8;32],
    bundle_digest:[u8;32],
}
impl WindowsLpacStage {
    pub fn prepare(
        ordinary_parent:&Path,
        node:&WindowsInstallFile<'_>,node_digest:[u8;32],
        bundle:&WindowsInstallFile<'_>,bundle_digest:[u8;32],
    )->io::Result<Self>{
        let parent=WindowsInstallRoot::acquire(ordinary_parent)?;
        let profile=Profile::new()?;
        let package=profile.package_sid.text()?;
        let name=format!("{}-stage",profile.name);
        let canonical=parent.path().join(&name);
        let ordinary=ordinary_parent.join(&name);
        fresh_stage_directory(&canonical,&package)?;
        let root=WindowsInstallRoot::acquire(&ordinary)?;
        if root.path()!=canonical {return Err(denied("LPAC stage canonical identity mismatch"));}
        // After exact directory proof, even a partial stage is cleaned by Drop.
        let stage=Self{root:Some(root),profile,ordinary,node_digest,bundle_digest};
        copy_exact(node.file(),MAX_NODE,node_digest,fresh_stage_file(&canonical.join("node.exe"),&package)?)?;
        copy_exact(bundle.file(),MAX_BUNDLE,bundle_digest,fresh_stage_file(&canonical.join("harness.mjs"),&package)?)?;
        fixed_file(&canonical.join("bootstrap.mjs"),&package,BOOTSTRAP)?;
        // The LPAC's own SID is deliberately NOT granted this file. The
        // host-generated bootstrap checks actual same-process AAP exclusion
        // before importing any user-approved JavaScript.
        fixed_file(&canonical.join("aap-control.txt"),"S-1-15-2-1",AAP_CONTROL)?;
        Ok(stage)
    }
    pub fn path(&self)->&Path {&self.ordinary}
    pub fn bundle_digest(&self)->[u8;32] {self.bundle_digest}

    /// Only exact stage files, held throughout real native launch. The
    /// owning actor generation may not mutate or replace them. Native
    /// launch admission is a separate step, never inferred from staging.
    fn retain(&self)->io::Result<(WindowsInstallFile<'_>,WindowsInstallFile<'_>,WindowsInstallFile<'_>,WindowsInstallFile<'_>)>{
        let root=self.root.as_ref().ok_or_else(||denied("LPAC stage closed"))?;
        let node=root.acquire_file(Path::new("node.exe"))?;
        let bundle=root.acquire_file(Path::new("harness.mjs"))?;
        let bootstrap=root.acquire_file(Path::new("bootstrap.mjs"))?;
        let control=root.acquire_file(Path::new("aap-control.txt"))?;
        check_digest(node.file(),MAX_NODE,self.node_digest)?;
        check_digest(bundle.file(),MAX_BUNDLE,self.bundle_digest)?;
        check_digest(bootstrap.file(),4096,Sha256::digest(BOOTSTRAP).into())?;
        check_digest(control.file(),4096,Sha256::digest(AAP_CONTROL).into())?;
        Ok((node,bundle,bootstrap,control))
    }
}
impl Drop for WindowsLpacStage {
    fn drop(&mut self) {
        // The stage's retained directory proof pins the exact generated
        // root while we remove only these four fixed entries. Never recurse,
        // enumerate/delete arbitrary content, follow a replacement directory,
        // or remove a shared profile. Windows removes a final file symlink
        // itself; LPAC cannot write the stage. Unknown extra entries leave a
        // nonempty directory and must not be removed by this scoped cleanup.
        let Some(root)=self.root.take() else{return};
        let canonical=root.path().to_owned();
        for file in ["node.exe","harness.mjs","bootstrap.mjs","aap-control.txt"] {
            let _=std::fs::remove_file(canonical.join(file));
        }
        // Windows requires the directory's no-delete handles to close first.
        // Only a single empty, generated child directory can be removed.
        let parent=self.ordinary.parent().and_then(|p|WindowsInstallRoot::acquire(p).ok());
        drop(root);
        if parent.as_ref().is_some_and(|p|canonical.parent()==Some(p.path())){
            let _=std::fs::remove_dir(canonical);
        }
    }
}
fn check_digest(file:&File,max:u64,expected:[u8;32])->io::Result<()>{
    let len=file.metadata()?.len();
    if len==0||len>max {return Err(denied("invalid staged artifact size"));}
    let mut digest=Sha256::new();
    let mut offset=0;
    let mut chunk=vec![0;64*1024];
    while offset<len {
        let want=((len-offset) as usize).min(chunk.len());
        let n=file.seek_read(&mut chunk[..want],offset)?;
        if n==0 {return Err(denied("staged artifact truncated"));}
        digest.update(&chunk[..n]);offset+=n as u64;
    }
    let actual:[u8;32]=digest.finalize().into();
    if actual!=expected||file.metadata()?.len()!=len {return Err(denied("staged artifact digest mismatch"));}
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_stage_files_readonly_and_rechecked() {
        let fixture=tempfile::tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap()).unwrap();
        let source_dir=fixture.path().join("source");
        let source=WindowsStateRoot::create_new(&source_dir).unwrap();
        std::fs::write(source.path().join("node.exe"),b"node fixture bytes").unwrap();
        std::fs::write(source.path().join("harness.mjs"),b"export const x=1").unwrap();
        let source=WindowsInstallRoot::acquire(&source_dir).unwrap();
        let node=source.acquire_file(Path::new("node.exe")).unwrap();
        let bundle=source.acquire_file(Path::new("harness.mjs")).unwrap();
        let stage=WindowsLpacStage::prepare(fixture.path(),&node,Sha256::digest(b"node fixture bytes").into(),&bundle,Sha256::digest(b"export const x=1").into()).unwrap();
        assert!(stage.profile.registry_read.text().unwrap().starts_with("S-1-15-3-"));
        {
            let (_node,held,_bootstrap,_sentinel)=stage.retain().unwrap();
            assert!(OpenOptions::new().write(true).open(held.path()).is_err());
            assert!(std::fs::remove_file(held.path()).is_err());
        }
        // Even a same-user post-stage change is rechecked before launch.
        std::fs::write(stage.path().join("harness.mjs"),b"changed").unwrap();
        assert!(stage.retain().is_err());
        let path=stage.path().to_owned();
        drop(stage);
        assert!(!path.exists(),"normal stage cleanup must remove the fixed generated files");
        let extra=WindowsLpacStage::prepare(fixture.path(),&node,Sha256::digest(b"node fixture bytes").into(),&bundle,Sha256::digest(b"export const x=1").into()).unwrap();
        let extra_path=extra.path().to_owned();
        std::fs::write(extra_path.join("unrecognized.txt"),b"preserve").unwrap();
        drop(extra);
        assert_eq!(std::fs::read(extra_path.join("unrecognized.txt")).unwrap(),b"preserve");
        assert!(!extra_path.join("node.exe").exists());
    }
}
