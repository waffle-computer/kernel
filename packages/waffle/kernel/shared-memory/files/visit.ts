import { EINVAL } from "../../../core/control/errno.ts"
import { BLOCK } from "../../abi/calls.ts"
import type { PageCore } from "../../core/page.ts"
import { Answer } from "../../core/shared-numbers.ts"
import { type RustCore } from "../../core.ts"
import { LockTaken } from "../../tables/lock.ts"
import { Unfinished } from "../../worker/task/unfinished.ts"
import { RECHECK_MS } from "../delivery/mail.ts"
import { type FileParts, Taken } from "./parts.ts"
import type { PartWait } from "./wait.ts"

const MOST_BYTES = 256 * 1024
const FIRST_MS = 1
/** What `mapping_visit` puts on the stage: how many bytes, where they are in the part, and how long the file is. */
const Slot = { Count: 0, From: 1, Size: 2, Slots: 3 } as const
/** The bytes of an ordinary page come behind that. */
const DATA = Slot.Slots * BigUint64Array.BYTES_PER_ELEMENT
/** A turn among the page's file calls ends without an answer, because what is missing now is not the disk. */
const LEAVE = BLOCK - 1

/** A process of the page, or `PAGE_ITSELF`, and its descriptor. */
export interface VisitedFile {
  readonly slot: number
  readonly fd: number
}
type Copy = (bytes: Uint8Array) => void
type VisitingPage = Pick<PageCore, "askFor" | "needed" | "parts" | "processOf">

/** Reads of the page that copy from where the bytes are. */
export class FileVisits {
  /** `inTurn` makes a step in the row of the page's file calls, until that no longer answers `BLOCK`. */
  constructor(
    private readonly page: VisitingPage,
    private readonly inTurn: (step: () => number) => Promise<number>,
  ) {}

  /**
   * Shows `copy` the bytes from `offset` on, once, or never when there are none. They end with `length`, the file, the part or the
   * page. Answers how long the file is, or a negative errno.
   */
  async visit(
    file: VisitedFile,
    offset: number,
    length: number,
    signal: AbortSignal,
    copy: Copy,
  ): Promise<number> {
    if (!Number.isSafeInteger(offset) || offset < 0) return -EINVAL
    if (!Number.isInteger(length) || length < 0 || length > MOST_BYTES) return -EINVAL
    const visit = new Visit(this.page, file, BigInt(offset), length, copy)
    let delay = FIRST_MS
    for (;;) {
      signal.throwIfAborted()
      let answer = visit.look()
      if (answer === Answer.NEEDS) {
        answer = await this.inTurn(() => {
          signal.throwIfAborted()
          return visit.lookWithDisk()
        })
      }
      if (answer === BLOCK && visit.loads) {
        answer = await this.inTurn(() => {
          signal.throwIfAborted()
          return visit.load()
        })
      }
      if (answer >= 0) return answer
      if (answer !== BLOCK && answer !== LEAVE) return answer
      await pause(delay, signal)
      delay = Math.min(delay * 2, RECHECK_MS)
    }
  }
}

/** Each look begins at the descriptor. Only the wait for a part goes on from one to the next. */
class Visit {
  private wait: PartWait | undefined

  constructor(
    private readonly page: VisitingPage,
    private readonly file: VisitedFile,
    private readonly offset: bigint,
    private readonly length: number,
    private readonly copy: Copy,
  ) {}

  /** Whether only the disk can help. */
  get loads(): boolean {
    return this.wait?.loads === true
  }

  /** How long the file is, `BLOCK`, `NEEDS`, or a negative errno. */
  look(): number {
    const core = this.page.needed
    const part = this.lookUp(core)
    if (part === Answer.BUSY) return tryLock(core)
    if (part < 0) return part
    if (part > 0) return this.inPart(core, part)
    const { count, size } = said(core)
    if (count > 0) this.copy(core.stage.subarray(DATA, DATA + count))
    return size
  }
  private lookUp(core: RustCore): number {
    const { page, file, offset, length } = this
    const caller = core.caller(page.processOf(file.slot))
    return this.parts.calls.call("mapping_visit", caller, file.fd, offset, length, false)
  }
  private get parts(): FileParts {
    const { parts } = this.page
    if (!parts) throw new Error("the page has no shared file buffers")
    return parts.parts
  }

  private inPart(core: RustCore, part: number): number {
    const { parts, page, file } = this
    const process = page.processOf(file.slot)
    const taken = parts.tryTake(core.caller(process), part)
    if (taken === Answer.BUSY) return tryLock(core)
    if (taken > 0) return -taken
    if (taken === Taken.Held) return this.whileHeld(core, part)
    const known = this.wait
    const wait = known?.part === part ? known : parts.waitFor(new Unfinished(process), part)
    this.wait = wait
    return this.settled(untilLockTaken(() => wait.look(false)))
  }
  /** What was true before Busy may be wrong by now, so the kernel says it again. */
  private whileHeld(core: RustCore, part: number): number {
    const { parts } = this
    try {
      if (this.lookUp(core) !== part) return BLOCK
      const { count, from, size } = said(core)
      if (count === 0) return BLOCK
      this.copy(new Uint8Array(parts.home, from, count))
      return size
    } finally {
      parts.release()
    }
  }
  /** The part can be used or has gone. Which one of these, only the next look says. */
  private settled(answer: number): number {
    if (answer !== BLOCK) this.wait = undefined
    return answer === Answer.DONE ? BLOCK : answer
  }

  /** The two steps that wait for the disk, in the row of the page's file calls. They leave it for anything else. */
  lookWithDisk(): number {
    const answer = this.look()
    if (answer === Answer.NEEDS) return this.page.askFor(this.page.processOf(this.file.slot))
    return answer === BLOCK ? LEAVE : answer
  }
  load(): number {
    const { wait } = this
    const answer = this.settled(wait?.look() ?? Answer.DONE)
    return answer === BLOCK && !wait?.isOnDisk ? LEAVE : answer
  }
}

function said({ stage }: RustCore): { count: number; from: number; size: number } {
  const slots = new BigUint64Array(stage.buffer, stage.byteOffset, Slot.Slots)
  return {
    count: Number(slots[Slot.Count]),
    from: Number(slots[Slot.From]),
    size: Number(slots[Slot.Size]),
  }
}
/** The page doesn't sleep for the lock. But when nobody has it any more, this undoes what was left half done. */
function tryLock(core: RustCore): number {
  return untilLockTaken(() => {
    core.around.awaitLock()
    return BLOCK
  })
}
/** Outside a turn nobody else makes the look again when somebody has the lock. */
function untilLockTaken(look: () => number): number {
  try {
    return look()
  } catch (error) {
    if (!(error instanceof LockTaken)) throw error
    return BLOCK
  }
}
function pause(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const end = (): void => {
    clearTimeout(timer)
    signal.removeEventListener("abort", end)
    resolve()
  }
  const timer = setTimeout(end, ms)
  signal.addEventListener("abort", end)
  return promise
}
