export type SpawnRollbackErrorEntry = {
  label: string;
  message: string;
};

export type SpawnRollbackResult = {
  ok: boolean;
  errors: SpawnRollbackErrorEntry[];
};

type RollbackStep = {
  label: string;
  rollbackFn: () => Promise<void> | void;
};

/**
 * Tracks compensating cleanup steps for a multi-step worker spawn so partial
 * side effects can be unwound safely in reverse order if a later step fails.
 */
export class PendingSpawnGuard {
  private readonly steps: RollbackStep[] = [];
  private disarmed = false;

  track(label: string, rollbackFn: () => Promise<void> | void): void {
    if (this.disarmed) {
      // Failing fast prevents silent leaked resources if code registers a
      // cleanup step after the spawn already committed or rolled back.
      throw new Error(`Cannot track rollback step "${label}" on a disarmed PendingSpawnGuard.`);
    }
    this.steps.push({ label, rollbackFn });
  }

  disarm(): void {
    this.disarmed = true;
    this.steps.length = 0;
  }

  isArmed(): boolean {
    return !this.disarmed;
  }

  async rollback(): Promise<SpawnRollbackResult> {
    if (this.disarmed) {
      return { ok: true, errors: [] };
    }

    // Disarm and drain synchronously before awaiting so concurrent or repeated
    // rollback calls cannot double-execute compensations.
    this.disarmed = true;
    const pending = this.steps.splice(0);
    const errors: SpawnRollbackErrorEntry[] = [];

    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const step = pending[i];
      try {
        await step.rollbackFn();
      } catch (error: unknown) {
        // Capture every cleanup failure instead of throwing so earlier spawn
        // errors are never masked and remaining compensations still execute.
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ label: step.label, message });
      }
    }

    return { ok: errors.length === 0, errors };
  }
}

export function createPendingSpawnGuard(): PendingSpawnGuard {
  return new PendingSpawnGuard();
}
