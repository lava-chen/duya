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

## Browse the Marketplace

Open **Settings → Plug-ins → Marketplace** to browse the catalog without a
Kernel connection. Web does not install Marketplace packages; use a connected
Duya Desktop or the local CLI for installation.

The browser uses a same-origin, read-only catalog route. By default the Web
server reads the official v1 catalog; it never installs packages or handles
Kernel credentials. For testing, a local operator can set
`DUYA_MARKETPLACE_CATALOG_FILE` to an absolute path to a valid
`marketplace-v1.json` before starting the Web server. The same-origin Marketplace API
serves skill names and read-only previews after verifying the selected package
index and the requested `SKILL.md`. Browser requests cannot choose another source. No change to the browser's CSP is required.
