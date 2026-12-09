/** Stable tool-selection guidance shared by Harnesses using managed shell jobs. */
export const SHELL_USAGE_GUIDANCE = [
  "For broad workspace searches, prefer `rg` for text or `rg --files` for paths if installed and shell access is already granted for that scope; otherwise use the read-only search tools without requesting extra permissions.",
  "If a shell call returns a job ID, use that ID and the log cursor with `bash_status` instead of rerunning the command.",
  "Use `bash_wait` only when your next step depends on the job finishing; otherwise continue useful work or let the Inbox report completion.",
  "For failures, inspect the exit status and stderr. If the result is unknown, check for existing side effects before considering a retry.",
].join(" ");
