export interface McpTokenRecord {
  accessToken: string;
  tokenType?: string;
  refreshToken?: string;
  expiresAtMs?: number;
  scope?: string;
  clientId?: string;
  tokenEndpoint?: string;
}

/**
 * Host-injected credential store for MCP OAuth tokens.
 * `modify` MUST serialize read-modify-write across concurrent calls/processes (including refresh).
 * `delete` MUST serialize against `modify`.
 */
export interface McpTokenStore {
  /** Optional durable recovery marker written within the current modify callback. */
  prepareRefresh?(key: string): Promise<void>;
  read(accountKey: string): Promise<McpTokenRecord | null>;
  modify(
    accountKey: string,
    updater: (current: McpTokenRecord | null) => Promise<McpTokenRecord | null>,
  ): Promise<McpTokenRecord | null>;
  delete(accountKey: string): Promise<void>;
}

export interface McpAuthAuthorizeRequest {
  readonly serverId: string;
  readonly authorizationUrl: string;
  readonly issuer?: string;
  readonly state: string;
  readonly redirectUri: string;
}

export interface McpAuthAuthorizeResult {
  readonly code: string;
  readonly state: string;
}

/**
 * Host-injected interactive browser/CLI login driver (Desktop loopback server or CLI manual code).
 */
export interface McpAuthInteractionDriver {
  readonly redirectUri: string;
  authorize(request: McpAuthAuthorizeRequest, signal?: AbortSignal): Promise<McpAuthAuthorizeResult>;
}

export interface McpProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported?: string[];
}

export interface McpAuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  client_id_metadata_document_supported?: boolean;
  code_challenge_methods_supported?: string[];
}

export interface McpOAuthClientConfig {
  serverId: string;
  serverUrl: string;
  accountKey?: string;
  clientId?: string;
  clientSecret?: string;
  /** Explicit Host-pinned public document and redirect URIs; never inferred from server input. */
  clientMetadataDocument?: { url: string; redirectUris: readonly string[] };
  /** False prevents falling back to registration for managed presets. */
  allowDynamicRegistration?: boolean;
  scopes?: string[];
  allowInsecureLocalhost?: boolean;
}
