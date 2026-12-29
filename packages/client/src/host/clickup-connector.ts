import type { RemoteMcpPreset } from "./mcp-connections.js";

export const clickUpCallbackUri = "http://127.0.0.1:43131/mcp/oauth-callback";
export const clickUpPreset: RemoteMcpPreset = {
  id: "clickup",
  url: "https://mcp.clickup.com/mcp",
  origins: ["https://mcp.clickup.com"],
  clientMetadataDocument: {
    url: "https://www.duya.dev/oauth/desktop-client.json",
    redirectUris: [clickUpCallbackUri],
  },
  scopes: ["read"],
  dynamicRegistration: false,
  allowPersonalToken: false,
  // Explicitly reviewed read tools only; neither annotations nor the plugin define policy.
  tools: ["clickup_get_user", "clickup_get_workspace_hierarchy", "clickup_search",
    "clickup_get_task", "clickup_filter_tasks", "clickup_get_task_comments",
    "clickup_get_document_pages"],
  probe: "clickup_get_user",
};
