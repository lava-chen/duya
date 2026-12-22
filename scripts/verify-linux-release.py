#!/usr/bin/env python3
"""Verify Linux release artifacts without installing or executing them.

The staging gate ties packaged binaries to files produced by the same workflow;
the caller is responsible for building those reference files from the given SHA.
"""

import argparse
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import re
import shutil
import stat
import struct
import subprocess
import tarfile
import tempfile

ARCH = {
    "x64": {"machine": 62, "deb": "amd64", "rpm": "x86_64", "AppImage": "x86_64"},
    "arm64": {"machine": 183, "deb": "arm64", "rpm": "aarch64", "AppImage": "arm64"},
}
DESKTOP = {"duya", "resources/bin/duya-kerneld", "resources/app.asar"}
CLI = {"runtime/node", "runtime/duya-kerneld", "runtime/NODE-LICENSE", "VERSION"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def artifact_names(arch, version):
    # Do not let version strings escape the artifact filename or checksum format.
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?", version),
            f"invalid release version: {version}")
    names = {kind: f"DUYA-{version}-{ARCH[arch][kind]}.{kind}"
             for kind in ("AppImage", "deb", "rpm")}
    names["cli"] = f"duya-cli-{version}-linux-{arch}.tar.gz"
    return names


def content(stream, length=None, capture=False):
    """Get digest and header, keeping memory bounded for packaged executables."""
    remaining = length
    size, digest, prefix = 0, hashlib.sha256(), bytearray()
    while remaining is None or remaining:
        block = stream.read(1024 * 1024 if remaining is None else min(1024 * 1024, remaining))
        if not block:
            require(remaining in (0, None), "truncated archive member")
            break
        size += len(block)
        digest.update(block)
        prefix.extend(block[:max(0, (128 if capture else 64) - len(prefix))])
        if remaining is not None:
            remaining -= len(block)
    require(size > 0, "empty archive member")
    return {"size": size, "sha256": digest.hexdigest()}, bytes(prefix)


def elf(header, arch, label):
    require(len(header) >= 64 and header[:7] == b"\x7fELF\x02\x01\x01"
            and struct.unpack_from("<H", header, 18)[0] == ARCH[arch]["machine"]
            and struct.unpack_from("<H", header, 16)[0] in (2, 3),
            f"{label}: not a little-endian ELF64 executable for {arch}")


def read_file(path):
    require(path.is_file() and not path.is_symlink(), f"{path}: expected regular file")
    with path.open("rb") as stream:
        return content(stream)


@contextmanager
def pipe(commands):
    tool = commands[0]
    require(shutil.which(tool), f"required verification command is not installed: {tool}")
    with subprocess.Popen(commands, stdout=subprocess.PIPE) as proc:
        try:
            yield proc.stdout
            proc.stdout.close()
            require(proc.wait(timeout=60) == 0, f"verification command failed: {tool}")
        except BaseException:
            proc.kill()
            raise


def tar_content(source, paths, prefix):
    found = {}
    with tarfile.open(fileobj=source, mode="r|*") as archive:
        for member in archive:
            name = member.name.removeprefix("./").removeprefix("/")
            if not name.startswith(prefix) or name[len(prefix):] not in paths:
                continue
            name = name[len(prefix):]
            require(member.isfile() and name not in found, f"not a unique regular file: {name}")
            require_executable_mode(name, member.mode)
            found[name] = content(archive.extractfile(member), member.size, name == "VERSION")
    require(found.keys() == paths, f"missing archive members: {sorted(paths - found.keys())}")
    return found


def require_executable_mode(name, mode):
    if name in {"duya", "resources/bin/duya-kerneld", "runtime/node", "runtime/duya-kerneld"}:
        require(mode & 0o111, f"archive member is not executable: {name}")


def read_exact(stream, length):
    data = stream.read(length)
    require(len(data) == length, "truncated cpio archive")
    return data


