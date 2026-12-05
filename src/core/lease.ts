/**
 * One browser, one driver. Several visitors watch the same CRM, and two voices
 * typing into it at once would interleave drafts. The first to speak holds the
 * lease until they leave or go quiet for the idle window.
 */
export class DriverLease {
  private id: number | null = null;
  private at = 0;

  constructor(private readonly idleMs: number) {}

  claim(id: number, now: number): boolean {
    if (this.id !== null && this.id !== id && now - this.at < this.idleMs) return false;
    this.id = id;
    this.at = now;
    return true;
  }

  release(id: number): void {
    if (this.id !== id) return;
    this.id = null;
    this.at = 0;
  }

  holder(now: number): number | null {
    return this.id !== null && now - this.at < this.idleMs ? this.id : null;
  }
}
