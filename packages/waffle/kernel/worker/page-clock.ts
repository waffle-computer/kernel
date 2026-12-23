/**
 * How a Worker gets the page's clock, see `store/clock.ts`. It asks what time it is there. The answer lies between its
 * own readings before and after, so each question says how far apart the two clocks can be, and all of them together
 * say it better. The first one waits until the page has time. The page then stays with the Worker for a moment, and the
 * next ones take microseconds.
 */
import { now, setShared, sharedNow } from "../../store/clock.ts"
import { sleep } from "../core.ts"

const TURN = 0
/** Where the page puts its time, as a double. */
const TIME = 1
enum Turn {
  /** The Worker wants to know the time. */
  Asks,
  Answered,
  /** The page has gone on with its own work. */
  Left,
  /** The Worker knows enough. */
  Done,
}
export interface ClockQuestion {
  readonly clock: SharedArrayBuffer
}
/** How long the page waits for the next question. */
const STAY_MS = 1
/** Questions while the page waits. */
const ROUNDS = 16
/** How often a Worker comes back to a page, or a computer, that had no time for it. */
const VISITS = 4
/** Near enough: one step of the coarsest clock that a browser has. */
const CLOSE_MS = 0.025

/** To be called before anything reads the shared clock. It blocks until the page has answered. */
export function takePageClock(post: (question: ClockQuestion) => void): void {
  const clock = new SharedArrayBuffer((TIME + 1) * Float64Array.BYTES_PER_ELEMENT)
  const turn = new Int32Array(clock)
  const time = new Float64Array(clock)
  let least = -Infinity
  let most = Infinity
  const isClose = (): boolean => most - least <= CLOSE_MS
  const learn = (before: number): void => {
    least = Math.max(least, time[TIME]! - now())
    most = Math.min(most, time[TIME]! - before)
  }

  for (let visit = 0; visit < VISITS && !isClose(); visit++) {
    const before = now()
    Atomics.store(turn, TURN, Turn.Asks)
    post({ clock })
    while (Atomics.load(turn, TURN) === (Turn.Asks as number)) sleep(turn, TURN, Turn.Asks)
    learn(before)
    for (let round = 0; round < ROUNDS && !isClose(); round++) {
      const again = now()
      if (
        Atomics.compareExchange(turn, TURN, Turn.Answered, Turn.Asks) !== (Turn.Answered as number)
      )
        break
      // The page is looking at this word, so it is not worth a sleep.
      while (Atomics.load(turn, TURN) === (Turn.Asks as number));
      learn(again)
    }
  }
  Atomics.store(turn, TURN, Turn.Done)
  setShared(least, most)
}

/** Answers until the Worker knows enough, or doesn't come for a moment. A program may ask too, and gets no more than that. */
function tellTime({ clock }: ClockQuestion): boolean {
  const turn = new Int32Array(clock)
  const time = new Float64Array(clock)
  for (let answers = 0; answers <= ROUNDS; answers++) {
    time[TIME] = sharedNow()
    Atomics.store(turn, TURN, Turn.Answered)
    Atomics.notify(turn, TURN)
    const end = now() + STAY_MS
    while (Atomics.load(turn, TURN) === (Turn.Answered as number) && now() < end);
    const seen = Atomics.compareExchange(turn, TURN, Turn.Answered, Turn.Left)
    if (seen !== (Turn.Asks as number)) return seen === (Turn.Done as number)
  }
  return false
}
const isQuestion = (data: unknown): data is ClockQuestion =>
  (data as Partial<ClockQuestion> | undefined)?.clock instanceof SharedArrayBuffer

/**
 * For a page that starts a Worker, before it listens to it itself. It hears no more of the Worker once that knows the
 * time, because there may be a program in it that nobody trusts.
 */
export function tellClock(worker: Worker): void {
  let visits = VISITS
  const answer = (event: MessageEvent<unknown>): void => {
    if (!isQuestion(event.data)) return
    event.stopImmediatePropagation()
    if (tellTime(event.data) || --visits === 0) worker.removeEventListener("message", answer)
  }
  worker.addEventListener("message", answer)
}
