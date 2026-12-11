export class Observable {
  private listeners = new Set<() => void>();
  subscribe(refresh: () => void): () => void { this.listeners.add(refresh); return () => { this.listeners.delete(refresh); }; }
  protected publish(): void { for (const listener of [...this.listeners]) listener(); }
}
