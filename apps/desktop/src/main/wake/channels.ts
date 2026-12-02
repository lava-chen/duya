/**
 * apps/desktop/src/main/wake/channels.ts — ChannelBackgroundWakes (plan 488 §3.5)
 *
 * Bridges the channel store to the WakeBus (plan 476).
 *
 * ## Architecture
 *
 * Inbound flow:
 *   channel message → wakeForInbound(agentId, envelope)
 *     → enqueueInboundWake(sessionId, { envelopeId, text })   [via wake-dispatcher]
 *     → notifySessionIdle(sessionId)                             [kick drain]
 *     → dispatcher drain → runWake(sessionId, prompt)
 *     → runWakePromptInExistingSession(sessionId, prompt)
 *       → buildChannelInboundWakePrompt(envelopes)             [via prompts.ts]
 *       → POST /sessions/:id/chat (hidden wake run)
 *
 * Delivery failure flow:
 *   deliverToChannel fails → queueChannelDeliveryFailure()
 *     → reviveForChannelFailures(agentId)
 *     → buildChannelDeliveryFailureWakePrompt(failures)
 *     → enqueueInboundWake(sessionId, { envelopeId: "failure:<id>", text })
 *     → same drain path as inbound
 *
 * Outbound flow (P1.2 stub — full impl in Phase 2):
 *   deliverToChannel() → channelDelivery(agentId, addr, msg)
 *     → logs "stub" until connector transport is wired (Phase 2 P2.2)
 *
 * ## Session ↔ Agent resolution
 *
 * Currently the WakeBus (476) is session-scoped. The channel system is
 * agent-scoped. The mapping "which session corresponds to this agent" is
 * resolved by the gateway wiring (Phase 1 P1.3). For P1.2 we assume the
 * caller has already resolved agentId → sessionId before calling these methods.
 */

import { randomUUID } from 'node:crypto';
import { enqueueInboundWake, notifySessionIdle, queuePendingWakeMutation } from './wake-dispatcher';
import { runWakePromptInExistingSession, type WakeRunOutcome } from './wake-run';
import { normalizeChannelAddress, parseChannelAddress } from '@duya/agent-protocol/channels';
import type { ChannelAddress, ChannelInboundEnvelope, ChannelOutboundMessage, DeliveryFailure } from '@duya/agent-protocol/channels';
import { buildChannelInboundWakePrompt, buildChannelDeliveryFailureWakePrompt, buildChannelAckRedrivePrompt, CHANNEL_INBOUND_WAKE_CUE, CHANNEL_DELIVERY_FAILED_WAKE_CUE } from '@duya/host/channel-prompts';
import { getDesktopHostLocalPendingWakeApi, getDesktopHostSessionApi, isDesktopManagedChannelTurn } from '../cli/desktop-host-api';
import { ipcMessageToNewEvent, newEventToIpcMessage } from '../ipc/core-db-adapters';
import { getSessionManager } from '../agents/session-manager';
import { parseAgentIdFromBotSession } from './bot-session-id';
import { getLogger, LogComponent } from '../logging/logger';
import { openChannelStore } from '../channels/channel-store';
import { getConnectorSecretStore } from '../channels/connector-secret-store';

// =============================================================================
// Inbound envelope store
// =============================================================================

/**
 * In-memory storage for inbound envelopes, keyed by sessionId.
 * Used by reviveForInbound to reconstruct the prompt.
 *
 * Durability: every envelope is also appended to the session's durable
 * `connector.inbound` pending-wake row (persistInboundEnvelope) and the row
 * is cleared when the wake item is consumed, so a restart re-seeds this
 * store from wake-rearm instead of silently dropping the messages.
 */
export const inboundEnvelopeStore = new Map<string, ChannelInboundEnvelope[]>();

// =============================================================================
// Durable envelope persistence (grok-gap: the store above is memory-only, so
// a restart dropped undelivered channel messages even though the durable
// connector.inbound wake marker survived — the marker now carries the
// envelopes themselves, per session).
// =============================================================================

/** Pending-wake row workId for connector.inbound — one row per session. */
const INBOUND_WAKE_KIND = 'connector.inbound' as const;

/**
 * Append an inbound envelope to the session's durable pending-wake row so a
 * restart can restore it into {@link inboundEnvelopeStore} (see wake-rearm).
 * Best-effort: failures log and keep the in-memory path authoritative.
 */
