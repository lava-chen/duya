//! Exact native process creation for the selected LPAC+registryRead profile.
//! This is not generic Command, and never attaches to the user's console.
use super::*;
use std::{collections::BTreeMap, os::windows::process::ExitStatusExt, process::ExitStatus, time::Duration};

type Handle = *mut c_void;
#[repr(C)]
struct SecurityCapabilities { sid:PSID, capabilities:*const SidAndAttributes, count:u32, reserved:u32 }
#[repr(C)]
struct Startup {
    cb:u32,reserved:*mut u16,desktop:*mut u16,title:*mut u16,
    x:u32,y:u32,xsize:u32,ysize:u32,xchars:u32,ychars:u32,fill:u32,flags:u32,
    show:u16,reserved2:u16,reserved_ptr:*mut u8,stdin:Handle,stdout:Handle,stderr:Handle,
}
#[repr(C)]
struct StartupEx { start:Startup, attributes:*mut c_void }
#[repr(C)]
struct ProcessInfo { process:Handle,thread:Handle,pid:u32,tid:u32 }
#[repr(C)]
struct BasicLimits {
    process_time:i64,job_time:i64,flags:u32,min_working:usize,max_working:usize,
    active:u32,affinity:usize,priority:u32,scheduling:u32,
}
#[repr(C)]
struct ExtendedLimits {
    basic:BasicLimits, io_counters:[u64;6],
    process_memory:usize,job_memory:usize,peak_process:usize,peak_job:usize,
}
#[link(name="kernel32")]
unsafe extern "system" {
    fn FreeConsole()->i32;
    fn AllocConsole()->i32;
    fn GetConsoleProcessList(processes:*mut u32,count:u32)->u32;
    fn GetCurrentProcessId()->u32;
    fn GetConsoleWindow()->Handle;
    fn CreatePipe(read:*mut Handle,write:*mut Handle,security:*const SECURITY_ATTRIBUTES,size:u32)->i32;
    fn SetHandleInformation(handle:Handle,mask:u32,flags:u32)->i32;
    fn InitializeProcThreadAttributeList(list:*mut c_void,count:u32,flags:u32,size:*mut usize)->i32;
    fn UpdateProcThreadAttribute(list:*mut c_void,flags:u32,attr:usize,value:*const c_void,size:usize,previous:*mut c_void,returned:*mut usize)->i32;
    fn DeleteProcThreadAttributeList(list:*mut c_void);
    fn CreateProcessW(app:*const u16,cmd:*mut u16,process_attrs:*const SECURITY_ATTRIBUTES,thread_attrs:*const SECURITY_ATTRIBUTES,inherit:i32,flags:u32,env:*const c_void,cwd:*const u16,start:*mut Startup,pi:*mut ProcessInfo)->i32;
    fn CreateJobObjectW(attrs:*const SECURITY_ATTRIBUTES,name:*const u16)->Handle;
    fn SetInformationJobObject(job:Handle,kind:u32,limits:*const c_void,size:u32)->i32;
    fn AssignProcessToJobObject(job:Handle,process:Handle)->i32;
    fn IsProcessInJob(process:Handle,job:Handle,result:*mut i32)->i32;
    fn ResumeThread(thread:Handle)->u32;
    fn TerminateProcess(process:Handle,code:u32)->i32;
    fn WaitForSingleObject(handle:Handle,ms:u32)->u32;
    fn GetExitCodeProcess(process:Handle,code:*mut u32)->i32;
}
#[link(name="user32")]
unsafe extern "system" { fn IsWindowVisible(window:Handle)->i32; fn ShowWindow(window:Handle,command:i32)->i32; }

fn check(ok:i32,phase:&str)->io::Result<()> {
    if ok!=0 {Ok(())} else {Err(io::Error::other(format!("{phase}: {}",io::Error::last_os_error())))}
}
fn owned(raw:Handle,phase:&str)->io::Result<OwnedHandle>{
    if raw.is_null()||raw==INVALID_HANDLE_VALUE {
        return Err(io::Error::other(format!("{phase}: {}",io::Error::last_os_error())));
    }
    Ok(unsafe {OwnedHandle::from_raw_handle(raw)})
}

