#![cfg(windows)]

//! Real Authenticode receipts from disposable CI-only certificate fixtures.
//! The production library has no fixture certificate or default pin.
use kernel_local_ipc::windows_publisher::{verify_pinned_authenticode, verify_pinned_catalog_manifest, PublisherFingerprint};
use std::{fs::{File, OpenOptions}, os::windows::fs::OpenOptionsExt, path::Path};
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

fn held(path: &Path) -> File {
    OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).open(path).unwrap()
}

fn pin(value: &str) -> PublisherFingerprint {
    assert_eq!(value.len(), 64);
    let mut out = [0_u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[2*i..2*i+2], 16).unwrap();
    }
    out
}

#[test]
#[ignore = "requires disposable native CI Authenticode fixtures"]
fn native_trust_and_exact_publisher_pin() {
    let root = std::path::PathBuf::from(std::env::var_os("DUYA_TEST_PUBLISHER_FIXTURES").expect("fixture directory"));
    let trusted = pin(&std::env::var("DUYA_TEST_PUBLISHER_PIN").expect("CI fixture certificate pin"));
    let untrusted = pin(&std::env::var("DUYA_TEST_UNTRUSTED_PIN").expect("CI untrusted certificate pin"));
    let signed = held(&root.join("signed.exe"));
    assert_eq!(verify_pinned_authenticode(&signed, &[trusted]).unwrap(), trusted);
    assert!(verify_pinned_authenticode(&signed, &[]).is_err());
    assert!(verify_pinned_authenticode(&signed, &[untrusted]).is_err());
    assert!(verify_pinned_authenticode(&held(&root.join("unsigned.exe")), &[trusted]).is_err());
    assert!(verify_pinned_authenticode(&held(&root.join("tampered.exe")), &[trusted]).is_err());
    // Pinning a signer does not make an untrusted chain trusted.
    assert!(verify_pinned_authenticode(&held(&root.join("untrusted.exe")), &[untrusted]).is_err());
}

#[test]
#[ignore = "requires disposable native CI signed catalog fixtures"]
fn native_catalog_binds_exact_manifest_and_approved_publisher() {
    let root = std::path::PathBuf::from(std::env::var_os("DUYA_TEST_PUBLISHER_FIXTURES").expect("fixture directory"));
    let trusted = pin(&std::env::var("DUYA_TEST_PUBLISHER_PIN").expect("CI fixture certificate pin"));
    let untrusted = pin(&std::env::var("DUYA_TEST_UNTRUSTED_PIN").expect("CI untrusted certificate pin"));
    let manifest = held(&root.join("provider-runtime.json"));
    let signed = held(&root.join("signed.cat"));
    assert_eq!(verify_pinned_catalog_manifest(&signed, &manifest, &[trusted]).unwrap(), trusted);
    assert!(verify_pinned_catalog_manifest(&signed, &manifest, &[]).is_err());
    assert!(verify_pinned_catalog_manifest(&signed, &manifest, &[untrusted]).is_err());
    assert!(verify_pinned_catalog_manifest(&signed, &held(&root.join("tampered.json")), &[trusted]).is_err());
    assert!(verify_pinned_catalog_manifest(&held(&root.join("unsigned.cat")), &manifest, &[trusted]).is_err());
    assert!(verify_pinned_catalog_manifest(&held(&root.join("untrusted.cat")), &manifest, &[untrusted]).is_err());
    assert!(verify_pinned_catalog_manifest(&held(&root.join("unrelated.cat")), &manifest, &[trusted]).is_err());
}
