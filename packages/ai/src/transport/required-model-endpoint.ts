import { AIError } from "../core/errors.js";

const routeError = () => new AIError("invalid_request", "The selected model profile does not match the required local service endpoint");

function endpoint(value: unknown): URL {
  if (typeof value !== "string" || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(value) || value.trim() !== value ||
    /[?#\\\u0000-\u0020\u007f]/.test(value)) throw routeError();
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw routeError();
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url;
}

/** Keep both configured routing and the actual adapter fetch inside the Kernel-required route. */
export function requireModelEndpoint(
  required: unknown,
  configured: unknown,
  fetchImpl?: typeof fetch,
): typeof fetch {
  const route = endpoint(required);
  if (endpoint(configured).href !== route.href) throw routeError();
  const basePath = route.pathname.replace(/\/+$/, "");
  return (input, init) => {
    const actual = URL.parse(input instanceof Request ? input.url : String(input));
    if (!actual || actual.protocol !== route.protocol || actual.origin !== route.origin || actual.username || actual.password ||
      (actual.pathname !== route.pathname && !actual.pathname.startsWith(`${basePath}/`))) throw routeError();
    return (fetchImpl ?? fetch)(input, { ...init, redirect: "error" });
  };
}
