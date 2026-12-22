"""Unit tests for the zero-dependency Python Harness SDK."""

from __future__ import annotations

import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from typing import Any, Callable

SDK_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if SDK_ROOT not in sys.path:
    sys.path.insert(0, SDK_ROOT)

from duya_harness_sdk import (  # noqa: E402
    DEFAULT_SUPPORTED_FEATURES,
    HarnessConnection,
    KernelCallError,
    PROTOCOL_VERSION,
    TurnScope,
    TurnTracker,
    create_trap_barrier,
    deterministic_idempotency_key,
    is_lease_lost_error,
    reconcile_on_bootstrap,
)
import duya_harness_sdk.protocol_types as protocol_types  # noqa: E402


class MockKernelServer:
    """Minimal in-process AF_UNIX NDJSON server for HarnessConnection tests."""

    def __init__(self, handler: Callable[[str, dict[str, Any], int | None, MockKernelServer], tuple[bool, Any]]):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="duya-py-")
        self.socket_path = os.path.join(self._tmpdir.name, "k.sock")
        self._handler = handler
        self._server_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._server_sock.bind(self.socket_path)
        self._server_sock.listen(4)
        self._stop = threading.Event()
        self._client_sock: socket.socket | None = None
        self._write_lock = threading.Lock()
        self.received: list[dict[str, Any]] = []
        self._received_lock = threading.Lock()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        self._server_sock.settimeout(0.2)
        while not self._stop.is_set():
            try:
                conn, _ = self._server_sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            self._client_sock = conn
            self._handle_client(conn)

    def _handle_client(self, conn: socket.socket) -> None:
        f = conn.makefile("r", encoding="utf-8", newline="\n")
        try:
            for line in f:
                if self._stop.is_set():
                    break
                line = line.strip()
                if not line:
                    continue
                frame = json.loads(line)
                with self._received_lock:
                    self.received.append(frame)
                op = frame.get("op", "")
                payload = frame.get("payload") or {}
                epoch = frame.get("epoch")
                ok, body = self._handler(op, payload, epoch, self)
                if ok:
                    reply = {"frame": "reply", "id": frame["id"], "ok": True, "result": body}
                else:
                    reply = {"frame": "reply", "id": frame["id"], "ok": False, "error": body}
                self.send_frame(reply)
        except OSError:
            pass
        finally:
            try:
                f.close()
            except OSError:
                pass
            try:
                conn.close()
            except OSError:
                pass

    def send_frame(self, frame: dict[str, Any]) -> None:
        if self._client_sock is None:
            return
        raw = (json.dumps(frame) + "\n").encode("utf-8")
        with self._write_lock:
            try:
                self._client_sock.sendall(raw)
            except OSError:
                pass

    def calls_for(self, op: str) -> list[dict[str, Any]]:
        with self._received_lock:
            return [f for f in self.received if f.get("op") == op]

    def close(self) -> None:
        self._stop.set()
        try:
            self._server_sock.close()
        except OSError:
            pass
        if self._client_sock is not None:
            try:
                self._client_sock.close()
            except OSError:
                pass
        self._thread.join(timeout=2.0)
        self._tmpdir.cleanup()


