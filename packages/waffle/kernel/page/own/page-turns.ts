/** The page has a single row for disk requests. It gives other callers a turn only between complete steps. */
import { BLOCK } from "../../abi/calls.ts"
import { LockTaken, NO_PROGRAM, type PageFilesInRust, type SharedLock } from "../../core.ts"

const FIRST_MS = 1
const LONGEST_MS = 16

function tryStep(step: () => number): number | undefined {
  try {
    return step()
  } catch (error) {
    if (error instanceof LockTaken) return undefined
    throw error
  }
}

export class PageTurns {
  private previous: Promise<void> | undefined
  private filling: Parameters<PageFilesInRust["fill"]>[0] | undefined
  private advanced = false

  constructor(
    private readonly files: PageFilesInRust,
    private readonly lock: SharedLock,
  ) {}

  /** Only the current turn can fill a file. A retry after a wait keeps the file number and the pages already copied. */
  fill(row: number, source: Int32Array, bytes: Uint8Array): number {
    const { files } = this
    const part = this.filling ?? {
      row,
      file: files.rows.identityOf(row),
      program: NO_PROGRAM,
      first: 0,
    }
    const next = files.sure(files.fill(part, { source, bytes }))
    if (next <= 0) return next
    part.first = next
    this.filling = part
    this.advanced = true
    return BLOCK
  }

  async run(step: () => number): Promise<number> {
    const { files, lock, previous } = this
    const turn = Promise.withResolvers<void>()
    this.previous = turn.promise
    await previous
    try {
      let delay = FIRST_MS
      for (;;) {
        const asked = files.asked
        const result = tryStep(step) ?? (await lock.again(() => tryStep(step)))
        if (result !== BLOCK) return result
        delay = await this.pause(asked, delay)
      }
    } finally {
      this.filling = undefined
      turn.resolve()
      files.over()
    }
  }

  private async pause(asked: number, delay: number): Promise<number> {
    // A partial fill released the lock. Resume without waiting for a disk answer.
    if (this.advanced) {
      this.advanced = false
      return FIRST_MS
    }
    // The last answer made progress. Look again before the disk can evict what it just brought.
    const ms = this.files.asked === asked ? delay : FIRST_MS
    await new Promise((resolve) => setTimeout(resolve, ms))
    return Math.min(LONGEST_MS, ms * 2)
  }
}
