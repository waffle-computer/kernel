/** A program that wants to keep the page for itself: it asks for the time again whenever it has an answer. */
const ASKS = 0
const clock = new SharedArrayBuffer(16)
const turn = new Int32Array(clock)
postMessage({ clock })
for (;;) Atomics.store(turn, 0, ASKS)
