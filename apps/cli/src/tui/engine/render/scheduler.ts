export class RenderScheduler {
  private pending?: ReturnType<typeof setTimeout>;

  constructor(private readonly render: () => void, private readonly delay = 16) {}

  schedule(): void {
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = undefined;
      this.render();
    }, this.delay);
  }

  cancel(): void {
    clearTimeout(this.pending);
    this.pending = undefined;
  }
}
