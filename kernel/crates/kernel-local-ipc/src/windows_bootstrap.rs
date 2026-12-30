//! Parent-owned Windows bridge startup. No endpoint, process ID, or process
//! handle is accepted from a Provider registration or network connection.

use std::{
    fmt::Write as _,
    io::{self, Read, Write},
    os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle},
    process::{Child, Command, Stdio},
    ptr::null_mut,
    time::Duration,
};

use tokio::{
    net::windows::named_pipe::NamedPipeServer,
    time::{Instant, sleep, timeout_at},
};
use windows_sys::Win32::{
    Foundation::{DuplicateHandle, FILETIME, INVALID_HANDLE_VALUE, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT},
    Security::Cryptography::{BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom},
    Storage::FileSystem::{FILE_TYPE_PIPE, GetFileType, SYNCHRONIZE},
    System::{
        Console::{GetStdHandle, STD_INPUT_HANDLE},
        Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS},
        Threading::{
            GetCurrentProcess, GetCurrentProcessId, GetProcessId, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, TerminateProcess, WaitForSingleObject,
        },
    },
};

use crate::windows::{bind_current_logon, verify_connected_client};

const MAGIC: &[u8; 8] = b"DUYABR01";
const BOOTSTRAP_LENGTH: usize = 32;

/// Lifecycle fence for the scoped native owner relay's actual OS creator.
/// The anonymous stdin pipe alone is insufficient if an abruptly killed
/// Electron Main leaves another Chromium process holding a duplicate.
/// This is NOT an authorization claim: installed publisher, exact private
/// bridge, per-session approval and Actor gates are checked independently.
/// No caller-controlled PID or process termination request is accepted.
pub fn exit_with_immediate_parent() -> io::Result<()> {
    let parent = immediate_parent_handle()?;
    std::thread::Builder::new().name("duya-owner-parent-lifetime".into()).spawn(move || {
        // A non-inheritable, retained process handle cannot be changed by
        // PID reuse after acquisition. Unlike tokio's blocking stdin task,
        // this watchdog is not tied to any inherited pipe being closed.
        let _=unsafe { WaitForSingleObject(parent.as_raw_handle(), u32::MAX) };
        // The owner is gone (or the wait failed). Exiting the relay closes
        // all OS handles; the real native child retains a duplicate handle
        // to THIS relay and independently revokes its whole generation.
        // No clean RPC receipt is claimed on this abrupt path.
        // Terminate only this relay, not its creator or any PID from the
        // snapshot. Avoid runtime/CRT shutdown waiting on a stuck pipe.
        unsafe{TerminateProcess(GetCurrentProcess(),125);}
        std::process::abort();
    })?;
    Ok(())
}

fn creation_ticks(handle:windows_sys::Win32::Foundation::HANDLE)->io::Result<u64>{
    let mut created:FILETIME=unsafe{std::mem::zeroed()};
    let mut exited:FILETIME=unsafe{std::mem::zeroed()};
    let mut kernel:FILETIME=unsafe{std::mem::zeroed()};
    let mut user:FILETIME=unsafe{std::mem::zeroed()};
    if unsafe{GetProcessTimes(handle,&mut created,&mut exited,&mut kernel,&mut user)}==0{return Err(io::Error::last_os_error());}
    Ok(((created.dwHighDateTime as u64)<<32)|created.dwLowDateTime as u64)
}
fn immediate_parent_handle()->io::Result<OwnedHandle>{
    let pid=unsafe{GetCurrentProcessId()};
    let snapshot=unsafe{CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS,0)};
    if snapshot==INVALID_HANDLE_VALUE||snapshot.is_null(){return Err(io::Error::last_os_error());}
    let snapshot=unsafe{OwnedHandle::from_raw_handle(snapshot)};
    let mut entry:PROCESSENTRY32W=unsafe{std::mem::zeroed()};
    entry.dwSize=std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut ok=unsafe{Process32FirstW(snapshot.as_raw_handle(),&mut entry)};
    let mut found=None;
    while ok!=0 {
        if entry.th32ProcessID==pid{found=Some(entry.th32ParentProcessID);break;}
        ok=unsafe{Process32NextW(snapshot.as_raw_handle(),&mut entry)};
    }
    let parent_pid=found.filter(|p|*p!=0&&*p!=pid).ok_or_else(||io::Error::other("actual scoped owner creator unavailable"))?;
    let raw=unsafe{OpenProcess(SYNCHRONIZE|PROCESS_QUERY_LIMITED_INFORMATION,0,parent_pid)};
    if raw.is_null(){return Err(io::Error::last_os_error());}
    let parent=unsafe{OwnedHandle::from_raw_handle(raw)};
    if unsafe{GetProcessId(parent.as_raw_handle())}!=parent_pid||creation_ticks(parent.as_raw_handle())? >= creation_ticks(unsafe{GetCurrentProcess()})?||
        unsafe{WaitForSingleObject(parent.as_raw_handle(),0)}!=WAIT_TIMEOUT{
        return Err(io::Error::other("actual scoped owner creator exited or PID was reused"));
    }
    Ok(parent)
}


