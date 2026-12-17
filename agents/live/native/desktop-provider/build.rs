use std::{env, path::PathBuf, process::Command};

fn output(command: &mut Command, context: &str) -> String {
    let result = command
        .output()
        .unwrap_or_else(|err| panic!("{context}: {err}"));
    assert!(
        result.status.success(),
        "{context}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).expect("non-UTF8 tool output")
}

fn main() {
    let source = "src/backends/linux/native_pw.c";
    println!("cargo:rerun-if-changed={source}");
    for variable in [
        "CC",
        "AR",
        "CFLAGS",
        "PKG_CONFIG",
        "PKG_CONFIG_PATH",
        "PKG_CONFIG_SYSROOT_DIR",
        "PKG_CONFIG_LIBDIR",
    ] {
        println!("cargo:rerun-if-env-changed={variable}");
    }
    if env::var_os("CARGO_FEATURE_NATIVE_PIPEWIRE").is_none()
        || env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("linux")
    {
        return;
    }
    let pkg_config = env::var_os("PKG_CONFIG").unwrap_or_else(|| "pkg-config".into());
    let cflags = output(
        Command::new(&pkg_config).args(["--cflags", "libpipewire-0.3", "libspa-0.2"]),
        "native-pipewire requires PipeWire/SPA development headers (Fedora: pipewire-devel)",
    );
    let libs = output(
        Command::new(pkg_config).args(["--libs", "libpipewire-0.3"]),
        "cannot resolve PipeWire linking flags",
    );
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR is set by Cargo"));
    let object = out.join("duya_native_pw.o");
    output(
        Command::new(env::var_os("CC").unwrap_or_else(|| "cc".into()))
            .args(["-std=gnu11", "-O2", "-fPIC"])
            .args(cflags.split_whitespace())
            .args(env::var("CFLAGS").unwrap_or_default().split_whitespace())
            .args(["-c", source, "-o"])
            .arg(&object),
        "compile native PipeWire shim",
    );
    output(
        Command::new(env::var_os("AR").unwrap_or_else(|| "ar".into()))
            .arg("crs")
            .arg(out.join("libduya_native_pw.a"))
            .arg(object),
        "archive native PipeWire shim",
    );
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=duya_native_pw");
    for flag in libs.split_whitespace() {
        if let Some(path) = flag.strip_prefix("-L") {
            println!("cargo:rustc-link-search=native={path}");
        } else if let Some(lib) = flag.strip_prefix("-l") {
            println!("cargo:rustc-link-lib={lib}");
        } else {
            println!("cargo:rustc-link-arg={flag}");
        }
    }
}
