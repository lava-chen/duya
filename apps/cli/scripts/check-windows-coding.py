"""Native, noninteractive CLI Coding and crash-recovery check for a hosted runner."""
import argparse
import http.server
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time

FIRST = "DUYA_WINDOWS_FIXTURE_FIRST"
SECOND = "DUYA_WINDOWS_FIXTURE_RECOVERED"
PROMPTS = ("Windows smoke first turn", "Windows smoke second turn")
ROUTE = "/v1/chat/completions"
MODEL = "release-test"

# Own only the exact installed binary plus this run's random --data-dir.
# Hold the Process handle from before classification through termination.
PROBE = r"""
$ErrorActionPreference = 'Stop'
$rows = @(Get-CimInstance Win32_Process -Filter "Name = 'duya-kerneld.exe'" | Where-Object {
  $_.ExecutablePath -ieq $env:DUYA_QA_KERNEL -and
  $_.CommandLine -match ('(?i)(?:^|\s)--data-dir\s+"' +
    [regex]::Escape($env:DUYA_QA_STATE) + '"(?:\s|$)')
})
if ($rows.Count -gt 1) { throw 'Multiple Kernels own the isolated state.' }
if ($rows.Count -eq 1) {
  try { $p = [Diagnostics.Process]::GetProcessById($rows[0].ProcessId) }
  catch [ArgumentException] { return }
  try {
    $null = $p.Handle
    if ($p.HasExited) { return }
    # Recheck after opening the process handle to avoid stale PID selection.
    $again = Get-CimInstance Win32_Process -Filter "ProcessId = $($p.Id)"
    if (-not $again -or $again.ExecutablePath -ine $rows[0].ExecutablePath -or
        $again.CreationDate -ne $rows[0].CreationDate) { throw 'Kernel identity changed.' }
    if ($env:DUYA_QA_KILL -eq 'yes') {
      $p.Kill()
      if (-not $p.WaitForExit(10000)) { throw 'Kernel termination timed out.' }
    }
    $p.Id
  } finally { $p.Dispose() }
}
"""


def assert_turn(records, expected, actor=None):
    done = [row for row in records if row["type"] == "done"]
    assert len(done) == 1, records
    assert re.fullmatch(r"[A-Za-z0-9_-]+", done[0]["actorId"]), done[0]
    if actor is not None:
        assert done[0]["actorId"] == actor, done[0]
    assert any(row.get("type") == "entry" and row.get("entry", {}).get("kind") ==
               "conversation.assistant_turn" and expected in json.dumps(row["entry"])
               for row in records), records
    return done[0]["actorId"]


