"""Exercise the public installer using a local candidate, without user credentials or state."""

import argparse
import errno
import fcntl
import hashlib
import http.server
import json
import os
from pathlib import Path
import pty
import select
import signal
import sys
import struct
import subprocess
import tempfile
import termios
import threading
import time


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("asset_name")
    parser.add_argument("--layout-only", action="store_true", help="Skip IPC tests on hosts that forbid Unix sockets.")
    args = parser.parse_args()
    archive = args.archive.resolve(strict=True)
    installer = Path(__file__).resolve().parents[1] / "install.sh"
    prefix, platform, arch = args.asset_name.removesuffix(".tar.gz").rsplit("-", 2)
    version = prefix.removeprefix("duya-cli-")
    assert platform in ("linux", "darwin") and arch in ("arm64", "x64")
    assert (platform, arch) == (sys.platform, os.uname().machine.replace("x86_64", "x64").replace("aarch64", "arm64"))
    assert args.asset_name == f"duya-cli-{version}-{platform}-{arch}.tar.gz"
    assert all(part.isascii() and part.isdigit() for part in version.split("-", 1)[0].split("."))
    assert all(char in "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-" for char in version)
    with tempfile.TemporaryDirectory(prefix="duya-release-", dir="/tmp" if platform == "darwin" else None) as tmp:
        work = Path(tmp).resolve()
        for name in ("home", "fixture", "project"):
            (work / name).mkdir()
        env = {
            "HOME": str(work / "home"), "PATH": f"{work}/fixture:/usr/bin:/bin",
            "TERM": "xterm-256color", "LANG": "C.UTF-8",
            "DUYA_DATA_DIR": str(work / "state"),
            "DUYA_VERSION": version,
            "DUYA_BIN_DIR": str(work / "bin"),
            "DUYA_HOME": str(work / "install"),
            "CLI_FIXTURE_ARCHIVE": str(archive),
        }
        with archive.open("rb") as source:
            digest = hashlib.file_digest(source, "sha256").hexdigest()
        (work / "fixture/SHA256SUMS").write_text(f"{digest}  {args.asset_name}\n")
        # Replace only release downloads; let the real installer verify/extract/activate the candidate.
        fixture = work / "fixture/curl"
        fixture.write_text(
            '#!/bin/sh\nset -eu\n'
            '[ "$1" = --fail ] && [ "$2" = --location ] && [ "$3" = --silent ] '
            '&& [ "$4" = --show-error ] && [ "$5" = --retry ] '
            '&& [ "$7" = --retry-delay ] && [ "$9" = --connect-timeout ] || exit 2\n'
            'shift 10\n'
            '[ "$1" = --max-time ] && [ "$4" = --output ] || exit 2\n'
            'url=$3; output=$5\n'
            'case "$url" in\n'
            f'  https://github.com/lava-chen/duya/releases/download/cli/v{version}/{args.asset_name}) '
            'cp "$CLI_FIXTURE_ARCHIVE" "$output" ;;\n'
            f'  https://github.com/lava-chen/duya/releases/download/cli/v{version}/SHA256SUMS) '
            'cp "$(dirname "$0")/SHA256SUMS" "$output" ;;\n'
            '  *) exit 22 ;;\nesac\n'
        )
        fixture.chmod(0o755)
        subprocess.run(["/bin/sh", installer], env=env, cwd=work, check=True, timeout=45)
        cli = work / "bin/duya"
        kerneld = (work / "install/current/runtime/duya-kerneld").resolve(strict=True)
        node = work / "install/current/runtime/node"
        for runtime in (node, kerneld):
            assert os.access(runtime, os.X_OK)

        def run(*argv, overrides=None, check=True):
            return subprocess.run([cli, *argv], cwd=work / "project",
                                  env=env | (overrides or {}), check=check,
                                  timeout=25, capture_output=True, text=True)

        checksum = work / "fixture/SHA256SUMS"
        checksum.write_text(f"{'0' * 64}  {args.asset_name}\n")
        bad = subprocess.run(["/bin/sh", installer], env=env, cwd=work, timeout=45, capture_output=True, text=True)
        assert bad.returncode != 0 and "SHA-256 mismatch" in bad.stderr, bad.stderr
        assert run("--version").stdout.strip() == f"Duya {version}"
        assert "Usage:" in run("--help").stdout
        subprocess.run([node, "--input-type=module", "-e", """
            import { accessSync } from 'node:fs';
            import { resolveCliDistribution } from './apps/cli/dist/distribution.js';
            const distribution = await resolveCliDistribution();
            const { loadTuiPluginsFromDisk } = await import('./apps/cli/dist/tui/runtime/plugin-loader.js');
            const loaded = await loadTuiPluginsFromDisk({
              bundledPluginDirs: distribution.bundledPluginDirs,
              dataDir: process.env.DUYA_DATA_DIR,
            });
            if (!loaded.extensions.some(extension =>
              extension.name === 'duya.agent-coding.tui' && typeof extension.register === 'function'
            )) throw Error('Missing bundled Coding TUI extension: ' + loaded.diagnostics.join('; '));
            accessSync(distribution.harnesses[0].spec.args[0]);
            accessSync('./packages/client/dist/host/provider-worker.js');
        """], cwd=work / "install/current/app", env=env, check=True, timeout=15)
        missing = run("kernel", "status", overrides={"DUYA_KERNELD_BIN": str(work / "missing-daemon")}, check=False)
        assert missing.returncode != 0 and "Could not start duya-kerneld" in missing.stderr, missing.stderr
        assert "Unhandled 'error' event" not in missing.stderr, missing.stderr
        print("PASS: fresh install, checksum, bundled runtime, help/version, and missing-daemon diagnostic", flush=True)
        if not args.layout_only:
            check_first_turn(work, cli, kerneld, env, run)


