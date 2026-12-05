/**
 * What the whole demo may spend: a hard number of turns for the process and a
 * sliding-minute window across every viewer. The public link is unauthenticated
 * and all viewers share one browser, so the guard is global on purpose — a
 * per-viewer cap would let N visitors spend N times as much in a minute.
 */
export class TurnBudget {
  private readonly stamps: number[] = [];
  private remaining: number;

  constructor(
    private readonly max: number,
    private readonly perMinute: number,
  ) {
    this.remaining = max;
  }

  /** True when this turn may run; a refusal costs nothing. */
  allow(now: number): boolean {
    if (this.remaining <= 0) return false;
    while (this.stamps.length && now - this.stamps[0]! >= 60_000) this.stamps.shift();
    if (this.stamps.length >= this.perMinute) return false;
    this.stamps.push(now);
    this.remaining -= 1;
    return true;
  }

  get left(): number {
    return this.remaining;
  }
}
