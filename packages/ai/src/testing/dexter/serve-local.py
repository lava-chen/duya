"""A one-off, authenticated loopback launcher for the pinned upstream runner.

Requires the checked-out source's isolated Python 3.13 environment and a
verified, already downloaded checkpoint directory. It never imports a desktop
client or captures a screen, and does not fetch from Hugging Face.
"""

import asyncio
import json
import os
import sys
from pathlib import Path
from time import perf_counter


async def main() -> None:
    import torch
    from dexter_server.config import CLOSE_TIMEOUT_S, MAX_MESSAGE_BYTES
    from dexter_server.runner import require_model_dir
    from dexter_server.server import SessionServer, load_runner, stop_on_signals
    from websockets.asyncio.server import serve

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA unavailable in the provided Dexter runtime")
    if torch.cuda.get_device_capability(0) not in [
        (int(a) // 10, int(a) % 10)
        for tag in torch.cuda.get_arch_list()
        if (a := tag.removeprefix("sm_")).isdigit()
    ]:
        raise RuntimeError("The installed Torch does not list the CUDA device architecture")
    started = perf_counter()
    runner = load_runner(require_model_dir(Path(sys.argv[1])), "cuda:0")
    server = SessionServer(runner, os.environ["DEXTER_SERVER_KEY"])
    stop_on_signals(asyncio.get_running_loop(), server.stop)
    async with serve(
        server.take_client,
        host="127.0.0.1",
        port=0,
        compression=None,
        max_size=MAX_MESSAGE_BYTES,
        close_timeout=CLOSE_TIMEOUT_S,
    ) as listener:
        port = listener.sockets[0].getsockname()[1]
        print(json.dumps({
            "stage": "listening",
            "port": port,
            "startup_ms": round((perf_counter() - started) * 1000, 1),
            "cuda": torch.version.cuda,
        }), flush=True)
        await server.stopped
    print(json.dumps({
        "stage": "stopped",
        "peak_torch_allocated_mib": round(torch.cuda.max_memory_allocated(0) / 2**20, 1),
        "peak_torch_reserved_mib": round(torch.cuda.max_memory_reserved(0) / 2**20, 1),
    }), flush=True)


if __name__ == "__main__":
    asyncio.run(main())
