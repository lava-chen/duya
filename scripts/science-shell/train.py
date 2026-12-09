"""Deterministic least-squares training with a disjoint synthetic validation split."""
import argparse
import json
import math
from pathlib import Path
import sys
import time


def examples(indices):
    return [(i / 20, 1.5 * i / 20 - 0.7 + 0.015 * math.sin(i)) for i in indices]


def mse(data, weight, bias):
    return sum((weight * x + bias - y) ** 2 for x, y in data) / len(data)


def save(path, state):
    staged = path.with_suffix(".tmp")
    staged.write_text(json.dumps(state, allow_nan=False), encoding="utf-8")
    staged.replace(path)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--epochs", type=int, required=True)
    parser.add_argument("--delay", type=float, default=0.075)
    parser.add_argument("--fail-at", type=int)
    parser.add_argument("--resume", action="store_true")
    options = parser.parse_args()
    training = examples(range(-20, 20, 2))
    validation = examples(range(-19, 21, 2))
    if options.resume:
        ckpt = json.loads(options.checkpoint.read_text(encoding="utf-8"))
        start, weight, bias = ckpt["epoch"], ckpt["weight"], ckpt["bias"]
    else:
        start = weight = bias = 0
    print(json.dumps({"event": "started", "resumed_epoch": start}), flush=True)
    for epoch in range(start + 1, options.epochs + 1):
        errors = [(x, weight * x + bias - y) for x, y in training]
        weight -= 0.7 * 2 * sum(x * error for x, error in errors) / len(errors)
        bias -= 0.7 * 2 * sum(error for _, error in errors) / len(errors)
        if epoch == options.fail_at:
            weight = float("nan")
        metrics = {
            "epoch": epoch, "weight": weight, "bias": bias,
            "train_mse": mse(training, weight, bias),
            "val_mse": mse(validation, weight, bias),
        }
        if not all(math.isfinite(v) for v in metrics.values()):
            print(f"NON_FINITE_METRIC epoch={epoch}; checkpoint unchanged", file=sys.stderr, flush=True)
            return 23
        save(options.checkpoint, metrics)
        print(json.dumps({"event": "epoch", **metrics}), flush=True)
        time.sleep(options.delay)
    print(json.dumps({"event": "completed", "epoch": options.epochs}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
