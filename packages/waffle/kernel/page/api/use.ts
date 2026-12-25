/** A runtime either starts commands and terminals one by one, or boots a system that has a process number 1. */
export class Use {
  private isStarted = false
  private isBooted = false

  /** Whether the page has started anything. */
  get hasBegun(): boolean {
    return this.isStarted || this.isBooted
  }
  /** For whatever a page starts by itself. */
  start(): void {
    if (this.isBooted) throw new Error("A booted runtime starts nothing beside its system")
    this.isStarted = true
  }
  /** Once in the life of a runtime, also when it fails. */
  boot(): void {
    if (this.isBooted) throw new Error("This runtime was booted before")
    if (this.isStarted) throw new Error("A runtime with commands or terminals can't boot")
    this.isBooted = true
  }
}
