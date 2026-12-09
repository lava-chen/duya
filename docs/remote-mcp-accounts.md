# Remote MCP accounts

On Desktop, go to **Plugin Hub → Plug-ins → GitHub → Apps → … → Manage accounts**.
The MCP tab lists services and tools mounted in the Kernel; it does not manage
accounts. GitHub uses
GitHub's official remote MCP server in read-only mode. The GitHub Marketplace
connector has no bundled skills, and can be installed without connecting. In Desktop's Marketplace,
**Install** opens first-time browser sign-in automatically when OAuth is configured.
If sign-in fails, choose **Continue without connecting**. Open **Apps → GitHub**
to inspect tools; the app’s three-dot menu provides **Manage accounts** and
**Manage permissions**. The first account uses a default label, and additional
accounts can use a custom label. GitHub remains read-only; the app does not change
the current session’s approval rules. Updating an existing Marketplace installation from
0.1.0 to 0.2.0 retains the separately stored accounts and backs up the previous
skill-only package outside the plug-in directory.

- Each account has its own label and connection ID. Signing in to one account
  does not replace the credentials of any other account.
- Choose a fine-grained personal access token restricted to the repositories
  and read permissions needed. Enter it in the Desktop password field, never
  in a prompt, terminal argument, plugin manifest, or project file.
- The Desktop Host encrypts credentials using the operating system's keyring.
  On Linux, it refuses to save a credential if safe storage would use
  Electron's unencrypted fallback. The renderer does not receive stored
  credentials. After successful discovery and a read-only account check, the Host mounts the connection
  through the existing MCP provider and Kernel permissions.
- Disconnect removes the saved credential and unmounts that account's tools.
  This is local unlinking, not revocation on GitHub; revoke the token on GitHub
  if it was exposed or is no longer needed.
- A connection has no fallback account. The initial release supports the local
  Desktop Host, not Web/TUI or a Desktop window connected to a remote Kernel.

## Browser sign-in setup for local development

GitHub's remote MCP server requires a registered GitHub App or OAuth App for
OAuth sign-in. Register an app with only the necessary read permissions and
register this callback (or use a custom port and register the corresponding
exact callback):

```text
http://127.0.0.1:43131/mcp/oauth-callback
```

Supply `DUYA_GITHUB_MCP_CLIENT_ID` and `DUYA_GITHUB_MCP_CLIENT_SECRET` to the
local Desktop Host through your private development environment. Optionally
set `DUYA_GITHUB_MCP_CALLBACK_PORT`. Do not commit or bundle the secret into
a Desktop release. Without this configuration the GitHub entry offers the
personal-access-token path only. A distributable one-click sign-in requires
a separate deployment decision for the confidential token exchange.

See [GitHub's official MCP remote setup](https://github.com/github/github-mcp-server#remote-github-mcp-server)
and [GitHub App user authorization](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app).

## Regression test

Run the simulated provider lifecycle against the local Kernel:

```sh
DUYA_TEST_MCP_KERNEL="$PWD/kernel/target/debug/duya-kerneld" \
  npx vitest run packages/client/src/host/mcp-connections.test.ts packages/mcp/src/auth/oauth.test.ts
```

The test checks account isolation, issuer metadata, PKCE, encrypted storage,
restoration, and unmounting. It uses simulated MCP responses with no live
GitHub credentials or requests.

## Connector acceptance and upstream comparison

The open-source client implementations are the comparison target, not the
managed providers behind their account directories.

| Area | Codex / Hermes reference | Duya |
| --- | --- | --- |
| Discovery | Codex separates an App declaration, catalog availability and signed-in account. Hermes separates native MCP configuration from its managed Tool Gateway. | GitHub marketplace can open the same account manager as MCP settings. Browsing and installing a skill never signs in or grants a capability. |
| Authorization | Native MCP clients support OAuth metadata, PKCE and separate account state. GitHub does not support generic dynamic client registration. | Explicit OAuth or PAT, reviewed HTTPS origins, no redirect following and no credential in the renderer. Browser configuration is developer-only until a distributable client/token exchange is chosen. |
| Readiness | Hermes warns that tools can be listed without usable auth. | An approved read-only `get_me` probe must succeed before mount; its result is discarded. Kernel only sees the reviewed tool allowlist, not remote prompts/resources or write tools, even if advertised. GitHub server also receives the read-only flag. |
| Recovery | Codex filters and reloads tools; Hermes separates lost connectivity, expired authorization and uncertain outcomes. | Independent account IDs, kernel restart rechecks, confirmed authentication failure unmounts that account. PATs can be rechecked or replaced. Failed credential replacement restores the previous local credential; it does not revoke at GitHub. No account substitution or automatic replay of uncertain effects. |
| Distribution | Hosted account connectors and native MCP are distinct capabilities. | Local Desktop only for account management. Web can browse. TUI account setup, generic marketplace connector declarations and managed browser OAuth remain out of scope for this version. |

References: [Codex App Server](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md),
[Codex plugin loader](https://github.com/openai/codex/blob/main/codex-rs/core-plugins/src/loader.rs),
[Hermes MCP](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp),
[Hermes Tool Gateway accounts](https://hermesagent.com/docs/user-guide/features/tool-gateway#multiple-connector-accounts),
[GitHub read-only configuration](https://github.com/github/github-mcp-server/blob/main/docs/server-configuration.md).

### Verification gates

- Simulation with a real Kernel: run the command above. Fixtures cover both
  legacy and modern MCP; a server that can list but cannot read is rejected.
  An actual actor calls the mounted provider with an explicit grant; another
  actor without a grant cannot call it. The two accounts return different
  results. Check rollback on failed replacement, restart and single unlink,
  including the case where authentication expires after mount.
- Real PAT: in an isolated local Desktop profile, use an explicitly authorized,
  fine-grained test token. Connect, then in Coding read a known PR from an
  authorized test repository. Restart and repeat; disconnect and verify it
  disappears from tool discovery. Do not paste credentials into the chat,
  terminal or test log.
- Real browser OAuth: run the same read/restore/disconnect checks with the
  registered test app. Cancel once before authorizing and verify no account
  was created. PAT and OAuth require separate live acceptance. A test using
  simulated responses or just `tools/list` does not close either live gate.

## GitHub write preview

The public connector remains read-only. Desktop's gated developer preview adds
only issue creation, issue comments, and PR creation from an existing branch.
It does not enable issue updates, pushes, merges, or deletes. The current App's
GitHub-side read permissions are intentionally unchanged.

For controlled testing, configure a separate, non-production GitHub App via
`DUYA_GITHUB_MCP_CLIENT_ID` and `DUYA_GITHUB_MCP_CLIENT_SECRET`, then start a
native Desktop build with `DUYA_GITHUB_WRITE_PREVIEW=1`. The preview flag alone
never expands the public OAuth App’s tool surface.
The OAuth account starts read-only. The account settings accept a list of
explicit `owner/repo` names; granting additional repositories requires a
native Desktop confirmation. Every write then shows the destination and input
in a separate native one-time confirmation. The local connector validates the
repository, exact action and request fields before it forwards a write.
A Kernel allow grant does not skip the native prompt, and a denied or revoked
request is not sent. GitHub still enforces its own installation and account
permissions. Use an isolated GitHub App and a disposable repository for the
first real write acceptance; do not add write permissions to the public
read-only App just to test.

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
