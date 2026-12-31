/** What a system begins with, made by the core from a list, see `making.ts`. */
import { HOME } from "../tables/layout.ts"
import { AREA } from "./area.ts"
import type { RustCore } from "./core.ts"
import { notDone } from "./host-calls.ts"
import type { Part } from "./making.ts"
import { answerOf, valueOf } from "./reply.ts"
import { Answer } from "./shared-numbers.ts"
import { areaOf } from "./tables.ts"

/** What the module offers for this. */
interface Maker {
  make_all(caller: number, from: number, bytes: number): bigint
}
/** How far the core has come with a part. */
export interface Made {
  /**
   * 0 when all orders are done. A negative errno says why the one at `at` can't be done, and the page may go on with the next one.
   * After another number of `Answer` the same call goes on there.
   */
  readonly answer: number
  readonly at: number
}

/**
 * Makes what `part` says, from the order at `from` on. It throws `LockTaken` on the page when somebody else has the lock, and then
 * nothing has changed.
 */
export function makePart(core: RustCore, { bytes }: Part, from = 0): Made {
  const { modules, around, worker, kernel } = core
  const area = areaOf(modules, around.at, worker)
  const maker = kernel as unknown as Maker
  let at = from
  return core.whole(() => {
    for (;;) {
      // Another call may have been made while this one waited, and the list lies where that has its paths.
      area.set(bytes, AREA.ASIDE)
      const reply = maker.make_all(core.caller(HOME), at, bytes.length)
      const answer = answerOf(reply)
      at = valueOf(reply)
      if (answer === Answer.NOT_HERE) throw notDone("make_all")
      if (answer === Answer.BUSY) around.awaitLock()
      else if (answer !== Answer.DONE || at >= bytes.length) return { answer, at }
    }
  })
}