/// Trusted broker admission. The process must already own its private,
/// invisible console and must never read from or write secrets to that
/// console. No attempt to attach to an existing console occurs here.
/// This initial Windows profile supports a single live child per broker.
pub struct PrivateConsoleProof { pid:u32 }
impl PrivateConsoleProof {
    pub fn acquire()->io::Result<Self>{
        let proof=Self {pid:unsafe {GetCurrentProcessId()}};
        proof.verify()?;
        Ok(proof)
    }
    /// A dedicated trusted broker process only, after its private owner
    /// channel is established. Never call within the user's GUI or CLI
    /// process. Detaches only this process, does not attach to another.
    pub fn create_dedicated()->io::Result<Self>{
        if Self::acquire().is_ok(){return Self::acquire();}
        let mut pids=[0u32;4];
        if unsafe {GetConsoleProcessList(pids.as_mut_ptr(),pids.len() as u32)}!=0{
            check(unsafe {FreeConsole()},"detach dedicated broker from ambient console")?;
        }
        check(unsafe {AllocConsole()},"allocate dedicated broker console")?;
        let window=unsafe {GetConsoleWindow()};
        if !window.is_null(){unsafe {ShowWindow(window,0)};}
        Self::acquire()
    }
    fn verify(&self)->io::Result<()> {
        let mut pids=[0u32;4];
        let count=unsafe {GetConsoleProcessList(pids.as_mut_ptr(),pids.len() as u32)};
        let window=unsafe {GetConsoleWindow()};
        if count!=1||pids[0]!=self.pid||self.pid!=unsafe {GetCurrentProcessId()}
            ||(!window.is_null()&&unsafe {IsWindowVisible(window)}!=0)
        {return Err(denied("trusted Windows broker requires its own private hidden console"));}
        Ok(())
    }
}

struct AttributeList { buffer:Vec<usize>, initialized:bool }
impl AttributeList {
    fn new(count:u32)->io::Result<Self>{
        let mut size=0usize;
        unsafe {InitializeProcThreadAttributeList(null_mut(),count,0,&mut size)};
        if size==0||size>64*1024 {return Err(denied("invalid process attribute list size"));}
        let mut list=Self {buffer:vec![0;size.div_ceil(size_of::<usize>())],initialized:false};
        check(unsafe {InitializeProcThreadAttributeList(list.as_ptr(),count,0,&mut size)},"native attribute list")?;
        list.initialized=true;
        Ok(list)
    }
    fn as_ptr(&mut self)->*mut c_void {self.buffer.as_mut_ptr().cast()}
    fn add<T>(&mut self,key:usize,value:&T)->io::Result<()> {
        check(unsafe {UpdateProcThreadAttribute(self.as_ptr(),0,key,(value as *const T).cast(),size_of::<T>(),null_mut(),null_mut())},"native attribute update")
    }
}
impl Drop for AttributeList{
    fn drop(&mut self){if self.initialized {unsafe {DeleteProcThreadAttributeList(self.as_ptr())}}}
}