function persistInboundEnvelope(sessionId: string, envelope: ChannelInboundEnvelope): void {
  queuePendingWakeMutation(sessionId, async () => {
    const api = getDesktopHostLocalPendingWakeApi();
    const row = await api.getPendingWake(INBOUND_WAKE_KIND, sessionId);
    const envelopes = loadPersistedInboundEnvelopes(row);
    envelopes.push(envelope);
    await api.persistPendingWake({
      kind: INBOUND_WAKE_KIND,
      workId: sessionId,
      agentId: sessionId,
      lane: 'background',
      title: envelope.text.slice(0, 200),
      quietOriginJson: JSON.stringify({ envelopes }),
    });
  }, (err) => {
    logger.warn('wakeForInbound: durable envelope persist failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    }, LogComponent.Automation);
  });
}

/** Parse the envelope list out of a connector.inbound row (defensively). */
export function loadPersistedInboundEnvelopes(
  row: { quietOriginJson?: string | null; quiet_origin_json?: string | null } | null | undefined,
): ChannelInboundEnvelope[] {
  const raw = row ? (row.quietOriginJson ?? row.quiet_origin_json ?? null) : null;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { envelopes?: unknown };
    return Array.isArray(parsed?.envelopes) ? (parsed.envelopes as ChannelInboundEnvelope[]) : [];
  } catch {
    return [];
  }
}

/**
 * Re-seed the in-memory envelope store from the durable row (restart rearm).
 * Appends so envelopes that arrived between the persist and the rearm are
 * never lost.
 */
export function restoreInboundEnvelopes(sessionId: string, envelopes: ChannelInboundEnvelope[]): void {
  const existing = inboundEnvelopeStore.get(sessionId) ?? [];
  inboundEnvelopeStore.set(sessionId, [...existing, ...envelopes]);
}

// =============================================================================
// Inbound ack redrive (grok ack-obligations parity)
//
// A channel message that wakes the bot but produces NO SendMessage leaves
// the external sender waiting forever — the run is hidden and its final
// text does not reach the channel. Like grok's ack obligations, the run is
// re-driven a bounded number of times with an explicit "invoke SendMessage
// NOW" instruction. The counter is in-memory and per session: a NEW inbound
// message resets the budget, and a restart drops it (best-effort recovery).
// =============================================================================

const ACK_REDRIVE_MAX = 3;
const ACK_REDRIVE_IDLE_DELAY_MS = 5_000;
const ackRedriveCounts = new Map<string, number>();
const ackRedriveTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** True when the run's SSE events contain at least one send_message / SendMessage call. */
export function runUsedChannelDelivery(events: ReadonlyArray<{ type: string; data?: unknown }>): boolean {
  return events.some((event) => {
    if (event.type !== 'tool_use') return false;
    const name = (event.data as { name?: unknown } | undefined)?.name;
    return name === 'send_message' || name === 'SendMessage';
  });
}

/** Test seam — clear redrive bookkeeping between tests. */
export function _resetChannelAckRedriveForTest(): void {
  for (const timer of ackRedriveTimers.values()) clearTimeout(timer);
  ackRedriveTimers.clear();
  ackRedriveCounts.clear();
}

/**
 * After an inbound wake run: clear the redrive budget on delivery, otherwise
 * schedule a hidden ack-redrive run (up to ACK_REDRIVE_MAX per message).
 */
function settleInboundAck(
  sessionId: string,
  envelopes: ChannelInboundEnvelope[],
  outcome: WakeRunOutcome | undefined,
): void {
  if (runUsedChannelDelivery(outcome?.events ?? [])) {
    const pending = ackRedriveTimers.get(sessionId);
    if (pending) {
      clearTimeout(pending);
      ackRedriveTimers.delete(sessionId);
    }
    ackRedriveCounts.delete(sessionId);
    return;
  }

  const attempt = (ackRedriveCounts.get(sessionId) ?? 0) + 1;
  ackRedriveCounts.set(sessionId, attempt);
  if (attempt > ACK_REDRIVE_MAX) {
    logger.warn('Channel ack redrive exhausted: inbound run still produced no SendMessage', {
      sessionId,
      envelopeCount: envelopes.length,
    }, LogComponent.Automation);
    return;
  }

  const existing = ackRedriveTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  ackRedriveTimers.set(
    sessionId,
    setTimeout(() => {
      ackRedriveTimers.delete(sessionId);
      void runChannelAckRedrive(sessionId, envelopes, attempt).catch((err) => {
        logger.warn('Channel ack redrive run failed', {
          sessionId,
          attempt,
          error: err instanceof Error ? err.message : String(err),
        }, LogComponent.Automation);
      });
    }, ACK_REDRIVE_IDLE_DELAY_MS),
  );
}