def cpio_content(stream, paths, prefix):
    """Read standard newc/crc RPM payloads from rpm2cpio, without extracting."""
    found = {}
    while True:
        header = read_exact(stream, 110)
        require(header[:6] in (b"070701", b"070702"), "unsupported rpm cpio format")
        values = [int(header[i:i + 8], 16) for i in range(6, 110, 8)]
        mode, file_size, name_size = values[1], values[6], values[11]
        require(1 < name_size < 65536, "invalid cpio filename size")
        encoded = read_exact(stream, name_size)
        require(encoded.endswith(b"\0"), "missing cpio filename terminator")
        name = encoded[:-1].decode("utf-8", "surrogateescape").removeprefix("./").removeprefix("/")
        read_exact(stream, -(110 + name_size) % 4)
        if name == "TRAILER!!!":
            require(file_size == 0, "invalid cpio terminator")
            while stream.read(1024 * 1024):
                pass
            break
        if name.startswith(prefix) and name[len(prefix):] in paths:
            name = name[len(prefix):]
            require(stat.S_ISREG(mode) and name not in found, f"not a unique regular file: {name}")
            require_executable_mode(name, mode)
            found[name] = content(stream, file_size)
        else:
            remaining = file_size
            while remaining:
                block = read_exact(stream, min(1024 * 1024, remaining))
                remaining -= len(block)
        read_exact(stream, -file_size % 4)
    require(found.keys() == paths, f"missing archive members: {sorted(paths - found.keys())}")
    return found


def appimage_offset(image, arch):
    # Type 2 AppImage runtime's ELF section table ends where SquashFS starts.
    # Read the image as data; never execute --appimage-extract from the artifact.
    with image.open("rb") as stream:
        header = stream.read(64)
        elf(header, arch, image.name)
        require(header[8:11] == b"AI\x02", f"{image}: expected type-2 AppImage")
        start = struct.unpack_from("<Q", header, 40)[0]
        size, count = struct.unpack_from("<HH", header, 58)
        offset = start + size * count
        require(start >= len(header) and size == 64 and count > 0
                and offset + 4 < image.stat().st_size, f"{image}: invalid SquashFS offset")
        stream.seek(offset)
        require(stream.read(4) == b"hsqs", f"{image}: missing SquashFS at offset {offset}")
        return offset


def metadata(command, expected):
    require(shutil.which(command[0]), f"required verification command is not installed: {command[0]}")
    actual = subprocess.check_output(command, text=True, timeout=30).strip()
    require(actual == expected, f"package metadata mismatch: expected {expected!r}, got {actual!r}")


def inspect(artifact, kind, arch, version):
    require(artifact.name == artifact_names(arch, version)[kind],
            f"{artifact.name}: wrong architecture, version, or format in artifact name")
    require(artifact.is_file() and not artifact.is_symlink(), f"{artifact}: expected regular candidate")
    if kind == "deb":
        metadata(["dpkg-deb", "-f", str(artifact), "Architecture"], ARCH[arch]["deb"])
        metadata(["dpkg-deb", "-f", str(artifact), "Version"], version.replace("-", "~"))
        with pipe(["dpkg-deb", "--fsys-tarfile", str(artifact)]) as stream:
            found = tar_content(stream, DESKTOP, "opt/DUYA/")
            while stream.read(1024 * 1024):
                pass
    elif kind == "rpm":
        metadata(["rpm", "-qp", "--queryformat", "%{ARCH}\n%{VERSION}", str(artifact)],
                 f"{ARCH[arch]['rpm']}\n{version.replace('-', '~')}")
        with pipe(["rpm2cpio", str(artifact)]) as stream:
            found = cpio_content(stream, DESKTOP, "opt/DUYA/")
    elif kind == "AppImage":
        offset = appimage_offset(artifact, arch)
        found = {}
        for member in sorted(DESKTOP):
            with pipe(["unsquashfs", "-cat", "-offset", str(offset), str(artifact), member]) as stream:
                found[member] = content(stream)
    else:
        with artifact.open("rb") as stream:
            found = tar_content(stream, CLI, "duya-cli/")
        version_info, prefix = found["VERSION"]
        require(version_info["size"] == len(prefix) and prefix == (version + "\n").encode(),
                f"{artifact}: VERSION does not match candidate")
    executable_members = {"runtime/node", "runtime/duya-kerneld"} if kind == "cli" else {
        "duya", "resources/bin/duya-kerneld",
    }
    for member in sorted(executable_members):
        elf(found[member][1], arch, f"{artifact.name}:{member}")
    fingerprint = read_file(artifact)[0]
    return {"format": kind, "name": artifact.name, **fingerprint,
            "files": {member: found[member][0] for member in sorted(found)}}


