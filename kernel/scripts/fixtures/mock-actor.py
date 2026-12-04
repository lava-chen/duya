#!/usr/bin/env python3
"""Python cross-process fixture for receive, invoke, checkpoint, and park."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "sdk/python"))
from duya_harness_sdk import connect_harness


def main() -> None:
    kernel = connect_harness()
    checkpoint = kernel.bootstrap().get("checkpoint") or {}
    cp_seq = checkpoint.get("cp_seq", 0)
    head = checkpoint.get("head_entry_id")
    while True:
        message = kernel.receive(timeout_ms=800)
        if message is None:
            parked = kernel.park(expected_checkpoint_seq=cp_seq, control_state={}, acked_seqs=[], reason="idle")
            if parked["parked"]:
                kernel.close()
                return
            cp_seq = parked["cp_seq"]
            continue
        seq = message["seq"]
        payload = message["payload"]
        result = kernel.invoke("/models/mock", "complete", {"prompt": payload["text"]},
                               idempotency_key=f"mock-invoke-{seq}", stream=True)
        text = result["output"]["text"]
        kernel.invoke("/fs", "write", {"path": payload["write_path"], "data": text},
                      idempotency_key=f"mock-write-{seq}")
        entry_id = f"mock_{seq}"
        committed = kernel.commit(
            expected_checkpoint_seq=cp_seq,
            control_state={},
            append_entries=[{"entry_id": entry_id, "parent_id": head, "kind": "mock.result", "data": {"text": text}}],
            head_entry_id=entry_id,
            acked_seqs=[seq],
            events=[{"event_type": "mock.completed", "payload": {"text": text}}],
        )
        cp_seq = committed["cp_seq"]
        head = entry_id


if __name__ == "__main__":
    main()
