# Duya workbench UI foundations

- MUST source shared workbench geometry from `src/styles/tokens.css` and use theme colors from the shared styles.
- MUST use `--duya-radius-item` for highlighted list rows, navigation items, tabs, and menu items. NEVER use circular highlights for action buttons.
- MUST size icon actions with `--duya-btn-icon-size` on both axes and use `--duya-radius-control`.
- MUST use `Icon` for workbench control glyphs with the shared 14 px or 16 px boxes and 1.5 stroke. NEVER override their geometry from a feature. Brand marks and content graphics have their own geometry.
- MUST lay out group headers and their rows with the three fixed `actions` slots on `ListSectionHeader` and `ListRow`. Pass `undefined` for a missing action. Their fixed width must accommodate the icon button.
- MUST use `Menu` and `MenuItem` for shared action menus. The outer radius equals the item radius plus the inset. Keep the trailing shortcut aligned to the common end padding.
- MUST give settings their own navigation area with a labeled Back button followed by category search.

Import `@duya/ui/styles.css` once at the host boundary. The gallery exercises these rules without a desktop host or an agent connection.

From the repo root, open the gallery with `npx --no-install vite packages/ui` and visit `/gallery/`. Run `node packages/ui/gallery/check.mjs` after installing Playwright Chromium. Set `DUYA_CHROME` to use a system Chrome binary or `DUYA_GALLERY_SCREENSHOTS` to save 2× screenshots.

The desktop density uses 24 px icon buttons, 28 px navigation and list rows, and 28 px settings fields. A one-line settings row starts at 40 px. Rows grow with their content so descriptions and translated labels can wrap.

## Product typography

Use the named size and leading tokens together instead of sizing text relative to its enclosing card or menu. These are the defaults at a 16 px browser root; rem sizes follow browser scaling.

| Role | Size / line height | Usage |
| --- | --- | --- |
| Meta | 12 / 16 | Timestamps, counts, secondary labels |
| Control | 13 / 18 | Session rows, toolbar controls, tool summaries |
| Body | 14 / 22 | Conversation and explanatory copy; single-line fields keep their control line height |
| Title | 16 / 24 | Panel and section headings, not every toolbar label |
| Code | 13 / 18 | Source, logs, and command output |

Use the system sans stack with local CJK fallback for the product UI and the mono stack for code. Website display type is separate. Keep normal copy at 400, use 500 for emphasis such as unread rows, and 600 for headings. Use tabular figures for changing values that need to align, not for running prose.
