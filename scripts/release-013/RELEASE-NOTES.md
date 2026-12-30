## Duya Desktop 0.1.3

This release brings the latest Linux and macOS installers together under one version. The focus is reliable installation and verifiable distribution, rather than new Agent features.

### What's changed

- **Fedora/RPM:** the RPM uses its own package name, desktop entry and private application profile, avoiding the installation path and global Electron build-ID collisions identified in 0.1.1. It also fixes the command launcher being removed during a 0.1.2 upgrade or reinstall.
- **Release signing:** Linux RPM distribution now uses an offline primary key and a dedicated GitHub Actions signing subkey. The RPM and its signed verification manifest are published together. Existing 0.1.2 RPMs retain their original signing key.
- **Custom Harness:** the local Harness installation and workbench introduced in 0.1.1 remain available. See the [SDK and examples](https://github.com/lava-chen/duya/releases/tag/packages/v0.1.1) for building and installing your own Harness.

### Downloads

| Platform | Recommended installer | Alternative |
| --- | --- | --- |
| Linux x86-64 — Fedora/RPM | `DUYA-0.1.3-x86_64.rpm` | — |
| Linux x86-64 — Debian/Ubuntu | `DUYA-0.1.3-amd64.deb` | — |
| macOS Apple silicon | `DUYA-0.1.3-arm64.dmg` | arm64 ZIP |
| macOS Intel | `DUYA-0.1.3-x64.dmg` | x64 ZIP |
| Windows x64 / ARM64 | Not available | Trusted publisher signing and native release acceptance pending |

### Before upgrading

The RPM uses an isolated profile and does not automatically migrate data from the older Duya package. Back up your workspace and application data, and check for pending offline system updates before installing. Review requested Harness permissions and install only code you trust. macOS packages are available for early evaluation, not Apple Developer ID-signed or notarized; if macOS blocks installation, keep its security protections enabled. DEB is not an authenticated APT repository package, and no Windows, Linux ARM64 or AppImage installers are included.

### Verify your download

`SHA256SUMS` covers the final published installers. The RPM additionally includes its OpenPGP package signature, the public key, a detached signature for its own verification manifest and its source provenance. Verify the new primary fingerprint `E376 0C8F 87C8 FEF2 F9AB D5AC 2E6A A788 CB9D C0A8` and signing subkey `3458 0763 4EF3 E160 0065 5B9D 6011 C101 E183 10A3` against the [release verification documentation](https://github.com/lava-chen/duya/blob/master/docs/release-signature-verification.md) before importing the key. Older 0.1.2 RPMs still use the historical key.

### Validation

Source: [3dd75dc8](https://github.com/lava-chen/duya/commit/3dd75dc8cc7a8760c92daa9ffa018d63067e428d). Linux DEB and both native Mac architectures passed exact installer/app verification and protected Desktop startup/clean exit in [Desktop CI](https://github.com/lava-chen/duya/actions/runs/52775762474). The Linux RPM and signed manifest passed [protected signing](https://github.com/lava-chen/duya/actions/runs/52777227415).

<!-- RPM_ACCEPTANCE_REQUIRED -->
 
## 中文说明

0.1.3 统一 Linux 与 macOS 桌面安装包。本次重点是安装路径隔离、RPM 自动签名及文件验证，不是新增一批 Agent 功能。

- Linux x86-64：提供 RPM、DEB。RPM 使用独立安装路径、桌面入口和数据目录，不自动迁移旧版数据，并修复升级或重装时命令入口被删除的问题；新公钥需要用户核对完整指纹后再导入。
- macOS：提供 Intel 和 Apple Silicon 的 DMG/ZIP。未完成 Apple Developer ID 签名和公证，保留系统安全保护。
- Windows：暂不开放下载，安全运行链需要受信任的发布签名。
- 自定义 Harness：继续支持 0.1.1 已引入的本地导入和工作台，SDK/示例链接见上方。

下载后请核对 SHA-256。RPM 另附签名、公钥和签名清单。