def check_first_turn(work, cli, kerneld, env, run):
    marker = "DUYA_RELEASE_FIRST_TURN_OK"
    prompt = "Reply with the smoke marker."
    calls = []

    class Backend(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802 (BaseHTTPRequestHandler API)
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, payload.get("model"), prompt in json.dumps(payload["messages"])))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for delta, reason in [({"role": "assistant", "content": marker}, None), ({}, "stop")]:
                chunk = {"id": "duya-release-test", "object": "chat.completion.chunk", "model": "release-test",
                         "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")

        def log_message(self, *_):
            pass

    state = work / "state"
    node = (work / "install/current/runtime/node").resolve()
    provider_worker = work / "install/current/app/packages/client/dist/host/provider-worker.js"

    def process_args(pid):
        if sys.platform == "linux":
            proc = Path("/proc") / str(pid)
            return proc / "exe", [os.fsdecode(x) for x in (proc / "cmdline").read_bytes().split(b"\0") if x]
        # This test uses an isolated short, space-free temporary root. Always
        # match both the installed executable and a unique fixture argument.
        row = subprocess.run(["ps", "-ww", "-p", str(pid), "-o", "command="],
                             check=False, capture_output=True, text=True, timeout=5).stdout.strip()
        args = row.split()
        return (Path(args[0]) if args else None), args

    def stop_provider():
        try:
            pid = int(json.loads((state / "model-provider.json").read_text())["pid"])
            exe, argv = process_args(pid)
            if exe and exe.resolve() == node.resolve() and any(
                Path(arg).resolve() == provider_worker.resolve() for arg in argv[1:]
            ):
                os.kill(pid, signal.SIGTERM)
        except (OSError, ValueError, KeyError):
            pass

    def daemon_pid():
        if sys.platform == "linux":
            pids = [int(p.name) for p in Path("/proc").glob("[0-9]*") if p.name.isdigit()]
        else:
            rows = subprocess.run(["ps", "-ww", "-axo", "pid=,command="], check=True,
                                  capture_output=True, text=True, timeout=5).stdout.splitlines()
            candidates = [row.split(maxsplit=1) for row in rows if str(state) in row and "duya-kerneld" in row]
            pids = [int(row[0]) for row in candidates if len(row) == 2 and row[0].isdigit()]
        for pid in pids:
            try:
                exe, argv = process_args(pid)
                if exe and exe.resolve() == kerneld and str(state) in argv:
                    return pid
            except (FileNotFoundError, PermissionError, ProcessLookupError):
                pass
        return None

    def tick_until(predicate, seconds=15):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            value = predicate()
            if value:
                return value
            time.sleep(0.08)
        raise TimeoutError("Expected Duya state did not appear")

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Backend) as backend:
        thread = threading.Thread(target=backend.serve_forever, daemon=True)
        thread.start()
        env.update(DUYA_MODEL_NAME="release-test", DUYA_MODEL_PROTOCOL="openai",
                   DUYA_MODEL_API_KEY="fixture-only", DUYA_MODEL_BASE_URL=f"http://127.0.0.1:{backend.server_port}/v1")
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))
        process = subprocess.Popen([cli, "tui"], env=env, cwd=work / "project", stdin=slave,
                                   stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        screen = bytearray()

        def read_screen():
            if select.select([master], [], [], 0.15)[0]:
                try:
                    screen.extend(os.read(master, 65536))
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
            if process.poll() is not None:
                raise AssertionError(f"TUI exited with {process.returncode}: {screen[-3000:]!r}")
            return screen

        try:
            def tui_ready():
                view = read_screen()
                # Alternate-screen setup precedes shell.init(); early input is dropped until a session exists.
                return (state / "kernel.sock").is_socket() and b"Type a message or / for commands" in view

            try:
                tick_until(tui_ready)
                os.write(master, prompt.encode() + b"\r")
                tick_until(lambda: marker.encode() in read_screen(), 25)
            except TimeoutError as error:
                raise AssertionError(f"First turn did not render; fixture calls={calls!r}, screen={screen[-3000:]!r}") from error
            assert calls == [("/v1/chat/completions", "release-test", True)], calls
            print("PASS: installed TUI -> bundled Kernel -> fixture HTTP provider -> visible first response", flush=True)
            listing = run("session", "list").stdout.strip().splitlines()
            assert len(listing) == 1, listing
            actor = listing[0].split("\t")[0]

            def saved_response():
                data = json.loads(run("session", "show", actor).stdout)
                return any(e.get("kind") == "conversation.assistant_turn" and marker in json.dumps(e)
                           for e in data["entries"]["entries"])

            tick_until(saved_response)
            pid = tick_until(daemon_pid)
            process.terminate()
            # Keep consuming the PTY while the TUI exits: resetting terminal
            # modes and leaving the alternate screen can flush synchronous IO.
            deadline = time.monotonic() + 10
            while process.poll() is None and time.monotonic() < deadline:
                if select.select([master], [], [], 0.15)[0]:
                    try:
                        screen.extend(os.read(master, 65536))
                    except OSError as error:
                        if error.errno != errno.EIO:
                            raise
                        time.sleep(0.05)
            assert process.poll() is not None, f"TUI did not exit after SIGTERM: {screen[-3000:]!r}"
            os.kill(pid, signal.SIGKILL)
            tick_until(lambda: daemon_pid() is None)
            assert saved_response(), "The completed turn was not retained across a daemon restart"
            assert daemon_pid() is not None and daemon_pid() != pid
            assert len(calls) == 1, "A completed model request was replayed"
            print("PASS: completed session survives SIGKILL and restart without replay", flush=True)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
            os.close(master)
            if pid := daemon_pid():
                os.kill(pid, signal.SIGTERM)
                tick_until(lambda: daemon_pid() is None, 5)
            stop_provider()
            backend.shutdown()
            thread.join(timeout=2)


if __name__ == "__main__":
    main()
