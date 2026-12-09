# Official GitHub connector: release gate

## Actual boundaries

| Layer | Current observation |
| --- | --- |
| GitHub App | `duya-ai/duya-github-connector` is registered under the organization. GitHub reports read access to Contents, Issues, Metadata, and Pull requests. The only private repository selected for today's official installation is the dedicated fixture. |
| Remote MCP | Duya uses GitHub's hosted `https://api.githubcopilot.com/mcp/`. GitHub documents broader toolsets separately. Their availability does not imply a specific app/token can invoke them. |
| Transport | Default requests send `X-MCP-Readonly: true`. The writable lab requests specific reviewed tools with `X-MCP-Tools`, including `get_me` for readiness. Headers are not an authorization boundary. |
| Host | Exact tool names are enforced before dispatch. Write mode starts off. GitHub's user/installation intersection is checked before and after native one-shot approval. No other repository is inferred from the callback. |
| Kernel and Coding | The Kernel still bounds access to the provider resources. Coding discovers them via `tool_search` and calls an approved binding via `call_capability`; do not add every tool schema to the static prompt. |
| Website | The existing gateway exchanges or refreshes GitHub credentials. It does not run MCP tools or store user tokens. The desktop owns credentials, via OS-backed encryption. |
| Marketplace | One official GitHub connector entry. Existing v1 clients retain the immutable older skill artifact; compatible clients see the manifest-only connector. |

Source: [GitHub Remote MCP documentation](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md), [GitHub App installation endpoints](https://docs.github.com/en/rest/apps/installations), [GitHub App setup URL](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url).

See the [tool-to-permission matrix pinned to upstream source](github-connector-permissions.md).

## Work remaining before shipping public writes

1. Register a fixed production installation handoff for the official app. Keep its current OAuth callback, require PKCE with a separate installation state, and validate the returned installation against the user token. Do not treat the incoming installation ID as permission.
2. Add a reviewed per-tool and per-method map from official MCP calls to GitHub API permissions and approval tiers. Use the intersection of remote discovery and this map. Never use provider `readOnlyHint` as a write bypass or enable all toolsets to work around a missing tool.
3. Validate the app's permission upgrade on the isolated fixture. Candidate increments are Issues write, Pull requests write, and separately tested Contents write; Actions, workflows, releases, and projects need separate mappings and opt-in rules. Do not request Administration, Secrets, or Deploy Keys.
4. Keep local write mode and GitHub repository approval separate. Switching to read-only persists before remount and must not roll back when the provider is down. Installation success, account OAuth, confirmed repository grant, and MCP readiness are four distinct outcomes.
5. Verify refresh serialization using two agents, crashes, and restarts. The existing coordinator is single-flight within one Host and replaces the local token store atomically; Electron single-instance locking is not proof that independent processes with shared Kernel data cannot contend.
6. Exercise the real hosted server with an independent GitHub account and the synthetic fixture only. Verify each write at GitHub independently, plus negative tests for unselected repositories, updates while an approval is open, read-only, insufficient scope, cancel, and no automatic replay after an uncertain outcome. This has not been completed.

The official App remains read-only until those checks pass. No app secret is required from end users.


## Production App operator checklist

Use **duya-ai → Settings → Developer settings → GitHub Apps → Duya GitHub Connector**, not the Installed GitHub Apps page or the Write Lab. Keep the existing exact OAuth callback `http://127.0.0.1:43131/mcp/oauth-callback`, expiring user tokens, and the official App secret in Vercel Production. Do not upload an App private key or publish the OAuth secret. Keep webhooks inactive unless a separately reviewed real requirement arises.

Only after the matching desktop path is validated: in **General → Post installation**, set the exact production setup URL agreed with the installed desktop client; keep OAuth-on-install disabled if using the separate setup handoff. In **Permissions & events → Repository permissions**, the first write increment would change **Issues** and **Pull requests** to **Read and write**, leaving **Contents** at **Read-only** and **Metadata** at **Read-only**. Existing installation owners must review GitHub’s permission update; on an organization with approval controls an owner must approve that update and select the fixture. A later increment to Contents or Actions is a separate reviewed operation after its own tests, not part of these settings. No production permission changes have been applied.
