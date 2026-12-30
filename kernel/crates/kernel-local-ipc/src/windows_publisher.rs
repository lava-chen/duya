//! Native Authenticode verification and explicit publisher identity.
//! This module never imports trust roots, reads pins from profiles, or
//! chooses a publisher from an artifact. A product caller must supply a
//! separately authorized pin and retain the installation hierarchy and file
//! through verification and process spawn. No Serve caller is enabled yet.

use std::{
    ffi::CStr,
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    mem::size_of,
    os::windows::io::AsRawHandle,
    ptr::{null, null_mut},
    slice,
};
use sha2::{Digest, Sha256};
use windows_sys::Win32::{
    Storage::FileSystem::{GetFileType, GetFinalPathNameByHandleW, FILE_TYPE_DISK, VOLUME_NAME_GUID},
    Foundation::{HANDLE, INVALID_HANDLE_VALUE},
    Security::Cryptography::Catalog::{
        CryptCATAdminAcquireContext2, CryptCATAdminCalcHashFromFileHandle2,
        CryptCATAdminReleaseContext, CryptCATClose, CryptCATEnumerateMember, CryptCATOpen,
    },
    Security::WinTrust::{
        WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO, WINTRUST_CATALOG_INFO,
        WTD_CHOICE_CATALOG, WTD_CHOICE_FILE, WTD_DISABLE_MD2_MD4, WTD_REVOKE_WHOLECHAIN,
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
    verify_state(&mut state, approved)
}

/// The provider state keeps all inspected certificate bytes valid until
/// its owner closes it. Callers construct one exact FILE or CATALOG subject.
fn verify_state(state: &mut TrustState, approved: &[PublisherFingerprint]) -> io::Result<PublisherFingerprint> {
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

struct CatalogAdmin(isize);
impl Drop for CatalogAdmin {
    fn drop(&mut self) {
        unsafe { CryptCATAdminReleaseContext(self.0, 0); }
    }
}
struct CatalogHandle(HANDLE);
impl Drop for CatalogHandle {
    fn drop(&mut self) {
        unsafe { CryptCATClose(self.0); }
    }
}

fn exact_manifest_hash(manifest: &File) -> io::Result<PublisherFingerprint> {
    let mut clone = manifest.try_clone()?;
    clone.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    (&mut clone).take(16 * 1024 + 1).read_to_end(&mut bytes)?;
    clone.seek(SeekFrom::Start(0))?;
    if bytes.is_empty() || bytes.len() > 16 * 1024 {
        return Err(denied("invalid signed provider manifest size"));
    }
    Ok(Sha256::digest(bytes).into())
}

fn find_catalog_tag(path: &[u16], digest: &PublisherFingerprint) -> io::Result<Vec<u16>> {
    // The catalog file is already retained open by the caller. CryptCATOpen
    // reads that protected name; it is never added to a machine catalog store.
    let catalog = unsafe { CryptCATOpen(path.as_ptr(), 0, 0, 0, 0) };
    if catalog.is_null() || catalog == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let catalog = CatalogHandle(catalog);
    let mut previous = null_mut();
    let mut tag = None;
    // A package catalog should only contain the manifest, but allow a small
    // finite set of other members. No arbitrary catalog scanning.
    for _ in 0..65 {
        let member = unsafe { CryptCATEnumerateMember(catalog.0, previous) };
        if member.is_null() {
            return tag.ok_or_else(|| denied("signed catalog has no exact manifest member"));
        }
        previous = member;
        // SAFETY: descriptors are held by the open OS catalog context.
        unsafe {
            let indirect = (*member).pIndirectData;
            if indirect.is_null() {
                continue;
            }
            let value = &(*indirect).Digest;
            let oid = (*indirect).DigestAlgorithm.pszObjId;
            if oid.is_null() || CStr::from_ptr(oid.cast()).to_bytes() != b"2.16.840.1.101.3.4.2.1"
                || value.cbData != 32 || value.pbData.is_null()
                || slice::from_raw_parts(value.pbData, 32) != digest
            {
                continue;
            }
            let raw_tag = (*member).pwszReferenceTag;
            if raw_tag.is_null() || tag.is_some() {
                return Err(denied("missing or ambiguous signed catalog member tag"));
            }
            let mut units = Vec::new();
            for i in 0..256 {
                let unit = *raw_tag.add(i);
                units.push(unit);
                if unit == 0 {
                    break;
                }
            }
            if units.len() < 2 || units.last() != Some(&0) {
                return Err(denied("invalid signed catalog member tag"));
            }
            tag = Some(units);
        }
    }
    Err(denied("signed catalog contains too many members"))
}

/// Authorize the exact ordinary manifest bytes against a separately retained
/// publisher-signed catalog. The subject must hash as a flat SHA-256 file,
/// not a PE/SIP with excluded bytes. Both the signed catalog itself and the
/// exact membership trust receipt must agree on the approved signer.
/// This authenticates the manifest that subsequently lists every exact
/// artifact digest; it does not run any package or import a catalog.
pub fn verify_pinned_catalog_manifest(
    catalog: &File,
    manifest: &File,
    approved: &[PublisherFingerprint],
) -> io::Result<PublisherFingerprint> {
    if approved.is_empty() || catalog.metadata()?.len() > 4 * 1024 * 1024 {
        return Err(denied("missing approved publisher or oversized catalog"));
    }
    let catalog_path = final_file_name(catalog)?;
    let member_path = final_file_name(manifest)?;
    let signer = verify_pinned_authenticode(catalog, approved)?;
    let digest = exact_manifest_hash(manifest)?;
    let mut admin = 0_isize;
    let algorithm: Vec<u16> = "SHA256".encode_utf16().chain([0]).collect();
    if unsafe { CryptCATAdminAcquireContext2(&mut admin, null(), algorithm.as_ptr(), null(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let admin = CatalogAdmin(admin);
    let mut calculated = [0_u8; 32];
    let mut length = calculated.len() as u32;
    if unsafe { CryptCATAdminCalcHashFromFileHandle2(
        admin.0, manifest.as_raw_handle(), &mut length, calculated.as_mut_ptr(), 0,
    ) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if length != 32 || calculated != digest {
        return Err(denied("catalog member digest does not cover exact manifest bytes"));
    }
    let tag = find_catalog_tag(&catalog_path, &digest)?;
    let mut info = WINTRUST_CATALOG_INFO {
        cbStruct: size_of::<WINTRUST_CATALOG_INFO>() as u32,
        dwCatalogVersion: 0,
        pcwszCatalogFilePath: catalog_path.as_ptr(),
        pcwszMemberTag: tag.as_ptr(),
        pcwszMemberFilePath: member_path.as_ptr(),
        hMemberFile: manifest.as_raw_handle(),
        pbCalculatedFileHash: calculated.as_mut_ptr(),
        cbCalculatedFileHash: length,
        pcCatalogContext: null_mut(),
        hCatAdmin: admin.0,
    };
    let mut state = TrustState {
        data: WINTRUST_DATA {
            cbStruct: size_of::<WINTRUST_DATA>() as u32,
            dwUIChoice: WTD_UI_NONE,
            fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
            dwUnionChoice: WTD_CHOICE_CATALOG,
            Anonymous: WINTRUST_DATA_0 { pCatalog: &mut info },
            dwStateAction: WTD_STATEACTION_VERIFY,
            dwProvFlags: WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT | WTD_DISABLE_MD2_MD4,
            ..Default::default()
        },
    };
    let member_signer = verify_state(&mut state, &[signer])?;
    // Reset the shared Windows file pointer before handing this manifest to
    // the subsequent exact artifact hash reader.
    manifest.try_clone()?.seek(SeekFrom::Start(0))?;
    Ok(member_signer)
}
