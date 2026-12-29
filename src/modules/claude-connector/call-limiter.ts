/**
 * Stops a runaway loop from flooding the tracker and the project channels.
 * shortcut: counted in memory, so per container; move it to the database if the API ever runs on
 * more than one.
 */
export class CallLimiter {
  private readonly calls = new Map<number, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  allow(userId: number, calls = 1, now = Date.now()): boolean {
    const recent = (this.calls.get(userId) ?? []).filter(
      (time) => now - time < this.windowMs,
    );
    const allowed = recent.length + calls <= this.limit;
    if (allowed) {
      recent.push(...Array<number>(calls).fill(now));
    }
    this.calls.set(userId, recent);
    return allowed;
  }
}
