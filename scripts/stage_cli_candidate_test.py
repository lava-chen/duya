import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location("cli_stage", Path(__file__).with_name("stage-cli-candidate.py"))
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


class CandidateTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.runtime = self.root / "kernel"
        self.node = self.root / "node"
        self.runtime.write_bytes(b"fixed kernel")
        self.node.write_bytes(b"fixed node")
        self.all_targets = self.root / "downloaded"
        self.all_targets.mkdir()

    def fixture(self, platform="linux", arch="arm64", *, duplicate=False, mode=0o755):
        version = "0.1.0"
        archive = self.root / cli.asset_name(version, platform, arch)
        members = [(cli.RUNTIME[0], self.runtime.read_bytes()), (cli.RUNTIME[1], self.node.read_bytes())]
        if duplicate:
            members.append(members[0])
        with tarfile.open(archive, "w:gz") as tar:
            for name, data in members:
                member = tarfile.TarInfo(name)
                member.size, member.mode = len(data), mode
                tar.addfile(member, io.BytesIO(data))
        return SimpleNamespace(
            version=version, commit="5" * 40, run_id="123", attempt="1", event="workflow_dispatch",
            platform=platform, arch=arch, archive=archive,
            pre_smoke_sha256=cli.digest(archive), kernel=self.runtime, node=self.node,
            out=self.all_targets / f"cli-candidate-{platform}-{arch}-attempt-1",
        )

    def aggregate_args(self):
        return SimpleNamespace(
            version="0.1.0", commit="5" * 40, run_id="123", attempt="1", event="workflow_dispatch", root=self.all_targets,
        )

    def test_same_bytes_stage_and_validate_set(self):
        for platform, arch in cli.TARGETS:
            args = self.fixture(platform, arch)
            cli.stage(args)
            self.assertEqual(cli.digest(args.out / args.archive.name), args.pre_smoke_sha256)
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            cli.verify_set(self.aggregate_args())
        self.assertEqual(stdout.getvalue().count("Verified native CLI candidate"), 4)
        self.assertIn("no GitHub Release", stdout.getvalue())

    def test_artifact_changed_during_smoke_not_staged(self):
        args = self.fixture()
        with args.archive.open("ab") as stream:
            stream.write(b"changed")
        with self.assertRaisesRegex(ValueError, "changed after native smoke"):
            cli.stage(args)
        self.assertFalse(args.out.exists())

    def test_wrong_same_platform_kernel_rejected_and_no_partial_stage(self):
        args = self.fixture()
        self.runtime.write_bytes(b"changed kernel binary")
        with self.assertRaisesRegex(ValueError, "differs from the same-build"):
            cli.stage(args)
        self.assertFalse(args.out.exists())
        self.assertFalse(list(self.all_targets.glob(".duya-stage-cli-*")))

    def test_duplicate_or_nonexecutable_runtimes_rejected(self):
        for kwargs, message in [({"duplicate": True}, "duplicate runtime"), ({"mode": 0o644}, "invalid executable")]:
            args = self.fixture(**kwargs)
            with self.assertRaisesRegex(ValueError, message):
                cli.stage(args)
            self.assertFalse(args.out.exists())

    def test_missing_target_and_invalid_labels_are_rejected(self):
        cli.stage(self.fixture())
        with self.assertRaisesRegex(ValueError, "incomplete or unexpected"):
            cli.verify_set(self.aggregate_args())
        for name in ("../0.1.0", "0.1.0\nACTION=yes"):
            with self.assertRaisesRegex(ValueError, "invalid CLI version"):
                cli.asset_name(name, "linux", "x64")
        with self.assertRaisesRegex(ValueError, "unsupported"):
            cli.asset_name("0.1.0", "win32", "arm64")

    def test_foreign_commit_attempt_and_checksum_rejected(self):
        for platform, arch in cli.TARGETS:
            args = self.fixture(platform, arch)
            cli.stage(args)
        path = args.out / "manifest.json"
        valid = path.read_text()
        for key, other in (("commit", "4" * 40), ("run_attempt", "2"), ("run_id", "456"), ("event", "pull_request"), ("sha256", "f" * 64)):
            changed = json.loads(valid)
            changed[key] = other
            path.write_text(json.dumps(changed))
            with self.subTest(key=key), contextlib.redirect_stdout(io.StringIO()), self.assertRaises(ValueError):
                cli.verify_set(self.aggregate_args())
        path.write_text(valid)
        (args.out / "SHA256SUMS").write_text("0" * 64 + "  " + args.archive.name + "\n")
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(ValueError, "checksum list mismatch"):
            cli.verify_set(self.aggregate_args())


if __name__ == "__main__":
    unittest.main()
