/**
 * The page has a single row for disk requests. A blocked step keeps its turn until the disk answers. It waits for that answer and not
 * for a timer: a browser runs the timers of a hidden page once a second, and later once a minute. One that waits for a mapped part
 * lets others come first, because a program can use that for as long as it likes. `OpenedFile` and `Contents` keep their own order.
 */
import { BLOCK } from "../../abi/calls.ts"
import { PAGE_OWNER } from "../../tables/layout.ts"
import { Head } from "../../tables/store.ts"
import { LockTaken } from "../../tables/lock.ts"
import type { Awaited } from "../../tables/page-wait.ts"
import { nextTurn } from "../../tables/sleep.ts"
import { NO_PROGRAM } from "../../worker/task/unfinished.ts"
import type { PageFilesInRust } from "../../core.ts"
import { DUE, type PartPause } from "../../shared-memory/files/contract.ts"
import type { PageFiles } from "../page-files.ts"

/** WebKit can lose the wake-up, so the page also looks by itself. */
const FIRST_MS = 1
const LONGEST_MS = 16

type Step = () => number

const later = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms))

function tryStep(step: Step): number | undefined {
  try {
    return step()
  } catch (error) {
    if (error instanceof LockTaken) return undefined
    throw error
  }
}

/** A step with its own disk budget and deadline. It keeps them, and what it waits for, while others come first. */
class Waiting {
  private delay = FIRST_MS
  /** How often in a row nothing was on its way, and nothing had come either: somebody else has to go on first. */
  private idle = 0
  private awaited: Awaited | undefined
  private pause: PartPause | undefined
  private goOn = (): void => {}

  constructor(readonly step: Step) {}

  /** The step has to wait. What for is known only until another step comes. */
  hasLooked({ awaited, partPause: pause }: PageFilesInRust, hasAsked: boolean): void {
    this.awaited = awaited
    this.pause = pause
    // The last answer made progress. Look again before the disk can evict what it just brought.
    if (hasAsked) this.delay = FIRST_MS
    const goesOn = hasAsked || awaited !== undefined || pause === DUE
    this.idle = goesOn ? 0 : this.idle + 1
  }
  /** Until it is worth to look again. */
  async rest({ lastCalls }: Pick<PageFiles, "lastCalls">): Promise<void> {
    const { awaited, delay, pause } = this
    this.delay = Math.min(LONGEST_MS, delay * 2)
    if (awaited) return lastCalls.change(awaited, delay)
    const look = this.idle <= 1 ? nextTurn() : later(delay)
    await (pause && "settles" in pause ? Promise.race([pause.settles, look]) : look)
  }
  leave(files: PageFilesInRust): void {
    this.goOn = files.putAside()
  }
  comeBack(): void {
    this.goOn()
  }
}

export class PageTurns {
  private previous: Promise<void> | undefined
  /** Set only after Rust has committed a part. The next turn keeps the original file and source. */
  private nextPart: Step | undefined

  constructor(
    private readonly files: PageFilesInRust,
    private readonly page: Pick<PageFiles, "lock" | "lastCalls" | "w">,
  ) {}

  /** Capture identity before the first wait. Rust checks it and the pending source on every part. */
  parts(row: number, source: Int32Array, bytes: Uint8Array, signal?: AbortSignal): Step {
    const { files } = this
    const part = { row, file: files.rows.identityOf(row), program: NO_PROGRAM, first: 0 }
    const contents = { source, bytes }
    const copy = (): number => {
      signal?.throwIfAborted()
      const next = files.sure(files.fill(part, contents))
      if (next <= 0) return next
      part.first = next
      this.nextPart = copy
      return 0
    }
    return copy
  }

  async run(work: Step): Promise<number> {
    let waiting = this.waitingFor(work)
    for (;;) {
      const { result, next } = await this.inTurn(waiting)
      if (result === BLOCK) {
        await waiting.rest(this.page)
        continue
      }
      if (!next) return result
      // Queue the next part behind calls that arrived during this one.
      waiting = this.waitingFor(next)
    }
  }
  private waitingFor(work: Step): Waiting {
    const { page } = this
    return new Waiting(page.lastCalls.step(page.w, work))
  }

  /** `BLOCK` when others should come first. */
  private async inTurn(waiting: Waiting): Promise<{ result: number; next: Step | undefined }> {
    const { files, page, previous } = this
    const turn = Promise.withResolvers<void>()
    this.previous = turn.promise
    await previous
    waiting.comeBack()
    try {
      const result = await this.finish(waiting)
      if (result === BLOCK) waiting.leave(files)
      return { result, next: this.nextPart }
    } catch (error) {
      // The next turn can use the same copy area. Return any uncommitted pages before letting it start.
      if (page.w[Head.HELD + PAGE_OWNER]) await this.releaseHeld()
      throw error
    } finally {
      this.nextPart = undefined
      turn.resolve()
      files.over()
    }
  }

  private async releaseHeld(): Promise<void> {
    const { files, page } = this
    const isTooLate = page.lastCalls.waiting(page.w)
    await page.lock.whenFree(
      () => files.givePagesBack(),
      undefined,
      () => isTooLate(false),
    )
  }

  private async finish(waiting: Waiting): Promise<number> {
    const { files, page } = this
    const look = (): number | undefined => {
      // Also for a step that only waits, as for the disk Worker, which is ended then.
      files.mustBeWhole()
      return tryStep(waiting.step)
    }
    for (;;) {
      const asked = files.asked
      const result = look() ?? (await page.lock.again(look))
      if (result !== BLOCK) return result
      waiting.hasLooked(files, files.asked !== asked)
      if (files.waitsForOthers) return result
      await waiting.rest(page)
    }
  }
}
