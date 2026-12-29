"""Zero-dependency Python 3 Harness SDK for `duya-kerneld` over UDS NDJSON."""

from __future__ import annotations

import hashlib
import json
import os
import socket
import threading
from typing import Any, Callable, Mapping, Sequence

from .protocol_types import DEFAULT_HEARTBEAT_INTERVAL_MS, PROTOCOL_VERSION

DEFAULT_SUPPORTED_FEATURES: tuple[str, ...] = ("capability-negotiation-v1",)
LEASE_LOST_ERROR_CODES: frozenset[str] = frozenset({"STALE_EPOCH", "LEASE_EXPIRED"})
VALID_EFFECT_RESOLUTIONS: frozenset[str] = frozenset(
    {"confirmed_settled", "confirmed_not_executed", "abandoned"}
)
VALID_EXIT_REASONS: frozenset[str] = frozenset({"completed", "cancelled"})
VALID_TRAP_BARRIER_MODES: frozenset[str] = frozenset({"all", "any"})


class KernelCallError(RuntimeError):
    """Structured error returned by `duya-kerneld` for a failed syscall."""

    def __init__(
        self,
        code: str,
        message: str,
        retryable: bool = False,
        details: Any = None,
    ):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.retryable = retryable
        self.details = details


def is_lease_lost_error(err: BaseException) -> bool:
    """Return True if *err* indicates this connection lost its actor lease."""
    return isinstance(err, KernelCallError) and err.code in LEASE_LOST_ERROR_CODES


def deterministic_idempotency_key(
    resource: str,
    action: str,
    args: Any,
    scope: str | None = None,
) -> str:
    """Compute a stable SHA-256 idempotency key from canonical JSON inputs."""
    canonical = json.dumps(
        {"resource": resource, "action": action, "args": args},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    )
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return f"{scope}:{digest}" if scope else digest


def create_trap_barrier(
    trap_ids: Sequence[str],
    mode: str = "all",
) -> dict[str, Any]:
    """Build a `WaitTrapsBarrier` payload for `park` / `park_for_traps`."""
    if mode not in VALID_TRAP_BARRIER_MODES:
        raise ValueError(
            f"Invalid trap barrier mode: {mode!r}. Expected one of: all, any"
        )
    return {"trap_ids": list(trap_ids), "mode": mode}


def reconcile_on_bootstrap(
    conn: HarnessConnection,
    resolver: Callable[[dict[str, Any]], Any],
) -> dict[str, Any]:
    """Bootstrap an actor and invoke *resolver* for each unresolved effect intent."""
    boot = conn.bootstrap()
    for effect in boot.get("unresolved_effects") or ():
        resolver(effect)
    return boot


def _validate_non_negative_int(value: Any, name: str) -> int:
    # `bool` subclasses `int` in Python, so reject it explicitly.
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{name} must be a non-negative integer, got {value!r}")
    return value


