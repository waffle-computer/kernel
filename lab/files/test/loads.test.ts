import { expect, test } from "bun:test"
import { askLoad } from "../src/shared/disk-loop.ts"
import { Head, LoadField, LoadState, MAX_WORKERS } from "../src/shared/layout.ts"

/** Answers what is asked, at the moment the asking Worker looks: there is no second Worker in this test. */
function served(w: Int32Array, owner: number, ino: number): number {
  const state = Head.LOADS + owner * LoadField.WORDS + LoadField.STATE
  const wait = Atomics.wait
  Atomics.wait = ((...args: Parameters<typeof wait>) => {
    w[state + LoadField.ERRNO] = -w[state + LoadField.INODE]!
    Atomics.store(w, state, LoadState.DONE)
    return args.length > 0 ? "ok" : "not-equal"
  }) as typeof wait
  try {
    return askLoad(w, owner, ino, 0, 1)
  } finally {
    Atomics.wait = wait
  }
}

test("a Worker that dies while it waits for pages leaves its number usable", () => {
  const w = new Int32Array(new SharedArrayBuffer((Head.LOADS + MAX_WORKERS * LoadField.WORDS) * 4))
  for (let death = 1; death <= 40; death++) {
    // Died right after asking.
    const at = Head.LOADS + 7 * LoadField.WORDS
    w[at + LoadField.INODE] = 1000 + death
    Atomics.store(w, at + LoadField.STATE, LoadState.ASKED)
    expect(served(w, 7, death)).toBe(-death)
  }
})