/** Run one hidden ack-redrive turn and re-arm if it still ends in silence. */
async function runChannelAckRedrive(
  sessionId: string,
  envelopes: ChannelInboundEnvelope[],
  attempt: number,
): Promise<void> {
  const prompt = buildChannelAckRedrivePrompt(envelopes);
  if (!prompt) return;
  logger.info('Channel ack redrive: re-running silent inbound wake', {
    sessionId,
    attempt,
    envelopeCount: envelopes.length,
  }, LogComponent.Automation);
  const outcome = await runWakePromptInExistingSession(sessionId, prompt, {
    agentProfileId: parseAgentIdFromBotSession(sessionId) ?? undefined,
    lane: 'background',
  });
  settleInboundAck(sessionId, envelopes, outcome);
}

// =============================================================================
// Delivery failure queue
// =============================================================================

/**
 * In-memory queue of delivery failures, keyed by sessionId.
 * Persisted across revives via the envelopeId pattern (failure:<id>).
 *
 * Real persistence (pending_wakes) is wired in Phase 1 P1.3.
 */
const deliveryFailureQueues = new Map<string, DeliveryFailure[]>();

const logger = getLogger();

// =============================================================================
// ChannelBackgroundWakes
// =============================================================================



// =============================================================================
// Module-level wakeForInbound (for gateway wiring — plan 488 P1.3)
// =============================================================================

/**
 * Enqueue a channel inbound wake (module-level, for gateway use).
 *
 * This is the gateway-side entry point for the channel wake pipeline:
 *   gateway:inbound → wakeForInbound(sessionId, envelope)
 *     → stores envelope in inboundEnvelopeStore
 *     → calls enqueueInboundWake(sessionId, { envelopeId, text })
 *     → calls notifySessionIdle(sessionId) to kick the dispatcher
 *
 * The dispatcher drain then calls reviveForInbound which reads from
 * inboundEnvelopeStore and calls runWakePromptInExistingSession.
 *
 * In duya, channels are session-scoped (bound via channel_bindings table),
 * so we use sessionId as the agentId for channel store path resolution.
 */
export function wakeForInbound(
  sessionId: string,
  envelope: ChannelInboundEnvelope,
): void {
  const agentId = sessionId; // duya channels are session-scoped

  // In duya, channels are session-scoped (bound via channel_bindings table).
  // We don't validate against the channel store here — the binding is established
  // at the gateway level via getSessionId(). The channel store is used for
  // per-session channel config (label, credentials), not for routing decisions.

  // Store envelope for later revive
  if (!inboundEnvelopeStore.has(sessionId)) {
    inboundEnvelopeStore.set(sessionId, []);
  }
  inboundEnvelopeStore.get(sessionId)!.push(envelope);

  // Durably record the envelope so a restart can re-wake with the full
  // payload (the in-memory store above dies with the process). A NEW message
  // also resets the ack-redrive budget for this session.
  persistInboundEnvelope(sessionId, envelope);
  ackRedriveCounts.delete(sessionId);

  // Channel send/receive marker row (bot-direct chat chips): the wake prompt
  // itself is persisted as a hidden `system` row, so without this marker the
  // channel message is invisible in the bot's chat. Best-effort — a marker
  // failure must never block the wake.
  void appendInboundChannelMarker(sessionId, envelope);

  // Enqueue the connector.inbound wake
  const envelopeId = `${agentId}:${envelope.address.platform}:${envelope.address.chat}`;
  const result = enqueueInboundWake(sessionId, {
    envelopeId,
    text: envelope.text,
  });

  // Kick the dispatcher (dynamic import to avoid circular dependency with wake-dispatcher)
  void import('./wake-dispatcher').then(({ notifySessionIdle: notify }) => notify(sessionId));

  logger.info('wakeForInbound: enqueued connector.inbound wake', {
    sessionId,
    agentId,
    result,
    platform: envelope.address.platform,
  }, LogComponent.AgentProcess);
}

