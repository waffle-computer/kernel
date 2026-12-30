/** Brought is the turn that an exchange was told before it, or the one before that when others have the memory too. What it was
 * before doesn't count, nor where the turn is by now. Seen is stored either way. LAB_CORE=rust or rust-checked. */
import { strictEqual as equal } from "node:assert"
import { MemoryMap } from "../../../kernel/core/regions.ts"
import { M } from "../../../kernel/tables/layout.ts"
import { check, group, scene } from "./mapping-group-fixture.ts"
import { BIG, Busy, copy, COPY, startSibling } from "./mapping-table.ts"
import { PART } from "./refusal-cases.ts"

const HALF = 2 ** 31
/** The turn, Brought before, and the turn that is brought. */
const steps = [
  [10, 8, 9],
  // An exchange that has waited, while another one has passed it.
  [10, 9, 8],
  [10, 8, 8],
  [1, 0, -1],
  [0, -1, 0],
  [5, 5 - HALF, 5],
  [5, 4 - HALF, 5],
  // Behind by a whole cycle less one.
  [5, 6, 5],
  // A thread that has slept for half a cycle, which can't be where a sample was taken.
  [5, 4, 4 - HALF],
  [1, -1, -2 - HALF + 2 ** 32],
] as const

function takesSample(
  { words, base, calls, caller }: ReturnType<typeof scene>,
  behind: number,
): void {
  const longs = new BigUint64Array(words.buffer)
  const seen = (copy + MemoryMap.Seen) / 2
  const brought = copy + MemoryMap.Brought
  equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
  for (const [now, before, sample] of steps) {
    const step = `${sample} over ${before} at ${now}`
    const publish = (advance: number, after: number): void => {
      longs[seen] = 0n
      equal(calls.mapping_exchange(caller, COPY, BIG, sample, advance), 0, step)
      equal(words[brought], after | 0, step)
      equal(longs[seen], BIG, step)
    }
    words[base + M.Turn] = now
    words[brought] = before
    publish(0, before)
    publish(1, sample - behind)
  }
  equal(calls.mapping_busy(caller, PART, Busy.Release), 0)
}

check({
  alone: () => takesSample(scene(true), 0),
  withThreads() {
    const known = scene(true)
    startSibling(known.workers, known.memory)
    takesSample(known, 1)
  },
  inGroup: () => takesSample(group(true), 1),
})