/// Owns both the only eligible bridge process and its fresh endpoint suffix.
/// Trusted host code must select the bridge binary and arguments; this method
/// does not make an untrusted command safe to launch.
pub struct TrustedBridge {
    child: Child,
    suffix: String,
}

impl TrustedBridge {
    pub fn spawn(mut command: Command) -> io::Result<Self> {
        let mut nonce = [0u8; 16];
        // SAFETY: The system RNG writes only into the live out-buffer.
        let status = unsafe {
            BCryptGenRandom(
                null_mut(),
                nonce.as_mut_ptr(),
                nonce.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status < 0 {
            return Err(io::Error::other(format!(
                "Windows bridge nonce generation failed: {status:#x}"
            )));
        }

        let child = command.stdin(Stdio::piped()).spawn()?;
        let mut bridge = Self {
            child,
            suffix: suffix(&nonce),
        };
        let mut remote_owner = null_mut();
        // SAFETY: The live Child owns the actual process handle. The owner proxy
        // created by this call is valid *only inside the child* and is not inheritable.
        // Using the current-process pseudo-handle as source duplicates a real handle.
        let duplicated = unsafe {
            let owner = GetCurrentProcess();
            DuplicateHandle(
                owner,
                owner,
                bridge.child.as_raw_handle(),
                &mut remote_owner,
                SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                0,
                0,
            )
        };
        if duplicated == 0 {
            return Err(io::Error::last_os_error());
        }
        if remote_owner.is_null() {
            return Err(io::Error::other(
                "Windows returned a null bridge owner handle",
            ));
        }
        let mut packet = [0u8; BOOTSTRAP_LENGTH];
        packet[..8].copy_from_slice(MAGIC);
        packet[8..16].copy_from_slice(&(remote_owner as usize as u64).to_le_bytes());
        packet[16..].copy_from_slice(&nonce);
        let mut input = bridge
            .child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("private Windows bridge stdin was not created"))?;
        input.write_all(&packet)?;
        drop(input);
        Ok(bridge)
    }

    /// Observe the actual retained child independently of the exchange lock.
    /// The returned future resolves on child exit or OS monitoring failure.
    pub fn child_exit_watch(
        &self,
    ) -> io::Result<impl Future<Output = io::Result<()>> + Send + 'static> {
        let child = self.child.as_handle().try_clone_to_owned()?;
        Ok(async move {
            loop {
                // SAFETY: The owned handle identifies the original subprocess.
                match unsafe { WaitForSingleObject(child.as_raw_handle(), 0) } {
                    WAIT_TIMEOUT => sleep(Duration::from_millis(50)).await,
                    WAIT_OBJECT_0 => return Ok(()),
                    WAIT_FAILED => return Err(io::Error::last_os_error()),
                    _ => return Err(io::Error::other("unexpected Windows child wait result")),
                }
            }
        })
    }

    /// The endpoint and retained Child must remain paired for every identity check.
    pub fn connection_parts(&mut self) -> (&str, &mut Child) {
        (&self.suffix, &mut self.child)
    }
}

impl Drop for TrustedBridge {
    fn drop(&mut self) {
        // If boot fails after Windows duplicated the owner, shutting down the
        // child also releases that copy. No remotely supplied PIDs are killed.
        if self.child.kill().is_ok() {
            let _ = self.child.wait();
        }
    }
}

