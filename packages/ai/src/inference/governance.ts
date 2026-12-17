import type { ModelIdentity } from "../core/schema.js";
import type { CapabilityId } from "./capability.js";

/** Identifies a reviewed host route, not the externally visible model identity. No embedded credentials. */
export interface ProviderRoute {
  readonly profileId: string;
  readonly model: ModelIdentity;
  readonly capabilityId: CapabilityId;
  readonly accountId: string;
  readonly endpoint: string;
  readonly revision: string;
}

/** A connected service must subscribe to this signal for its entire lifetime, including during open. */
export interface LeaseGuard {
  readonly signal: AbortSignal;
  /** Optional host-owned accounting: report cumulative observed measures, never inferred missing values. */
  reportUsage?(measurements: readonly UsageMeasurement[]): void;
}

/** Trusted host implementation decides the current subject's rights; no fallback or inferred grants. */
export interface Authorization {
  authorize(route: ProviderRoute): LeaseGuard | Promise<LeaseGuard>;
}

export interface CapabilityContext {
  readonly route: ProviderRoute;
  readonly lease: LeaseGuard;
}

/** Resolved only inside the provider/host boundary; never serialize the returned value. */
export interface CredentialProvider<Credential> {
  resolve(route: ProviderRoute, signal: AbortSignal): Promise<Credential>;
}

export interface UsageMeasurement {
  readonly unit: "tokens" | "milliseconds" | "audio_ms" | "frames" | "action_steps" | "requests";
  readonly dimension: string;
  readonly value: number;
  readonly source: "provider" | "local_observation" | "estimate";
}

export interface UsageCheckpoint {
  readonly operationId: string;
  readonly sequence: number;
  /** Cumulative measurement snapshot. Unreturned provider dimensions must be omitted, not zero. */
  readonly measurements: readonly UsageMeasurement[];
  readonly status: "partial" | "complete" | "incomplete";
}

export interface UsageSink {
  record(checkpoint: UsageCheckpoint): void | Promise<void>;
}

/** Extensions are typed per adapter by the caller; adapters validate values and route scope. */
export interface ProviderExtension<Options> {
  readonly providerId: string;
  readonly version: number;
  readonly options: Readonly<Options>;
}

declare const opaqueState: unique symbol;
/** Issued and checked by the trusted provider for the bound route/session, not accepted as authority. */
export interface ProviderStateRef {
  readonly [opaqueState]: true;
  readonly id: string;
}

export interface InferenceOptions<ProviderOptions = never> {
  readonly signal?: AbortSignal;
  readonly extension?: ProviderExtension<ProviderOptions>;
  readonly previousState?: ProviderStateRef;
}
