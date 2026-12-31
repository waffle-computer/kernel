/**
 * The mappings of a program when its memory is lent, copied, sent away or given back, and the turns of its thread around
 * that. The rows belong to a memory and not to a process. So whoever stays in the memory keeps them, and whoever leaves it
 * gets rows of its own before anybody can change the others.
 */
import { EAGAIN, EINTR } from "../../../core/control/errno.ts"
import { Answer, type RustCore } from "../../core.ts"
import type { Scheduler } from "../../core/host/scheduler.ts"
import { NONE } from "../../tables/layout.ts"
import { type Task } from "../../worker/task/task.ts"
import { workerBuffers } from "../delivery/worker.ts"
import type { MappedPrograms } from "../entry/contract.ts"
import type { MappedImage, MappedThread, MappedThreads, SavedMemory } from "./contract.ts"
import { refill } from "./refill.ts"
import { Rows } from "./rows.ts"
import { keepLive, sharedStretches } from "./saved.ts"

interface Inside {
  readonly proc: Task
  readonly thread: MappedThread
}

export class Lifetime<Image extends MappedImage> {
  private readonly rows: Rows
  private readonly inside = new WeakMap<Image, Inside>()
  /** Somebody has left mappings since the last look at files without any. */
  private hasLeft = false

  /** Without `threads` no program here can map anything. */
  constructor(
    private readonly core: RustCore,
    private readonly kernel: Pick<Scheduler, "memoryOf">,
    private readonly threads: MappedThreads<Image> | undefined,
  ) {
    this.rows = new Rows(core)
  }

  /** What each new instance here gets. */
  get programs(): MappedPrograms | undefined {
    return this.threads?.programs
  }
  /** The thread that runs in `image`, also while it sleeps in a call. */
  threadIn(image: Image): MappedThread | undefined {
    return this.inside.get(image)?.thread
  }

  // Around the program's own code

  /** Before the first instruction of whoever has got `image`. Undefined when nothing is missing. */
  comesIn(image: Image): Promise<void> | undefined {
    const { threads } = this
    const { proc } = image.place.seat
    if (!threads?.selects(image.program) || this.inside.get(image)?.proc === proc) return undefined
    return this.begin(threads, image, proc)
  }
  private async begin(threads: MappedThreads<Image>, image: Image, proc: Task): Promise<void> {
    const thread = await threads.make(image, proc)
    const { rows, core } = this
    const busyOver = threads.busyOver.bind(threads)
    try {
      await refill({ rows, slot: proc.slot, buffers: workerBuffers(core), thread, busyOver })
      await thread.start()
    } catch (error) {
      this.giveUp(thread)
      throw error
    }
    this.inside.set(image, { proc, thread })
  }
  /** After its last instruction, and before anybody hears of that. Undefined when it has brought everything already. */
  goesOut(image: Image): Promise<void> | undefined {
    const thread = this.take(image)
    return thread?.isIn ? this.finish(thread) : undefined
  }
  private async finish(thread: MappedThread): Promise<void> {
    try {
      await thread.before()
    } catch (error) {
      this.giveUp(thread)
      throw error
    }
    thread.leave()
  }
  /**
   * It has failed somewhere, and may be counted or not. Whoever gets the memory next would never be alone if that stayed. In a
   * torn memory nobody counts any more, and the kernel says so. What went wrong before that matters.
   */
  private giveUp(thread: MappedThread): void {
    try {
      thread.leave()
    } catch {}
  }
  /** The same inside a call that replaces the program. It has brought everything before that call, and can't wait here. */
  isReplaced(image: Image): void {
    const thread = this.take(image)
    if (thread?.isIn) thread.leave()
  }
  private take(image: Image): MappedThread | undefined {
    const thread = this.threadIn(image)
    if (!thread) return undefined
    this.inside.delete(image)
    this.hasLeft = true
    return thread
  }
  /** Before the kernel lets go of what the process in `slot` has. It may never have come in, and still be the last with a file. */
  ends(slot: number): void {
    if (this.kernel.memoryOf(slot) !== NONE) this.hasLeft = true
  }
  /** Once the kernel has let go of what a program had. */
  sweep(): void {
    if (!this.hasLeft) return
    this.hasLeft = false
    this.threads?.sweep()
  }

  // When two part

  /**
   * Gives `mover` rows of its own, before it leaves the memory that `holder` has. False when that can't be now. When the table
   * is full, the kernel has also ended a `mover` that nobody could tell so.
   */
  part({ number, program }: Image, holder: Task, mover: Task): boolean {
    if (number === NONE || !this.threads?.selects(program)) return true
    // A fork beside other threads has done it already, under the same lock.
    if (this.kernel.memoryOf(mover.slot) < NONE) return true
    const answer = this.rows.patient((calls) =>
      calls.call("mapping_split", this.core.caller(holder.slot), mover.home),
    )
    if (answer === Answer.DONE) return true
    if (answer === -EAGAIN || answer === -EINTR) return false
    throw new Error(`cannot part process ${mover.pid} from its memory (${answer})`)
  }
  /** `saved` goes back into `image`. What the borrower has left in the mappings stays there. */
  keepShared(image: Image, saved: SavedMemory): void {
    if (image.number === NONE) return
    const stretches = sharedStretches(image, this.rows.of(saved.proc.slot))
    if (stretches.length > 0) keepLive(saved, image.place.guest.all, stretches)
  }
}
