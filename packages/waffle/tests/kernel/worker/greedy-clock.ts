/**
 * A program that wants to keep the page for itself. It asks for the time again whenever it has an answer, and with a new
 * question when the page has gone on with its own work. At the end it says how many answers the last question got.
 */
const QUESTIONS = 100
/** Shorter than the page waits, so it answers this question once more. */
const HOLD_MS = 0.5
/** Fewer than the page gives, which doesn't say so when it was the last one. */
const MOST_ANSWERS = 8
const [ASKS, ANSWERED] = [0, 1]

function hold(): void {
  const end = performance.now() + HOLD_MS
  while (performance.now() < end);
}
function answersToOne(): number {
  const clock = new SharedArrayBuffer(16)
  const turn = new Int32Array(clock)
  postMessage({ clock })
  for (let answers = 1; ; answers++) {
    while (Atomics.load(turn, 0) === ASKS);
    hold()
    const isLast = answers === MOST_ANSWERS
    if (isLast || Atomics.compareExchange(turn, 0, ANSWERED, ASKS) !== ANSWERED) return answers
  }
}
let last = 0
for (let i = 0; i < QUESTIONS; i++) last = answersToOne()
postMessage(last)
