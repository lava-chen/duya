#!/usr/bin/env python3
"""Portable installer contract tests; the separate release smoke uses real binaries."""
import hashlib
import os
from pathlib import Path
import platform
import subprocess
import sys
import tarfile
import tempfile
import unittest

INSTALLER = Path(__file__).resolve().parents[1] / "install.sh"
ARCH = {"x86_64": "x64", "aarch64": "arm64", "arm64": "arm64"}[platform.machine()]
V1, V2 = "1.0.0-rc.1", "1.0.0-rc.2"


class InstallerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="duya-installer-")
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name).resolve()
        self.home = self.work / "owner's home"
        self.home.mkdir()
        self.fixture = self.work / "fixture"
        self.fixture.mkdir()
        self.calls = self.work / "calls"
        self.env = dict(HOME=str(self.home), PATH=f"{self.fixture}:/usr/bin:/bin",
                        FIXTURE=str(self.fixture), CALLS=str(self.calls))
        download = self.fixture / "curl"
        download.write_text("""#!/bin/sh
set -eu
[ "$1" = --fail ] && [ "$2" = --location ] && [ "$5" = --retry ] &&
[ "$6" = 2 ] && [ "$9" = --connect-timeout ] || exit 2
shift 10
[ "$1" = --max-time ] && [ "$4" = --output ] || exit 2
printf '%s\\n' "$3" >>"$CALLS"
[ "${BROKEN_NETWORK:-}" != yes ] || exit 28
src=${3#https://github.com/lava-chen/duya/releases/download/cli/v}
cp "$FIXTURE/$src" "$5"
""")
        download.chmod(0o755)
        self.bin = self.home / ".local/bin"
        self.root = self.home / ".duya"

    def package(self, version, *, bad_kernel=False):
        stage = self.work / f"stage-{version}" / "duya-cli"
        (stage / "runtime").mkdir(parents=True)
        (stage / "app").mkdir()
        (stage / "app/cli.cjs").touch()
        (stage / "VERSION").write_text(f"{version}\n")
        (stage / "install.sh").write_bytes(INSTALLER.read_bytes())
        node = stage / "runtime/node"
        node.write_text('#!/bin/sh\nif [ "$2" = --version ]; then printf "Duya %s\\n" "$DUYA_CLI_VERSION"; else printf "data=%s\\n" "${DUYA_DATA_DIR-}"; fi\n')
        node.chmod(0o755)
        kernel = stage / "runtime/duya-kerneld"
        kernel.write_text("#!/bin/sh\nexit 3\n" if bad_kernel else "#!/bin/sh\necho duya-kerneld\n")
        kernel.chmod(0o755)
        dst = self.fixture / version
        dst.mkdir()
        asset = dst / f"duya-cli-{version}-{sys.platform}-{ARCH}.tar.gz"
        with tarfile.open(asset, "w:gz") as tar:
            tar.add(stage, arcname="duya-cli")
        (dst / "SHA256SUMS").write_text(f"{hashlib.sha256(asset.read_bytes()).hexdigest()}  {asset.name}\n")
        return dst / "SHA256SUMS"

    def install(self, *args, version=V1, env=None):
        return subprocess.run(["sh", INSTALLER, "--version", version, *args], env=self.env | (env or {}),
                              text=True, capture_output=True, timeout=8)

    def assert_ok(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_read_only_check(self):
        result = self.install("--check", "--preview")
        self.assert_ok(result)
        self.assertIn("duya-preview", result.stdout)
        self.assertEqual(list(self.home.iterdir()), [])
        self.assertFalse(self.calls.exists())

    def test_foreign_entry_and_symlinks_rejected_before_network(self):
        self.bin.mkdir(parents=True)
        foreign = self.bin / "duya"
        foreign.write_text("old installation\n")
        result = self.install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"--preview --version {V1}", result.stderr)
        self.assertEqual(foreign.read_text(), "old installation\n")
        self.assertFalse(self.calls.exists())
        foreign.unlink()
        foreign.symlink_to(self.work / "missing")
        self.assertNotEqual(self.install().returncode, 0)
        self.assertTrue(foreign.is_symlink())
        self.assertFalse(self.calls.exists())

    def test_preview_preserves_legacy_and_ignores_normal_paths_and_data(self):
        self.package(V1)
        self.bin.mkdir(parents=True)
        (self.bin / "duya").write_text("unchanged")
        original = self.home / "normal-data"
        original.mkdir()
        sentinel = original / "session"
        sentinel.write_text("intact")
        env = self.env | {"DUYA_HOME": str(self.root), "DUYA_BIN_DIR": str(self.work / "elsewhere"),
                          "DUYA_DATA_DIR": str(original)}
        self.assert_ok(self.install("--preview", env=env))
        self.assert_ok(self.install("--preview", env=env))
        preview = self.bin / "duya-preview"
        result = subprocess.run([preview, "tui"], env=env, text=True, capture_output=True, timeout=8)
        self.assert_ok(result)
        self.assertEqual(result.stdout.strip(), f"data={self.home}/.duya-preview/data")
        self.assertEqual(sentinel.read_text(), "intact")
        self.assertEqual((self.bin / "duya").read_text(), "unchanged")
        self.assertFalse(self.root.exists())
        self.assertFalse((self.work / "elsewhere").exists())

    def test_failed_download_checksum_and_kernel_preserve_version_and_launcher(self):
        self.package(V1)
        checksums = self.package(V2, bad_kernel=True)
        self.assert_ok(self.install())
        link = self.root / "current"
        old_link = link.readlink()
        old_launcher = (self.bin / "duya").read_bytes()
        for env, expected in [({"BROKEN_NETWORK": "yes"}, "could not download"), ({}, "startup check")]:
            self.assertIn(expected, self.install(version=V2, env=env).stderr)
            self.assertEqual(link.readlink(), old_link)
            self.assertEqual((self.bin / "duya").read_bytes(), old_launcher)
        checksums.write_text("0" * 64 + "  " + checksums.read_text().split()[1] + "\n")
        self.assertIn("SHA-256 mismatch", self.install(version=V2).stderr)
        self.assertEqual(link.readlink(), old_link)
        self.assertFalse((self.root / "releases" / V2).exists())
        self.assertFalse((self.root / ".install.lock").exists())
        self.assertFalse((self.bin / ".duya.install.lock").exists())

    def test_two_owned_installs_do_not_replace_each_others_command(self):
        self.package(V1)
        self.assert_ok(self.install())
        self.calls.unlink()
        result = self.install("--install-dir", self.work / "second")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.calls.exists())

    def test_reports_lock_pid_and_preserves_other_installers_lock(self):
        lock = self.root / ".install.lock"
        lock.mkdir(parents=True)
        (lock / "pid").write_text(str(os.getpid()))
        result = self.install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"PID {os.getpid()}", result.stderr)
        self.assertTrue(lock.exists())
        self.assertFalse(self.calls.exists())

    def test_offline_rollback_and_uninstall_preserve_data_and_other_command(self):
        self.package(V1)
        self.package(V2)
        self.assert_ok(self.install("--preview"))
        self.assert_ok(self.install("--preview", version=V2))
        preview = self.bin / "duya-preview"
        legacy = self.bin / "duya"
        legacy.write_text("my existing command")
        root = self.home / ".duya-preview"
        (root / "data").mkdir()
        state = root / "data/session"
        state.write_text("my existing session")
        self.calls.unlink()
        env = self.env | {"BROKEN_NETWORK": "yes"}
        rollback = subprocess.run([preview, "rollback", V1], env=env, text=True, capture_output=True, timeout=8)
        self.assert_ok(rollback)
        self.assertEqual((root / "install/current").readlink().name, V1)
        self.assertFalse(self.calls.exists())
        bad = subprocess.run([preview, "rollback", "99.99.99"], env=env, text=True, capture_output=True, timeout=8)
        self.assertNotEqual(bad.returncode, 0)
        self.assertEqual((root / "install/current").readlink().name, V1)
        result = subprocess.run([preview, "uninstall"], env=env, text=True, capture_output=True, timeout=8)
        self.assert_ok(result)
        self.assertFalse(preview.exists())
        self.assertFalse((root / "install/current").is_symlink())
        self.assertEqual(state.read_text(), "my existing session")
        self.assertEqual(legacy.read_text(), "my existing command")
        self.assertTrue((root / "install/releases" / V2 / "VERSION").exists())
        self.assertFalse(self.calls.exists())

    def test_preview_upgrade_keeps_mode_and_requires_version(self):
        self.package(V1)
        self.package(V2)
        self.assert_ok(self.install("--preview"))
        preview = self.bin / "duya-preview"
        no_version = subprocess.run([preview, "upgrade"], env=self.env, text=True, capture_output=True, timeout=8)
        self.assertIn("requires an explicit --version", no_version.stderr)
        result = subprocess.run([preview, "upgrade", "--version", V2], env=self.env, text=True,
                                capture_output=True, timeout=8)
        self.assert_ok(result)
        self.assertEqual((self.home / ".duya-preview/install/current").readlink().name, V2)
        self.assertFalse((self.bin / "duya").exists())


if __name__ == "__main__":
    unittest.main()
