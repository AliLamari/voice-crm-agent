/**
 * A hard daily ceiling on voice turns, kept across restarts. The public link is
 * unauthenticated and every turn costs money, so "200 turns today" is a wallet
 * guard that survives a deploy; the process caps in config bound a single run.
 *
 * The state is a plain day + count; persistence belongs to the caller.
 */
export class DailyTurns {
  private day = "";
  private used = 0;

  constructor(private readonly cap: number) {}

  private roll(day: string): void {
    if (day === this.day) return;
    this.day = day;
    this.used = 0;
  }

  allow(day: string): boolean {
    this.roll(day);
    return this.used < this.cap;
  }

  take(day: string): void {
    this.roll(day);
    this.used += 1;
  }

  /** Seed from disk; a record from another day is ignored. */
  restore(day: string, used: number, today: string): void {
    if (day !== today) return;
    this.day = day;
    this.used = Math.max(0, used);
  }

  serialize(): { day: string; used: number } {
    return { day: this.day, used: this.used };
  }

  get left(): number {
    return Math.max(0, this.cap - this.used);
  }
}
