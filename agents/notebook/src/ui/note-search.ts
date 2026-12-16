import { isolateHistory } from "@codemirror/commands";
import { RangeSetBuilder, StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";

export interface SearchMatch {
  readonly from: number;
  readonly to: number;
}

export interface SearchQuery {
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly activeIndex: number;
}

export const setNoteSearch = StateEffect.define<SearchQuery | null>();

export function findMatches(
  doc: Text,
  query: string,
  caseSensitive: boolean,
  maxMatches = 2000,
): SearchMatch[] {
  if (!query || doc.length === 0) return [];
  const source = doc.toString();
  const matches: SearchMatch[] = [];
  if (caseSensitive) {
    let from = source.indexOf(query);
    while (from !== -1 && matches.length < maxMatches) {
      matches.push({ from, to: from + query.length });
      from = source.indexOf(query, from + query.length);
    }
    return matches;
  }
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(escaped, "gi");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null && matches.length < maxMatches) {
    matches.push({ from: match.index, to: match.index + match[0].length });
  }
  return matches;
}

function buildSearchDecorations(doc: Text, search: SearchQuery | null): DecorationSet {
  if (!search || !search.query) return Decoration.none;
  const matches = findMatches(doc, search.query, search.caseSensitive);
  if (!matches.length) return Decoration.none;
  const active = ((search.activeIndex % matches.length) + matches.length) % matches.length;
  const builder = new RangeSetBuilder<Decoration>();
  matches.forEach((match, index) => {
    builder.add(
      match.from,
      match.to,
      Decoration.mark({ class: index === active ? "cm-search-match cm-search-match-active" : "cm-search-match" }),
    );
  });
  return builder.finish();
}

export const noteSearchField = StateField.define<{ search: SearchQuery | null; decorations: DecorationSet }>({
  create: () => ({ search: null, decorations: Decoration.none }),
  update(value, tr) {
    const nextEffect = tr.effects.find(effect => effect.is(setNoteSearch));
    if (nextEffect?.is(setNoteSearch)) {
      const search = nextEffect.value;
      return { search, decorations: buildSearchDecorations(tr.state.doc, search) };
    }
    if (tr.docChanged && value.search) {
      return { search: value.search, decorations: buildSearchDecorations(tr.state.doc, value.search) };
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field, value => value.decorations),
});

export function replaceCurrentMatch(view: EditorView, match: SearchMatch, replacement: string): boolean {
  if (view.state.readOnly || view.compositionStarted) return false;
  if (match.from < 0 || match.to > view.state.doc.length || match.from > match.to) return false;
  view.dispatch({
    changes: { from: match.from, to: match.to, insert: replacement },
    selection: { anchor: match.from + replacement.length },
    annotations: isolateHistory.of("full"),
    scrollIntoView: true,
  });
  return true;
}

export function replaceAllMatches(view: EditorView, matches: readonly SearchMatch[], replacement: string): number {
  if (view.state.readOnly || view.compositionStarted || !matches.length) return 0;
  view.dispatch({
    changes: matches.map(match => ({ from: match.from, to: match.to, insert: replacement })),
    annotations: isolateHistory.of("full"),
  });
  return matches.length;
}
