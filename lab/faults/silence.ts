/**
 * Import this first in a Worker: the page can make it silent. It lives on, but from its next sleep it does not wake any
 * more, as one that is caught in an endless loop or in a call of the browser that never comes back.
 */
export interface Muzzle {
  /** One word, and 1 says that the Worker is to be silent. */
  readonly muzzle: SharedArrayBuffer
}
const wait = Atomics.wait
let word: Int32Array | undefined

Atomics.wait = ((words: Int32Array, at: number, value: number, limitMs?: number) => {
  const result = wait(words, at, value, limitMs)
  while (word && Atomics.load(word, 0) === 1) wait(word, 0, 1)
  return result
}) as typeof Atomics.wait

addEventListener("message", (event) => {
  const { data } = event as MessageEvent<Muzzle | object>
  if (!("muzzle" in data)) return
  word = new Int32Array(data.muzzle)
  event.stopImmediatePropagation()
})
