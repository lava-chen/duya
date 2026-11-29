import { resolveDataRoot } from '@duya/data/data-paths';
import { readLocalHostRuntimeFrom } from '@duya/host/host-runtime';
import { CliApiClient } from './client.js';
import { CliApiError } from './errors.js';

export interface GatewayControlTransport {
  get<T>(requestPath: string, opts?: { timeoutMs?: number }): Promise<T>;
  post<T>(requestPath: string, body?: unknown, opts?: { correlationId?: string; timeoutMs?: number }): Promise<T>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const LIFECYCLE_TIMEOUT_MS = 45_000;

interface HostEndpoint {
  readonly origin: string;
  readonly token: string;
}

async function resolveHostEndpoint(): Promise<HostEndpoint | null> {
  const envOrigin = process.env.DUYA_HOST_ORIGIN?.trim();
  const envToken = process.env.DUYA_HOST_TOKEN?.trim();
  if (envOrigin && envToken) {
    return { origin: envOrigin.replace(/\/+$/, ''), token: envToken };
  }
  try {
    const dataRoot = process.env.DUYA_CLI_USER_DATA_DIR?.trim() || resolveDataRoot();
    const runtime = await readLocalHostRuntimeFrom(dataRoot);
    if (!runtime) return null;
    return {
      origin: `http://${runtime.host}:${runtime.port}`,
      token: runtime.token,
    };
  } catch {
    return null;
  }
}

async function fetchHostJson<T>(
  endpoint: HostEndpoint,
  method: 'GET' | 'POST',
  requestPath: string,
  body?: unknown,
  opts?: { correlationId?: string; timeoutMs?: number },
): Promise<{ status: number; payload: unknown; result?: T }> {
  const timeoutMs = opts?.timeoutMs ?? (requestPath.startsWith('/v1/gateway/') ? LIFECYCLE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${endpoint.token}`,
    Accept: 'application/json',
  };
  if (opts?.correlationId) {
    headers['X-Correlation-Id'] = opts.correlationId;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(`${endpoint.origin}${requestPath}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  return { status: response.status, payload, result: payload as T };
}

function toHostCliApiError(status: number, payload: unknown, requestPath: string): CliApiError {
  const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const errObj = obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : undefined;
  const code = typeof errObj?.code === 'string' ? errObj.code : undefined;
  const message =
    typeof errObj?.message === 'string'
      ? errObj.message
      : typeof obj.error === 'string'
        ? obj.error
        : `HTTP ${status} (${requestPath})`;
  if (status === 401) {
    return new CliApiError('auth_failed', 'Authentication failed', message, 401);
  }
  if (status === 404) {
    return new CliApiError('not_found', code ?? 'not_found', message, 404);
  }
  return new CliApiError('server_error', message, message, status);
}

function isGatewayControlUnavailable(status: number, payload: unknown): boolean {
  if (status !== 404 || !payload || typeof payload !== 'object') return false;
  const err = (payload as { error?: { code?: unknown } }).error;
  return err?.code === 'gateway_control_unavailable' || err?.code === 'not_found';
}

/**
 * Connect to the Host's Gateway & Channel HTTP routes (`host-api.json`) first so
 * `duya gateway` and `duya channel` work without Electron. Falls back to Desktop's
 * legacy `CliApiClient` (`cli-api.json`) when the running Host does not expose
 * gateway control routes or no Host descriptor exists.
 */
export async function connectGatewayControlClient(): Promise<GatewayControlTransport> {
  const endpoint = await resolveHostEndpoint();
  if (!endpoint) {
    return CliApiClient.connect();
  }

  let legacyFallback: CliApiClient | null = null;
  const getLegacy = async (): Promise<CliApiClient> => {
    if (!legacyFallback) {
      legacyFallback = await CliApiClient.connect();
    }
    return legacyFallback;
  };

  const request = async <T>(
    method: 'GET' | 'POST',
    requestPath: string,
    body?: unknown,
    opts?: { correlationId?: string; timeoutMs?: number },
  ): Promise<T> => {
    try {
      const { status, payload } = await fetchHostJson<T>(endpoint, method, requestPath, body, opts);
      if (isGatewayControlUnavailable(status, payload)) {
        const legacy = await getLegacy();
        return method === 'GET'
          ? legacy.get<T>(requestPath, opts)
          : legacy.post<T>(requestPath, body, opts);
      }
      // Preserve structured upstream channel-send failure payloads so callers can print details cleanly.
      if (
        requestPath === '/v1/channels/send' &&
        status === 502 &&
        payload &&
        typeof payload === 'object' &&
        'ok' in payload &&
        'platform' in payload
      ) {
        return payload as T;
      }
      if (status < 200 || status >= 300) {
        throw toHostCliApiError(status, payload, requestPath);
      }
      return payload as T;
    } catch (err) {
      if (err instanceof CliApiError) throw err;
      // Network/connection failure reaching Host -> try legacy CLI API before reporting unavailable.
      try {
        const legacy = await getLegacy();
        return method === 'GET'
          ? legacy.get<T>(requestPath, opts)
          : legacy.post<T>(requestPath, body, opts);
      } catch {
        throw new CliApiError(
          'connection_refused',
          'Cannot connect to Duya Host or DUYA app',
          'Neither a running `duya serve` Host nor the DUYA app responded. Start `duya serve` or open DUYA.',
        );
      }
    }
  };

  return {
    get: <T>(requestPath: string, opts?: { timeoutMs?: number }) =>
      request<T>('GET', requestPath, undefined, opts),
    post: <T>(requestPath: string, body?: unknown, opts?: { correlationId?: string; timeoutMs?: number }) =>
      request<T>('POST', requestPath, body, opts),
  };
}
