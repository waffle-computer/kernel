/** No shared bytes can go to the first disk until the page can observe its lifetime. */
import { errorOf } from "../disk-errors.ts"
import { OtherBuild } from "../needs-reload.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import type { Locks } from "../../../store/disk/web-locks.ts"
import { unlessAborted } from "../../late/aborts.ts"
import { TABLES_VERSION } from "../../tables-version.ts"
import type { DiskWaiting, FromDisk, LookForDisk } from "../disk-messages.ts"

export class DiskAccess {
  private readonly over = new AbortController()
  private readonly waiting = Promise.withResolvers<boolean>()
  readonly allowed: Promise<boolean>
  private seen = false
  /** A confirmed Worker can get setup synchronously, before the page starts its own instance. */
  get confirmed(): boolean {
    return this.seen
  }

  constructor(
    readonly worker: Worker,
    life: string,
    locks: Locks,
  ) {
    const { signal } = this.over
    // One wakeup, whether preparation or the ordinary setup reaches us first.
    const hear = (event: MessageEvent<DiskWaiting | FromDisk>): void => {
      const { data } = event
      if ("waiting" in data) this.waiting.resolve(true)
      else if ("trouble" in data) this.waiting.reject(errorOf(data.trouble))
      else if ("otherBuild" in data) this.waiting.reject(new OtherBuild("the disk Worker"))
      else return
      event.stopImmediatePropagation()
    }
    worker.addEventListener("message", hear, { capture: true, once: true, signal })
    this.allowed = this.waiting.promise.then(async (held) => {
      if (!held || signal.aborted) return false
      // A non-blocking request cannot take a signal. Never queue or retry it, and drop a late answer.
      const how = { mode: "shared", ifAvailable: true } as const
      const check = locks.request(lifeLock(life), how, (lock) => lock === null)
      this.seen = await unlessAborted(check, signal)
      return this.seen
    })
    // Setup reports any failure unless this Worker was already given up.
    this.allowed.catch(() => {})
    worker.postMessage({ look: life, version: TABLES_VERSION } satisfies LookForDisk)
  }

  end(): void {
    this.waiting.resolve(false)
    this.over.abort()
  }
}
