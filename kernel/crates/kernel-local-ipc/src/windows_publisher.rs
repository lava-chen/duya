//! Native Authenticode verification and explicit publisher identity.
//! This module never imports trust roots, reads pins from profiles, or
//! chooses a publisher from an artifact. A product caller must supply a
//! separately authorized pin and retain the installation hierarchy and file
//! through verification and process spawn. No Serve caller is enabled yet.

use std::{
    ffi::CStr,
    fs::File,
    io,
    mem::size_of,
    os::windows::io::AsRawHandle,
    ptr::null_mut,
    slice,
};
use sha2::{Digest, Sha256};
use windows_sys::Win32::{
    Storage::FileSystem::{GetFileType, GetFinalPathNameByHandleW, FILE_TYPE_DISK, VOLUME_NAME_GUID},
    Security::WinTrust::{
        WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO,
        WTD_CHOICE_FILE, WTD_DISABLE_MD2_MD4, WTD_REVOKE_WHOLECHAIN,
        WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY,
        WTD_UI_NONE, WTHelperGetProvCertFromChain, WTHelperGetProvSignerFromChain,
        WTHelperProvDataFromStateData, WinVerifyTrust,
    },
};

pub type PublisherFingerprint = [u8; 32];

fn denied(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, message)
}

fn final_file_name(file: &File) -> io::Result<Vec<u16>> {
    if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK || !file.metadata()?.is_file() {
        return Err(denied("publisher verification requires an ordinary disk file"));
    }
    // Use the live file identity, not an arbitrary string paired with this
    // handle. The host additionally retains every ancestor and the file itself.
    let mut buffer = vec![0_u16; 32_768];
    let n = unsafe { GetFinalPathNameByHandleW(
        file.as_raw_handle(), buffer.as_mut_ptr(), buffer.len() as u32, VOLUME_NAME_GUID,
    ) };
    if n == 0 {
        return Err(io::Error::last_os_error());
    }
    if n as usize >= buffer.len() {
        return Err(denied("publisher path exceeds bound"));
    }
    buffer.truncate(n as usize + 1);
    Ok(buffer)
}

struct TrustState {
    data: WINTRUST_DATA,
}

impl Drop for TrustState {
    fn drop(&mut self) {
        if !self.data.hWVTStateData.is_null() {
            self.data.dwStateAction = WTD_STATEACTION_CLOSE;
            // Close releases all provider-owned pointers, including signer certificate.
            unsafe {
                WinVerifyTrust(
                    null_mut(),
                    &mut WINTRUST_ACTION_GENERIC_VERIFY_V2.clone(),
                    (&mut self.data as *mut WINTRUST_DATA).cast(),
                );
            }
        }
    }
}

/// Require both system Authenticode trust and the exact SHA-256 fingerprint
/// of the *verified* signer leaf certificate (DER). The caller must hold an
/// approved pin separately from the unverified file's data or configuration.
/// There is no default, "any trusted signer" mode, downgrade, or trust-store
/// mutation. Verification of a PE does NOT authenticate adjacent JS/JSON;
/// a signed manifest/catalog must separately authenticate that payload.
pub fn verify_pinned_authenticode(
    file: &File,
    approved: &[PublisherFingerprint],
) -> io::Result<PublisherFingerprint> {
    if approved.is_empty() {
        return Err(denied("no approved Windows publisher fingerprint"));
    }
    let path = final_file_name(file)?;
    let mut info = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: path.as_ptr(),
        hFile: file.as_raw_handle(),
        pgKnownSubject: null_mut(),
    };
    let mut state = TrustState {
        data: WINTRUST_DATA {
            cbStruct: size_of::<WINTRUST_DATA>() as u32,
            dwUIChoice: WTD_UI_NONE,
            fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
            dwUnionChoice: WTD_CHOICE_FILE,
            Anonymous: WINTRUST_DATA_0 { pFile: &mut info },
            dwStateAction: WTD_STATEACTION_VERIFY,
            dwProvFlags: WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT | WTD_DISABLE_MD2_MD4,
            ..Default::default()
        },
    };
    // SAFETY: All input pointers are live until the state is closed. The
    // original handle remains borrowed throughout; we never close it.
    let status = unsafe {
        WinVerifyTrust(
            null_mut(),
            &mut WINTRUST_ACTION_GENERIC_VERIFY_V2.clone(),
            (&mut state.data as *mut WINTRUST_DATA).cast(),
        )
    };
    // WinVerifyTrust returns LONG, not HRESULT. Only exact zero is success.
    if status != 0 {
        return Err(denied(&format!("Windows Authenticode trust failed ({status:#x})")));
    }
    // SAFETY: successful VERIFY returned provider-owned evidence valid until
    // CLOSE. Reject absent/ambiguous signer evidence; don't search certificates
    // embedded in a file and accidentally pin a non-signing certificate.
    let fingerprint = unsafe {
        let provider = WTHelperProvDataFromStateData(state.data.hWVTStateData);
        if provider.is_null() || (*provider).csSigners != 1 {
            return Err(denied("missing or ambiguous verified signer chain"));
        }
        let signer = WTHelperGetProvSignerFromChain(provider, 0, 0, 0);
        if signer.is_null() || (*signer).dwError != 0 || (*signer).psSigner.is_null() {
            return Err(denied("invalid verified signer"));
        }
        let hash_oid = (*(*signer).psSigner).HashAlgorithm.pszObjId;
        if hash_oid.is_null() || !matches!(CStr::from_ptr(hash_oid.cast()).to_bytes(),
            b"2.16.840.1.101.3.4.2.1" | b"2.16.840.1.101.3.4.2.2" | b"2.16.840.1.101.3.4.2.3")
        {
            return Err(denied("publisher signature requires SHA-256 or stronger"));
        }
        let leaf = WTHelperGetProvCertFromChain(signer, 0);
        if leaf.is_null() || (*leaf).pCert.is_null() {
            return Err(denied("missing verified publisher leaf certificate"));
        }
        let cert = &*(*leaf).pCert;
        if cert.pbCertEncoded.is_null() || cert.cbCertEncoded == 0 || cert.cbCertEncoded > 1024 * 1024 {
            return Err(denied("invalid verified publisher certificate bytes"));
        }
        Sha256::digest(slice::from_raw_parts(cert.pbCertEncoded, cert.cbCertEncoded as usize)).into()
    };
    if !approved.contains(&fingerprint) {
        return Err(denied("verified Windows signer is not an approved publisher"));
    }
    Ok(fingerprint)
}
