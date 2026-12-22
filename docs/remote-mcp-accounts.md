# App connectors and remote MCP accounts

## Connect an app

In local Desktop, open **Settings → Plug-ins → Browse Marketplace** and install the app.
Sign in on the provider's website. If you install without signing in, return to
**Settings → Plug-ins → Apps** to connect later. Open the app to inspect its
tools, manage accounts or retry sign-in. Each account has a separate credential,
connection ID and tool bindings. Disconnecting removes the local credential and
unmounts that account. Revoke access separately on the provider's website.

GitHub controls access to repositories through its [installation settings](https://github.com/settings/installations)
and the signed-in user's permissions. Duya starts with GitHub's read-only MCP
header. Allowing write tools in Duya requires a native confirmation and does
not expand the GitHub grant. In read-write mode the current Host confirms
each invocation, including reads. If a provider lacks a read-only transport or
reviewed read tools, the read-only catalog can be empty.

The official v4 Marketplace supplies the OAuth declaration and approved origins.
GitHub uses a registered client and the Duya token exchange endpoint. The browser
returns to `http://127.0.0.1:43131/mcp/oauth-callback`. A system keyring must
be available. Desktop refuses the Linux plaintext fallback. No token or account
label is needed in the prompt. The shared Kernel publishes the provider name
and a per-account namespace. Desktop owns the credentials and must remain
available for its connected apps.

## Use apps in Coding

- Ask Coding to use an app or select it with `@GitHub` or **Apps and MCP**.
  Coding discovers the currently permitted tools. A mention does not grant access.
- In a running chat, switch individual accounts off or on in the composer.
  The switch affects subsequent Coding tool discovery and calls. It does not
  cancel requests already in progress or change GitHub permissions.
- Protected sessions receive exact tool grants. For a new connection or a new
  binding, choose **Add to this chat** in the local Desktop session. Sessions
  that cannot be verified by the local Host need to be reopened or recreated.
- Web can inspect mounted accounts and use the same Coding controls on the
  same Kernel. In the TUI use `/apps`, `/apps github off` or `/apps github on`.
  Use the six-character account suffix to disambiguate accounts. OAuth,
  disconnect and write-mode changes stay in Desktop.
- CodeGraph is local to a trusted folder. On Linux the isolated launcher uses
  the installed npm bundle, bubblewrap and a 512 MiB temporary index. A failed
  launch can be retried in the new-chat view or the MCP settings. Different
  workspaces have independent tool bindings.

## Verification

Run these commands from the repository root after building the debug Kernel.
The Desktop checks require Linux, a keyring and the CodeGraph runtime. The
online connector check installs GitHub 0.3.0, ClickUp 0.2.0 and Notion 0.1.0
in a disposable profile. For GitHub it uses
public discovery metadata. It simulates consent, token exchange and MCP replies.
The Coding tests use a model fixture and exercise both wildcard and exact grants.

```sh
npm run electron:build
DUYA_SMOKE_MARKETPLACE=1 node apps/desktop/scripts/smoke-app-connector.mjs
DUYA_CODEGRAPH_REPO=1 node apps/desktop/scripts/smoke-isolated-codegraph.mjs
export DUYA_KERNEL_BIN="$PWD/kernel/target/debug/duya-kerneld"
DUYA_TEST_MCP_KERNEL="$DUYA_KERNEL_BIN" npx vitest run \
  packages/client/src/host/mcp-connections.test.ts packages/mcp/src/auth/oauth.test.ts \
  apps/cli/src/coding-mcp-e2e.test.ts apps/cli/src/tui-mcp-approval-e2e.test.ts
```

Live acceptance requires a GitHub user and an available model. Read a known PR,
check the repository and PR number against GitHub, restart and repeat. Verify
that a disabled account cannot issue a new call and that disconnect withdraws
the tools. Test writes only in a separately authorized disposable repository.

## CIMD client identity

The shared MCP OAuth coordinator can use a public Client ID Metadata Document
when the Host pins the document URL and exact allowed callback URI, and the
issuer advertises `client_id_metadata_document_supported: true`. A configured
registered client ID takes precedence. An unsupported issuer only uses dynamic
registration if allowed by its Host preset. Refused authorization does not
fall back to another registration method.

The intended Duya Desktop document is
`https://www.duya.dev/oauth/desktop-client.json`. It lists one exact loopback
callback and uses `token_endpoint_auth_method: none`. It contains no credentials,
accounts or workspace data. CIMD does not grant any scope; PKCE and `state`
still protect the OAuth transaction. GitHub’s registered client and token
broker remain separate. ClickUp advertises CIMD; full Desktop user authorization
and tool access still need an account-level acceptance check.
