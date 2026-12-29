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

  allow(userId: number, now = Date.now()): boolean {
    const recent = (this.calls.get(userId) ?? []).filter(
      (time) => now - time < this.windowMs,
    );
    const allowed = recent.length < this.limit;
    if (allowed) {
      recent.push(now);
    }
    this.calls.set(userId, recent);
    return allowed;
  }
}
