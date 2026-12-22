//! A server endpoint confined to its Windows logon SID.
//!
//! The client can validate that a pipe belongs to the child it launched.
//! This is transport identity, not authorization to access an actor or a process sandbox.

use std::{
    ffi::c_void,
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::Child,
    ptr::{NonNull, null_mut},
    slice,
};

use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, PipeMode, ServerOptions,
};
use windows_sys::Win32::{
    Foundation::{ERROR_INSUFFICIENT_BUFFER, LocalFree},
    Security::{
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            SDDL_REVISION_1,
        },
        GetTokenInformation, SECURITY_ATTRIBUTES, TOKEN_GROUPS, TOKEN_QUERY, TokenLogonSid,
    },
    Storage::FileSystem::SECURITY_IDENTIFICATION,
    System::{
        Pipes::GetNamedPipeServerProcessId,
        Threading::{GetCurrentProcess, OpenProcessToken},
    },
};

use crate::windows_pipe_name;

struct LocalAllocation(NonNull<c_void>);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        // SAFETY: This is the original allocation returned by an Advapi32 conversion API.
        unsafe { LocalFree(self.0.as_ptr()) };
    }
}

fn invalid_token() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "missing Windows logon SID")
}

fn logon_sid() -> io::Result<String> {
    let mut raw = null_mut();
    // SAFETY: GetCurrentProcess returns a pseudo-handle; OpenProcessToken fills the out pointer.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if raw.is_null() {
        return Err(invalid_token());
    }
    // SAFETY: OpenProcessToken returned an owned token handle, not the pseudo-handle.
    let token = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut needed = 0u32;
    // SAFETY: A null buffer with zero length is the documented size query.
    let probe = unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenLogonSid,
            null_mut(),
            0,
            &mut needed,
        )
    };
    let probe_error = io::Error::last_os_error();
    if probe != 0 || probe_error.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) {
        return Err(invalid_token());
    }
    if (needed as usize) < size_of::<TOKEN_GROUPS>() || needed > 64 * 1024 {
        return Err(invalid_token());
    }
    // Win32 fills a structure containing a pointer; byte-vector alignment isn't sufficient.
    let mut aligned = vec![0usize; (needed as usize).div_ceil(size_of::<usize>())];
    // SAFETY: Aligned storage has at least the requested size; the token remains open.
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenLogonSid,
            aligned.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    if (needed as usize) < size_of::<TOKEN_GROUPS>() {
        return Err(invalid_token());
    }
    // SAFETY: A successful TokenLogonSid query returns an initialized TOKEN_GROUPS prefix.
    let groups = unsafe { &*aligned.as_ptr().cast::<TOKEN_GROUPS>() };
    if groups.GroupCount != 1 || groups.Groups[0].Sid.is_null() {
        return Err(invalid_token());
    }
    let mut raw_sid = null_mut();
    // SAFETY: The SID belongs to the live token information buffer; the out pointer is writable.
    if unsafe { ConvertSidToStringSidW(groups.Groups[0].Sid, &mut raw_sid) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let _sid = LocalAllocation(NonNull::new(raw_sid.cast()).ok_or_else(invalid_token)?);
    let mut len = 0;
    // SAFETY: ConvertSidToStringSidW returned an allocated, NUL-terminated UTF-16 string.
    while unsafe { *raw_sid.add(len) } != 0 {
        len += 1;
    }
    // SAFETY: This slice excludes the terminator and stays within the live allocation.
    let sid = String::from_utf16(unsafe { slice::from_raw_parts(raw_sid, len) })
        .map_err(|_| invalid_token())?;
    if !sid.starts_with("S-1-5-5-") || !sid[2..].bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Err(invalid_token());
    }
    Ok(sid)
}

/// Reserve one private listening instance. A name collision fails closed.
/// To serve sequential connections, retain the server and call `disconnect` after each peer.
pub fn bind_current_logon(suffix: &str) -> io::Result<NamedPipeServer> {
    let pipe = windows_pipe_name(suffix)?;
    let sid = logon_sid()?;
    let sddl: Vec<u16> = format!("D:P(A;;GA;;;{sid})")
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut raw_descriptor = null_mut();
    // SAFETY: The UTF-16 descriptor is NUL-terminated and the output pointer is writable.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut raw_descriptor,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let descriptor = LocalAllocation(NonNull::new(raw_descriptor).ok_or_else(invalid_token)?);
    let mut attrs = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0.as_ptr(),
        bInheritHandle: 0,
    };
    // SAFETY: attrs and its descriptor remain valid for synchronous CreateNamedPipeW.
    unsafe {
        ServerOptions::new()
            .pipe_mode(PipeMode::Byte)
            .first_pipe_instance(true)
            .max_instances(1)
            .reject_remote_clients(true)
            .create_with_security_attributes_raw(
                pipe,
                (&mut attrs as *mut SECURITY_ATTRIBUTES).cast(),
            )
    }
}