/// Server reserved to this logon's ACL, then additionally tied to the original
/// launcher process. Bind/open is not equivalent to actor authorization.
pub struct AuthenticatedBridgeServer {
    server: NamedPipeServer,
    owner: OwnedHandle,
}

impl AuthenticatedBridgeServer {
    /// Called by the private native bridge entrypoint, not a public command
    /// handler carrying caller-controlled bytes. The owning launcher sets
    /// anonymous standard input and duplicates the process handle into us.
    pub fn from_inherited_stdin() -> io::Result<Self> {
        // SAFETY: GetStdHandle does not transfer ownership of standard input.
        let stdin = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
        if stdin.is_null() || stdin == INVALID_HANDLE_VALUE {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "missing Windows bridge stdin",
            ));
        }
        // SAFETY: This checks the handle type without changing its ownership.
        if unsafe { GetFileType(stdin) } != FILE_TYPE_PIPE {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Windows bridge stdin is not a pipe",
            ));
        }
        let mut packet = [0u8; BOOTSTRAP_LENGTH];
        io::stdin().lock().read_exact(&mut packet)?;
        let (handle_bits, nonce) = parse_packet(packet)?;
        let raw = handle_bits as *mut std::ffi::c_void;
        // SAFETY: This is a read-only Win32 validity/type query. Never take
        // ownership of a handle that does not name a process.
        if unsafe { GetProcessId(raw) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: The private launcher handed off a newly duplicated, real
        // process handle in this child rather than a pseudo-handle.
        let owner = unsafe { OwnedHandle::from_raw_handle(raw) };
        ensure_owner_live(&owner)?;
        let server = bind_current_logon(&suffix(&nonce))?;
        Ok(Self { server, owner })
    }

    /// Monitor the original owner independently while a verified pipe is
    /// actively serving requests, including if another process duplicated it.
    pub fn owner_exit_watch(&self) -> io::Result<impl Future<Output = io::Result<()>> + Send + 'static> {
        let owner = self.owner.as_handle().try_clone_to_owned()?;
        Ok(async move { wait_for_owner_loss(&owner).await })
    }

    /// On success a stream is tied to the live launcher before any reads.
    /// Do not retry an operation whose response could have been lost.
    pub async fn accept(&mut self, deadline: Instant) -> io::Result<&mut NamedPipeServer> {
        ensure_owner_live(&self.owner)?;
        if Instant::now() >= deadline {
            return Err(accept_timeout());
        }
        timeout_at(deadline, async {
            tokio::select! {
                biased;
                result = wait_for_owner_loss(&self.owner) => result,
                result = self.server.connect() => result,
            }
        })
        .await
        .map_err(|_| accept_timeout())??;
        if Instant::now() >= deadline {
            self.server.disconnect()?;
            return Err(accept_timeout());
        }
        if let Err(err) = verify_connected_client(&self.server, self.owner.as_handle()) {
            self.server.disconnect()?;
            return Err(err);
        }
        Ok(&mut self.server)
    }

    /// Transfer a single, already verified persistent owner connection.
    /// No constructor accepts a raw pipe or caller-supplied identity.
    pub async fn accept_owned(mut self, deadline: Instant) -> io::Result<VerifiedOwnerStream> {
        self.accept(deadline).await?;
        Ok(VerifiedOwnerStream {
            server: self.server,
            owner: self.owner,
        })
    }

    /// The service must close each one-shot exchange before accepting again.
    pub fn disconnect(&mut self) -> io::Result<()> {
        self.server.disconnect()
    }
}

/// Runtime capability proving the connected pipe was checked against the
/// retained native launcher process, before any wire bytes were read.
pub struct VerifiedOwnerStream {
    server: NamedPipeServer,
    owner: OwnedHandle,
}

impl VerifiedOwnerStream {
    /// The watch retains the original process handle and resolves on loss.
    /// A consumer serving a persistent connection must act on this future.
    pub fn into_connection(
        self,
    ) -> (
        NamedPipeServer,
        impl Future<Output = io::Result<()>> + Send + 'static,
    ) {
        let Self { server, owner } = self;
        (server, async move { wait_for_owner_loss(&owner).await })
    }
}

