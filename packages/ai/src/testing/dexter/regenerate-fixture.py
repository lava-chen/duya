"""Regenerate the v106 fixture with the pinned upstream vla_protocol package.

Run with PYTHONPATH pointing to the d0599e341ebfc1e4327d3c1020105bc5c9c7f20e
checkout's src/interfaces/ and msgpack 1.1.2. No screen, network, or model.
"""
import base64
import json
from pathlib import Path

from vla_protocol import messages as m

PIN = "d0599e341ebfc1e4327d3c1020105bc5c9c7f20e"
fixture = Path(__file__).with_name("v106.fixture.json")
jpeg = base64.b64decode(json.loads(fixture.read_text())["jpeg"])
rect = m.Rect(0, 0, 8, 8)
state = (0.0, 0.0, 0.0, 0.0, 0.0)


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


e = m.MessageType
messages = {
    "serverConfig": m.ServerConfigMessage(
        20,
        m.ImageSchedule(1, 1, 1, True),
        m.PlayNumbers(0.5, 0.1, 0.2, 1.0),
        m.CombineRule(m.CombineRuleName.REPLACE, {}),
    ),
    "viewSet": m.ViewSetMessage(rect),
    "warmupDone": m.SignalMessage(e.WARMUP_DONE),
    "readyA": m.SessionMessage(e.SESSION_READY, "episode_a"),
    "readyB": m.SessionMessage(e.SESSION_READY, "episode_b"),
    "endA": m.SessionMessage(e.SESSION_ENDED, "episode_a"),
    "ackA": m.ObsAckMessage("episode_a", 1),
    "actionsA": m.ActionsMessage("episode_a", ((0.1, 0.2, 0.0, 0.0, 0.0),), 2, 1, 12.5, None),
    "actionsB": m.ActionsMessage("episode_b", ((0.3, 0.4, 0.0, 0.0, 0.0),), 2, 1, 15.0, m.StepStatus.COMPLETE),
    "actionsB2": m.ActionsMessage("episode_b", ((0.2, 0.3, 0.0, 0.0, 0.0),), 3, 2, 15.0, None),
    "obsA": m.ObsMessage("episode_a", jpeg, state, 1, 0.05, True),
}
assert m.PROTOCOL_VERSION == 106
print(json.dumps({"sourceCommit": PIN, "jpeg": b64(jpeg), **{k: b64(m.encode(v)) for k, v in messages.items()}}, indent=2))
