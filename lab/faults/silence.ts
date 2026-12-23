/**
 * Import this first in a Worker: the page can make it silent. It lives on, but from its next sleep it does not wake any
 * more, as one that is caught in an endless loop or in a call of the browser that never comes back.
 */
import { Word } from "./silence-words.ts"

export interface Muzzle {
  readonly muzzle: SharedArrayBuffer
}
const wait = Atomics.wait
let word: Int32Array | undefined

/** It says first that it is awake and then looks, so a page that sees it asleep after its wish knows that it stays so. */
function wakeIfAllowed(own: Int32Array): void {
  Atomics.store(own, Word.ASLEEP, 0)
  if (Atomics.load(own, Word.SILENT) === 0) return
  Atomics.store(own, Word.ASLEEP, 1)
  for (;;) wait(own, Word.SILENT, 1)
}

Atomics.wait = ((words: Int32Array, at: number, value: number, limitMs?: number) => {
  if (word) Atomics.store(word, Word.ASLEEP, 1)
  const result = wait(words, at, value, limitMs)
  if (word) wakeIfAllowed(word)
  return result
}) as typeof Atomics.wait

addEventListener("message", (event) => {
  const { data } = event as MessageEvent<Muzzle | object>
  if (!("muzzle" in data)) return
  word = new Int32Array(data.muzzle)
  event.stopImmediatePropagation()
})
