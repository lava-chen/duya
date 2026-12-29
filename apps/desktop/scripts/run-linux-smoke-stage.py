"""Bound one Linux fixture command and reap even its detached descendants."""

import ctypes
import errno
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


def main():
    if (len(sys.argv) < 5 or sys.argv[3] != "--" or not sys.argv[1].isascii()
            or not sys.argv[1].isdecimal() or not 1 <= int(sys.argv[1]) <= 900):
        raise SystemExit("Usage: run-linux-smoke-stage.py <seconds> <label> -- <command...>")
    seconds, label = int(sys.argv[1]), sys.argv[2]
    # Process groups cannot cover Playwright, Provider workers or PTYs that
    # intentionally detach. Make an owned orphan reparent here, not to init.
    pr_set_child_subreaper = 36
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(pr_set_child_subreaper, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "Could not enable Linux child subreaper")
    children = Path(f"/proc/self/task/{os.getpid()}/children")
    # CONFIG_CHECKPOINT_RESTORE may be off. Fall back to direct PPID checks
    # in /proc without inspecting anyone else's cmdline, env or executable.
    indexed_children = children.is_file()
    if not indexed_children:
        Path("/proc/self/stat").read_bytes()

    def owned_pids():
        if indexed_children:
            yield from map(int, children.read_bytes().split())
            return
        parent = str(os.getpid()).encode()
        for candidate in Path("/proc").iterdir():
            if not candidate.name.isascii() or not candidate.name.isdecimal():
                continue
            try:
                stat = (candidate / "stat").read_bytes().rsplit(b") ", 1)[1].split()
            except (FileNotFoundError, ProcessLookupError, PermissionError):
                continue
            if stat[1] == parent:
                yield int(candidate.name)
    interrupted = None

    def interrupt(signum, _frame):
        nonlocal interrupted
        if interrupted is None:
            interrupted = signum

    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGINT, interrupt)
    deadline = time.monotonic() + seconds
    print(f"START: {label} (deadline {seconds}s)", flush=True)
    try:
        child = subprocess.Popen(sys.argv[4:], stdin=subprocess.DEVNULL, start_new_session=True)
    except OSError as exc:
        print(f"ERROR: {label} could not start: {exc}", file=sys.stderr, flush=True)
        return 126

    def reap():
        """True if any child (including an adopted descendant) still exists."""
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                return False
            if not pid:
                return True
            if pid == child.pid and child.returncode is None:
                child.returncode = os.waitstatus_to_exitcode(status)

    def terminate_owned(sig):
        # Only direct children of this single-threaded supervisor. With no
        # concurrent wait/reap, their PIDs cannot be recycled before the signal.
        for pid in owned_pids():
            try:
                os.kill(pid, sig)
            except OSError as exc:
                if exc.errno != errno.ESRCH:
                    raise

    while interrupted is None and time.monotonic() < deadline:
        reap()
        if child.returncode is not None:
            break
        time.sleep(0.05)
    timed_out = child.returncode is None and interrupted is None
    if timed_out:
        print(f"TIMEOUT: {label}; terminating fixture descendants", flush=True)
    if reap():
        # Old processes may adopt descendants on each exit; recheck the kernel
        # child list until it is empty. Never touch any runner peer process.
        graceful = time.monotonic() + 3
        forced = graceful + 5
        while reap():
            now = time.monotonic()
            if now >= forced:
                print(f"ERROR: {label} could not reap all fixture descendants", file=sys.stderr, flush=True)
                return 125
            terminate_owned(signal.SIGTERM if now < graceful else signal.SIGKILL)
            time.sleep(0.05)
    if interrupted is not None:
        return 128 + interrupted
    if timed_out:
        return 124
    return child.returncode if child.returncode >= 0 else 128 - child.returncode


if __name__ == "__main__":
    try:
        sys.exit(main())
    except OSError as exc:
        print(f"ERROR: Linux fixture supervisor: {exc}", file=sys.stderr, flush=True)
        sys.exit(125)
