# Official GitHub connector: release gate

## Actual boundaries

| Layer | Current observation |
| --- | --- |
| GitHub App | `duya-ai/duya-github-connector` is registered under the organization. GitHub’s public App metadata advertises broader write grants (including Contents, Actions, Workflows, and Issues). The grant of each individual installation is checked at runtime; public App metadata alone does not establish an individual installation’s grant. |
| Remote MCP | Duya uses GitHub's hosted `https://api.githubcopilot.com/mcp/`. GitHub documents broader toolsets separately. Their availability does not imply a specific app/token can invoke them. |
| Transport | Default requests send `X-MCP-Readonly: true`. The writable lab requests specific reviewed tools with `X-MCP-Tools`, including `get_me` for readiness. Headers are not an authorization boundary. |
| Host | Exact tool names are enforced before dispatch. Write mode starts off. GitHub's user/installation intersection is checked before and after native one-shot approval. No other repository is inferred from the callback. |
| Kernel and Coding | The Kernel still bounds access to the provider resources. Coding discovers them via `tool_search` and calls an approved binding via `call_capability`; do not add every tool schema to the static prompt. |
| Website | The existing gateway exchanges or refreshes GitHub credentials. It does not run MCP tools or store user tokens. The desktop owns credentials, via OS-backed encryption. |
| Marketplace | One official GitHub connector entry. Existing v1 clients retain the immutable older skill artifact; compatible clients see the manifest-only connector. |

Source: [GitHub Remote MCP documentation](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md), [GitHub App installation endpoints](https://docs.github.com/en/rest/apps/installations), [GitHub App setup URL](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url).

See the [tool-to-permission matrix pinned to upstream source](github-connector-permissions.md).

## Desktop implementation and release gates

- Normal Desktop connects read-only through the official App and broker. It does not require a Setup URL change. To enable Issue writes, Duya uses the authenticated GitHub user’s existing installations, checks for an eligible selected-repository installation, and refuses to guess if it finds more than one. The installation must have Issues write and no other write grants. Each write still rechecks that installation and the target repository before and after native approval.
- The feature in this source tree is not a published Desktop installer. The private acceptance build proved one Issue creation and one comment; the normal-window account selection, scope rejection and mount flow have separate regression coverage. Live acceptance of the normal-window flow requires an independently verified selected-repository installation with Issues write and no additional elevated grants. An installation that has accepted the broader advertised grants remains read-only in Duya.
- The isolated installation-callback candidate path `DUYA_GITHUB_INSTALLATION_PILOT=1` starts at GitHub's selected-repositories page and enables only Issue creation and comments after a verified installation, local write opt-in and per-call Host approval. This Desktop build does not accept a local GitHub Client Secret. Use a fresh data directory for the official pilot rather than reusing the old lab store.
- A credential-owner lock scoped to the Desktop data directory prevents a second provider/refresh owner even if another Desktop profile can start. All Actors sharing that Kernel use the same provider. The disabled second owner does not run background refresh. The ownership database has no credential data; testing must distinguish a killed owner from a lost refresh response.
- Credential updates are encrypted and replaced atomically. A GitHub refresh persists an in-flight marker before sending its one-time token. If the host dies or the response is lost before persistence, the row requires reauthorization, not automatic reuse of a possibly rotated token. A replacement grant must pass installation verification and returns to read-only.
- GitHub user OAuth can include multiple installations available to that user; the pilot verifies the specific installation and target repository **for writes**. Existing search/read tools use GitHub's own token visibility. Do not advertise single-installation read filtering.
- Remaining release gates: live native setup and OAuth callback; durable credential and restart checks on macOS/Windows; production edge policy and real broker exchange/refresh; real write using the independent account and dedicated private fixture. Broader write operations remain disabled for the official app.

## Production App operator checklist

In **duya-ai → Settings → Developer settings → GitHub Apps → Duya GitHub Connector**, keep the existing OAuth callback `http://127.0.0.1:43131/mcp/oauth-callback`, expiring user tokens, inactive webhooks and the app secret in Vercel Production. Do not upload an App private key or publish an OAuth secret.

Only after validating a compatible Desktop candidate against the proposed handoff, configure **General → Post installation → Setup URL** for the client handoff; the pilot listener is `http://127.0.0.1:43131/mcp/github-installation`. Because this is an organization-owned public App, verify the effect on browser-only installations before changing its global setup URL. Keep OAuth-on-install disabled when using this separate setup callback. In **Permissions & events → Repository permissions**, the first increment changes only **Issues** to **Read and write**. Leave **Contents**, **Pull requests**, and **Metadata** at **Read-only**. Existing installation owners need to approve the new permissions and select only the dedicated fixture for acceptance. Do not request Administration, Secrets, Deploy Keys, Workflows, or Actions in this increment. No global setup URL or grant has been changed.