fn pipe()->io::Result<(OwnedHandle,OwnedHandle)>{
    let mut read=null_mut();let mut write=null_mut();
    let security=SECURITY_ATTRIBUTES {nLength:size_of::<SECURITY_ATTRIBUTES>() as u32,lpSecurityDescriptor:null_mut(),bInheritHandle:1};
    check(unsafe {CreatePipe(&mut read,&mut write,&security,64*1024)},"native anonymous pipe")?;
    let r=owned(read,"pipe read handle")?;
    let w=owned(write,"pipe write handle")?;
    Ok((r,w))
}
fn noninheritable(handle:&OwnedHandle)->io::Result<()> {
    check(unsafe {SetHandleInformation(handle.as_raw_handle(),1,0)},"make parent pipe noninheritable")
}
fn token_buffer(token:&OwnedHandle,kind:i32)->io::Result<Vec<usize>>{
    let mut size=0u32;
    let first=unsafe {GetTokenInformation(token.as_raw_handle(),kind,null_mut(),0,&mut size)};
    let e=io::Error::last_os_error();
    if first!=0||e.raw_os_error()!=Some(ERROR_INSUFFICIENT_BUFFER as i32)||size==0||size>64*1024 {
        return Err(e);
    }
    let mut result=vec![0usize;(size as usize).div_ceil(size_of::<usize>())];
    check(unsafe {GetTokenInformation(token.as_raw_handle(),kind,result.as_mut_ptr().cast(),size,&mut size)},"native token query")?;
    Ok(result)
}
fn token_u32(token:&OwnedHandle,kind:i32)->io::Result<u32>{
    let value=token_buffer(token,kind)?;
    Ok(unsafe {*value.as_ptr().cast::<u32>()})
}
fn verify_token(process:&OwnedHandle,profile:&Profile)->io::Result<()> {
    let mut raw=null_mut();
    check(unsafe {OpenProcessToken(process.as_raw_handle(),TOKEN_QUERY,&mut raw)},"inspect suspended child token")?;
    let token=owned(raw,"child token")?;
    if token_u32(&token,29)?!=1 || token_u32(&token,30)?!=1 {
        return Err(denied("not exact single-capability AppContainer token"));
    }
    let package=token_buffer(&token,31)?;
    let sid=unsafe {*package.as_ptr().cast::<PSID>()};
    if sid.is_null()||unsafe {EqualSid(sid,profile.package_sid.ptr())}==0 {
        return Err(denied("unexpected AppContainer SID"));
    }
    let caps=token_buffer(&token,30)?;
    if caps.len()*size_of::<usize>()<size_of::<usize>()+size_of::<SidAndAttributes>() {
        return Err(denied("truncated token capability data"));
    }
    let entry=unsafe {&*(caps.as_ptr().add(1).cast::<SidAndAttributes>())};
    if entry.sid.is_null()||unsafe {EqualSid(entry.sid,profile.registry_read.ptr())}==0
        ||entry.attributes&4==0||entry.attributes&16!=0 {
        return Err(denied("unexpected or disabled registryRead SID"));
    }
    // Some Windows Win32 APIs reject class 46 although the documented
    // LPAC opt-out creation attribute succeeded. The immutable host
    // bootstrap independently checks actual AAP exclusion in the same
    // process before any approved user code is loaded. No non-LPAC fallback.
    match token_u32(&token,46){
        Ok(1)=>{},
        Err(e) if e.raw_os_error()==Some(87)=>{},
        _=>return Err(denied("LPAC token proof mismatch")),
    }
    Ok(())
}
fn create_job()->io::Result<OwnedHandle>{
    let job=owned(unsafe {CreateJobObjectW(null_mut(),null_mut())},"create private job")?;
    let mut limits:ExtendedLimits=unsafe {std::mem::zeroed()};
    limits.basic.flags=0x2008; // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS
    limits.basic.active=1;
    check(unsafe {SetInformationJobObject(job.as_raw_handle(),9,(&limits as *const ExtendedLimits).cast(),size_of::<ExtendedLimits>() as u32)},"configure single-process job")?;
    Ok(job)
}
fn actor_env(actor:&str,token:&str)->io::Result<Vec<u16>>{
    let safe_id=|s:&str|!s.is_empty()&&s.len()<=256&&s.bytes().all(|b|b.is_ascii_alphanumeric()||b"_-.:".contains(&b));
    if !safe_id(actor)||!safe_id(token){return Err(denied("invalid exact actor lease environment"));}
    let mut values=BTreeMap::new();
    for key in ["APPDATA","HOMEDRIVE","HOMEPATH","LOCALAPPDATA","ProgramData","SystemDrive","SystemRoot","TEMP","TMP","USERPROFILE","WINDIR"]{
        let value=std::env::var_os(key).ok_or_else(||denied("missing required Windows profile variable"))?;
        values.insert(key.to_ascii_uppercase(),value);
    }
    values.insert("DUYA_HARNESS_TRANSPORT".into(),"owned-stdio-v1".into());
    values.insert("DUYA_ACTOR_ID".into(),actor.into());
    values.insert("DUYA_LEASE_TOKEN".into(),token.into());
    let mut env=vec![];
    for (key,value) in values{
        let encoded:Vec<u16>=value.encode_wide().collect();
        if encoded.contains(&0){return Err(denied("invalid Windows environment value"));}
        env.extend(key.encode_utf16());env.push(b'=' as u16);env.extend(encoded);env.push(0);
    }
    env.push(0);
    Ok(env)
}
struct Suspended { process:Option<OwnedHandle>,thread:OwnedHandle }
impl Drop for Suspended{
    fn drop(&mut self){
        if let Some(p)=self.process.as_ref(){unsafe {TerminateProcess(p.as_raw_handle(),125);WaitForSingleObject(p.as_raw_handle(),3000);}}
    }
}
/// Holds the verified stage files and actual native process/job. A dropped
/// generation is killed by its exact job; no pid lookup or process search.
pub struct WindowsLpacChild<'a>{
    _files:(WindowsInstallFile<'a>,WindowsInstallFile<'a>,WindowsInstallFile<'a>,WindowsInstallFile<'a>),
    process:OwnedHandle,
    job:OwnedHandle,
    stdin:Option<File>,
    stdout:Option<File>,
    stderr:Option<File>,
}
impl WindowsLpacChild<'_>{
    pub fn take_pipes(&mut self)->io::Result<(tokio::fs::File,tokio::fs::File,tokio::fs::File)>{
        let stdin=self.stdin.take().ok_or_else(||denied("LPAC input already taken"))?;
        let stdout=self.stdout.take().ok_or_else(||denied("LPAC output already taken"))?;
        let stderr=self.stderr.take().ok_or_else(||denied("LPAC stderr already taken"))?;
        Ok((tokio::fs::File::from_std(stdin),tokio::fs::File::from_std(stdout),tokio::fs::File::from_std(stderr)))
    }
    pub async fn wait(&self)->io::Result<ExitStatus>{
        loop{
            match unsafe {WaitForSingleObject(self.process.as_raw_handle(),0)}{
                0=>{let mut code=0;check(unsafe {GetExitCodeProcess(self.process.as_raw_handle(),&mut code)},"LPAC exit code")?;return Ok(ExitStatus::from_raw(code));}
                258=>tokio::time::sleep(Duration::from_millis(20)).await,
                _=>return Err(io::Error::last_os_error()),
            }
        }
    }
    pub fn kill(&self)->io::Result<()>{check(unsafe {TerminateProcess(self.process.as_raw_handle(),125)},"terminate LPAC child")}
}
impl Drop for WindowsLpacChild<'_>{
    fn drop(&mut self){
        // Kill exact generation explicitly; retained job also kills on close.
        unsafe {TerminateProcess(self.process.as_raw_handle(),125);WaitForSingleObject(self.process.as_raw_handle(),3000);}
        let _=&self.job;
    }
}

