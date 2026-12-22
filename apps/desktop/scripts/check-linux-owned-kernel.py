"""Inspect/stop only the exact daemon spawned by the tested Electron process."""

import argparse
import os
from pathlib import Path
import select
import signal


def proc_fields(proc):
    # comm can contain spaces or parentheses. Fields after its last closing
    # parenthesis start at stat field 3 (state), PPID at field 4.
    return proc.joinpath("stat").read_text().rsplit(") ", 1)[1].split()


def direct_children(parent):
    proc = Path(f"/proc/{parent}")
    try:
        return list(map(int, proc.joinpath(f"task/{parent}/children").read_text().split()))
    except FileNotFoundError:
        if not proc.is_dir():
            return []
        # Some kernels/containers omit task/<tid>/children. Read only the
        # PID/PPID index in that case. Never inspect argv or signal nonchildren.
    children = []
    for candidate in Path("/proc").iterdir():
        if not candidate.name.isascii() or not candidate.name.isdecimal():
            continue
        try:
            fields = proc_fields(candidate)
            if int(fields[1]) == parent:
                children.append(int(candidate.name))
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    return children


def identity(pid, parent, kernel, data):
    try:
        proc = Path(f"/proc/{pid}")
        fields = proc_fields(proc)
        if fields[0] in ("Z", "X") or int(fields[1]) != parent:
            return None
        if proc.joinpath("exe").resolve(strict=True) != kernel:
            return None
        cmd = proc.joinpath("cmdline").read_bytes().rstrip(b"\0").split(b"\0")
        if cmd[1:4] != [b"serve", b"--data-dir", os.fsencode(data)]:
            return None
        return fields[19]  # process start tick
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner-pid", type=int, required=True)
    parser.add_argument("--kernel", type=Path, required=True)
    parser.add_argument("--owned-data", type=Path, required=True)
    parser.add_argument("--kill-owned", action="store_true")
    args = parser.parse_args()
    if args.owner_pid < 2:
        parser.error("expected the launched application's process ID")
    kernel = args.kernel.resolve(strict=True)
    data = args.owned_data.resolve(strict=True)
    matched = [(pid, stamp) for pid in direct_children(args.owner_pid)
               if (stamp := identity(pid, args.owner_pid, kernel, data))]
    if len(matched) > 1:
        raise SystemExit("multiple matching owned Kernels")
    if not matched:
        # Cleanup requests are idempotent. The smoke test separately requires
        # an exact PID receipt from its intentional force-kill operation.
        return
    pid, stamp = matched[0]
    if args.kill_owned:
        # A pidfd keeps the signal tied to the selected process, even if the
        # numeric PID is reused after discovery. Recheck identity after open.
        fd = os.pidfd_open(pid, 0)
        try:
            if identity(pid, args.owner_pid, kernel, data) != stamp:
                raise SystemExit("Kernel identity changed before force termination")
            signal.pidfd_send_signal(fd, signal.SIGKILL)
            poll = select.poll()
            poll.register(fd, select.POLLIN)
            if not poll.poll(10_000):
                raise SystemExit("the exact Kernel did not exit by the deadline")
        finally:
            os.close(fd)
    print(pid)


if __name__ == "__main__":
    main()
