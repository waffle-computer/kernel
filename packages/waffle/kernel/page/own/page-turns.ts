/**
 * The page has a single row for disk requests. A blocked step keeps its turn until the disk answers. One that waits for a mapped part
 * lets others come first, because a program can use that for as long as it likes. `OpenedFile` and `Contents` keep their own order.
 */
import { BLOCK } from "../../abi/calls.ts"
import { LockTaken, NO_PROGRAM, type PageFilesInRust } from "../../core.ts"
import type { PageFiles } from "../page-files.ts"

const FIRST_MS = 1
const LONGEST_MS = 16

type Step = () => number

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
  private goOn = (): void => {}

  constructor(readonly step: Step) {}

  /** The last answer made progress. Look again before the disk can evict what it just brought. */
  hasProgress(): void {
    this.delay = FIRST_MS
  }
  async sleep(): Promise<void> {
    const { delay } = this
    this.delay = Math.min(LONGEST_MS, delay * 2)
    await new Promise((resolve) => setTimeout(resolve, delay))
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

  fill(row: number, source: Int32Array, bytes: Uint8Array): number {
    const { files } = this
    const part = { row, file: files.rows.identityOf(row), program: NO_PROGRAM, first: 0 }
    const contents = { source, bytes }
    const copy = (): number => {
      const next = files.sure(files.fill(part, contents))
      if (next <= 0) return next
      part.first = next
      this.nextPart = copy
      return 0
    }
    return copy()
  }

  async run(work: Step): Promise<number> {
    let waiting = this.waitingFor(work)
    for (;;) {
      const { result, next } = await this.inTurn(waiting)
      if (result === BLOCK) {
        await waiting.sleep()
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
    const { files, previous } = this
    const turn = Promise.withResolvers<void>()
    this.previous = turn.promise
    await previous
    waiting.comeBack()
    try {
      const result = await this.finish(waiting)
      if (result === BLOCK) waiting.leave(files)
      return { result, next: this.nextPart }
    } finally {
      this.nextPart = undefined
      turn.resolve()
      files.over()
    }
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
      if (result !== BLOCK || files.waitsForOthers) return result
      if (files.asked !== asked) waiting.hasProgress()
      await waiting.sleep()
    }
  }
}
