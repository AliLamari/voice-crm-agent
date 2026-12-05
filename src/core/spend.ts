/**
 * A hard daily ceiling kept across restarts. The public link is unauthenticated
 * and every turn and every spoken line costs money, so "600 turns today" and
 * "60 000 characters today" are wallet guards that survive a deploy; the
 * process caps in config bound a single run.
 *
 * The counter is unit-agnostic on purpose: a turn is one unit, a spoken line is
 * its characters. The state is a plain day + count; persistence belongs to the
 * caller.
 */
export class DailyCounter {
  private day = "";
  private spent = 0;

  constructor(private readonly cap: number) {}

  private roll(day: string): void {
    if (day === this.day) return;
    this.day = day;
    this.spent = 0;
  }

  /** True while anything is left; a refusal costs nothing. */
  allow(day: string): boolean {
    this.roll(day);
    return this.spent < this.cap;
  }

  /** Charges one turn, or the characters of one spoken line. */
  take(day: string, units = 1): void {
    this.roll(day);
    this.spent += units;
  }

  /** Seed from disk; a record from another day is ignored. */
  restore(day: string, used: number, today: string): void {
    if (day !== today) return;
    this.day = day;
    this.spent = Math.max(0, used);
  }

  serialize(): { day: string; used: number } {
    return { day: this.day, used: this.spent };
  }

  get left(): number {
    return Math.max(0, this.cap - this.spent);
  }
}
