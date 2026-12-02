import type { UiEvent } from "../terminal/input-parser.js";
import type { Hit } from "../render/grid.js";

export type FocusScope = (event: UiEvent, hit?: Hit) => boolean;

export class FocusStack {
  private readonly scopes: FocusScope[] = [];

  constructor(private readonly root: FocusScope) {}

  push(scope: FocusScope): () => void {
    this.scopes.push(scope);
    return () => {
      const index = this.scopes.lastIndexOf(scope);
      if (index >= 0) this.scopes.splice(index, 1);
    };
  }

  dispatch(event: UiEvent, hit?: Hit): boolean {
    return (this.scopes.at(-1) ?? this.root)(event, hit);
  }
}
