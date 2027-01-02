/** What a Worker does with the memories of programs that map files: when a parent needs one of its own, and what becomes of a broken one. */
import { LEAVE } from "../../abi/trap.ts"
import { ENOMEM } from "../../abi/wire.ts"
import { cleanUpAfter } from "../../calls/cut-off.ts"
import type { RustCore } from "../../core.ts"
import { Lifetime } from "../../shared-memory/lifetime/lifetime.ts"
import type { MappedThreads } from "../../shared-memory/lifetime/contract.ts"
import { NONE, Signal, signaled } from "../../tables/layout.ts"
import { heldBy, type Image, pagesOf } from "../program.ts"
import type { WorkerKernel } from "../task/binding.ts"
import type { Task } from "../task/task.ts"
import { wholeBeside } from "./beside.ts"
import type { MemoryBudget } from "./memory-budget.ts"
import type { Room } from "./room.ts"

/** The Worker around them. */
interface Around {
  readonly kernel: WorkerKernel
  readonly core: RustCore
  readonly room: Pick<Room, "isKeptFor">
  readonly budget: Pick<MemoryBudget, "count">
  /** Lets those that wait for `image` go on elsewhere. False when one cannot. */
  readonly alone: (image: Image) => boolean
  readonly diagnostic: ((text: string) => void) | undefined
}

export class MappedMemories extends Lifetime<Image> {
  constructor(
    private readonly around: Around,
    threads: MappedThreads<Image> | undefined,
  ) {
    super(around.core, around.kernel, threads)
  }

  /**
   * Before `p` changes what it has mapped: whoever has lent it the memory needs one of its own first. 0, or an errno, and then `p`
   * must not go on with that.
   */
  beforeMapping(p: Task): number {
    const image = p.image!
    if (image.number === NONE) return 0
    if (image.lenders.at(-1)?.shared && !this.waitsNoMore(image)) return ENOMEM
    return this.around.alone(image) ? 0 : ENOMEM
  }
  /** The nearest `vfork` parent of the program in `image` can move from now on. False when there is no room for it. */
  private waitsNoMore(image: Image): boolean {
    const { room, kernel, budget } = this.around
    const { lenders } = image
    const parent = lenders.at(-1)!
    if (!room.isKeptFor({ ...parent, pages: pagesOf(image), shared: false }, image)) return false
    const before = heldBy(parent)
    const all = wholeBeside(image, parent)
    if (!all) {
      kernel.changes.giveUpMemory(parent.proc.slot)
      return false
    }
    budget.count(heldBy(all) - before)
    lenders[lenders.length - 1] = all
    return true
  }
  /** Undefined when the program in `image` can run at once. Otherwise it can afterwards, unless it is over by then. */
  arrives(image: Image): Promise<void> | undefined {
    return this.comesIn(image)?.catch((error: unknown) => this.loses(image, error))
  }
  /** The same once it runs no more. Only then others may hear why. `error` is what ended it. */
  departs(image: Image, error: unknown): Promise<void> | undefined {
    if (!this.threadIn(image)) return undefined
    // Others make calls while it waits, and must find nothing of the one that it was cut off in.
    cleanUpAfter(this.around, image.place.seat.broken.value ?? error)
    return this.goesOut(image)?.catch((why: unknown) => this.loses(image, why))
  }
  /** A memory that somebody else has torn since ends the program there, before the call that replaces it changes anything. */
  override isReplaced(image: Image): void {
    try {
      super.isReplaced(image)
    } catch (error) {
      this.loses(image, error)
      throw LEAVE
    }
  }
  /** Its copies are not what the files have, or the files miss something, whatever it has said about its end. */
  private loses(image: Image, error: unknown): void {
    const { kernel, diagnostic } = this.around
    kernel.heed()
    const { proc } = image.place.seat
    diagnostic?.(`process ${proc.pid}: ${String(error)}\n`)
    proc.over = signaled(Signal.KILL)
    image.spoiled = true
  }
}
