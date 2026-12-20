import { isStackExhaustion } from "../../proc/intrinsics/core.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { LaneReleaseSection } from "./release-section.js"

/** Who uses a lane now: one request at a time, then the releases that its reply handed over. */
export class LaneUse {
  #incarnation = 0
  #inFlight = false
  /**
   * The stack overflow that cut off a request, or the releases of its reply. The guest ends. Its
   * lane stays in flight until then, because the kernel may still be working on the request.
   */
  cutOff: unknown

  constructor(private readonly releases: LaneReleaseSection) {}

  /** Throw unless the lane can take a request now. */
  assertFree(): void {
    if (this.#inFlight)
      throw this.cutOff ?? new VfsErrnoError(Errno.EBUSY, "VFS lane already has an active request")
    // Releases a caller left unrun are gone by the next request; never hold a stop on them.
    this.releases.end()
  }

  /** The incarnation of the request that has the lane from now on. */
  begin(): number {
    this.#inFlight = true
    return ++this.#incarnation
  }

  /** The request is over. */
  end(): void {
    this.#inFlight = false
  }

  /**
   * Free the lane after `error`, the current `cutOff`, unless it is a stack overflow. The caller
   * records it first: there may be no stack left to call this either, and then the lane stays cut
   * off.
   */
  keepsCutOff(error: unknown): boolean {
    if (isStackExhaustion(error)) return true
    this.cutOff = undefined
    this.#inFlight = false
    return false
  }

  /**
   * Make the releases that the last reply handed this lane, then leave the release section. A stack
   * overflow leaves it open, so the stop of the image reports them as lost.
   */
  runReleases<T>(run: () => T): T {
    let result: T
    try {
      result = run()
    } catch (error) {
      this.cutOff = error
      this.#inFlight = true
      if (!this.keepsCutOff(error)) this.releases.end()
      throw error
    }
    this.releases.end()
    return result
  }

  close(): void {
    if (this.cutOff === undefined) this.releases.end()
  }
}
