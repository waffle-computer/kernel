import { EAGAIN, ENOMEM } from "../../../core/control/errno.ts"
import { BLOCK } from "../../abi/calls.ts"
import { Answer } from "../../core/shared-numbers.ts"
import type { Unfinished } from "../../worker/task/unfinished.ts"
import { Busy, type MappingCalls, Pages, PartState } from "../calls.ts"
import { RECHECK_MS } from "../delivery/mail.ts"
import { PageProgress, PageTransfer } from "../pages/transfer.ts"
import { DUE, type LocalBuffers, type PartPause, type Patience } from "./contract.ts"

const NOW = 0
/** After so many steps others get a turn. */
const STEPS = 16

/** Until a part can be used by a file call, or has gone. Each look is over at once and holds nothing afterwards. Nothing goes on
 * between two looks. Whoever gives up before the last one says so with `end`, because a page from the disk stays in memory until then. */
export class PartWait {
  /** Until the delivery has answered. */
  private arrival: Promise<void> | undefined
  /** What the delivery has said since the last look. */
  private news: number | undefined
  private pass: PageTransfer<number> | undefined
  /** For this buffer. Another one begins from the start. */
  private passBuffer: SharedArrayBuffer | undefined

  constructor(
    private readonly calls: MappingCalls,
    private readonly caller: number,
    private readonly buffers: LocalBuffers,
    private readonly patience: Patience,
    private readonly by: Unfinished,
    readonly part: number,
  ) {}

  /** Whether the last look has asked the disk. */
  isOnDisk = false
  /** What the next look has to wait for beside the disk. */
  pause: PartPause | undefined
  /** Whether it reads the file into the buffer, for which it may need the disk. The page has only one question for all its calls. */
  get loads(): boolean {
    return this.pass !== undefined
  }

  /** 0 when the call can be made again, `BLOCK`, or a negative errno. With `mayLoad` false it reads nothing from the file. */
  look(mayLoad = true): number {
    const { by, patience } = this
    const seen = patience.seen(by)
    this.pause = undefined
    const answer = this.advance(mayLoad)
    // The kernel wakes whoever waits for the disk.
    const { pause } = this
    if (pause) patience.rest(by, seen, pause === DUE ? NOW : RECHECK_MS)
    if (answer !== BLOCK) this.end()
    return answer
  }
  /** Nobody looks again. */
  end(): void {
    this.patience.over(this.by)
  }

  private advance(mayLoad: boolean): number {
    if (this.isOnDisk) {
      const why = this.patience.brought(this.by)
      if (why === BLOCK) return BLOCK
      this.isOnDisk = false
      if (why < 0) return why
    }
    const { calls, caller, part, news } = this
    if (news !== undefined) {
      this.news = undefined
      // The part has gone, or there was no memory for it. The file has its bytes elsewhere then.
      if (news === EAGAIN || news === ENOMEM) return Answer.DONE
      if (news !== 0) return -news
    }
    const state = calls.call("mapping_part", caller, part)
    if (state === Answer.BUSY) return this.locked()
    if (state < 0) return state
    if (state === PartState.None || state > PartState.Full) return Answer.DONE
    const buffer = this.buffers.get(part)
    if (!buffer || state === PartState.Asked) return this.deliver()
    if (state === PartState.Full) return this.probe()
    return this.load(buffer, mayLoad)
  }

  private deliver(): number {
    this.arrival ??= this.buffers.request(this.part).then((errno) => {
      this.arrival = undefined
      this.news = errno
      this.patience.wake(this.by)
    })
    return this.until({ settles: this.arrival })
  }

  /** Whether the call would find Busy free. */
  private probe(): number {
    this.pass = undefined
    const { calls, caller, part } = this
    const held = calls.call("mapping_busy", caller, part, Busy.Take)
    if (held === Answer.BUSY) return this.locked()
    if (held > 0) return this.until({ part, holder: held })
    if (held === -EAGAIN) return this.soon()
    if (held < 0) return held
    if (calls.call("mapping_busy", caller, part, Busy.Release) !== Answer.DONE)
      throw new Error("Could not release the shared file buffer")
    return Answer.DONE
  }

  private load(buffer: SharedArrayBuffer, mayLoad: boolean): number {
    const { part } = this
    const pass = this.passOver(buffer)
    if (!mayLoad) return this.soon()
    for (let i = 0; i < STEPS; i++) {
      const result = pass.step()
      if (typeof result === "object") {
        const next = "holder" in result ? this.until({ part, ...result }) : this.onDisk(result.need)
        if (next !== Answer.DONE) return next
      } else if (result !== PageProgress.More) return this.loaded(result)
    }
    return this.soon()
  }
  private passOver(buffer: SharedArrayBuffer): PageTransfer<number> {
    if (this.pass && this.passBuffer === buffer) return this.pass
    const { calls, caller, part, buffers, patience, by } = this
    this.passBuffer = buffer
    this.pass = new PageTransfer({
      calls,
      caller,
      part,
      action: Pages.Load,
      buffer,
      current: (id) => buffers.get(id),
      capture: (_caller, asked) => patience.ask(by, asked),
    })
    return this.pass
  }
  private onDisk(errno: number): number {
    if (errno < 0) return errno
    const why = this.patience.brought(this.by)
    this.isOnDisk = why === BLOCK
    return why
  }
  private loaded(result: number): number {
    if (result === Answer.BUSY) return this.locked()
    this.pass = undefined
    return result === -EAGAIN ? this.soon() : result
  }

  private locked(): number {
    this.patience.awaitLock(this.by)
    return this.soon()
  }
  private soon(): number {
    return this.until(DUE)
  }
  private until(pause: PartPause): number {
    this.pause = pause
    return BLOCK
  }
}
