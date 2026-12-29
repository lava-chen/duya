#!/usr/bin/env python3
"""Stage the exact CLI bytes exercised by a native job. Never publish releases."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import tarfile
import tempfile

TARGETS = {(platform, arch) for platform in ("linux", "darwin") for arch in ("x64", "arm64")}
TESTS = ["installer-failure-paths", "clean-install-and-checksum", "coding-first-turn", "kernel-restart-resume"]
RUNTIME = ("duya-cli/runtime/duya-kerneld", "duya-cli/runtime/node")
SCHEMA = "duya-cli-candidate/v1"


def require(check, message):
    if not check:
        raise ValueError(message)


def asset_name(version, platform, arch):
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?", version), "invalid CLI version")
    require((platform, arch) in TARGETS, f"unsupported CLI staging target: {platform}/{arch}")
    return f"duya-cli-{version}-{platform}-{arch}.tar.gz"


def digest(path):
    require(path.is_file() and not path.is_symlink(), f"expected regular file: {path}")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def provenance(args):
    require(re.fullmatch(r"[0-9a-f]{40}", args.commit), "expected 40-character source SHA")
    require(all(re.fullmatch(r"[1-9][0-9]*", n) for n in (args.run_id, args.attempt)), "invalid Actions run identity")
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?", args.version), "invalid CLI version")
    require(args.event in ("pull_request", "workflow_dispatch"), "invalid CLI staging event")
    return {"schema": SCHEMA, "commit": args.commit, "run_id": args.run_id, "run_attempt": args.attempt,
            "event": args.event, "version": args.version, "validation": TESTS}


def archive_runtimes(path):
    """Read the two runtime members without extracting or executing the tarball."""
    found = {}
    with tarfile.open(path, "r|gz") as archive:
        for member in archive:
            name = member.name.removeprefix("./")
            if name not in RUNTIME:
                continue
            require(name not in found, f"duplicate runtime member: {name}")
            require(member.isfile() and member.mode & 0o111, f"invalid executable member: {name}")
            source = archive.extractfile(member)
            found[name] = hashlib.file_digest(source, "sha256").hexdigest()
    require(found.keys() == set(RUNTIME), "missing packaged runtime member")
    return found


def stage(args):
    info = provenance(args)
    name = asset_name(args.version, args.platform, args.arch)
    require(args.archive.name == name, "candidate filename does not match its target")
    require(not args.out.exists(), f"staging output already exists: {args.out}")
    require(re.fullmatch(r"[0-9a-f]{64}", args.pre_smoke_sha256), "expected digest captured immediately before smoke")
    require(digest(args.archive) == args.pre_smoke_sha256, "CLI candidate changed after native smoke started")
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".duya-stage-cli-", dir=args.out.parent) as temp:
        staging = Path(temp) / "candidate"
        staging.mkdir()
        candidate = staging / name
        shutil.copyfile(args.archive, candidate)
        require(digest(candidate) == args.pre_smoke_sha256, "staged CLI bytes differ from the smoke input")
        runtimes = archive_runtimes(candidate)
        expected = (digest(args.kernel), digest(args.node.resolve()))
        require(tuple(runtimes[key] for key in RUNTIME) == expected,
                "packaged Kernel or Node differs from the same-build native binaries")
        info.update(platform=args.platform, arch=args.arch, artifact=name, size=candidate.stat().st_size,
                    sha256=args.pre_smoke_sha256, kernel_sha256=expected[0], node_sha256=expected[1])
        (staging / "manifest.json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")
        (staging / "SHA256SUMS").write_text(f"{info['sha256']}  {name}\n", encoding="utf-8")
        require(not args.out.exists(), f"staging output already exists: {args.out}")
        staging.rename(args.out)


def verify_set(args):
    expected = provenance(args)
    paths = {f"cli-candidate-{p}-{a}-attempt-{args.attempt}": (p, a) for p, a in TARGETS}
    require({p.name for p in args.root.iterdir()} == set(paths), "incomplete or unexpected CLI candidate set")
    for folder, (platform, arch) in sorted(paths.items()):
        candidate = args.root / folder
        require(candidate.is_dir() and not candidate.is_symlink(), f"{folder}: not a candidate directory")
        name = asset_name(args.version, platform, arch)
        require({p.name for p in candidate.iterdir()} == {name, "manifest.json", "SHA256SUMS"},
                f"{folder}: unexpected or missing candidate entries")
        for metadata in (candidate / "manifest.json", candidate / "SHA256SUMS"):
            require(metadata.is_file() and not metadata.is_symlink() and metadata.stat().st_size < 8192,
                    f"invalid metadata: {metadata.name}")
        record = json.loads((candidate / "manifest.json").read_text(encoding="utf-8"))
        require(isinstance(record, dict) and all(record.get(k) == v for k, v in expected.items()),
                f"{folder}: provenance mismatch")
        sha = digest(candidate / name)
        require(record.get("sha256") == sha and record.get("size") == (candidate / name).stat().st_size
                and record.get("artifact") == name and record.get("platform") == platform and record.get("arch") == arch,
                f"{folder}: artifact identity mismatch")
        require((candidate / "SHA256SUMS").read_text(encoding="utf-8") == f"{sha}  {name}\n",
                f"{folder}: checksum list mismatch")
        runtimes = archive_runtimes(candidate / name)
        require([record.get("kernel_sha256"), record.get("node_sha256")] == [runtimes[k] for k in RUNTIME],
                f"{folder}: runtime checksum mismatch")
        print(f"Verified native CLI candidate {platform}/{arch}: {sha}")
    print("Complete CLI staging set verified; no GitHub Release created.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    base = argparse.ArgumentParser(add_help=False)
    for option in ("version", "commit", "run-id", "attempt"):
        base.add_argument(f"--{option}", required=True)
    base.add_argument("--event", choices=("pull_request", "workflow_dispatch"), required=True)
    sub = parser.add_subparsers(dest="verb", required=True)
    check = sub.add_parser("verify-set", parents=[base])
    check.add_argument("root", type=Path)
    checksum = sub.add_parser("digest")
    checksum.add_argument("path", type=Path)
    package = sub.add_parser("stage", parents=[base])
    package.add_argument("--pre-smoke-sha256", required=True)
    package.add_argument("--arch", choices=("x64", "arm64"), required=True)
    package.add_argument("--platform", choices=("darwin", "linux"), required=True)
    for option in ("archive", "out", "kernel", "node"):
        package.add_argument(f"--{option}", required=True, type=Path)
    args = parser.parse_args()
    try:
        if args.verb == "digest":
            print(digest(args.path))
        elif args.verb == "stage":
            stage(args)
        else:
            verify_set(args)
    except (ValueError, OSError, tarfile.TarError) as error:
        parser.exit(1, f"CLI staging failed: {error}\n")


if __name__ == "__main__":
    main()
