/** Whether a list contradicts itself, for the test that makes each list more than once. */
import { Making, type Order } from "../../../kernel/core/making.ts"
import { type Files, newStat, ROOT_INO } from "../core.ts"

/** What an order gives to a file that is there already, and nothing where it says nothing about that. */
function givenBy(order: Order): Readonly<Record<string, string | number | undefined>> {
  switch (order.kind) {
    case Making.DIRECTORY:
    case Making.ATTRIBUTES:
      // Whoever has it already stays, also with another group.
      return { owner: order.owner?.uid, mode: order.mode }
    case Making.LINK:
      return order.isOurs ? { text: order.target } : {}
    case Making.LATER:
      return order.isOfImage ? { bytes: `${order.size} of ${order.source.join(" ")}` } : {}
    case Making.TEXT:
      return order.replaces ? { bytes: order.bytes.join(" ") } : {}
    case Making.DEVICE:
    case Making.MOUNT:
      return {}
  }
}
/** These say something about the name itself, and all others about what it leads to. */
const OF_NAMES: ReadonlySet<Order["kind"]> = new Set([Making.LINK, Making.LATER])

/**
 * Whether two of these orders give the same file something else. However often such a list is made, each of the two changes what the
 * other has made. The list has just been made, so the paths lead to the files that they are about.
 */
export function areAtOdds(files: Files, orders: readonly Order[]): boolean {
  const found = newStat()
  const givenTo = (order: Order): readonly (readonly [string, string | number])[] => {
    files.actFor(0, 0)
    if (files.stat(ROOT_INO, order.path, !OF_NAMES.has(order.kind), found) !== 0) return []
    return Object.entries(givenBy(order)).flatMap(([what, value]) =>
      value === undefined ? [] : [[`${what} of ${found.volume}:${found.ino}`, value]],
    )
  }
  const known = new Map<string, string | number>()
  for (const [what, value] of orders.flatMap(givenTo)) {
    if ((known.get(what) ?? value) !== value) return true
    known.set(what, value)
  }
  return false
}