def query_owned_pid(env, *, kill=False):
    p = subprocess.run(["pwsh", "-NoProfile", "-NonInteractive", "-Command", PROBE],
                       env=env | {"DUYA_QA_KILL": "yes" if kill else "no"},
                       timeout=20, check=True, capture_output=True, text=True)
    return int(p.stdout.strip()) if p.stdout.strip() else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--launcher", type=Path)
    parser.add_argument("--owned-state", type=Path, help="Only query the Kernel for this temporary state directory")
    parser.add_argument("--kill-owned", action="store_true", help="Force-close the matched Kernel")
    parser.add_argument("--kernel", type=Path, required=True)
    args = parser.parse_args()
    if (sys.platform != "win32" or os.getenv("GITHUB_ACTIONS") != "true"
            or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted" or not os.getenv("RUNNER_TEMP")):
        parser.error("a disposable GitHub-hosted Windows runner is required")
    if args.owned_state:
        runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
        state = args.owned_state.resolve(strict=True)
        if not state.is_relative_to(runner_temp) or state == runner_temp:
            parser.error("Kernel state is not under the disposable runner workspace")
        pid = query_owned_pid(os.environ | {
            "DUYA_QA_KERNEL": str(args.kernel.resolve(strict=True)), "DUYA_QA_STATE": str(state),
        }, kill=args.kill_owned)
        if pid:
            print(pid)
        return
    if args.launcher is None or args.kill_owned:
        parser.error("--launcher is required for the full installed CLI smoke")
    launcher, kernel = [p.resolve(strict=True) for p in (args.launcher, args.kernel)]
    requests = []
    lock = threading.Lock()

    class Fixture(http.server.BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            size = int(self.headers.get("Content-Length", "0"))
            if not (0 < size < 2_000_000):
                self.send_error(400)
                return
            body = json.loads(self.rfile.read(size))
            latest_user = next((msg for msg in reversed(body.get("messages", []))
                                if msg.get("role") == "user"), {})
            message = json.dumps(latest_user.get("content"))
            prompt = next((value for value in PROMPTS if value in message), None)
            with lock:
                requests.append((self.path, body.get("model"), prompt))
            if self.path != ROUTE or body.get("model") != MODEL or prompt is None:
                self.send_error(400)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            marker = FIRST if prompt == PROMPTS[0] else SECOND
            for delta, reason in [({"role": "assistant", "content": marker}, None), ({}, "stop")]:
                chunk = {"id": "duya-windows-qa", "object": "chat.completion.chunk", "model": MODEL,
                         "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")

        def log_message(self, *_):
            pass

    with tempfile.TemporaryDirectory(prefix="duya windows qa ", dir=os.environ["RUNNER_TEMP"]) as tmp:
        work = Path(tmp)
        state = work / "state"
        project = work / "project"
        project.mkdir()
        # Drop real model/endpoint settings and use only a deterministic loopback HTTP backend.
        env = {key: value for key, value in os.environ.items()
               if not key.upper().startswith(("DUYA_", "OPENAI_", "ANTHROPIC_"))}
        env.update(DUYA_DATA_DIR=str(state), DUYA_MODEL_NAME=MODEL, DUYA_MODEL_PROTOCOL="openai",
                   DUYA_MODEL_API_KEY="fixture-only", DUYA_QA_KERNEL=str(kernel), DUYA_QA_STATE=str(state),
                   NO_PROXY="127.0.0.1,localhost", PYTHONUTF8="1")

        def cli(*argv):
            # All command arguments are constants or a validated actor ID; no untrusted shell text.
            p = subprocess.run([str(launcher), *argv], cwd=project, env=env,
                               timeout=45, capture_output=True, text=True, encoding="utf-8")
            if p.returncode:
                raise AssertionError(f"CLI {' '.join(argv)} exited {p.returncode}: {p.stderr[-3000:]}")
            return p.stdout

        def owned_pid(kill=False):
            return query_owned_pid(env, kill=kill)

        def saved(actor, marker):
            entries = json.loads(cli("session", "show", actor))["entries"]["entries"]
            return any(e["kind"] == "conversation.assistant_turn" and marker in json.dumps(e)
                       for e in entries)

        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as backend:
            env["DUYA_MODEL_BASE_URL"] = f"http://127.0.0.1:{backend.server_port}/v1"
            thread = threading.Thread(target=backend.serve_forever, daemon=True)
            thread.start()
            try:
                def turn(prompt):
                    return list(map(json.loads, cli(*prompt).splitlines()))
                actor = assert_turn(turn(["run", "--json", "--prompt", PROMPTS[0]]), FIRST)
                assert saved(actor, FIRST), "First turn did not reach the durable journal"
                assert requests == [(ROUTE, MODEL, PROMPTS[0])], requests
                print("PASS: installed CLI completed a Coding turn using the fixture model", flush=True)
                previous = owned_pid()
                assert previous and owned_pid(kill=True) == previous, "Could not terminate the fixture's exact Kernel"
                assert owned_pid() is None, "Old Kernel still owns the fixture data directory"
                assert saved(actor, FIRST), "First turn was not retained after force-killing the Kernel"
                replacement = owned_pid()
                assert replacement and replacement != previous, "CLI did not start a replacement Kernel"
                assert requests == [(ROUTE, MODEL, PROMPTS[0])], "Completed request was replayed during recovery"
                assert_turn(turn(["run", "--json", "--actor", actor, "--prompt", PROMPTS[1]]), SECOND, actor)
                assert saved(actor, SECOND)
                successful = [(ROUTE, MODEL, prompt) for prompt in PROMPTS]
                assert requests == successful, requests
                # Allow a short bounded observation for accidental asynchronous retry before cleanup.
                time.sleep(0.25)
                assert requests == successful, requests
                print("PASS: installed CLI resumed the same session after force-kill without replay", flush=True)
            finally:
                owned_pid(kill=True)
                backend.shutdown()
                thread.join(timeout=3)


if __name__ == "__main__":
    main()
