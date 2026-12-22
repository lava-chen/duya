import hashlib
import importlib.util
import io
from pathlib import Path
import stat
import struct
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("linux_release", Path(__file__).with_name("verify-linux-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


def elf(arch, appimage=False):
    hdr = bytearray(64)
    hdr[:7] = b"\x7fELF\x02\x01\x01"
    struct.pack_into("<HH", hdr, 16, 3, release.ARCH[arch]["machine"])
    if appimage:
        hdr[8:11] = b"AI\x02"
        struct.pack_into("<Q", hdr, 40, 64)
        struct.pack_into("<HH", hdr, 58, 64, 1)
    return bytes(hdr)


def cpio_entry(name, payload=b"", mode=stat.S_IFREG | 0o755):
    n = name.encode() + b"\0"
    parts = (0, mode, 0, 0, 1, 0, len(payload), 0, 0, 0, 0, len(n), 0)
    head = b"070701" + "".join(f"{part:08x}" for part in parts).encode() + n
    return head + b"\0" * (-len(head) % 4) + payload + b"\0" * (-len(payload) % 4)


def tar_bytes(entries):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz") as tar:
        for name, data, mode in entries:
            member = tarfile.TarInfo(name)
            member.size, member.mode = len(data), mode
            tar.addfile(member, io.BytesIO(data))
    return stream.getvalue()


class LinuxReleaseTests(unittest.TestCase):
    def test_packager_names_are_format_specific_for_both_arches(self):
        self.assertEqual(release.artifact_names("x64", "0.1.0"), {
            "AppImage": "DUYA-0.1.0-x86_64.AppImage", "deb": "DUYA-0.1.0-amd64.deb",
            "rpm": "DUYA-0.1.0-x86_64.rpm", "cli": "duya-cli-0.1.0-linux-x64.tar.gz",
        })
        self.assertEqual(release.artifact_names("arm64", "0.1.0"), {
            "AppImage": "DUYA-0.1.0-arm64.AppImage", "deb": "DUYA-0.1.0-arm64.deb",
            "rpm": "DUYA-0.1.0-aarch64.rpm", "cli": "duya-cli-0.1.0-linux-arm64.tar.gz",
        })
        with self.assertRaisesRegex(ValueError, "invalid release version"):
            release.artifact_names("x64", "../0.1.0")

    def test_exact_candidate_set_rejects_missing_extra_and_wrong_arch(self):
        with tempfile.TemporaryDirectory() as scratch:
            p = Path(scratch)
            paths = {"desktop": p / "desktop", "cli": p / "cli"}
            for item in paths.values():
                item.mkdir()
            names = release.artifact_names("arm64", "0.1.0")
            for kind, name in names.items():
                (paths["cli" if kind == "cli" else "desktop"] / name).touch()
            self.assertEqual(release.expected_artifacts(paths, names)["rpm"].name, names["rpm"])
            wrong = paths["desktop"] / "DUYA-0.1.0-x86_64.rpm"
            wrong.touch()
            with self.assertRaisesRegex(ValueError, "missing or extra installers"):
                release.expected_artifacts(paths, names)
            wrong.unlink()
            (paths["desktop"] / names["rpm"]).unlink()
            with self.assertRaisesRegex(ValueError, "missing or extra installers"):
                release.expected_artifacts(paths, names)

    def test_header_and_appimage_offset_reject_false_arch_and_signature(self):
        with tempfile.TemporaryDirectory() as scratch:
            p = Path(scratch) / "candidate.AppImage"
            for arch, other in (("x64", "arm64"), ("arm64", "x64")):
                p.write_bytes(elf(arch, appimage=True) + b"\0" * 64 + b"hsqsfixture")
                self.assertEqual(release.appimage_offset(p, arch), 128)
                with self.assertRaisesRegex(ValueError, "ELF64"):
                    release.appimage_offset(p, other)
                p.write_bytes(elf(arch, appimage=True) + b"\0" * 64 + b"BAD!fixture")
                with self.assertRaisesRegex(ValueError, "missing SquashFS"):
                    release.appimage_offset(p, arch)

    def test_rpm_member_parser_rejects_nonregular_and_duplicate_members(self):
        prefix = "opt/DUYA/"
        path = prefix + "duya"
        entry = cpio_entry(path, elf("x64"))
        term = cpio_entry("TRAILER!!!")
        found = release.cpio_content(io.BytesIO(entry + term), {"duya"}, prefix)
        release.elf(found["duya"][1], "x64", "fixture")
        with self.assertRaisesRegex(ValueError, "not a unique regular file"):
            release.cpio_content(io.BytesIO(entry + entry + term), {"duya"}, prefix)
        symlink = cpio_entry(path, b"/outside", stat.S_IFLNK | 0o777)
        with self.assertRaisesRegex(ValueError, "not a unique regular file"):
            release.cpio_content(io.BytesIO(symlink + term), {"duya"}, prefix)

    def test_cli_arch_volumes_and_modes_are_validated_from_archive_bytes(self):
        with tempfile.TemporaryDirectory() as scratch:
            arch, version = "arm64", "0.1.0"
            name = release.artifact_names(arch, version)["cli"]
            p = Path(scratch) / name
            base = "duya-cli/"
            entries = [(base + "VERSION", b"0.1.0\n", 0o644),
                       (base + "runtime/NODE-LICENSE", b"license", 0o644),
                       (base + "runtime/duya-kerneld", elf(arch), 0o755),
                       (base + "runtime/node", elf(arch), 0o755)]
            p.write_bytes(tar_bytes(entries))
            out = release.inspect(p, "cli", arch, version)
            self.assertEqual(out["files"]["runtime/node"]["sha256"], hashlib.sha256(elf(arch)).hexdigest())
            p.write_bytes(tar_bytes(entries[:-1] + [(base + "runtime/node", elf("x64"), 0o755)]))
            with self.assertRaisesRegex(ValueError, "ELF64.*arm64"):
                release.inspect(p, "cli", arch, version)
            p.write_bytes(tar_bytes(entries[:-1] + [(base + "runtime/node", elf(arch), 0o644)]))
            with self.assertRaisesRegex(ValueError, "not executable"):
                release.inspect(p, "cli", arch, version)
            p.write_bytes(tar_bytes(entries + [entries[-1]]))
            with self.assertRaisesRegex(ValueError, "not a unique regular file"):
                release.inspect(p, "cli", arch, version)

    def test_stage_is_atomic_and_publishes_only_inspected_copies(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            desktop, cli, out = root / "desktop", root / "cli", root / "stage"
            for directory in (desktop, cli, root / "resources"):
                directory.mkdir()
            for kind, name in release.artifact_names("x64", "0.1.0").items():
                (cli if kind == "cli" else desktop).joinpath(name).write_bytes(kind.encode())
            kernel, node, desktop_exe = root / "kernel", root / "node", root / "duya"
            asar = root / "resources/app.asar"
            for path in (kernel, node, desktop_exe):
                path.write_bytes(elf("x64") + path.name.encode())
            asar.write_bytes(b"fake electron archive")
            # Each parser has independent reader tests. At this layer simulate
            # inspected contents and exercise candidate copy/rollback semantics.
            def inspected(path, kind, arch, version):
                self.assertNotIn(path.parent, (desktop, cli))
                refs = {"runtime/duya-kerneld": kernel, "runtime/node": node} if kind == "cli" else {
                    "duya": desktop_exe, "resources/bin/duya-kerneld": kernel, "resources/app.asar": asar,
                }
                return {"format": kind, "name": path.name, **release.read_file(path)[0],
                        "files": {member: release.read_file(ref)[0] for member, ref in refs.items()}}
            argv = ["verify-linux-release.py", "stage", "--arch", "x64", "--version", "0.1.0",
                    "--commit", "a" * 40, "--desktop-dir", str(desktop), "--cli-dir", str(cli),
                    "--out", str(out), "--kernel", str(kernel), "--node", str(node), "--electron", str(desktop_exe)]
            real_check = release.same_references
            def late_failure(record, refs, arch):
                if record["format"] == "cli":
                    raise ValueError("fixture late failure")
                return real_check(record, refs, arch)
            with patch("sys.argv", argv), patch.object(release, "inspect", side_effect=inspected):
                with patch.object(release, "same_references", side_effect=late_failure), patch("sys.stderr", io.StringIO()):
                    with self.assertRaises(SystemExit):
                        release.main()
                self.assertFalse(out.exists())
                self.assertFalse(list(root.glob(".duya-linux-stage-*")))
                release.main()
            sums = (out / "SHA256SUMS").read_text().splitlines()
            self.assertEqual(len(sums), 4)
            for line in sums:
                expected, name = line.split("  ")
                self.assertEqual(expected, release.read_file(out / name)[0]["sha256"])

    def test_same_arch_different_kernel_bytes_fail_parity(self):
        with tempfile.TemporaryDirectory() as scratch:
            p = Path(scratch) / "duya-kerneld"
            original, other = elf("x64") + b"old", elf("x64") + b"different"
            p.write_bytes(original)
            record = {"name": "fixture", "files": {"runtime/duya-kerneld": {
                "size": len(original), "sha256": hashlib.sha256(original).hexdigest()}}}
            release.same_references(record, {"runtime/duya-kerneld": p}, "x64")
            p.write_bytes(other)
            with self.assertRaisesRegex(ValueError, "differs from same-build"):
                release.same_references(record, {"runtime/duya-kerneld": p}, "x64")


if __name__ == "__main__":
    unittest.main()
