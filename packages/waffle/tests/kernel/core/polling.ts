/** What a program asks `poll_oneoff`, and what it hears, as both lie in its memory. */
import {
  PollBit,
  RDHUP_MARK,
  REVENTS_MARK,
  REVENTS_SHIFT,
  Sub,
} from "../../../kernel/abi/poll-wire.ts"
import type { Clock } from "../../../kernel/abi/wire.ts"

const NS_PER_MS = 1e6
const IS_MOMENT = 1
/** The bits of `poll` that an answer has in its upper byte. */
const MOVED = 0xff

/** A descriptor, or a clock and when it is due: in so many milliseconds, or at that moment. */
export interface Asked {
  readonly tag: Sub
  readonly about: number
  readonly ms?: number
  readonly isMoment?: boolean
}
export const toRead = (about: number): Asked => ({ tag: Sub.FD_READ, about })
export const toWrite = (about: number): Asked => ({ tag: Sub.FD_WRITE, about })
export const forErrors = (about: number): Asked => ({ tag: Sub.FD_STATE, about })
/** Whether nobody sends any more. */
export const forEnd = (about: number): Asked => ({ tag: Sub.FD_RDHUP, about })
export const inTime = (about: Clock, ms: number): Asked => ({ tag: Sub.CLOCK, about, ms })
export const atMoment = (about: Clock, ms: number): Asked => ({
  ...inTime(about, ms),
  isMoment: true,
})

/** The name of a question is its place in the list, counted from 1. */
export function putQuestions(view: DataView, at: number, asked: readonly Asked[]): void {
  asked.forEach(({ tag, about, ms = 0, isMoment = false }, index) => {
    const to = at + index * Sub.BYTES
    view.setBigUint64(to, BigInt(index + 1), true)
    view.setUint8(to + 8, tag)
    view.setUint32(to + 16, about, true)
    view.setBigUint64(to + 24, BigInt(Math.round(ms * NS_PER_MS)), true)
    view.setUint16(to + 40, isMoment ? IS_MOMENT : 0, true)
  })
}
const BITS = [
  [PollBit.IN, "in"],
  [PollBit.OUT, "out"],
  [PollBit.ERR, "err"],
  [PollBit.HUP, "hup"],
  [PollBit.NVAL, "invalid"],
] as const
/**
 * Each answer as a text: the place of its question, and what is ready or `time`. An errno comes behind that. A read hears of the end
 * too, but only the answer to a question for that says so here.
 */
export function answersAt(view: DataView, at: number, count: number): readonly string[] {
  return Array.from({ length: count }, (_, index) => {
    const from = at + index * Sub.EVENT_BYTES
    const marks = view.getUint16(from + 24, true)
    const bits = (marks >> REVENTS_SHIFT) & MOVED
    const ready: string[] = BITS.filter(([bit]) => bits & bit).map(([, name]) => name)
    if (view.getUint8(from + 10) === (Sub.FD_RDHUP as number) && marks & RDHUP_MARK)
      ready.push("end")
    const what = marks & REVENTS_MARK ? ready.join("+") : "time"
    const errno = view.getUint16(from + 8, true)
    return `${view.getBigUint64(from, true)} ${what}${errno === 0 ? "" : ` errno ${errno}`}`
  })
}
