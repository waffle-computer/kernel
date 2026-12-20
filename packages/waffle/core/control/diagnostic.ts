import { performanceNow } from "../../proc/intrinsics/host.js"
import { ProcessErrno, ProcessError } from "./errors.js"

/** One no-progress budget, including any dependent release on the same worker. */
export const DIAGNOSTIC_STALL_TIMEOUT_MS = 5_000

export class DiagnosticDeadline {
  private until: number
  private failure?: ProcessError
  private offered = 0

  get uncertain() {
    return this.offered
  }
  submitting(bytes: number) {
    this.offered = bytes
  }
  refused() {
    this.offered = 0
  }
  writingStream = false

  constructor(
    private readonly active: () => boolean,
    private readonly now: () => number = performanceNow,
  ) {
    this.until = now() + DIAGNOSTIC_STALL_TIMEOUT_MS
  }

  checkProgress(): void {
    if (this.failure) throw this.failure
    if (!this.active())
      throw new ProcessError(ProcessErrno.CANCELED, "diagnostic delivery cancelled")
    if (this.now() >= this.until)
      throw new ProcessError(
        ProcessErrno.AGAIN,
        "diagnostic reader made no progress for five seconds",
      )
  }

  progress(): void {
    this.until = this.now() + DIAGNOSTIC_STALL_TIMEOUT_MS
    this.refused()
  }

  get unresolved(): ProcessError | undefined {
    return this.failure
  }

  quarantine(message: string): never {
    throw (this.failure ??= new ProcessError(ProcessErrno.CANCELED, message))
  }

  remaining(): number {
    if (this.failure) return 0
    const left = this.until - this.now()
    return left > 0 && this.active() ? left : 0
  }

  check(): void {
    if (this.failure) throw this.failure
    if (!this.active()) this.quarantine("diagnostic delivery cancelled")
    if (this.now() >= this.until)
      this.quarantine("diagnostic reader made no progress for five seconds")
  }
}
