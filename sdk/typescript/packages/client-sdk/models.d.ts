import type { HostCatalogModelEntry, ModelCatalogQuery } from "@duya-ai/protocol/model-catalog";
export type * from "@duya-ai/protocol/model-catalog";
export interface ModelCatalogPort {
  listCapabilities(query?: ModelCatalogQuery): Promise<readonly HostCatalogModelEntry[]>;
}
export declare function createModelCatalogClient(port: ModelCatalogPort): {
  readonly models: { list(query?: ModelCatalogQuery): Promise<readonly HostCatalogModelEntry[]> };
};
export declare function parseModelCatalogQuery(input?: unknown): ModelCatalogQuery;
