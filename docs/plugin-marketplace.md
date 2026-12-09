# Plug-in marketplace

Open **Settings → Plug-ins → Browse Marketplace** on Desktop, or enter
`/marketplace` in the TUI. Both support local installation. Web can browse
the same catalog and read plug-in details without installing or connecting
to a Kernel. You can also use:

```sh
duya plugin marketplace list
duya plugin marketplace show duya-official.documents
duya plugin marketplace install duya-official.documents 0.3.0
```

The market uses the existing [Duya Official repository](https://github.com/duya-ai/duya-marketplace).
When the official branch has only its old catalog, current clients show those
entries as migration-required instead of installing them. To test two local
checkouts, set `DUYA_MARKETPLACE_CATALOG_FILE` to the absolute path of
`duya-marketplace/marketplace-v2.json` before starting the desktop or CLI.
A deployment operator may instead set `DUYA_MARKETPLACE_CATALOG_URL` to a trusted
HTTPS catalog. Plug-ins cannot change that source or pass a download URL to
Desktop IPC. Desktop installation targets the local Kernel data directory
only; use the remote machine's own CLI for an external Kernel.

## Three separate files

| File | Responsibility |
| --- | --- |
| `marketplace-v2.json` | Publisher, searchable listings, exact release version and artifact digest |
| Release index | Runtime manifest plus relative file list, byte sizes and SHA-256 digests |
| `duya-plugin.json` | Existing v1 runtime format. Market downloads add `marketplace.publisher` and `marketplace.kind`; skill packs declare `assets.skillsDir`. Built-ins and manual local plug-ins need no migration. |

The shared Node service checks the version, catalog namespace, package/index
digest, manifest identity, safe paths, file sizes and each file digest before
promoting a staged install. It does not extract untrusted archives, run install
scripts, or change user preferences. The current installable types are
skill packs, unprivileged sandboxed views, and an inert connector manifest for the reviewed GitHub host connector. A connector cannot provide an arbitrary URL or ship executable files. The compatibility v1 catalog marks the connector as requiring a newer client. Downloaded artifacts cannot add
an Agent program, a Provider process, a privileged Desktop/TUI contribution,
or permissions. HTTPS/operator source trust and content hashes are **not** a
public publisher signature system.

The initial official migration publishes newly written skill guides for Documents, PDF, Presentations and
Spreadsheets. Legacy third-party office assets are not included. Enabled skill directories are mounted read-only on new local
sessions; mounts in existing sessions are not changed retroactively. Existing
legacy connectors/desktop apps retain catalog entries with migration reasons.
The installer does not auto-update; the one supported replacement is an explicit GitHub 0.1.0 skill pack → 0.2.0 connector update. The original package is kept outside the active plug-ins directory; account credentials are separate.