/// Connect only to the live daemon child owned by the caller. No protocol
/// bytes or actor credentials can be sent until Windows verifies the peer.
pub fn connect_to_child(suffix: &str, child: &mut Child) -> io::Result<NamedPipeClient> {
    let name = windows_pipe_name(suffix)?;
    ensure_child_is_live(child)?;
    let pipe = ClientOptions::new()
        .security_qos_flags(SECURITY_IDENTIFICATION)
        .open(name)?;
    let mut peer_id = 0;
    // SAFETY: The returned Tokio client owns a live named-pipe handle and peer_id is writable.
    if unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut peer_id) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if peer_id != child.id() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "named pipe is not owned by the launched child",
        ));
    }
    // The original Child owns the process handle throughout both checks. If
    // that process exited, never hand out this connection even if the PID matched.
    ensure_child_is_live(child)?;
    Ok(pipe)
}

fn ensure_child_is_live(child: &mut Child) -> io::Result<()> {
    if child.try_wait()?.is_some() {
        return Err(io::Error::new(
            io::ErrorKind::ConnectionAborted,
            "named-pipe server child exited",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use tokio::io::{AsyncBufReadExt, BufReader};

    const TEST_PIPE_ENV: &str = "DUYA_NATIVE_PIPE_TEST_SUFFIX";

    #[tokio::test]
    async fn child_fixture() {
        let Ok(suffix) = std::env::var(TEST_PIPE_ENV) else {
            return;
        };
        let mut server = bind_current_logon(&suffix).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            server.connect().await.unwrap();
            let mut request = String::new();
            BufReader::new(&mut server).read_line(&mut request).await.unwrap();
            assert_eq!(request, "{\"frame\":\"call\",\"id\":\"boot\",\"epoch\":null,\"op\":\"kernel.health\",\"payload\":{}}\n");
            server.write_all(b"{\"frame\":\"reply\",\"id\":\"boot\",\"ok\":true,\"result\":{\"protocol_version\":\"1\"}}\n").await.unwrap();
            // Acknowledge that the parent observed the reply before dropping the pipe.
            assert_eq!(server.read_u8().await.unwrap(), 1);
        }).await.expect("named-pipe child fixture timed out");
    }

    #[tokio::test]
    async fn authenticates_spawned_child_before_health_exchange() {
        let suffix = format!("{:032x}", (u128::from(std::process::id()) << 16) | 1);
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "windows::tests::child_fixture"])
            .env(TEST_PIPE_ENV, &suffix)
            .stdin(Stdio::null())
            .spawn()
            .unwrap();

        // Another listener in the same logon is still not the launched process.
        let wrong_suffix = format!("{:032x}", (u128::from(std::process::id()) << 16) | 2);
        let _wrong = bind_current_logon(&wrong_suffix).unwrap();
        let result = tokio::time::timeout(std::time::Duration::from_secs(7), async {
            let wrong = connect_to_child(&wrong_suffix, &mut child).unwrap_err();
            assert_eq!(wrong.kind(), io::ErrorKind::PermissionDenied);
            let mut pipe = loop {
                match connect_to_child(&suffix, &mut child) {
                    Ok(pipe) => break pipe,
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                    }
                    Err(err) => panic!("connecting to child: {err}"),
                }
            };
            pipe.write_all(b"{\"frame\":\"call\",\"id\":\"boot\",\"epoch\":null,\"op\":\"kernel.health\",\"payload\":{}}\n").await.unwrap();
            let mut response = String::new();
            BufReader::new(&mut pipe).read_line(&mut response).await.unwrap();
            assert_eq!(response, "{\"frame\":\"reply\",\"id\":\"boot\",\"ok\":true,\"result\":{\"protocol_version\":\"1\"}}\n");
            pipe.write_u8(1).await.unwrap();
        }).await;
        if result.is_err() {
            let _ = child.kill();
        }
        let status = child.wait().unwrap();
        result.expect("child health exchange timed out");
        assert!(status.success());
    }
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::windows::named_pipe::ClientOptions,
    };

    #[tokio::test]
    async fn exchanges_bytes_with_same_logon_and_rejects_duplicate_listener() {
        // The process owns this unique test suffix; the production launcher must use random bytes.
        let suffix = format!("{:032x}", std::process::id());
        let mut server = bind_current_logon(&suffix).unwrap();
        assert!(bind_current_logon(&suffix).is_err());
        let mut client = ClientOptions::new()
            .open(windows_pipe_name(&suffix).unwrap())
            .unwrap();

        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            server.connect().await.unwrap();
            client.write_all(b"ping").await.unwrap();
            let mut bytes = [0; 4];
            server.read_exact(&mut bytes).await.unwrap();
            assert_eq!(&bytes, b"ping");
        })
        .await
        .expect("local named-pipe exchange timed out");
    }
}
