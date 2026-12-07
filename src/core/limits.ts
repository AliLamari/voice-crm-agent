/**
 * What one engine accepts in a sliding minute. The day's ceiling is the wallet's
 * job (`DailyCounter` plus the supervisor's pool); this is the guard against a
 * burst — the public link is unauthenticated and an engine drives one browser.
 */
export class TurnWindow {
  private readonly stamps: number[] = [];

  constructor(private readonly perMinute: number) {}

  /** True when this turn may run; a refusal costs nothing. */
  allow(now: number): boolean {
    while (this.stamps.length && now - this.stamps[0]! >= 60_000) this.stamps.shift();
    if (this.stamps.length >= this.perMinute) return false;
    this.stamps.push(now);
    return true;
  }
}
