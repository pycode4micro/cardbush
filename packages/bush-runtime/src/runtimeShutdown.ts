/** One ordered shutdown per host. Always attempt later releases, even if an earlier one fails. */
export class RuntimeShutdown<T> {
  private pending?: Promise<T>;
  private readonly lifetime = new AbortController();
  get signal(): AbortSignal { return this.lifetime.signal; }

  get started() { return this.pending !== undefined; }

  run(steps: Record<string, () => unknown>, result: () => T): Promise<T> {
    // Publish the promise before invoking any disposer, including synchronous abort listeners.
    if (this.pending) return this.pending;
    this.pending = Promise.resolve().then(async () => {
      const failures: Error[] = [];
      for (const [name, close] of Object.entries(steps)) {
        try { await close(); }
        catch (cause) { failures.push(new Error(name, { cause })); }
      }
      if (failures.length) throw new AggregateError(failures,
        'Runtime shutdown failed for ' + failures.map(error => error.message).join(', '));
      return result();
    });
    this.lifetime.abort();
    return this.pending;
  }
}
