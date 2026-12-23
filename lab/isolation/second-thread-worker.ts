/** Writes into a program's memory all the time, a while at each place, see `second-thread.ts`. */
import { Random, wordsOf } from "./fuzz-program.ts"
import type { Orders } from "./second-thread.ts"

const AT_ONE_PLACE = 2000
const PLACE_WORDS = 24
/** What the handmade programs read is at the start, so it often writes there. */
const FIRST_WORDS = 64

self.onmessage = ({ data: { memory, over, seed } }: MessageEvent<Orders>) => {
  const words = wordsOf(seed)
  const random = new Random(seed)
  const own = new Int32Array(memory.buffer)
  const paths = new Int32Array(words.bytes.buffer)
  while (Atomics.load(over, 0) === 0) {
    const place = random.chance(50) ? random.below(FIRST_WORDS) : random.below(paths.length - PLACE_WORDS)
    for (let i = 0; i < AT_ONE_PLACE; i++) {
      const at = place + random.below(PLACE_WORDS)
      own[at] = random.chance(50) ? paths[at]! : words.next()
    }
  }
}
