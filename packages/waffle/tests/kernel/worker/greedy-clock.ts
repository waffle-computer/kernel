/**
 * A program that wants to keep the page for itself: it asks for the time again whenever it has an answer. When none comes
 * any more, it says how many there were. The page can hear that only after it has gone on with its own work.
 */
const ASKS = 0
const PATIENCE_MS = 500
const clock = new SharedArrayBuffer(16)
const turn = new Int32Array(clock)
postMessage({ clock })

function isAnswered(): boolean {
  const end = performance.now() + PATIENCE_MS
  while (performance.now() < end) if (Atomics.load(turn, 0) !== ASKS) return true
  return false
}
let answers = 0
for (; isAnswered(); answers++) Atomics.store(turn, 0, ASKS)
postMessage(answers)
