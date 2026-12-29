"""Zero-dependency Python 3 Harness SDK for `duya-kerneld`."""

from .harness import (
    DEFAULT_SUPPORTED_FEATURES,
    LEASE_LOST_ERROR_CODES,
    VALID_EFFECT_RESOLUTIONS,
    VALID_EXIT_REASONS,
    VALID_TRAP_BARRIER_MODES,
    ActorsClient,
    HarnessConnection,
    KernelCallError,
    TurnScope,
    TurnTracker,
    connect_harness,
    create_trap_barrier,
    deterministic_idempotency_key,
    is_lease_lost_error,
    reconcile_on_bootstrap,
)
from .protocol_types import (
    DEFAULT_HEARTBEAT_INTERVAL_MS,
    DEFAULT_LEASE_TTL_MS,
    MAX_FRAME_BYTES,
    PROTOCOL_VERSION,
)

__all__ = [
    "ActorsClient",
    "DEFAULT_HEARTBEAT_INTERVAL_MS",
    "DEFAULT_LEASE_TTL_MS",
    "DEFAULT_SUPPORTED_FEATURES",
    "HarnessConnection",
    "KernelCallError",
    "LEASE_LOST_ERROR_CODES",
    "MAX_FRAME_BYTES",
    "PROTOCOL_VERSION",
    "TurnScope",
    "TurnTracker",
    "VALID_EFFECT_RESOLUTIONS",
    "VALID_EXIT_REASONS",
    "VALID_TRAP_BARRIER_MODES",
    "connect_harness",
    "create_trap_barrier",
    "deterministic_idempotency_key",
    "is_lease_lost_error",
    "reconcile_on_bootstrap",
]
