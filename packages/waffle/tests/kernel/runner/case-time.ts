/** How long a case may take as a whole, when the command says so for those that are known to fail. */
export class CaseTime {
  private readonly end: number
  private wasCut = false
  constructor(readonly limitMs = Infinity) {
    this.end = performance.now() + limitMs
  }
  /** The shorter of the two: what a step of the case may take, and what is left for the case. */
  atMost(stepMs: number): number {
    const left = Math.ceil(this.end - performance.now())
    // A timer may fire a part of a millisecond early, and the time has to be over then.
    return Math.min(stepMs, Math.max(left, 0) + 1)
  }
  get isOver(): boolean {
    return performance.now() >= this.end
  }
  /** Says that the case was ended because its time is over, and that nothing of it goes on. */
  cut(): void {
    this.wasCut = this.isOver
  }
  get isCut(): boolean {
    return this.wasCut
  }
}
