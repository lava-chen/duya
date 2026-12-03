// High-level entry: the opinionated harness framework plus its kernel connection.
// Internal boundary: `@duya/harness` owns the agent runtime, traits, and kits;
// `@duya/harness-sdk` owns the raw kernel harness transport. New wire or
// transport capability belongs in harness-sdk; new orchestration belongs here.
export * from "@duya/harness";
export * from "@duya/harness-sdk";