def _default_handler(
    op: str,
    payload: dict[str, Any],
    _epoch: int | None,
    _server: MockKernelServer,
) -> tuple[bool, Any]:
    if op == "hello":
        return True, {
            "epoch": 7,
            "connection_id": "conn_7",
            "protocol_version": "1",
            "server_version": "0.1.0-test",
            "heartbeat_interval_ms": 60_000,
            "lease_ttl_ms": 15_000,
            "negotiated_features": ["capability-negotiation-v1"],
        }
    if op == "heartbeat":
        return True, {"lease_expires_at_ms": 999999}
    if op == "bootstrap":
        return True, {
            "checkpoint": {"cp_seq": 3, "control_state": {"step": 1}},
            "entries": [],
            "unacked_count": 0,
            "unresolved_effects": [
                {"idempotency_key": "eff_1", "resource": "/fs", "action": "write"}
            ],
            "pending_traps": [],
            "mounts": [],
            "grants": [{"resource_pattern": "*", "actions": ["*"], "policy": "allow"}],
            "budget": {},
            "usage": {},
        }
    if op == "commit":
        return True, {"cp_seq": payload["expected_checkpoint_seq"] + 1, "journal_seq": 10}
    if op == "park":
        if payload.get("wait_traps") == {"trap_ids": ["t_busy"], "mode": "all"}:
            return True, {
                "parked": False,
                "cp_seq": payload["expected_checkpoint_seq"] + 1,
                "next_messages": [{"seq": 9, "payload": {"hi": True}}],
            }
        return True, {"parked": True, "cp_seq": payload["expected_checkpoint_seq"] + 1}
    if op == "exit":
        return True, {"cp_seq": payload["expected_checkpoint_seq"] + 1, "journal_seq": 11}
    if op == "resolve_effect":
        return True, {"effect": {"idempotency_key": payload["idempotency_key"], "status": "settled"}}
    if op == "emit":
        return True, {"ok": True}
    if op == "cancel_traps":
        return True, {"cancelled_trap_ids": payload["trap_ids"]}
    if op == "alarm.schedule":
        return True, {"key": payload["key"], "trigger": payload["trigger"], "payload": payload.get("payload")}
    if op == "alarm.cancel":
        return True, {"cancelled": True}
    if op == "alarm.list":
        return True, {"alarms": [{"key": "a1"}]}
    if op == "process.jobs.read_self":
        return True, {"status": "running", "next_seq": 2, "chunks": []}
    if op == "process.jobs.cancel_self":
        return True, {"status": "cancelled", "detached": False}
    if op == "spawn":
        return True, {"actor_id": "child_1"}
    if op == "send":
        return True, {"seq": 4, "stage": "queued"}
    if op == "actors.wait_children":
        return True, {"status": "parked", "cp_seq": 5, "terminated": False}
    if op == "actors.list_children":
        return True, {"actors": [{"actor_id": "child_1", "status": "ACTIVE"}]}
    if op == "actors.cancel_child":
        return True, {"cancelled": True}
    if op == "actors.capabilities_self":
        return True, {"grants": [{"resource_pattern": "/fs/*", "actions": ["read"]}]}
    if op == "actors.child_entries":
        return True, {"entries": [{"id": "e1"}]}
    if op == "cancel_call":
        return True, {"cancelled": True}
    return False, {"code": "INVALID_ARGUMENT", "message": f"unexpected op {op}"}


