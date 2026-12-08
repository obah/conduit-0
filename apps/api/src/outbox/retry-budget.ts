export class RetryBudget {
  private tokens: number;
  private last: number;

  constructor(
    private readonly capacity = 10,
    private readonly perFirstAttempt = 0.1,
    private readonly perSecond = 0.1,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  private refill() {
    const t = this.now();
    const elapsedSec = Math.max(0, (t - this.last) / 1000);
    this.tokens = Math.min(
      this.capacity,
      this.tokens + elapsedSec * this.perSecond,
    );
    this.last = t;
  }

  onFirstAttempt() {
    this.refill();
    this.tokens = Math.min(this.capacity, this.tokens + this.perFirstAttempt);
  }

  tryRetry(): boolean {
    this.refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  get available(): number {
    this.refill();
    return this.tokens;
  }
}
