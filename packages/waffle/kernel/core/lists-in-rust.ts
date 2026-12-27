/** Makes lists of files for the page, see `making.ts`. What a list can't make is an error. Nothing else would make it. */
import { type Order, type Part, partsOf } from "./making.ts"
import { type Made, makePart } from "./making-in-rust.ts"
import { AS_ITSELF, type Beside, type PageCore } from "./page.ts"

/** Does a step of the page again until it need not wait, as `Files`. */
export interface Patient {
  patient(work: () => number): Promise<number>
}
/** Why the page can't have something at this path. */
export interface Refused {
  readonly path: string
  /** Below 0. */
  readonly errno: number
}

export class ListsInRust {
  constructor(private readonly core: PageCore) {}

  /**
   * Makes all of them, one after the other. Nobody has the lock for longer than a part of the list takes, and programs can come in between.
   * Answers which one can't be made. All before that one are there then, and none after it. `over` ends it, also while it waits.
   */
  async make(
    files: Patient,
    orders: readonly Order[],
    over?: AbortSignal,
  ): Promise<Refused | undefined> {
    for (const part of partsOf(orders)) {
      const refused = await this.makePart(files, part, over)
      if (refused) return refused
    }
    return undefined
  }
  private async makePart(
    files: Patient,
    part: Part,
    over: AbortSignal | undefined,
  ): Promise<Refused | undefined> {
    let from = 0
    const errno = await files.patient(() => {
      over?.throwIfAborted()
      const { answer, at } = this.step(part, from)
      from = at
      return answer
    })
    return errno < 0 ? { path: part.orders.get(from)!.path, errno } : undefined
  }
  /** One of them within a step of the page, which is `BLOCK` when that has to be done again. `beside` is for one with `asSeen`. */
  now(order: Order, beside: Beside = AS_ITSELF): number {
    return this.step(partsOf([order])[0]!, 0, beside).answer
  }
  private step(part: Part, from: number, beside = AS_ITSELF): Made {
    let at = from
    const answer = this.core.needing(beside, (core) => {
      const made = makePart(core, part, from)
      at = made.at
      return made.answer
    })
    return { answer, at }
  }
}
