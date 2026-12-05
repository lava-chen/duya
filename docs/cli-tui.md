# CLI terminal rendering

For commands and setup, see the [client guide](clients.md#tui). This page covers
terminal rendering internals. The CLI owns the terminal engine under
`apps/cli/src/tui/`; `@duya/tui` remains the shared extension SDK. The app
engine owns terminal input, lifecycle, composition, and focus.

## Markdown Phase 1

`markdown/renderer.ts` uses a local Marked instance with GFM and
`marked-cjk-friendly`. It returns semantic `StyledLine` objects without terminal
I/O. `rendering/width.ts` and the grid share the same `string-width` based
Unicode width calculation. Paragraphs wrap at word boundaries where possible;
code preserves whitespace and wraps by grapheme. Lists and quotes reserve their
gutters before laying out their contents. Tables allocate column widths and
wrap cells. Tables now use complete borders and logical row separators, with
content/word-driven column widths instead of a 60-column card threshold. Only
widths too small for a readable frame fall back to wrapped Markdown. Code blocks
use decorative fences and plain code rows, preserving indentation without side
bars.

Phase 1 parses the complete current message; the Phase 2 path below now handles
streaming input by default. Cache keys include the block's raw
source, a canonical reference-definition fingerprint, width, theme identity,
streaming status, and highlighter revision. Later link definitions therefore
invalidate earlier paragraphs. Completed block layouts use a bounded LRU (750
entries and a retained-text budget); the active tail is laid out afresh. Marked
already recognizes unfinished fenced code, so the renderer does not modify the
stored source or need to append synthetic fences. Unfinished inline syntax
remains plain text until recognized by the lexer.

The highlighter is loaded on the first language-tagged code block. Lowlight
registers a small language set (JavaScript, TypeScript, Python, Rust, Bash, JSON,
CSS). Whole code blocks are highlighted together to preserve multiline syntax.
Growing blocks are highlighted at most once per 65 ms; between passes, the
previous styled prefix is retained and newly appended text uses the code color.
Streaming blocks above 200 lines or 20,000 characters use plain code color until
completion. Diff fences use direct line colors. All highlighter caches are
bounded. No WASM is loaded.

`components/styled-timeline.ts` adapts stored assistant messages and ephemeral
model text to the same layout pipeline. Other timeline entries retain their
existing formatters through the legacy semantic-span adapter.

`rendering/document.ts` stores per-block heights in a Fenwick tree. Scrolling
locates blocks by line offset, then retrieves only the requested rows. On
resize, existing heights are estimates: visible blocks reflow immediately and
screen-external blocks reflow in bounded idle work. The scroll range is refined
as those estimates become exact. This is not a promise of O(viewport) parsing:
A very large active block still requires layout work; Phase 2 reduces the
portion submitted to the lexer when safe checkpoints are available.

## Text safety and output

Untrusted Markdown is cleaned before lexing: terminal control sequences and
control bytes are removed while Markdown whitespace is retained. Layout spans
contain text and semantic styles, never raw ANSI. The grid performs a further
control-byte replacement when drawing text. Links allow HTTP, HTTPS and mailto
schemes. File links resolve against the active session's mounted host workspace,
with `:line:column` and `#LlineCcolumn` positions preserved. Terminals with
hyperlink capability use OSC 8; others display `label (target)`. The grid also
retains click targets, so normal mouse clicks open links without depending on
native terminal hyperlink handling. Dragging and Shift-selection do not activate
links.

`rendering/ansi.ts` is a pure serializer available for printing these lines. It
cleans span text again, resets each emitted row, and optionally emits validated
OSC 8 links (including validated local file URIs) for spans carrying `href`.
The grid serializer closes/reopens hyperlinks at row and dirty-patch boundaries,
and URI changes invalidate cells even when their labels remain identical.
The serializer accepts explicit color and hyperlink
capabilities; it does not inspect a TTY. Existing print-mode streaming behavior
is unchanged by Phase 1. Interactive surfaces honor `NO_COLOR` through the app's
frame options.

`StyledLine.gutter` and `blockId` preserve decoration/content and block identity
for future application-managed selection or copying. Native terminal selection
still includes visible decorations; code bodies now contain plain text rows to
reduce copy artifacts. Deletion spans use actual SGR strikethrough.

## Links and image previews

`links/target.ts` resolves HTTP/HTTPS/mailto links and local paths into typed
targets. File paths support spaces, percent encoding, `~/`, and line/column
suffixes. Unsafe controls, unsupported schemes, credentials in web links and
remote file-URI hosts are rejected. Relative paths use the selected session's
host workspace, falling back to the CLI launch directory when unavailable.

Mouse activation occurs on release at the pressed cell. Drag motion, scrolling
and Shift-selection cancel pending activation. External openers receive argument
arrays with `shell: false`. The default system opener handles files and web
links. Set `DUYA_EDITOR=code` or `DUYA_EDITOR=codium` to use `--goto` for file
positions; default file associations do not promise line navigation.

Markdown images keep their source and a clickable image target. When graphics
are supported, clicking opens a dedicated preview overlay. PNG is supported on
Kitty-protocol terminals; iTerm2 previews also support JPEG/GIF. Unsupported
formats retain an Open externally action, and terminals without graphics open
the image with the system handler. The overlay reserves its own image area,
redraws on resize, removes Kitty image placements on close and supports Esc to
return or `o` to open the original externally. It does not place graphics into
the scrolling text grid.

Images load only after a click. Local files and streamed HTTP(S) responses are
limited to 5 MiB and 40 million pixels. Remote requests time out after eight
seconds; closing cancels the load. Resource validation checks raster signatures
and dimensions; PNG/JPEG/GIF are recognized, without a full raster decoder or
format transcoder. Remote resources use a bounded cache; local files are reread
on each preview. This does not yet render structured message image attachments.

Capability detection is conservative under tmux/screen and unknown terminals.
Explicit overrides are `DUYA_HYPERLINKS=1|0` and
`DUYA_IMAGES=kitty|iterm2|none`. `NO_COLOR` controls styling independently of
hyperlinks. iTerm2 graphics use its multipart image protocol. Image protocol
output is generated from validated base64 bytes outside Markdown text output.

## Validation and baseline

Run `npx vitest run apps/cli/src/tui`,
`npm run -w @duya/cli typecheck:source`, and
`node scripts/check-tui-boundaries.mjs`. The CLI build is
`npm run -w @duya/cli build`.

Tests cover 40/80/120-column snapshots, CJK and emoji, every partial prefix of a
streaming sample, late reference definitions, multiline syntax highlighting,
narrow and header-only tables, ANSI/OSC injection, cache bounds, height updates,
resize, session switching, one-time inline history commits, URI-only dirty
updates, drag cancellation, workspace path resolution, bounded image resource
loading, graphic chunking, cancellation and preview resize/cleanup.

The synthetic baseline test feeds 10,000 characters in 500 updates of 20
characters, with unique headings/paragraphs/code blocks and a 24-line viewport.
On the development machine (Node 26.13.0), the recorded Lexer median/P95 were
0.161/0.287 ms; lexer plus layout/cache update/viewport query median/P95 were
0.369/0.614 ms, with a 9.260 ms maximum and 272 cached block layouts. This is an
in-process benchmark, excluding terminal writes and real provider traffic;
there is no machine-independent timing threshold in the test. The Phase 2
comparison below measures the current pipeline in complete-lexer and
checkpoint-lexer modes.

## Markdown Phase 2

`markdown/lexer.ts` keeps an independent checkpoint parser for each streaming
message. A checkpoint stores the sanitized source offset, token boundary, and
reference definitions belonging to the retained prefix. On append, only the
suffix is lexed with those definitions seeded into a fresh Marked Lexer. Prefix
token objects are reused, allowing semantic cache keys to be reused as well.
A complete block of lookbehind is retained alongside the final active block;
list and blockquote containers are never split into independent fragments.
Unchanged input reuses the previous token tree without invoking the lexer.

Checkpoint advancement requires an exact match between each retained token's
`raw` text and the source at its expected offset. Duplicate definitions or
normalized container text can prevent this correspondence; the parser then
keeps the ambiguous region in the suffix. Inline HTML also remains in the
suffix because Marked carries its link/raw-block state across paragraphs.
Leading whitespace alone never establishes a checkpoint.

When the suffix introduces or changes a reference definition, the parser
restarts from the complete message so earlier inline tokens remain correct.
Non-append edits, truncation, and completion also use a complete parse. This is
a conservative checkpoint layer around Marked, not a new Markdown grammar.
`incremental: false` selects the complete lexer for differential tests and
profiling. `lastParse` and `parseStats` expose work counters without logging
message contents.

Parser state uses a bounded LRU: at most 16 streams and an eight-million-unit
retained-text estimate (six units per sanitized source character, accounting
approximately for source and token data). This is an accounting budget rather
than a measured heap-size guarantee. Completion, cancellation, session changes,
and shell disposal release parser states. A WeakMap only memoizes keys for
already retained token objects; layout and parser retention remain controlled
by the bounded caches.

The line document preserves shared prefix heights and replaces only the
changed suffix. The Fenwick index supports suffix truncation and append, so a
delta no longer rebuilds all height sums. The shell compares immutable stream
projection identities rather than JSON-serializing complete model text and
raw chunk history on every render.

Differential tests compare every partial prefix of targeted fixtures against
the complete lexer, including nested containers, variable fence lengths,
setext headings, tables, HTML state, late/duplicate/nested reference definitions,
CRLF, CJK/emoji and control-sequence input. An additional deterministic corpus
combines 200 mixed block sequences. Renderer comparisons check identical
semantic rows, interleaved stream isolation, lifecycle cleanup, and cache limits.
Timing tests gate on deterministic parsed-character reduction rather than a
machine-dependent millisecond threshold.

On the development machine (Node 26.13.0), 500 updates with an 80-column,
24-line viewport produced the following synthetic comparison. Both modes use
the current renderer, highlighter, layout cache and document index; this
isolates the checkpoint contribution rather than comparing separate commits.

| Characters | Full median / P95 (ms) | Checkpoint median / P95 (ms) | Characters submitted to full / checkpoint lexers |
| --- | --- | --- | --- |
| 10,000 | 0.340 / 0.584 | 0.122 / 0.199 | 2,505,000 / 37,876 |
| 100,000 | 3.117 / 9.871 | 0.761 / 1.184 | 25,050,000 / 128,778 |

The maximum observed 100,000-character update was 72.429 ms with the complete
lexer and 49.187 ms with checkpoints; these runs do not establish a hard frame
time bound. These timings exclude terminal writes and provider traffic. Sanitization and
append detection still inspect the input buffer; descriptor collection still
visits the block list. A single long paragraph, unclosed fence, nested container
or an HTML/offset ambiguity can keep a large suffix mutable. Phase 2 therefore
does not guarantee O(delta) work for arbitrary Markdown or introduce a
state-stack syntax highlighter.

For current regression commands, see the [developer guide](developing.md#validate-a-change).

### Local Codex prompt-cache diagnostics

For troubleshooting only, enable the opt-in marker in the Duya data directory
(default: `~/.duya`):

```sh
touch ~/.duya/prompt-cache-diagnostics.enabled
```

The shared model provider must be running a build that includes this feature.
With the marker present, completed requests to the official Codex endpoint append
to `prompt-cache-diagnostics.jsonl`. It records input/cache token counts, the
length of the common wire-input prefix, and which request sections changed.
It compares input items, not server tokenization, and cannot observe upstream
cache routing. The first request per session has no comparison.

Only a process-local pseudonym and comparison metadata are written; no prompt
text, tool output, response IDs, or credentials are recorded. The file is
owner-only and stops accepting records at 256 KiB. Remove the marker to turn
diagnostics off without restarting the provider.
