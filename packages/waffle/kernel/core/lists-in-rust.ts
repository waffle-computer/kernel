/** Makes lists of files for the page, see `making.ts`. What a list can't make is an error. Nothing else would make it. */
import { Errno } from "../core-ts/files/src/store.ts"
import { Making, type Order, type Part, partsOf } from "./making.ts"
import { makePart } from "./making-in-rust.ts"
import type { PageCore } from "./page.ts"
import { Answer } from "./shared-numbers.ts"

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

/** Where the order after the one at `from` begins. */
const nextAfter = ({ bytes, orders }: Part, from: number): number =>
  Array.from(orders.keys()).find((at) => at > from) ?? bytes.length
/** What is mounted there already is as good. */
const isThere = (order: Order, errno: number): boolean =>
  order.kind === Making.MOUNT && errno === -Errno.BUSY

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
    const { core } = this
    let from = 0
    const step = (): number => {
      over?.throwIfAborted()
      const { answer, at } = makePart(core.needed, part, from)
      from = at
      return answer === Answer.NEEDS ? core.askDisk() : answer
    }
    for (;;) {
      const errno = await files.patient(step)
      if (errno === 0) return undefined
      const order = part.orders.get(from)!
      if (!isThere(order, errno)) return { path: order.path, errno }
      from = nextAfter(part, from)
    }
  }
}
