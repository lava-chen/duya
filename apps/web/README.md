# Duya Web

Build with `npm run build:web`, then serve the browser bundle locally with
`npm run web-app`. The default URL is http://127.0.0.1:5174/ and
`DUYA_WEB_PORT` can override the port.

Start a Kernel that exposes its protected loopback WebSocket. In Web, go to
Settings → Kernel → External Kernel and enter the address and connection token.
The browser connects to Kernel directly with the Duya Client SDK. The static
server handles no Kernel requests and receives no credentials.

The browser bridge supports opening HTTP(S) links. Local directory picking is unavailable in the browser. Workspace browsing uses
the selected session’s Kernel-scoped read-only file interface.