class HarnessSdkTests(unittest.TestCase):
    def test_hello_capability_negotiation(self) -> None:
        server = MockKernelServer(_default_handler)
        conn = HarnessConnection(server.socket_path, "actor_1")
        try:
            conn.connect_and_hello(
                "tok_1",
                supported_features=["capability-negotiation-v1", "custom-ext"],
            )
            hello = server.calls_for("hello")[0]
            self.assertEqual(hello["payload"]["protocol_version"], PROTOCOL_VERSION)
            self.assertEqual(
                hello["payload"]["supported_features"],
                ["capability-negotiation-v1", "custom-ext"],
            )
            self.assertEqual(conn.epoch, 7)
            self.assertEqual(conn.connection_id, "conn_7")
            self.assertEqual(conn.protocol_version, "1")
            self.assertEqual(conn.server_version, "0.1.0-test")
            self.assertEqual(conn.negotiated_features, ["capability-negotiation-v1"])
            self.assertIn("capability-negotiation-v1", DEFAULT_SUPPORTED_FEATURES)
        finally:
            conn.close()
            server.close()

    def test_stale_epoch_sets_lease_lost_and_stops_heartbeat(self) -> None:
        hb_count = 0

        def handler(op: str, payload: dict[str, Any], epoch: int | None, srv: MockKernelServer):
            nonlocal hb_count
            if op == "hello":
                return True, {
                    "epoch": 2,
                    "connection_id": "conn_2",
                    "server_version": "0.1.0",
                    "heartbeat_interval_ms": 60,
                }
            if op == "heartbeat":
                hb_count += 1
                return False, {"code": "STALE_EPOCH", "message": "epoch replaced", "retryable": False}
            return _default_handler(op, payload, epoch, srv)

        server = MockKernelServer(handler)
        lost_errors: list[KernelCallError] = []
        conn = HarnessConnection(
            server.socket_path,
            "actor_lease",
            on_lease_lost=lambda e: lost_errors.append(e),
        )
        try:
            conn.connect_and_hello("tok")
            self.assertTrue(conn.lease_lost_event.wait(timeout=2.0))
            time.sleep(0.25)
            # Heartbeat must stop immediately after the first STALE_EPOCH.
            self.assertEqual(hb_count, 1)
            self.assertEqual(len(lost_errors), 1)
            self.assertTrue(is_lease_lost_error(lost_errors[0]))
            self.assertFalse(is_lease_lost_error(KernelCallError("TIMEOUT", "timeout")))
        finally:
            conn.close()
            server.close()

    def test_lease_expired_on_regular_call_triggers_callback_once(self) -> None:
        def handler(op: str, payload: dict[str, Any], epoch: int | None, srv: MockKernelServer):
            if op == "emit":
                return False, {"code": "LEASE_EXPIRED", "message": "expired"}
            return _default_handler(op, payload, epoch, srv)

        server = MockKernelServer(handler)
        seen: list[str] = []
        conn = HarnessConnection(server.socket_path, "actor_exp")
        conn.on_lease_lost(lambda err: seen.append(err.code))
        try:
            conn.connect_and_hello("tok")
            with self.assertRaises(KernelCallError) as ctx:
                conn.emit("t", {"x": 1})
            self.assertTrue(is_lease_lost_error(ctx.exception))
            self.assertTrue(conn.lease_lost_event.is_set())
            with self.assertRaises(KernelCallError):
                conn.emit("t", {"x": 2})
            self.assertEqual(seen, ["LEASE_EXPIRED"])
        finally:
            conn.close()
            server.close()

    def test_cancel_and_kill_signals_preserve_socket(self) -> None:
        server = MockKernelServer(_default_handler)
        signals: list[str] = []
        conn = HarnessConnection(
            server.socket_path,
            "actor_sig",
            on_signal=lambda f: signals.append(str(f.get("signal"))),
        )
        try:
            conn.connect_and_hello("tok")
            server.send_frame({"frame": "push", "kind": "signal", "signal": "CANCEL", "reason": "user"})
            self.assertTrue(conn.cancel_event.wait(timeout=2.0))
            self.assertEqual(signals, ["CANCEL"])
            # Socket must remain usable after CANCEL.
            res = conn.emit("after_cancel", {"ok": True})
            self.assertEqual(res, {"ok": True})
            conn.reset_cancel_event()
            self.assertFalse(conn.cancel_event.is_set())

            server.send_frame({"frame": "push", "kind": "signal", "signal": "KILL", "reason": "shutdown"})
            self.assertTrue(conn.cancel_event.wait(timeout=2.0))
            self.assertEqual(signals, ["CANCEL", "KILL"])
        finally:
            conn.close()
            server.close()

    def test_turn_scope_tracks_exact_seqs_and_advances_checkpoint(self) -> None:
        self.assertIs(TurnTracker, TurnScope)
        server = MockKernelServer(_default_handler)
        conn = HarnessConnection(server.socket_path, "actor_turn")
        try:
            conn.connect_and_hello("tok")
            turn = TurnScope(3)
            turn.mark_consumed({"seq": 12})
            turn.ack(5)
            turn.mark_consumed(12)  # duplicate deduplicated
            self.assertEqual(turn.acked_seqs, [5, 12])

            for bad in (True, False, 1.5, -1, "3", {"id": "no-seq"}):
                with self.assertRaises(ValueError):
                    turn.mark_consumed(bad)  # type: ignore[arg-type]

            with self.assertRaises(ValueError):
                turn.commit(conn, expected_checkpoint_seq=99)
            with self.assertRaises(ValueError):
                turn.commit(conn, acked_seqs=[1])

            res = turn.commit(conn, terminal_result={"done": True})
            self.assertEqual(res["cp_seq"], 4)
            self.assertEqual(turn.checkpoint_seq, 4)
            self.assertEqual(turn.acked_seqs, [])

            commit_frame = server.calls_for("commit")[0]["payload"]
            self.assertEqual(commit_frame["expected_checkpoint_seq"], 3)
            self.assertEqual(commit_frame["acked_seqs"], [5, 12])
            self.assertEqual(commit_frame["terminal_result"], {"done": True})

            turn.mark_consumed(20)
            park_res = turn.park(conn, reason="waiting")
            self.assertEqual(park_res["cp_seq"], 5)
            self.assertEqual(turn.checkpoint_seq, 5)
            self.assertEqual(turn.acked_seqs, [])

            park_frame = server.calls_for("park")[0]["payload"]
            self.assertEqual(park_frame["expected_checkpoint_seq"], 4)
            self.assertEqual(park_frame["acked_seqs"], [20])
        finally:
            conn.close()
            server.close()

    def test_syscalls_and_actors_namespace(self) -> None:
        server = MockKernelServer(_default_handler)
        conn = HarnessConnection(server.socket_path, "actor_all")
        try:
            conn.connect_and_hello("tok")

            self.assertEqual(conn.actors.spawn({"harness_template": "w", "idempotency_key": "k1"}), {"actor_id": "child_1"})
            self.assertEqual(conn.actors.send({"target_actor_id": "child_1", "idempotency_key": "m1", "payload": {}}), {"seq": 4, "stage": "queued"})
            self.assertEqual(conn.actors.list(status="ACTIVE", limit=5), [{"actor_id": "child_1", "status": "ACTIVE"}])
            self.assertEqual(conn.actors.cancel("child_1", force=True, reason="bye"), {"cancelled": True})
            self.assertEqual(conn.actors.capabilities(), [{"resource_pattern": "/fs/*", "actions": ["read"]}])
            self.assertEqual(conn.actors.entries("child_1", after_seq=1, limit=10), {"entries": [{"id": "e1"}]})
            wait_res = conn.actors.wait(
                ["child_1"],
                "all",
                "corr_1",
                {"expected_checkpoint_seq": 4, "control_state": {"k": "v"}},
                message_correlations={"child_1": "mc_1"},
            )
            self.assertEqual(wait_res["status"], "parked")
            wait_payload = server.calls_for("actors.wait_children")[0]["payload"]
            self.assertEqual(wait_payload["barrier"]["message_correlations"], {"child_1": "mc_1"})
            self.assertEqual(wait_payload["park"]["expected_checkpoint_seq"], 4)

            # Effects
            self.assertEqual(len(conn.query_unresolved_effects()), 1)
            eff = conn.resolve_effect("eff_1", "confirmed_settled", evidence={"ok": True}, result={"v": 1})
            self.assertEqual(eff["status"], "settled")
            eff2 = conn.recover_effect("eff_2", "abandoned", evidence={"note": "gone"})
            self.assertEqual(eff2["idempotency_key"], "eff_2")
            with self.assertRaises(ValueError):
                conn.recover_effect("eff_3", "bogus", evidence={"x": 1})
            with self.assertRaises(TypeError):
                conn.recover_effect("eff_3", "confirmed_settled", evidence=None)

            # Emit, traps, park_for_traps
            self.assertEqual(conn.emit("progress", {"pct": 50}, correlation_id="c1", coalesce=True), {"ok": True})
            self.assertEqual(conn.cancel_traps(["t1", "t2"]), ["t1", "t2"])

            empty_barrier = create_trap_barrier([], "any")
            empty_out = conn.park_for_traps(empty_barrier, expected_checkpoint_seq=5)
            self.assertEqual(empty_out["status"], "traps_already_settled")

            busy_barrier = create_trap_barrier(["t_busy"], "all")
            busy_out = conn.park_for_traps(busy_barrier, expected_checkpoint_seq=5)
            self.assertEqual(busy_out["status"], "inbox_non_empty")

            ok_barrier = create_trap_barrier(["t_1"], "any")
            ok_out = conn.park_for_traps(ok_barrier, expected_checkpoint_seq=6, reason="approval")
            self.assertEqual(ok_out["status"], "parked")
            last_park = server.calls_for("park")[-1]["payload"]
            self.assertEqual(last_park["wait_traps"], {"trap_ids": ["t_1"], "mode": "any"})

            # Alarms
            sched = conn.schedule_alarm("a1", {"kind": "delay", "delay_ms": 1000}, payload={"x": 1})
            self.assertEqual(sched["key"], "a1")
            self.assertTrue(conn.cancel_alarm("a1"))
            self.assertEqual(conn.list_alarms(), [{"key": "a1"}])

            # Process jobs
            self.assertEqual(conn.read_process_job("job_1")["status"], "running")
            self.assertNotIn("after_seq", server.calls_for("process.jobs.read_self")[0]["payload"])
            conn.read_process_job("job_1", after_seq=5)
            self.assertEqual(server.calls_for("process.jobs.read_self")[1]["payload"]["after_seq"], 5)
            self.assertEqual(conn.cancel_process_job("job_1")["status"], "cancelled")

            # Exit
            self.assertEqual(conn.actor_exit("completed", 7)["cp_seq"], 8)
            with self.assertRaises(ValueError):
                conn.actor_exit("invalid", 7)

            # Reconcile helper
            seen_effs: list[str] = []
            boot = reconcile_on_bootstrap(conn, lambda e: seen_effs.append(e["idempotency_key"]))
            self.assertEqual(seen_effs, ["eff_1"])
            self.assertEqual(boot["checkpoint"]["cp_seq"], 3)
        finally:
            conn.close()
            server.close()

    def test_deterministic_idempotency_key_and_protocol_types(self) -> None:
        k1 = deterministic_idempotency_key("/fs", "write", {"b": 2, "a": 1})
        k2 = deterministic_idempotency_key("/fs", "write", {"a": 1, "b": 2})
        self.assertEqual(k1, k2)
        k_scoped = deterministic_idempotency_key("/fs", "write", {"a": 1, "b": 2}, scope="turn3")
        self.assertEqual(k_scoped, f"turn3:{k1}")

        self.assertEqual(protocol_types.PROTOCOL_VERSION, "1")
        self.assertEqual(protocol_types.MAX_FRAME_BYTES, 4_194_304)
        self.assertEqual(protocol_types.DEFAULT_LEASE_TTL_MS, 15_000)
        self.assertEqual(protocol_types.DEFAULT_HEARTBEAT_INTERVAL_MS, 5_000)
        self.assertTrue(hasattr(protocol_types, "CommitRequest"))
        self.assertTrue(hasattr(protocol_types, "WireFrame"))


if __name__ == "__main__":
    unittest.main()