/**
 * Persist one `channel_activity` marker row for an inbound channel envelope
 * (mirrors agent-dm-dispatcher's receiver marker). The structured payload
 * rides metadata.channelMsg (PERSISTED_METADATA_KEYS whitelist) so the
 * renderer's chip grouping + detail view survive reload.
 */
export async function appendInboundChannelMarker(
  sessionId: string,
  envelope: ChannelInboundEnvelope,
): Promise<void> {
  try {
    const text = envelope.text.trim();
    if (!text) return; // reaction-only envelopes have no chat body to show
    const { platform, chat } = envelope.address;
    const address = `${platform}:${chat}`;
    const sender = envelope.sender || platform;
    const message = {
      id: envelope.sourceEventId
        ? `channel-marker-in:${sessionId}:${envelope.address.platform}:${envelope.address.chat}:${envelope.sourceEventId}`
        : `channel-marker-in-${randomUUID()}`,
      session_id: sessionId,
      role: 'user',
      content: `[${platform}] ${sender}: ${text}`,
      status: 'complete',
      msg_type: 'text',
      source: 'channel_activity',
      metadata: {
        source: 'channel_activity',
        channelMsg: {
          direction: 'in',
          address,
          platform,
          chat,
          senderName: sender,
          text,
        },
      },
      created_at: Date.now(),
    };
    const event = ipcMessageToNewEvent(
      sessionId,
      message as unknown as Parameters<typeof ipcMessageToNewEvent>[1],
      null,
    );
    const receipt = await getDesktopHostSessionApi().appendTimeline(sessionId, {
      entries: [event.payload],
      turnId: event.turnId,
    });
    if (receipt.writtenCount === 0) return;
    const broadcast = newEventToIpcMessage(event);
    if (broadcast) {
      getSessionManager().broadcastSessionEvent('message:new', {
        sessionId,
        messages: [broadcast],
      });
    }
  } catch (err) {
    logger.warn('Channel inbound marker append failed (non-fatal)', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    }, LogComponent.AgentProcess);
  }
}

export interface ChannelBackgroundWakes {
  /**
   * Enqueue a channel inbound message as a background wake.
   * Called by the gateway when a channel message arrives.
   *
   * @param sessionId  - The session to wake (resolved by gateway wiring, P1.3)
   * @param agentId    - The agent that owns the channel
   * @param envelope   - The inbound channel message
   */
  wakeForInbound(sessionId: string, agentId: string, envelope: ChannelInboundEnvelope): void;

  /**
   * Revive a queued inbound wake — called when the session becomes idle and
   * the dispatcher is draining background wakes. This builds the actual prompt
   * from the stored envelopes and runs it.
   *
   * In the full implementation this is called by the dispatcher drain when it
   * encounters a `connector.inbound` wake item. The dispatcher passes the
   * sessionId; we look up the stored envelopes per agent.
   *
   * @param sessionId - The session to run the wake in
   * @returns the run outcome when a wake run executed, void when there was
   *          nothing stored to revive
   */
  reviveForInbound(sessionId: string): Promise<WakeRunOutcome | void>;

  /**
   * Deliver an outbound channel message via the connector transport.
   * This is the outgoing half of the channel system.
   *
   * Phase 1 P1.2: stub — logs a warning and returns.
   * Phase 2 P2.2: wires to the actual connector transport.
   *
   * @param agentId     - The agent sending the message
   * @param addressToken - Channel address as a string token, e.g. "slack:C12345"
   * @param outbound    - The message to send
   */
  deliverToChannel(
    agentId: string,
    sessionId: string,
    addressToken: string,
    outbound: ChannelOutboundMessage,
  ): Promise<void>;

  /**
   * Revive queued delivery failures as inbound wakes.
   * Called when the session becomes idle and there are pending failures.
   *
   * @param sessionId - The session to wake
   * @param agentId   - The agent that owns the channel
   */
  reviveForChannelFailures(sessionId: string, agentId: string): Promise<void>;
}

// =============================================================================
// Implementation
// =============================================================================