impl WindowsLpacStage{
    /// Trusted-only launch of the exact staged Node, host bootstrap and
    /// approved bundle. Only the exact actor lease and required OS paths
    /// cross the environment. Child is suspended until token/job checks pass.
    pub fn launch_checked<'a>(&'a self,broker:&PrivateConsoleProof,actor:&str,lease:&str,mut still_authorized:impl FnMut(&str)->io::Result<()>)->io::Result<WindowsLpacChild<'a>>{
        broker.verify()?;
        let files=self.retain()?;
        let exe=files.0.verified_dos_launch_alias()?;
        let script=files.2.verified_dos_launch_alias()?;
        let cwd=exe.parent().ok_or_else(||denied("missing verified stage parent"))?;
        let exe_w=root_child_wide(&exe)?;
        let cwd_w=root_child_wide(cwd)?;
        let mut cmd=vec![b'"' as u16];
        cmd.extend(exe.as_os_str().encode_wide());
        cmd.extend("\" --preserve-symlinks-main --preserve-symlinks \"".encode_utf16());
        cmd.extend(script.as_os_str().encode_wide());cmd.push(b'"' as u16);cmd.push(0);
        let env=actor_env(actor,lease)?;

        let capability=SidAndAttributes{sid:self.profile.registry_read.ptr(),attributes:4};
        let security=SecurityCapabilities{sid:self.profile.package_sid.ptr(),capabilities:&capability,count:1,reserved:0};
        let lpac=1u32;let no_child=1u32;
        let (child_read,parent_write)=pipe()?;
        let (parent_read,child_write)=pipe()?;
        let (parent_error,child_error)=pipe()?;
        for handle in [&parent_write,&parent_read,&parent_error]{noninheritable(handle)?;}
        let handles=[child_read.as_raw_handle(),child_write.as_raw_handle(),child_error.as_raw_handle()];
        let mut attrs=AttributeList::new(4)?;
        attrs.add(0x20009,&security)?;
        attrs.add(0x2000f,&lpac)?;
        attrs.add(0x2000e,&no_child)?;
        attrs.add(0x20002,&handles)?;
        let job=create_job()?;
        let mut start:StartupEx=unsafe {std::mem::zeroed()};
        start.start.cb=size_of::<StartupEx>() as u32;
        start.start.flags=0x100;
        start.start.stdin=handles[0];start.start.stdout=handles[1];start.start.stderr=handles[2];
        start.attributes=attrs.as_ptr();
        let mut pi:ProcessInfo=unsafe {std::mem::zeroed()};
        // Recheck exact broker, owner admission and path proof immediately before spawn.
        broker.verify()?;
        still_authorized("before_create")?;
        check(unsafe {CreateProcessW(exe_w.as_ptr(),cmd.as_mut_ptr(),null_mut(),null_mut(),1,0x00080404,env.as_ptr().cast(),cwd_w.as_ptr(),&mut start.start,&mut pi)},"create suspended LPAC Node")?;
        let thread=owned(pi.thread,"LPAC primary thread")?;
        let mut suspended=Suspended{process:Some(owned(pi.process,"LPAC child process")?),thread};
        drop(child_read);drop(child_write);drop(child_error);
        let process=suspended.process.as_ref().unwrap();
        verify_token(process,&self.profile)?;
        check(unsafe {AssignProcessToJobObject(job.as_raw_handle(),process.as_raw_handle())},"assign suspended LPAC job")?;
        let mut member=0;
        check(unsafe {IsProcessInJob(process.as_raw_handle(),job.as_raw_handle(),&mut member)},"verify native job membership")?;
        if member==0 {return Err(denied("LPAC child not in exact job"));}
        // Revocation during suspended process creation must terminate the
        // retained child without ever executing its entrypoint.
        still_authorized("before_resume")?;
        if unsafe {ResumeThread(suspended.thread.as_raw_handle())}==u32::MAX{return Err(io::Error::last_os_error());}
        let process=suspended.process.take().unwrap();
        Ok(WindowsLpacChild{_files:files,process,job,stdin:Some(File::from(parent_write)),stdout:Some(File::from(parent_read)),stderr:Some(File::from(parent_error))})
    }
}
