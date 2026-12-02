export declare const PROTOCOL_VERSION = "1";
export declare const MAX_FRAME_BYTES = 4194304;
export declare const DEFAULT_LEASE_TTL_MS = 15000;
export declare const DEFAULT_HEARTBEAT_INTERVAL_MS = 5000;

export declare function loadProtocolSchema(): Record<string, unknown>;

export * from "./generated/ProtocolSchemaBundle";
export * from "./generated/WireFrame";
export * from "./generated/ActorRecord";
export * from "./generated/CheckpointRecord";
export * from "./generated/StateEntryRecord";
export * from "./generated/ChannelMessage";
export * from "./generated/EffectIntentRecord";
export * from "./generated/CapabilityGrant";
export * from "./generated/TrapRecord";
export * from "./generated/ResourceDescriptor";
export * from "./generated/ProviderEndpoint";