export class DefaultChannelBackgroundWakes implements ChannelBackgroundWakes {
  wakeForInbound(
    sessionId: string,
    agentId: string,
    envelope: ChannelInboundEnvelope,
  ): void {
    // Validate agent has this channel configured
    const store = openChannelStore(agentId);
    const platforms = store.listPlatforms();
    if (!platforms.includes(envelope.address.platform)) {
      logger.warn('ChannelBackgroundWakes: inbound for unconfigured platform', {
        sessionId,
        agentId,
        platform: envelope.address.platform,
      }, LogComponent.AgentProcess);
      return;
    }

    // Store envelope for later revive
    const key = sessionId;
    if (!inboundEnvelopeStore.has(key)) {
      inboundEnvelopeStore.set(key, []);
    }
    inboundEnvelopeStore.get(key)!.push(envelope);

    // Durably record the envelope (same contract as the module-level path);
    // a NEW message resets the ack-redrive budget.
    persistInboundEnvelope(sessionId, envelope);
    ackRedriveCounts.delete(sessionId);

    // Channel send/receive marker row (bot-direct chat chips) — the live
    // connector-runtime path wakes through THIS method, so the marker must
    // be written here too, not only in the module-level wakeForInbound.
    void appendInboundChannelMarker(sessionId, envelope);

    // Enqueue the inbound wake with the dispatcher
    const result = enqueueInboundWake(sessionId, {
      envelopeId: `${agentId}:${envelope.address.platform}:${envelope.address.chat}`,
      text: envelope.text,
    });

    logger.info('ChannelBackgroundWakes: enqueued inbound wake', {
      sessionId,
      agentId,
      result,
      platform: envelope.address.platform,
    }, LogComponent.AgentProcess);

    // Kick the drain if the session is currently idle
    notifySessionIdle(sessionId);
  }

  async reviveForInbound(sessionId: string): Promise<WakeRunOutcome | void> {
    // Delegate to the module-level function (used by wake-dispatcher.ts integration)
    return reviveForInbound(sessionId);
  }

  async deliverToChannel(
    agentId: string,
    sessionId: string,
    addressToken: string,
    outbound: ChannelOutboundMessage,
  ): Promise<void> {
    // Managed channel replies are sent once from the durable terminal outbox.
    // A tool-call event is never delivery evidence and must not bypass it.
    const botId = parseAgentIdFromBotSession(sessionId);
    if (botId && isDesktopManagedChannelTurn(botId)) {
      throw new Error('managed_channel_reply_is_delivered_after_run_terminal');
    }
    // Dynamically import channelDelivery to avoid circular dependency with electron main
    const { channelDelivery } = await import('../channels/channel-delivery');

    logger.info('ChannelBackgroundWakes: deliverToChannel called', {
      agentId,
      sessionId,
      addressToken,
      outboundKind: outbound.kind,
    }, LogComponent.AgentProcess);

    try {
      await channelDelivery(agentId, addressToken, outbound);

      logger.info('ChannelBackgroundWakes: deliverToChannel succeeded', {
        agentId,
        sessionId,
        addressToken,
      }, LogComponent.AgentProcess);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // Normalize before queueing: a model-composed compound token like
      // "feishu:oc_<chatId>:ou_<userId>" must not be echoed back into the
      // failure wake, or the model keeps reusing the rejected address.
      const address = parseChannelAddress(addressToken);
      const normalizedAddress = address ? normalizeChannelAddress(address) : null;

      logger.error(
        'ChannelBackgroundWakes: deliverToChannel failed',
        new Error(reason),
        { agentId, sessionId, addressToken },
        LogComponent.AgentProcess,
      );

      // Queue the failure for later `[channel-delivery-failed]` wake.
      // channelDelivery validates the token and throws on malformed input,
      // but defensively guard against the address still being null here —
      // otherwise the failure record gets lost (and the original delivery
      // error masks as a TypeError) when the IPC caller passes a token that
      // a future channelDelivery relaxation accepts but parseChannelAddress
      // does not.
      const failure: DeliveryFailure | null = normalizedAddress
        ? {
            sessionId,
            address: normalizedAddress,
            outbound,
            reason,
            failedAt: Date.now(),
          }
        : null;
      if (failure) queueChannelDeliveryFailure(failure);

      // Fire the failure wake without awaiting it: the wake runs its own turn
      // (it acquires the session lock internally), and blocking here would
      // hold the `channel:deliver` IPC past the agent's db-client timeout —
      // observed as a 30s "DB request timeout" tool result masking the real
      // delivery reason.
      void reviveForChannelFailuresWake(sessionId).catch((wakeErr) => {
        logger.warn('ChannelBackgroundWakes: failure wake revival failed', {
          sessionId,
          error: wakeErr instanceof Error ? wakeErr.message : String(wakeErr),
        }, LogComponent.AgentProcess);
      });

      // Re-throw so the IPC caller surfaces the real delivery reason back to
      // the SendMessage tool instead of reporting a false success.
      throw err instanceof Error ? err : new Error(reason);
    }
  }