class TurnScope:
    """Tracks exact consumed channel message seqs and optimistic checkpoint seq."""

    def __init__(self, initial_checkpoint_seq: int = 0):
        self._checkpoint_seq = _validate_non_negative_int(
            initial_checkpoint_seq, "initial_checkpoint_seq"
        )
        self._acked: set[int] = set()

    @property
    def checkpoint_seq(self) -> int:
        return self._checkpoint_seq

    @property
    def acked_seqs(self) -> list[int]:
        return sorted(self._acked)

    def sync_checkpoint(self, cp_seq: int) -> None:
        self._checkpoint_seq = _validate_non_negative_int(cp_seq, "cp_seq")

    def mark_consumed(self, msg_or_seq: int | Mapping[str, Any]) -> int:
        """Record a consumed message or channel sequence number for the next ack."""
        if isinstance(msg_or_seq, Mapping):
            if "seq" not in msg_or_seq:
                raise ValueError("Message mapping is missing required 'seq' field")
            raw_seq = msg_or_seq["seq"]
        else:
            raw_seq = msg_or_seq
        seq = _validate_non_negative_int(raw_seq, "seq")
        self._acked.add(seq)
        return seq

    ack = mark_consumed

    def _check_managed_kwargs(self, kwargs: dict[str, Any]) -> None:
        if "expected_checkpoint_seq" in kwargs:
            raise ValueError(
                "TurnScope manages expected_checkpoint_seq; do not pass it explicitly"
            )
        if "acked_seqs" in kwargs:
            raise ValueError(
                "TurnScope manages acked_seqs; call mark_consumed() instead"
            )

    def _advance(self, res: dict[str, Any]) -> dict[str, Any]:
        if isinstance(res, Mapping) and "cp_seq" in res:
            self._checkpoint_seq = int(res["cp_seq"])
        self._acked.clear()
        return res

    def commit(self, conn: HarnessConnection, **kwargs: Any) -> dict[str, Any]:
        """Commit using the tracked checkpoint seq and exact consumed `acked_seqs`."""
        self._check_managed_kwargs(kwargs)
        res = conn.commit(
            expected_checkpoint_seq=self._checkpoint_seq,
            acked_seqs=sorted(self._acked),
            **kwargs,
        )
        return self._advance(res)

    def park(self, conn: HarnessConnection, **kwargs: Any) -> dict[str, Any]:
        """Park using the tracked checkpoint seq and exact consumed `acked_seqs`."""
        self._check_managed_kwargs(kwargs)
        res = conn.park(
            expected_checkpoint_seq=self._checkpoint_seq,
            acked_seqs=sorted(self._acked),
            **kwargs,
        )
        return self._advance(res)

    def park_for_traps(
        self,
        conn: HarnessConnection,
        barrier: Mapping[str, Any],
        **kwargs: Any,
    ) -> dict[str, Any]:
        """Park on a trap barrier using the tracked checkpoint seq and `acked_seqs`."""
        self._check_managed_kwargs(kwargs)
        outcome = conn.park_for_traps(
            barrier,
            expected_checkpoint_seq=self._checkpoint_seq,
            acked_seqs=sorted(self._acked),
            **kwargs,
        )
        res = outcome.get("result")
        if isinstance(res, Mapping):
            self._advance(dict(res))
        return outcome


TurnTracker = TurnScope


