"""Zero-dependency Python 3 Harness SDK for `duya-kerneld` over UDS NDJSON."""

from __future__ import annotations

import hashlib
import json
import os
import socket
import threading
from typing import Any, Callable


class KernelCallError(RuntimeError):
    def __init__(self, code: str, message: str, retryable: bool = False, details: Any = None):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.retryable = retryable
        self.details = details


class HarnessConnection:
    def __init__(self, socket_path: str, actor_id: str):
        self.socket_path = socket_path
        self.actor_id = actor_id
        self.epoch: int = 0
        self.connection_id: str = ""
        self.cancel_event = threading.Event()
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._write_lock = threading.Lock()
        self._pending_lock = threading.Lock()
        self._pending: dict[str, tuple[threading.Event, dict[str, Any]]] = {}
        self._delta_handlers: dict[str, Callable[[Any, int], None]] = {}
        self._call_seq = 0
        self._last_cs_hash: str | None = None
        self._closed = threading.Event()

    def connect_and_hello(self, lease_token: str) -> None:
        self._sock.connect(self.socket_path)
        reader = threading.Thread(target=self._reader_loop, daemon=True)
        reader.start()
        res = self._raw_call(
            "hello",
            None,
            {
                "actor_id": self.actor_id,
                "lease_token": lease_token,
                "protocol_version": "1",
            },
        )
        self.epoch = int(res["epoch"])
        self.connection_id = str(res["connection_id"])
        interval = max(1.0, float(res.get("heartbeat_interval_ms", 5000)) / 1000.0)
        hb = threading.Thread(target=self._heartbeat_loop, args=(interval,), daemon=True)
        hb.start()

    def _heartbeat_loop(self, interval_s: float) -> None:
        while not self._closed.wait(interval_s):
            try:
                self._call("heartbeat", {})
            except Exception:
                break

    def _reader_loop(self) -> None:
        f = self._sock.makefile("r", encoding="utf-8", newline="\n")
        try:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                frame = json.loads(line)
                ftype = frame.get("frame")
                if ftype == "reply":
                    cid = frame["id"]
                    with self._pending_lock:
                        entry = self._pending.pop(cid, None)
                        self._delta_handlers.pop(cid, None)
                    if entry is not None:
                        ev, box = entry
                        box["frame"] = frame
                        ev.set()
                elif ftype == "push":
                    kind = frame.get("kind")
                    if kind == "delta":
                        with self._pending_lock:
                            cb = self._delta_handlers.get(frame.get("call_id", ""))
                        if cb is not None:
                            cb(frame.get("data"), int(frame.get("chunk_index", 0)))
                    elif kind == "signal":
                        if frame.get("signal") in ("CANCEL", "KILL"):
                            self.cancel_event.set()
        finally:
            self._closed.set()
            with self._pending_lock:
                for ev, box in self._pending.values():
                    box["error"] = RuntimeError("kernel socket closed")
                    ev.set()
                self._pending.clear()

    def _raw_call(
        self,
        op: str,
        epoch: int | None,
        payload: dict[str, Any],
        on_delta: Callable[[Any, int], None] | None = None,
    ) -> Any:
        with self._pending_lock:
            self._call_seq += 1
            cid = f"py_{self._call_seq}"
            ev = threading.Event()
            box: dict[str, Any] = {}
            self._pending[cid] = (ev, box)
            if on_delta is not None:
                self._delta_handlers[cid] = on_delta

        frame = {"frame": "call", "id": cid, "epoch": epoch, "op": op, "payload": payload}
        raw = (json.dumps(frame) + "\n").encode("utf-8")
        with self._write_lock:
            self._sock.sendall(raw)

        ev.wait()
        if "error" in box:
            raise box["error"]
        reply = box["frame"]
        if reply.get("ok"):
            return reply.get("result")
        err = reply.get("error") or {}
        raise KernelCallError(
            err.get("code", "INTERNAL_ERROR"),
            err.get("message", "kernel error"),
            bool(err.get("retryable", False)),
            err.get("details"),
        )

    def _call(
        self,
        op: str,
        payload: dict[str, Any],
        on_delta: Callable[[Any, int], None] | None = None,
    ) -> Any:
        return self._raw_call(op, self.epoch, payload, on_delta=on_delta)

    def bootstrap(self) -> dict[str, Any]:
        res = self._call("bootstrap", {})
        cp = res.get("checkpoint")
        if cp and "control_state" in cp:
            self._last_cs_hash = _hash_json(cp["control_state"])
        return res

    def list_resources(self, prefix: str | None = None) -> list[dict[str, Any]]:
        payload = {"prefix": prefix} if prefix else {}
        return self._call("resources.list", payload).get("resources", [])

    def receive(self, timeout_ms: int = 30_000) -> dict[str, Any] | None:
        return self._call("receive", {"timeout_ms": timeout_ms}).get("message")

    def poll_steer(self, limit: int = 32) -> list[dict[str, Any]]:
        return self._call("poll_steer", {"limit": limit}).get("messages", [])

    def invoke(
        self,
        resource: str,
        action: str,
        args: dict[str, Any],
        *,
        idempotency_key: str | None = None,
        side_effect: bool | None = None,
        budget_estimate: dict[str, Any] | None = None,
        stream: bool = False,
        on_delta: Callable[[Any, int], None] | None = None,
        on_trap: str = "wait",
        timeout_ms: int | None = None,
    ) -> dict[str, Any]:
        return self._call(
            "invoke",
            {
                "resource": resource,
                "action": action,
                "args": args,
                "idempotency_key": idempotency_key,
                "side_effect": side_effect,
                "budget_estimate": budget_estimate,
                "stream": stream,
                "on_trap": on_trap,
                "timeout_ms": timeout_ms,
            },
            on_delta=on_delta,
        )

    def commit(
        self,
        *,
        expected_checkpoint_seq: int,
        control_state: Any = None,
        append_entries: list[dict[str, Any]] | None = None,
        head_entry_id: str | None = None,
        base_entry_id: str | None = None,
        acked_seqs: list[int] | None = None,
        events: list[dict[str, Any]] | None = None,
        terminal: bool = False,
    ) -> dict[str, Any]:
        cs_send = None
        new_hash = None
        if control_state is not None:
            h = _hash_json(control_state)
            if h != self._last_cs_hash:
                cs_send = control_state
                new_hash = h
        res = self._call(
            "commit",
            {
                "expected_checkpoint_seq": expected_checkpoint_seq,
                "control_state": cs_send,
                "append_entries": append_entries or [],
                "head_entry_id": head_entry_id,
                "base_entry_id": base_entry_id,
                "acked_seqs": acked_seqs or [],
                "events": events or [],
                "terminal": terminal,
            },
        )
        if new_hash is not None:
            self._last_cs_hash = new_hash
        return res

    def park(
        self,
        *,
        expected_checkpoint_seq: int,
        control_state: Any = None,
        append_entries: list[dict[str, Any]] | None = None,
        head_entry_id: str | None = None,
        base_entry_id: str | None = None,
        acked_seqs: list[int] | None = None,
        wake_at_ms: int | None = None,
        reason: str | None = None,
    ) -> dict[str, Any]:
        cs_send = None
        new_hash = None
        if control_state is not None:
            h = _hash_json(control_state)
            if h != self._last_cs_hash:
                cs_send = control_state
                new_hash = h
        res = self._call(
            "park",
            {
                "expected_checkpoint_seq": expected_checkpoint_seq,
                "control_state": cs_send,
                "append_entries": append_entries or [],
                "head_entry_id": head_entry_id,
                "base_entry_id": base_entry_id,
                "acked_seqs": acked_seqs or [],
                "wake_at_ms": wake_at_ms,
                "reason": reason,
            },
        )
        if new_hash is not None:
            self._last_cs_hash = new_hash
        return res

    def close(self) -> None:
        self._closed.set()
        try:
            self._sock.close()
        except OSError:
            pass


def connect_harness() -> HarnessConnection:
    socket_path = os.environ["DUYA_KERNEL_SOCKET"]
    actor_id = os.environ["DUYA_ACTOR_ID"]
    lease_token = os.environ["DUYA_LEASE_TOKEN"]
    conn = HarnessConnection(socket_path, actor_id)
    conn.connect_and_hello(lease_token)
    return conn


def _hash_json(val: Any) -> str:
    return hashlib.sha256(json.dumps(val, sort_keys=True).encode("utf-8")).hexdigest()
