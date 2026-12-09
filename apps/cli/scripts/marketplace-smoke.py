#!/usr/bin/env python3
"""Fedora PTY acceptance: build the CLI, then pass a local marketplace-v2.json."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time

ANSI = re.compile(rb"\x1b\[[0-9:;?<>=]*[a-zA-Z]")


def compact(raw: bytes) -> bytes:
    return re.sub(rb"\s+", b"", ANSI.sub(b"", raw))


def expect_terminal(fd: int, child: subprocess.Popen, needle: str) -> None:
    deadline = time.monotonic() + 20
    output = bytearray()
    while time.monotonic() < deadline:
        if select.select([fd], [], [], 0.2)[0]:
            try:
                output.extend(os.read(fd, 65_536))
            except OSError:
                break
            if compact(needle.encode()) in compact(output):
                return
        if child.poll() is not None:
            break
    raise AssertionError(f"Missing {needle!r}: {ANSI.sub(b'', output[-5_000:])!r}")


def stop(child: subprocess.Popen | None, first: int = signal.SIGTERM) -> None:
    if child is None or child.poll() is not None:
        return
    child.send_signal(first)
    try:
        child.wait(timeout=8)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait(timeout=4)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", type=Path)
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[3]
    catalog_path = args.catalog.resolve(strict=True)
    catalog = json.loads(catalog_path.read_bytes())
    listings = {item["id"]: item for item in catalog["plugins"]}
    official = {"documents", "github", "pdf", "presentations", "spreadsheets", "theme-presets"}
    expected_ids = {f"duya-official.{name}" for name in official}
    assert len(catalog["plugins"]) == 6 and set(listings) == expected_ids, sorted(listings)
    assert all(item["availability"] == "installable" for item in listings.values()), listings
    plugin_id = "duya-official.documents"
    documents = listings[plugin_id]
    github, theme = listings["duya-official.github"], listings["duya-official.theme-presets"]
    assert documents["kind"] == "skill-pack"
    assert github["kind"] == "connector" and github["contributions"] == ["mcp"]
    assert theme["kind"] == "sandbox-view"
    version = documents["version"]
    cli = ["node", str(repo / "apps/cli/dist/index.js")]
    binary = Path(os.environ.get("DUYA_KERNELD_BIN", str(repo / "kernel/target/debug/duya-kerneld")))
    with tempfile.TemporaryDirectory(prefix="duya-market-terminal-") as temp:
        root = Path(temp) / "data"
        work = Path(temp) / "work"
        root.mkdir()
        work.mkdir()
        socket = root / "kernel.sock"
        env = {**os.environ, "DUYA_DATA_DIR": str(root),
               "DUYA_MARKETPLACE_CATALOG_FILE": str(catalog_path), "DUYA_KERNELD_BIN": str(binary),
               "TERM": "xterm-256color"}
        env.pop("DUYA_KERNEL_WS_URL", None)
        env.pop("DUYA_MARKETPLACE_CATALOG_URL", None)

        def run(*arguments: str) -> str:
            result = subprocess.run(cli + list(arguments), cwd=repo, env=env,
                                    capture_output=True, text=True, timeout=25, check=False)
            assert result.returncode == 0, result.stderr
            return result.stdout

        results = run("plugin", "marketplace", "list")
        assert {line.split("\t", 1)[0] for line in results.strip().splitlines()} == expected_ids, results
        assert "migration required" not in results
        assert plugin_id in run("plugin", "marketplace", "list", "word")
        assert documents["publisher"] in run("plugin", "marketplace", "show", plugin_id)
        assert "connector" in run("plugin", "marketplace", "show", github["id"])
        assert "sandbox-view" in run("plugin", "marketplace", "show", theme["id"])
        print("PASS CLI lists exactly six installable plug-ins, including GitHub and Workbench themes details", flush=True)

        daemon = subprocess.Popen(
            [str(binary), "serve", "--data-dir", str(root), "--socket", str(socket),
             "--sandbox", "best-effort", "--durability", "full", "--log-level", "warn"],
            cwd=repo, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        child = None
        master = None
        try:
            deadline = time.monotonic() + 10
            while not socket.exists():
                assert daemon.poll() is None and time.monotonic() < deadline, "Kernel did not open its isolated socket"
                time.sleep(0.05)
            master, slave = pty.openpty()
            try:
                fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 27, 106, 0, 0))
                child = subprocess.Popen(cli + ["tui", "--cwd", str(work)], cwd=repo, env=env,
                                         stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
            finally:
                os.close(slave)
            session_ready = "Type a message or / for commands"
            expect_terminal(master, child, session_ready)
            for query, entry in (("pull request", github), ("color presets", theme)):
                os.write(master, f"/marketplace {query}\r".encode())
                expect_terminal(master, child, entry["name"])
                os.write(master, b"\r")
                # Diff-based terminal painting may omit unchanged ID punctuation.
                expect_terminal(master, child, entry["description"].split(",", 1)[0].split(".")[0])
                os.write(master, b"\x1b")
                expect_terminal(master, child, "Search:")
                os.write(master, b"\x1b")
                expect_terminal(master, child, session_ready)
            print("PASS PTY searches and opens the GitHub and Workbench themes details", flush=True)
            os.write(master, b"/marketplace word\r")
            expect_terminal(master, child, "Documents")
            os.write(master, b"\r")
            expect_terminal(master, child, plugin_id)
            os.write(master, b"i")
            expect_terminal(master, child, "y install")
            assert f"{plugin_id}\t{version}\tDocuments\tavailable" in run("plugin", "marketplace", "list", "word")
            os.write(master, b"y")
            expect_terminal(master, child, "Installed Documents")
            assert f"{plugin_id}\t{version}\tDocuments\tinstalled" in run("plugin", "marketplace", "list", "word")
            os.write(master, b"\x03")
            assert child.wait(timeout=10) == 0
            print("PASS PTY browses, inspects and confirms an install shared with CLI", flush=True)

            actor = run("session", "new", "--cwd", str(work)).strip()
            record = json.loads(run("session", "show", actor))
            mounts = record["actor"]["mounts"]
            assert any(mount["virtual_path"] == f"/agent/marketplace/{plugin_id}/skills"
                       and mount["mode"] == "read_only" for mount in mounts), mounts
            print("PASS real Kernel mounts the installed skill read-only in a new local session", flush=True)
        finally:
            stop(child)
            if master is not None:
                os.close(master)
            stop(daemon, signal.SIGINT)


if __name__ == "__main__":
    main()
