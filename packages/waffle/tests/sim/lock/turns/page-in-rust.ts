import { G, PAGE_OWNER, WORD_BYTES } from "../../../../kernel/tables/layout.ts"
import { unlessTaken } from "../../../../kernel/tables/lock.ts"
import type { RustPageOwner } from "../../../../kernel/core/page-in-rust.ts"
import { leave, pageInRust, PairInRust } from "../../rust/core.ts"
import type { Context, WasmContext } from "../../threads.ts"
import { FIRST, seenBy } from "../pair.ts"
import { AT } from "../tables.ts"
import { Call, type PageCall, type TurnsPlan } from "./plan.ts"

/** A page call that throws after its change has committed. */
class Refused extends Error {}

export class PageInRust {
  readonly kernel: RustPageOwner
  private readonly pair: PairInRust
  constructor({ memories }: Context<TurnsPlan>, wasm: WasmContext) {
    this.kernel = pageInRust(memories[0]!, AT, wasm)
    this.pair = new PairInRust(
      this.kernel,
      wasm,
      FIRST * WORD_BYTES,
      seenBy(PAGE_OWNER) * WORD_BYTES,
    )
  }

  private readonly change = (): true => {
    this.pair.change()
    return true
  }

  async make({ what, limitMs }: PageCall): Promise<boolean> {
    const { kernel, change } = this
    if (what === Call.CHANGE) return (await kernel.whenFree(change, limitMs)) ?? false
    if (what === Call.POINTLESS)
      return (await kernel.whenFree(change, Infinity, () => true)) ?? false
    if (what === Call.LOOKS) {
      const look = () => unlessTaken(change)?.answer
      return look() ?? kernel.mutex.again(look)
    }
    if (what === Call.FILE) return kernel.whenFree(change)
    try {
      await kernel.whenFree(() => {
        change()
        throw new Refused()
      })
      return false
    } catch (error) {
      if (error instanceof Refused) return true
      throw error
    }
  }

  mark(who: number, limit: number, gone: () => boolean): Promise<true | undefined> {
    return this.kernel.whenFree(
      () => this.kernel.page.needed.condemn(who) ?? leave("condemn"),
      limit,
      gone,
    )
  }
  release(who: number): void {
    this.kernel.page.needed.releaseFor(who)
  }
  /** The observer sees the takeover while the page still owns the lock. Burial wakes the remaining sleepers. */
  recover(who: number): Promise<true> {
    const { kernel } = this
    const recovered = kernel.words[G.LocksRecovered]!
    const undone = kernel.page.needed.takeOver(who)
    if (kernel.words[G.LocksRecovered] !== recovered + Number(undone !== undefined))
      throw new Error("the page reported a different takeover than the tables")
    return kernel.whenFree(() => {
      const deaths = kernel.words[G.Deaths]!
      const buried = kernel.page.needed.bury(who)
      if (!buried || kernel.words[G.Deaths] !== deaths + 1)
        throw new Error("the page did not bury the Worker")
      return buried
    })
  }
}
