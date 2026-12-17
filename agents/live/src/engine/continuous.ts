export type Lane = "A" | "B" | "C" | "D";
export type Side = "LEFT" | "RIGHT";
export type Choice = Side | "ABSENT";
export interface Scene {
  readonly revision: number;
  readonly jpeg: Uint8Array;
}
export type Point = readonly [number, number];
export type Select = (scene: Scene, signal: AbortSignal) => Promise<unknown>;
export interface PredictionPorts {
  readonly generation?: Select;
  readonly realtime?: Select;
  readonly motor?: (scene: Scene, side: Side, signal: AbortSignal) => Promise<Point | undefined>;
  // Independent observation. Neither a model choice nor a motor prediction certifies a target.
  readonly verify: (scene: Scene, side: Side, point: Point) => boolean;
  readonly center: (side: Side) => Point;
}
export type Prediction = {
  outcome: "stale" | "absent" | "invalid" | "disagree" | "miss" | "verified" | "timeout" | "error";
  point?: Point;
  responseMs?: number;
  motorMs?: number;
};

/** Only virtual coordinates leave this loop. Executable input needs separate Kernel authority. */
export class ContinuousPrediction {
  private current?: AbortController;
  private revision = -1;
  private stopped = false;

  constructor(
    private readonly lane: Lane,
    private readonly ports: PredictionPorts,
    private readonly timeoutMs = 30_000,
  ) {
    if (
      (lane !== "C" && !ports.generation) ||
      ((lane === "C" || lane === "D") && !ports.realtime) ||
      ((lane === "B" || lane === "D") && !ports.motor)
    )
      throw Error("Missing required Live inference route");
  }

  stop(): void {
    this.stopped = true;
    this.current?.abort();
  }

  async observe(scene: Scene): Promise<Prediction> {
    if (this.stopped || !Number.isSafeInteger(scene.revision) || scene.revision <= this.revision)
      return { outcome: "stale" };
    this.revision = scene.revision;
    this.current?.abort();
    const controller = (this.current = new AbortController());
    const signal = controller.signal;
    const deadline = setTimeout(() => controller.abort(new Error("timeout")), this.timeoutMs);
    const cancelled = new Promise<Prediction>((resolve) =>
      signal.addEventListener(
        "abort",
        () => resolve({ outcome: this.revision !== scene.revision || this.stopped ? "stale" : "timeout" }),
        { once: true },
      ),
    );
    try {
      return await Promise.race([cancelled, this.predict(scene, signal)]);
    } catch {
      controller.abort();
      return { outcome: "error" };
    } finally {
      clearTimeout(deadline);
      if (this.current === controller) this.current = undefined;
    }
  }

  private async predict(scene: Scene, signal: AbortSignal): Promise<Prediction> {
    const started = performance.now();
    let responseMs: number | undefined;
    const select = async (fn: Select) => {
      const answer = await fn(scene, signal);
      responseMs ??= performance.now() - started;
      return answer;
    };
    const lanes =
      this.lane === "D"
        ? [this.ports.realtime!, this.ports.generation!]
        : [this.lane === "C" ? this.ports.realtime! : this.ports.generation!];
    const choices = await Promise.all(lanes.map(select));
    signal.throwIfAborted();
    if (choices.some((c) => c !== "LEFT" && c !== "RIGHT" && c !== "ABSENT"))
      return { outcome: "invalid", responseMs };
    const side = choices[0] as Choice;
    if (choices.some((c) => c !== side)) return { outcome: "disagree", responseMs };
    if (side === "ABSENT") return { outcome: "absent", responseMs };
    const useMotor = this.lane === "B" || this.lane === "D";
    const before = performance.now();
    const point = useMotor ? await this.ports.motor!(scene, side, signal) : this.ports.center(side);
    signal.throwIfAborted();
    const timing = { responseMs, ...(useMotor && { motorMs: performance.now() - before }) };
    if (
      !point ||
      point.length !== 2 ||
      !point.every(Number.isFinite) ||
      !this.ports.verify(scene, side, point)
    )
      return { outcome: "miss", ...timing };
    return { outcome: "verified", point, ...timing };
  }
}
