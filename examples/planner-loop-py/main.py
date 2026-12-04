#!/usr/bin/env python3
"""P0 Reference Harness 2 (Python): Plan-Execute loop proving ABI & language neutrality."""

import os
import sys
import uuid

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "../../sdk/python")))
from duya_harness_sdk import connect_harness  # noqa: E402


def main() -> None:
    kernel = connect_harness()
    boot = kernel.bootstrap()
    cp = boot.get("checkpoint") or {}
    cp_seq = int(cp.get("cp_seq", 0))
    state = cp.get("control_state") or {"plans_completed": 0}
    head_id = cp.get("head_entry_id")

    while True:
        msg = kernel.receive(timeout_ms=800)
        if msg is None:
            p = kernel.park(
                expected_checkpoint_seq=cp_seq,
                control_state=state,
                acked_seqs=[],
                reason="idle",
            )
            if p.get("parked"):
                kernel.close()
                sys.exit(0)
            cp_seq = int(p["cp_seq"])
            continue

        seq = int(msg["seq"])
        goal = (msg.get("payload") or {}).get("goal", "default-goal")

        # Step 1: plan via mounted `/models/mock`
        plan = kernel.invoke(
            "/models/mock",
            "complete",
            {"prompt": f"plan:{goal}"},
            idempotency_key=f"py-plan-{seq}",
            stream=True,
        )

        # Step 2: persist plan artifact via `/fs` if mount available
        write_path = (msg.get("payload") or {}).get("write_path")
        if write_path:
            kernel.invoke(
                "/fs",
                "write",
                {"path": write_path, "data": plan["output"]["text"]},
                idempotency_key=f"py-write-{seq}",
            )

        entry_id = f"py_{uuid.uuid4()}"
        state = {"plans_completed": int(state.get("plans_completed", 0)) + 1}
        c = kernel.commit(
            expected_checkpoint_seq=cp_seq,
            control_state=state,
            append_entries=[
                {
                    "entry_id": entry_id,
                    "parent_id": head_id,
                    "kind": "planner.step",
                    "data": {"goal": goal, "plan": plan["output"]["text"]},
                }
            ],
            head_entry_id=entry_id,
            acked_seqs=[seq],
            events=[
                {
                    "event_type": "planner.completed",
                    "payload": {"goal": goal, "plan": plan["output"]["text"]},
                }
            ],
        )
        cp_seq = int(c["cp_seq"])
        head_id = entry_id


if __name__ == "__main__":
    main()