class ActorsClient:
    """Namespace client for actor lifecycle and supervision syscalls."""

    def __init__(self, conn: HarnessConnection):
        self._conn = conn

    def spawn(self, request: dict[str, Any]) -> dict[str, Any]:
        return self._conn.spawn(request)

    def send(self, request: dict[str, Any]) -> dict[str, Any]:
        return self._conn.send(request)

    def wait(
        self,
        child_actor_ids: Sequence[str],
        mode: str,
        correlation_id: str,
        park: Mapping[str, Any],
        *,
        message_correlations: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        cs_send, new_hash = self._conn._prepare_control_state(park.get("control_state"))
        barrier: dict[str, Any] = {
            "child_actor_ids": list(child_actor_ids),
            "mode": mode,
            "correlation_id": correlation_id,
        }
        if message_correlations is not None:
            barrier["message_correlations"] = dict(message_correlations)
        park_payload = self._conn._build_park_payload(
            expected_checkpoint_seq=park["expected_checkpoint_seq"],
            control_state=cs_send,
            append_entries=park.get("append_entries"),
            head_entry_id=park.get("head_entry_id"),
            base_entry_id=park.get("base_entry_id"),
            acked_seqs=park.get("acked_seqs"),
            wake_at_ms=park.get("wake_at_ms"),
            wait_traps=park.get("wait_traps"),
            reason=park.get("reason"),
        )
        res = self._conn._call(
            "actors.wait_children",
            {"barrier": barrier, "park": park_payload},
        )
        if new_hash is not None:
            self._conn._last_cs_hash = new_hash
        return res

    def list(
        self,
        *,
        status: str | None = None,
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        payload: dict[str, Any] = {}
        if status is not None:
            payload["status"] = status
        if limit is not None:
            payload["limit"] = limit
        return list(self._conn._call("actors.list_children", payload).get("actors", []))

    def cancel(
        self,
        child_actor_id: str,
        *,
        force: bool = False,
        reason: str | None = None,
    ) -> dict[str, Any]:
        return self._conn._call(
            "actors.cancel_child",
            {
                "child_actor_id": child_actor_id,
                "force": bool(force),
                "reason": reason,
            },
        )

    def capabilities(self) -> list[dict[str, Any]]:
        return list(self._conn._call("actors.capabilities_self", {}).get("grants", []))

    def entries(
        self,
        actor_id: str,
        *,
        after_seq: int | None = None,
        head_entry_id: str | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"actor_id": actor_id}
        if after_seq is not None:
            payload["after_seq"] = after_seq
        if head_entry_id is not None:
            payload["head_entry_id"] = head_entry_id
        if limit is not None:
            payload["limit"] = limit
        return self._conn._call("actors.child_entries", payload)


class HarnessConnection:
    """Multiplexed thread-safe client for a single actor lease over UDS NDJSON."""

    def __init__(
        self,
        socket_path: str,
        actor_id: str,
        *,
        on_lease_lost: Callable[[KernelCallError], None] | None = None,
        on_signal: Callable[[dict[str, Any]], None] | None = None,
    ):
        self.socket_path = socket_path
        self.actor_id = actor_id
        self.epoch: int = 0
        self.connection_id: str = ""
        self.protocol_version: str = PROTOCOL_VERSION
        self.server_version: str = ""
        self.negotiated_features: list[str] = []
        self.cancel_event = threading.Event()
        self.lease_lost_event = threading.Event()
        self.actors = ActorsClient(self)
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._write_lock = threading.Lock()
        self._pending_lock = threading.Lock()
        self._callback_lock = threading.Lock()
        self._pending: dict[str, tuple[threading.Event, dict[str, Any]]] = {}
        self._delta_handlers: dict[str, Callable[[Any, int], None]] = {}
        self._lease_lost_listeners: list[Callable[[KernelCallError], None]] = []
        self._signal_listeners: list[Callable[[dict[str, Any]], None]] = []
        self._lease_lost_notified = False
        self._call_seq = 0
        self._last_cs_hash: str | None = None
        self._closed = threading.Event()
        self._stop_heartbeat = threading.Event()

        if on_lease_lost is not None:
            self._lease_lost_listeners.append(on_lease_lost)
        if on_signal is not None:
            self._signal_listeners.append(on_signal)

    def on_lease_lost(
        self,
        callback: Callable[[KernelCallError], None],
    ) -> Callable[[], None]:
        """Register a callback invoked once when the lease is lost."""
        with self._callback_lock:
            self._lease_lost_listeners.append(callback)

        def unsubscribe() -> None:
            with self._callback_lock:
                try:
                    self._lease_lost_listeners.remove(callback)
                except ValueError:
                    pass

        return unsubscribe

    def on_signal(
        self,
        callback: Callable[[dict[str, Any]], None],
    ) -> Callable[[], None]:
        """Register a callback invoked for every out-of-band signal push frame."""
        with self._callback_lock:
            self._signal_listeners.append(callback)

        def unsubscribe() -> None:
            with self._callback_lock:
                try:
                    self._signal_listeners.remove(callback)
                except ValueError:
                    pass

        return unsubscribe

    def reset_cancel_event(self) -> None:
        """Clear `cancel_event` after a harness has handled a cancel signal."""
        self.cancel_event.clear()

    def connect_and_hello(
        self,
        lease_token: str,
        *,
        supported_features: Sequence[str] | None = None,
    ) -> None:
        self._sock.connect(self.socket_path)
        reader = threading.Thread(target=self._reader_loop, daemon=True)
        reader.start()
        features = list(
            DEFAULT_SUPPORTED_FEATURES
            if supported_features is None
            else supported_features
        )
        res = self._raw_call(
            "hello",
            None,
            {
                "actor_id": self.actor_id,
                "lease_token": lease_token,
                "protocol_version": PROTOCOL_VERSION,
                "supported_features": features,
            },
        )
        self.epoch = int(res["epoch"])
        self.connection_id = str(res["connection_id"])
        self.protocol_version = str(res.get("protocol_version", PROTOCOL_VERSION))
        self.server_version = str(res.get("server_version", ""))
        raw_negotiated = res.get("negotiated_features")
        self.negotiated_features = (
            [str(item) for item in raw_negotiated]
            if isinstance(raw_negotiated, list)
            else []
        )
        interval = max(
            0.05,
            float(res.get("heartbeat_interval_ms", DEFAULT_HEARTBEAT_INTERVAL_MS))
            / 1000.0,
        )
        hb = threading.Thread(target=self._heartbeat_loop, args=(interval,), daemon=True)
        hb.start()

    def _handle_lease_lost(self, err: KernelCallError) -> None:
        # Stop heartbeats immediately without closing the socket so callers can observe state cleanly.
        self.lease_lost_event.set()
        self._stop_heartbeat.set()
        with self._callback_lock:
            if self._lease_lost_notified:
                return
            self._lease_lost_notified = True
            listeners = list(self._lease_lost_listeners)
        for cb in listeners:
            try:
                cb(err)
            except Exception:
                # Isolate listener bugs from the transport thread.
                pass

    def _heartbeat_loop(self, interval_s: float) -> None:
        while not self._closed.is_set() and not self._stop_heartbeat.wait(interval_s):
            if self._closed.is_set() or self._stop_heartbeat.is_set():
                break
            try:
                self._call("heartbeat", {})
            except KernelCallError as err:
                if is_lease_lost_error(err):
                    break
                break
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
                        with self._callback_lock:
                            listeners = list(self._signal_listeners)
                        for cb in listeners:
                            try:
                                cb(frame)
                            except Exception:
                                pass
        finally:
            self._closed.set()
            self._stop_heartbeat.set()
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
        call_err = KernelCallError(
            err.get("code", "INTERNAL_ERROR"),
            err.get("message", "kernel error"),
            bool(err.get("retryable", False)),
            err.get("details"),
        )
        if is_lease_lost_error(call_err):
            self._handle_lease_lost(call_err)
        raise call_err

    def _call(
        self,
        op: str,
        payload: dict[str, Any],
        on_delta: Callable[[Any, int], None] | None = None,
    ) -> Any:
        return self._raw_call(op, self.epoch, payload, on_delta=on_delta)

    def _prepare_control_state(
        self,
        control_state: Any,
    ) -> tuple[Any, str | None]:
        if control_state is None:
            return None, None
        h = _hash_json(control_state)
        if h == self._last_cs_hash:
            return None, None
        return control_state, h

    def _build_park_payload(
        self,
        *,
        expected_checkpoint_seq: int,
        control_state: Any = None,
        append_entries: Sequence[dict[str, Any]] | None = None,
        head_entry_id: str | None = None,
        base_entry_id: str | None = None,
        acked_seqs: Sequence[int] | None = None,
        wake_at_ms: int | None = None,
        wait_traps: Mapping[str, Any] | None = None,
        reason: str | None = None,
    ) -> dict[str, Any]:
        return {
            "expected_checkpoint_seq": expected_checkpoint_seq,
            "control_state": control_state,
            "append_entries": list(append_entries) if append_entries else [],
            "head_entry_id": head_entry_id,
            "base_entry_id": base_entry_id,
            "acked_seqs": list(acked_seqs) if acked_seqs else [],
            "wake_at_ms": wake_at_ms,
            "wait_traps": dict(wait_traps) if wait_traps is not None else None,
            "reason": reason,
        }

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

    def cancel_call(self, target_call_id: str) -> bool:
        res = self._call("cancel_call", {"target_call_id": target_call_id})
        return bool(res.get("cancelled", False))

    def resolve_effect(
        self,
        idempotency_key: str,
        resolution: str,
        *,
        evidence: Any = None,
        result: Any = None,
        actual_usage: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        res = self._call(
            "resolve_effect",
            {
                "idempotency_key": idempotency_key,
                "resolution": resolution,
                "evidence": evidence,
                "result": result,
                "actual_usage": actual_usage,
            },
        )
        return res.get("effect")

    def query_unresolved_effects(self) -> list[dict[str, Any]]:
        return list(self.bootstrap().get("unresolved_effects", []))

    def recover_effect(
        self,
        idempotency_key: str,
        resolution: str,
        *,
        evidence: Any,
        result: Any = None,
        actual_usage: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if resolution not in VALID_EFFECT_RESOLUTIONS:
            raise ValueError(
                f"Invalid effect resolution: {resolution!r}. "
                "Expected one of: confirmed_settled, confirmed_not_executed, abandoned"
            )
        if evidence is None:
            raise TypeError("Resolving an unknown effect requires non-None evidence")
        return self.resolve_effect(
            idempotency_key,
            resolution,
            evidence=evidence,
            result=result,
            actual_usage=actual_usage,
        )

    def emit(
        self,
        topic: str,
        payload: Any = None,
        *,
        correlation_id: str | None = None,
        coalesce: bool = False,
    ) -> dict[str, Any]:
        return self._call(
            "emit",
            {
                "topic": topic,
                "correlation_id": correlation_id,
                "coalesce": bool(coalesce),
                "payload": payload,
            },
        )

    def cancel_traps(self, trap_ids: Sequence[str]) -> list[str]:
        res = self._call("cancel_traps", {"trap_ids": list(trap_ids)})
        return list(res.get("cancelled_trap_ids", []))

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
        terminal_result: Any = None,
    ) -> dict[str, Any]:
        cs_send, new_hash = self._prepare_control_state(control_state)
        payload: dict[str, Any] = {
            "expected_checkpoint_seq": expected_checkpoint_seq,
            "control_state": cs_send,
            "append_entries": append_entries or [],
            "head_entry_id": head_entry_id,
            "base_entry_id": base_entry_id,
            "acked_seqs": acked_seqs or [],
            "events": events or [],
            "terminal": bool(terminal),
        }
        if terminal_result is not None:
            payload["terminal_result"] = terminal_result
        res = self._call("commit", payload)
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
        wait_traps: Mapping[str, Any] | None = None,
        reason: str | None = None,
    ) -> dict[str, Any]:
        cs_send, new_hash = self._prepare_control_state(control_state)
        res = self._call(
            "park",
            self._build_park_payload(
                expected_checkpoint_seq=expected_checkpoint_seq,
                control_state=cs_send,
                append_entries=append_entries,
                head_entry_id=head_entry_id,
                base_entry_id=base_entry_id,
                acked_seqs=acked_seqs,
                wake_at_ms=wake_at_ms,
                wait_traps=wait_traps,
                reason=reason,
            ),
        )
        if new_hash is not None:
            self._last_cs_hash = new_hash
        return res

    def park_for_traps(
        self,
        barrier: Mapping[str, Any],
        **park_kwargs: Any,
    ) -> dict[str, Any]:
        trap_ids = barrier.get("trap_ids") or []
        if len(trap_ids) == 0:
            return {
                "status": "traps_already_settled",
                "result": {
                    "parked": False,
                    "cp_seq": park_kwargs["expected_checkpoint_seq"],
                },
            }
        result = self.park(**park_kwargs, wait_traps=barrier)
        if result.get("parked"):
            status = "parked"
        elif result.get("next_messages"):
            status = "inbox_non_empty"
        else:
            status = "traps_already_settled"
        return {"status": status, "result": result}

    def schedule_alarm(
        self,
        key: str,
        trigger: dict[str, Any],
        payload: Any = None,
    ) -> dict[str, Any]:
        return self._call(
            "alarm.schedule",
            {"key": key, "trigger": trigger, "payload": payload},
        )

    def cancel_alarm(self, key: str) -> bool:
        res = self._call("alarm.cancel", {"key": key})
        return bool(res.get("cancelled", False))

    def list_alarms(self) -> list[dict[str, Any]]:
        return list(self._call("alarm.list", {}).get("alarms", []))

    def read_process_job(
        self,
        job_id: str,
        after_seq: int | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"job_id": job_id}
        if after_seq is not None:
            payload["after_seq"] = after_seq
        return self._call("process.jobs.read_self", payload)

    def cancel_process_job(self, job_id: str) -> dict[str, Any]:
        return self._call("process.jobs.cancel_self", {"job_id": job_id})

    def spawn(self, request: dict[str, Any]) -> dict[str, Any]:
        return self._call("spawn", request)

    def send(self, request: dict[str, Any]) -> dict[str, Any]:
        return self._call("send", request)

    def actor_exit(self, reason: str, expected_checkpoint_seq: int) -> dict[str, Any]:
        if reason not in VALID_EXIT_REASONS:
            raise ValueError(
                f"Invalid exit reason: {reason!r}. Expected one of: completed, cancelled"
            )
        return self._call(
            "exit",
            {
                "expected_checkpoint_seq": expected_checkpoint_seq,
                "reason": reason,
            },
        )

    def close(self) -> None:
        self._closed.set()
        self._stop_heartbeat.set()
        try:
            self._sock.close()
        except OSError:
            pass


def connect_harness(
    *,
    supported_features: Sequence[str] | None = None,
    on_lease_lost: Callable[[KernelCallError], None] | None = None,
    on_signal: Callable[[dict[str, Any]], None] | None = None,
) -> HarnessConnection:
    socket_path = os.environ["DUYA_KERNEL_SOCKET"]
    actor_id = os.environ["DUYA_ACTOR_ID"]
    lease_token = os.environ["DUYA_LEASE_TOKEN"]
    conn = HarnessConnection(
        socket_path,
        actor_id,
        on_lease_lost=on_lease_lost,
        on_signal=on_signal,
    )
    conn.connect_and_hello(lease_token, supported_features=supported_features)
    return conn


def _hash_json(val: Any) -> str:
    return hashlib.sha256(
        json.dumps(val, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