  async reviveForChannelFailures(sessionId: string, agentId: string): Promise<void> {
    // agentId not needed at this layer (kept for interface symmetry)
    return reviveForChannelFailuresWake(sessionId);
  }
}

// =============================================================================
// Module-level revive functions (exported for wake-dispatcher.ts integration)
// =============================================================================

/**
 * Revive a queued connector.inbound wake by building the rich channel prompt
 * from stored envelopes and running it via runWakePromptInExistingSession.
 *
 * This is the executor that wake-dispatcher.ts calls (Plan B, 488 §1.4) when
 * it drains a connector.inbound background wake item. The dispatcher drain
 * detects connector.inbound by `item.source === 'connector.inbound'` and calls
 * this function instead of the generic buildPrompt path.
 *
 * Does NOT hold the session lock — runWakePromptInExistingSession acquires it
 * internally, so this is safe to call without deadlock risk.
 */
export async function reviveForInbound(sessionId: string): Promise<WakeRunOutcome | void> {
  const envelopes = inboundEnvelopeStore.get(sessionId) ?? [];
  if (!envelopes.length) return;

  const prompt = buildChannelInboundWakePrompt(envelopes);

  // Clear stored envelopes AFTER building the prompt (clearing before would lose
  // the data if runWakePromptInExistingSession throws — in that case the
  // envelopes remain in the store for a potential retry path)
  // NOTE: envelopes are only cleared after successful run completion.
  if (!prompt) {
    // Empty prompt: nothing to wake with, but keep envelopes in case
    // more arrive before the next drain
    return;
  }

  logger.info('ChannelBackgroundWakes: reviving inbound wake', {
    sessionId,
    envelopeCount: envelopes.length,
  }, LogComponent.AgentProcess);

  try {
    const outcome = await runWakePromptInExistingSession(sessionId, prompt, {
      agentProfileId: parseAgentIdFromBotSession(sessionId) ?? undefined,
      lane: 'background',
    });
    // Only clear after successful completion
    inboundEnvelopeStore.delete(sessionId);
    // Grok ack-obligation parity: a run that ends without a single
    // SendMessage re-drives so the external sender is not left waiting.
    settleInboundAck(sessionId, envelopes, outcome);
    return outcome;
  } catch (err) {
    logger.warn('ChannelBackgroundWakes: reviveForInbound failed — envelopes NOT cleared', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    }, LogComponent.AgentProcess);
    // Do NOT clear envelopes on failure — they remain for the next revive
    throw err;
  }
}

/**
 * Revive queued channel delivery failures as an inbound wake.
 * Called by channelDelivery failure path.
 */
export async function reviveForChannelFailuresWake(sessionId: string): Promise<void> {
  const failures = deliveryFailureQueues.get(sessionId) ?? [];
  if (!failures.length) return;

  const prompt = buildChannelDeliveryFailureWakePrompt(failures);
  deliveryFailureQueues.delete(sessionId);

  if (!prompt) return;

  logger.info('ChannelBackgroundWakes: reviving channel delivery failures', {
    sessionId,
    failureCount: failures.length,
  }, LogComponent.AgentProcess);

  const botProfileId = parseAgentIdFromBotSession(sessionId) ?? undefined;
  await runWakePromptInExistingSession(
    sessionId,
    prompt,
    botProfileId ? { agentProfileId: botProfileId } : undefined,
  );
}

// =============================================================================
// Module-level singleton
// =============================================================================

let _instance: ChannelBackgroundWakes | null = null;

export function getChannelBackgroundWakes(): ChannelBackgroundWakes {
  if (!_instance) {
    _instance = new DefaultChannelBackgroundWakes();
  }
  return _instance;
}

// =============================================================================
// Internal helpers (used by gateway wiring in Phase 1 P1.3)
// =============================================================================

/**
 * Queue a delivery failure for later `[channel-delivery-failed]` wake.
 * Called by channelDelivery when the connector transport fails.
 */
export function queueChannelDeliveryFailure(failure: DeliveryFailure): void {
  const key = failure.sessionId;
  if (!deliveryFailureQueues.has(key)) {
    deliveryFailureQueues.set(key, []);
  }
  deliveryFailureQueues.get(key)!.push(failure);
}