fn accept_timeout() -> io::Error {
    io::Error::new(
        io::ErrorKind::TimedOut,
        "Windows bridge accept deadline elapsed",
    )
}

fn ensure_owner_live(owner: &OwnedHandle) -> io::Result<()> {
    // SAFETY: The OwnedHandle stays live, identifies a process, and the wait is nonblocking.
    match unsafe { WaitForSingleObject(owner.as_raw_handle(), 0) } {
        WAIT_TIMEOUT => Ok(()),
        WAIT_FAILED => Err(io::Error::last_os_error()),
        WAIT_OBJECT_0 => Err(io::Error::new(
            io::ErrorKind::ConnectionAborted,
            "Windows bridge owner exited",
        )),
        _ => Err(io::Error::other("unexpected owner process wait result")),
    }
}

async fn wait_for_owner_loss(owner: &OwnedHandle) -> io::Result<()> {
    loop {
        ensure_owner_live(owner)?;
        sleep(Duration::from_millis(50)).await;
    }
}

fn suffix(nonce: &[u8; 16]) -> String {
    let mut result = String::with_capacity(32);
    for byte in nonce {
        write!(result, "{byte:02x}").expect("format into String");
    }
    result
}

fn parse_packet(packet: [u8; BOOTSTRAP_LENGTH]) -> io::Result<(usize, [u8; 16])> {
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid Windows bridge bootstrap",
        )
    };
    if &packet[..8] != MAGIC {
        return Err(invalid());
    }
    let value = u64::from_le_bytes(packet[8..16].try_into().expect("fixed handle field"));
    // Reject null, negative and pseudo-handle values. Only a newly duplicated
    // ordinary handle is meaningful here.
    let handle = usize::try_from(value).map_err(|_| invalid())?;
    if handle == 0 || handle > isize::MAX as usize {
        return Err(invalid());
    }
    Ok((handle, packet[16..].try_into().expect("fixed nonce field")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // The marker only selects this test harness mode. It supplies no
    // handle, endpoint, capability, or trusted value.
    const FIXTURE: &str = "DUYA_WINDOWS_BOOTSTRAP_FIXTURE";

    #[test]
    fn bootstrap_packet_rejects_invalid_handle_and_version() {
        let mut packet = [0; BOOTSTRAP_LENGTH];
        assert!(parse_packet(packet).is_err());
        packet[..8].copy_from_slice(MAGIC);
        assert!(parse_packet(packet).is_err());
        packet[8..16].copy_from_slice(&u64::MAX.to_le_bytes());
        assert!(parse_packet(packet).is_err());
        packet[8..16].copy_from_slice(&32u64.to_le_bytes());
        packet[16..].fill(0xab);
        assert_eq!(parse_packet(packet).unwrap(), (32, [0xab; 16]));
        assert_eq!(suffix(&[0xab; 16]), "abababababababababababababababab");
    }

    #[tokio::test]
    async fn bridge_fixture() {
        if std::env::var_os(FIXTURE).is_none() {
            return;
        }
        let mut bridge = AuthenticatedBridgeServer::from_inherited_stdin().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        timeout_at(deadline, async {
            let stream = bridge.accept(deadline).await.unwrap();
            assert_eq!(stream.read_u8().await.unwrap(), 23);
            stream.write_u8(42).await.unwrap();
            assert_eq!(stream.read_u8().await.unwrap(), 1);
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn spawned_bridge_validates_owner_and_child() {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", "windows_bootstrap::tests::bridge_fixture"])
            .env(FIXTURE, "1");
        let mut bridge = TrustedBridge::spawn(command).unwrap();
        let (suffix, child) = bridge.connection_parts();
        let deadline = Instant::now() + Duration::from_secs(10);
        timeout_at(deadline, async {
            let mut stream = crate::windows::connect_to_child_until(suffix, child, deadline)
                .await
                .unwrap();
            stream.write_u8(23).await.unwrap();
            assert_eq!(stream.read_u8().await.unwrap(), 42);
            stream.write_u8(1).await.unwrap();
        })
        .await
        .unwrap();
        let status = timeout_at(deadline, async {
            loop {
                if let Some(status) = child.try_wait().unwrap() {
                    break status;
                }
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("Windows bridge fixture did not exit");
        assert!(status.success());
    }
}
