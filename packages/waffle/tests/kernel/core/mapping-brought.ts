/** An exchange that waited brings an older turn than one that has passed it. Brought keeps the newer one of the two, however far
 * back the other one is and also across zero, and Seen is stored either way. LAB_CORE=rust or rust-checked. */
import { strictEqual as equal } from "node:assert"
import { MemoryMap } from "../../../kernel/core/regions.ts"
import { M } from "../core.ts"
import { check, group, scene } from "./mapping-group-fixture.ts"
import { BIG, Busy, copy, COPY, PART, startSibling } from "./mapping-table.ts"

const HALF = 2 ** 31
/** The settled turn, Brought before, the turn that is brought, and Brought after it: alone, and with others in the memory. */
const steps = [
  [10, 8, 9, 9, 8],
  [10, 9, 8, 9, 9],
  [10, 8, 8, 8, 8],
  [1, 0, -1, 0, 0],
  [0, -1, 0, 0, -1],
  [5, 5 - HALF, 5, 5, 4],
  [5, 4 - HALF, 5, 5, 4],
  // Behind by a whole cycle less one.
  [5, 6, 5, 5, 4],
  // An exchange that waited for more than half a cycle, also when Brought is about as old.
  [5, 4, 4 - HALF, 4, 4],
  [1, -1, -2 - HALF + 2 ** 32, -1, -1],
  [5, 3 - HALF, 4 - HALF, 4 - HALF, 3 - HALF],
  // A turn from ahead is the oldest there is, with others in the memory too.
  [5, 4, 6, 4, 4],
] as const

function keepsNewer(
  { words, base, calls, caller }: ReturnType<typeof scene>,
  isAlone: boolean,
): void {
  const longs = new BigUint64Array(words.buffer)
  const seen = (copy + MemoryMap.Seen) / 2
  const brought = copy + MemoryMap.Brought
  equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
  for (const [now, before, sample, alone, withOthers] of steps) {
    const step = `${sample} over ${before} at ${now}`
    const publish = (advance: number, after: number): void => {
      longs[seen] = 0n
      equal(calls.mapping_exchange(caller, COPY, BIG, sample, advance), 0, step)
      equal(words[brought], after, step)
      equal(longs[seen], BIG, step)
    }
    words[base + M.Turn] = now
    words[brought] = before
    publish(0, before)
    publish(1, isAlone ? alone : withOthers)
    // Nobody was counted in a turn, so none has passed.
    equal(words[base + M.Turn], now, step)
  }
  equal(calls.mapping_busy(caller, PART, Busy.Release), 0)
}

check({
  alone: () => keepsNewer(scene(true), true),
  withThreads() {
    const known = scene(true)
    startSibling(known.workers, known.memory)
    keepsNewer(known, false)
  },
  inGroup: () => keepsNewer(group(true), false),
})
