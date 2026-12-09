# Official GitHub connector

Duya Desktop connects directly to GitHub's hosted MCP server. The website broker
only exchanges OAuth codes and refreshes tokens for the registered official App;
it does not proxy GitHub requests or store credentials. Desktop encrypts account
credentials locally and uses a data-directory owner lock. A lost response to a
possibly rotating refresh token requires reauthorization, not token replay.

## Authorization and tool policy

1. Install GitHub in Marketplace and sign in in the browser. GitHub's installation
   page is where a user or organization grants access to repositories. If the
   browser only shows the OAuth screen, manage the installation separately.
2. Return to Duya to see the tools exposed by the signed-in account. Read-only is
   the default. The account can opt into repository writes; outdated write
   approvals do not silently carry over to the new policy.
3. GitHub checks the signed-in user's permissions against the App's actual
   installation and account grants. Duya does not require a particular
   combination of App permissions or a specific repository selection mode.
4. Reviewed routine writes use the same Kernel grants and approval flow as MCP
   tools generally. The connector additionally asks for high-impact operations,
   including pinned PR merges, CI reruns/cancellation, workflow-file edits,
   and remote file writes outside a Duya work branch. Unreviewed tools and
   unsupported argument variants are not forwarded. A provider denial stays
   a denial; a local approval cannot grant stronger GitHub permissions.

Tools and boundaries are described in the [capability matrix](github-connector-permissions.md).
The source changes do not change the production App, token broker, callback URL,
or require an installation setup callback. A local build and mocked GitHub
regression are not proof of live login or write acceptance.
