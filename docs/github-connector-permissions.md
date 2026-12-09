# GitHub Connector: tool discovery and permissions

Desktop connects directly to the [official GitHub MCP server](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md). The Duya website brokers OAuth token exchange and refresh only; it does not proxy GitHub operations. A Duya account is not required.

- **GitHub owns access.** GitHub checks the signed-in user's permissions, the App installation, repository selection, organization policy and feature availability. A Duya approval cannot grant the account more access. Use [GitHub's installation settings](https://github.com/settings/installations) to manage repositories and approve upstream permission changes.
- **GitHub MCP owns the catalog.** The trusted preset chooses the endpoint, the toolset selector and OAuth settings. The hosted service supplies tool names and schemas. The connector no longer keeps a GitHub tool allowlist or revalidates business fields, branches, file counts, or issue and workflow variants.
- **Duya owns agent authorization.** Read-only mode is the default. Its transport requests GitHub's server-enforced read-only mode; the client also omits tools without a positive read hint or with a destructive hint. The hint alone never grants permission. Every call still requires a Kernel capability and remains subject to effect tracking. In read-write mode, absent trusted per-operation risk metadata, Duya uses the shared one-shot native confirmation for every call. Remote annotations cannot skip that decision.
- **Discovery does not transfer grants.** A connector tool's resource identity is bound to its current discovered definition and account mount. A changed or removed definition invalidates the old resource and tool reference. A newly discovered write cannot skip the confirmation even with a wildcard Kernel grant. A policy upgrade or a new OAuth grant does not carry forward read-write opt-in.
- **Refresh is independent of sign-in.** Tool list changes are refreshed when the transport receives an MCP list-change notification. Users can also select Refresh tools in the App tool list without signing in again. The Coding Agent uses the same tool search and capability call path for refreshed tools.
- **Credentials stay out of agent reach.** The existing endpoint checks, PKCE and state checks, system-keyring encryption, rotating refresh handling, account isolation and disconnect remain in place. Uncertain side effects are not replayed on transport failure.

Local regression tests exercise this policy through a real Kernel and a simulated GitHub MCP service. Live availability depends on the hosted service and the user's GitHub authorization. Do not infer production write support for a specific tool from a public schema, a successful OAuth redirect or a fixture run.

## Marketplace v4 migration

Connection metadata now comes from the installed official declarative package.
Update the GitHub plugin in Marketplace before reconnecting an old account. A
legacy credential without a matching declaration cannot be sent to the new
configuration; sign in again in the existing account and explicitly re-enable
read-write mode if needed. Accounts remain local, and a disabled or removed
plugin cannot call tools. The v4 catalog should be available before the
compatible Desktop build is distributed. Existing releases continue to use
their previous catalog.
