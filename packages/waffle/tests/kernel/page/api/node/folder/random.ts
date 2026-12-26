/** Repeats itself, so that a failure can be looked at again as far as other processes allow. */
export function randomFrom(seed: number): () => number {
  let state = seed
  return () => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9
    return ((state ^ (state >>> 13)) >>> 0) / 0x1_0000_0000
  }
}