def expected_artifacts(dirs, names):
    desktop = {p.name for p in dirs["desktop"].iterdir() if p.suffix in {".deb", ".rpm", ".AppImage"}}
    cli = {p.name for p in dirs["cli"].glob("duya-cli-*.tar.gz")}
    require(desktop == {names[k] for k in DESKTOP_KINDS}, "Desktop candidate set has missing or extra installers")
    require(cli == {names["cli"]}, "CLI candidate set has missing or extra archives")
    return {k: dirs["cli" if k == "cli" else "desktop"] / name for k, name in names.items()}


DESKTOP_KINDS = ("AppImage", "deb", "rpm")


def same_references(record, foundations, arch):
    found = record["files"]
    for target, reference in foundations.items():
        digest, header = read_file(reference)
        if target != "resources/app.asar":
            elf(header, arch, str(reference))
        require(digest == found[target], f"{record['name']}:{target} differs from same-build reference")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--arch", choices=ARCH, required=True)
    common.add_argument("--version", required=True)
    subcommands = parser.add_subparsers(dest="verb", required=True)
    single = subcommands.add_parser("inspect", parents=[common], help="Inspect one artifact without asserting provenance")
    single.add_argument("--kind", choices=(*DESKTOP_KINDS, "cli"), required=True)
    single.add_argument("artifact", type=Path)
    stage = subcommands.add_parser("stage", parents=[common], help="Verify and attest the complete per-architecture artifact set")
    for option in ("desktop-dir", "cli-dir", "kernel", "electron", "node", "out"):
        stage.add_argument(f"--{option}", type=Path, required=True)
    stage.add_argument("--commit", required=True)
    args = parser.parse_args()
    try:
        if args.verb == "inspect":
            print(json.dumps(inspect(args.artifact, args.kind, args.arch, args.version), indent=2))
            return
        require(re.fullmatch(r"[0-9a-f]{40}", args.commit), "expected exact candidate commit SHA")
        require(not args.out.exists(), f"refusing to overwrite existing staging output: {args.out}")
        paths = expected_artifacts({"desktop": args.desktop_dir, "cli": args.cli_dir},
                                   artifact_names(args.arch, args.version))
        args.out.parent.mkdir(parents=True, exist_ok=True)
        # Verify copies, not the original inputs; the exact inspected bytes
        # become the only files in the staged directory.
        with tempfile.TemporaryDirectory(prefix=".duya-linux-stage-", dir=args.out.parent) as tmp:
            staged = Path(tmp) / "package"
            staged.mkdir()
            records = []
            for kind, artifact in paths.items():
                require(artifact.is_file() and not artifact.is_symlink(), f"{artifact}: expected regular candidate")
                copied = staged / artifact.name
                shutil.copy2(artifact, copied)
                record = inspect(copied, kind, args.arch, args.version)
                references = {"runtime/node": args.node.resolve(), "runtime/duya-kerneld": args.kernel} if kind == "cli" else {
                    "duya": args.electron, "resources/bin/duya-kerneld": args.kernel,
                    "resources/app.asar": args.electron.parent / "resources" / "app.asar",
                }
                same_references(record, references, args.arch)
                records.append(record)
            (staged / f"linux-{args.arch}-manifest.json").write_text(json.dumps({
                "commit": args.commit, "platform": "linux", "architecture": args.arch, "version": args.version,
                "level": "static-artifact-parity-only", "artifacts": records,
            }, indent=2) + "\n")
            (staged / "SHA256SUMS").write_text("".join(f"{r['sha256']}  {r['name']}\n" for r in records))
            require(not args.out.exists(), f"refusing to overwrite existing staging output: {args.out}")
            staged.rename(args.out)
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"Linux artifact verification failed: {exc}\n")


if __name__ == "__main__":
    main()
