/**
 * What is kept for a process on a shared memory while its child has that. As soon as the child waits, its parent needs another one,
 * and nobody can tell it then that there is none. So `fork` answers only once it is kept. It goes back when the child leaves first.
 */
import { type Kernel, NONE, type Task } from "../../core.ts"
import { PAGE, type Program } from "../program.ts"
import { type Leaving, NOTHING, type SharedImages } from "../shared-images.ts"
import type { Held, MemoryBudget } from "./memory-budget.ts"
import { NoRoom } from "./refusal.ts"

interface Promised extends Leaving {
  /** The same among all that the programs of the page have. */
  readonly held: Held
  readonly counted: number
}

export class Promises {
  private readonly all = new Map<Task, Promised>()

  constructor(
    private readonly kernel: Kernel,
    private readonly shared: SharedImages,
    private readonly budget: MemoryBudget,
  ) {}

  has(p: Task): boolean {
    return this.all.has(p)
  }
  /** Keeps what `p` needs to go on in `program` with `pages`, or answers why there is no room. It has no memory now. */
  make(p: Task, program: Program, pages: number): NoRoom | undefined {
    const kept = this.shared.keepRoom(program, p.home, pages)
    if (kept instanceof NoRoom) return kept
    const counted = kept.pages + program.tables
    const held = this.budget.holdNow(counted * PAGE)
    if (held) this.all.set(p, { ...kept, held, counted })
    else this.shared.giveUpRoom(p.home, kept)
    return held ? undefined : new NoRoom(false)
  }
  /** `make` that in which `p` goes on, with what is kept for it. */
  use<Made>(p: Task, make: () => Made): Made {
    const kept = this.all.get(p)
    if (!kept) return make()
    this.all.delete(p)
    kept.held.back()
    return this.shared.useRoom(kept, make)
  }
  /** `p` has its memory again, goes on elsewhere, or is over. */
  end(p: Task): void {
    const kept = this.all.get(p)
    if (!kept) return
    this.all.delete(p)
    kept.held.back()
    this.shared.giveUpRoom(p.home, kept)
  }
  /** `from` is over, and `to` waits behind it. After a `vfork` that has nothing of its own, and now needs what `from` did. */
  hand(from: Task, to: Task): void {
    const kept = this.all.get(from)
    if (!kept) return
    if (this.all.has(to)) return this.end(from)
    this.all.delete(from)
    this.all.set(to, kept)
    this.kernel.passMemory(from.home, to.home)
  }
  /** What becomes free when the process `p` leaves its program: its own memory, or what was kept for the parent that has lent it one. */
  leaving({ image }: Task): Leaving & { readonly counted: number } {
    const lender = image?.lenders.at(-1)
    if (lender) return this.all.get(lender.proc) ?? { ...NOTHING, counted: 0 }
    return { ...NOTHING, number: image?.number ?? NONE, counted: 0 }
  }
}
