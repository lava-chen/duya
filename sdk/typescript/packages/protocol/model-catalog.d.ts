/** Read-only Host catalog contract. These records are not Kernel grants. */
export type ModelInterface = "generation" | "decision" | "realtime" | "action";
export type DecisionQuestionKind = "choice" | "predicate" | "score";
type Rate = { readonly unit: string; readonly microsUsdPerUnit: number };
type InterfaceBase<K extends ModelInterface> = {
  readonly kind: K;
  readonly id: `duya.${K}@${number}`;
  readonly protocol: string;
  /** Missing rates mean unknown, not free. Rates belong to this interface only. */
  readonly rates?: readonly Rate[];
};
export type ModelCapability =
  | (InterfaceBase<"generation"> & {
      readonly contextWindow?: number; readonly maxOutputTokens?: number; readonly inputModalities?: readonly string[];
      readonly tools?: boolean; readonly promptCache?: boolean; readonly thinking?: { supported: boolean; effortLevels?: readonly string[] };
    })
  | (InterfaceBase<"decision"> & {
      readonly stateKinds: readonly ("text" | "json")[]; readonly questionKinds: readonly DecisionQuestionKind[];
      readonly maxQuestions: number; readonly maxChoices: number; readonly maxScoreLevels: number;
    })
  | (InterfaceBase<"realtime"> & {
      readonly transport: "websocket"; readonly audioInputHz: number; readonly audioOutputHz: number;
      readonly audioEncoding: "pcm16le"; readonly maxFrameRate: number; readonly frameMode: "image-item" | "sampled-video" | "none";
      readonly textInput: boolean; readonly tools: boolean; readonly toolExecution?: "blocking" | "concurrent";
      readonly serverInterruption: boolean; readonly manualInterruption: boolean; readonly resumption: boolean;
    })
  | (InterfaceBase<"action"> & {
      readonly observation: readonly ("jpeg" | "pointer-state")[]; readonly output: "pointer-action-chunk";
      readonly maxSteps: number; readonly episodeReset: boolean; readonly predictionOnly: true;
    });
export type ModelCatalogQuery = { readonly providerId?: string } & (
  | { readonly interface?: ModelInterface; readonly capabilities?: never }
  | { readonly interface: "decision"; readonly capabilities: { readonly batch?: boolean; readonly questionKind?: DecisionQuestionKind } }
  | { readonly interface: "realtime"; readonly capabilities: { readonly tools?: boolean; readonly frameMode?: "sampled-video" | "image-item" | "none" } }
  | { readonly interface: "action"; readonly capabilities: { readonly episodeReset?: boolean } }
);
export interface CatalogModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName?: string;
  /** Identity provenance, not evidence of interface support on an account. */
  readonly source: "builtin" | "provider_discovered" | "account_discovered" | "user_override" | "fallback" | "unknown";
  readonly interfaces: readonly ModelCapability[];
}
/** One identity can have several connections. Report each connection separately. */
export interface ModelConnection {
  readonly accountId: string;
  readonly accountState: "ready" | "refreshable";
  readonly modelListing: "listed" | "unverified";
  /** Set only when a locally registered Generation connection targets a custom endpoint. */
  readonly baseUrl?: string;
  readonly enabled: boolean;
  readonly interface: ModelInterface;
}
export interface HostCatalogModelEntry extends CatalogModel {
  readonly connections: readonly ModelConnection[];
}
