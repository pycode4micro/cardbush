/** FIFO per owner. Return each error to its caller without poisoning the next operation. */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(operation);
    const release = () => { if (this.tails.get(key) === tail) this.tails.delete(key); };
    const tail = result.then(release, release);
    this.tails.set(key, tail);
    return result;
  }

  async settled(key: string) { await this.tails.get(key); }
  async flush() { await Promise.all(this.tails.values()); }
}
