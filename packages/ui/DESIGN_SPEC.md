# Duya workbench UI foundations

- MUST source shared workbench geometry from `src/styles/tokens.css` and use theme colors from the shared styles.
- MUST use `--duya-radius-item` for highlighted list rows, navigation items, tabs, and menu items. NEVER use circular highlights for action buttons.
- MUST size icon actions with `--duya-btn-icon-size` on both axes and use `--duya-radius-control`.
- MUST use `Icon` for workbench control glyphs with the shared 14 px or 16 px boxes and 1.5 stroke. NEVER override their geometry from a feature. Brand marks and content graphics have their own geometry.
- MUST lay out group headers and their rows with `TrailingSlots` and `ActionCell`. Preserve empty cells when an action is missing. Their fixed width must accommodate the icon button.
- MUST use `Menu` and `MenuItem` for shared action menus. The outer radius equals the item radius plus the inset. Keep the trailing shortcut aligned to the common end padding.
- MUST give settings their own navigation area with a labeled Back button followed by category search.

Import `@duya/ui/styles.css` once at the host boundary. The gallery exercises these rules without a desktop host or an agent connection.
