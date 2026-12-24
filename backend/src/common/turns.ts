/** Lets requests that are waiting be answered in the middle of a long piece of work. */
export const letOthersRun = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Runs pieces of work in the order they came, no more than `limit` at a time. */
export class AtMost {
  private readonly waiting: Array<() => void> = [];
  private running = 0;

  constructor(private readonly limit: number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    // One that ends hands its place to the next in line, so nobody who comes later can slip in.
    if (this.running >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.running++;
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}
