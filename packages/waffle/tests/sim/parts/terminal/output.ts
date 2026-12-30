/** What programs print and typed keys show, on its way to the page, and whose turn it is to write. */
import { RINGS } from "../../../../kernel/tables/terminal.ts"
import { NOBODY } from "../../lock/owners.ts"
import type { Rules } from "../../threads.ts"
import { Queue, type Run } from "../runs.ts"
import type { Changed } from "./changed.ts"
import { bytesIn, callsOf, NEW_LINE, NOBODYS, runsIn, shownAs } from "./letters.ts"
import { Key, Saw, type TerminalPlan } from "./plan.ts"
import {
  HIDDEN_WHEN_SHUT,
  MORE_ROOM,
  MUTED,
  STOP_LEFT_OUT,
  TerminalMoment,
  TerminalProperty,
} from "./properties.ts"

const { ANSWERS, ECHO, SCREEN, STOPS, TURNS } = TerminalProperty

interface Piece extends Run {
  /** It shows a typed key. */
  readonly isEcho: boolean
  /** When it was put there. */
  readonly step: number
}
interface Flow {
  /** A key has stopped the output, and it ends at this position until another key starts it again. */
  readonly stopsAt: number | undefined
  /** It may also end here already, see `MOST_HIDDEN`. */
  readonly stopsFrom: number
  /** There was no room for what a key shows while it was stopped. After that keys show nothing until it goes on. */
  readonly isMuted: boolean
}
const RUNNING: Flow = { stopsAt: undefined, stopsFrom: Infinity, isMuted: false }
/**
 * While the terminal looks at keys, the page gets what they show 256 bytes at a time, as on Linux. So the key that stops the output also
 * keeps the page from seeing what the last keys before it have shown, and the `^C` of one that interrupts too.
 */
const MOST_HIDDEN = 255
export interface View {
  /** The settings say that keys are shown. */
  readonly isShown: boolean
  /** The next key will interrupt programs. */
  readonly isInterrupted: boolean
}
export interface Wrong {
  readonly property: string
  readonly cause: string
}
interface Echo {
  readonly runs: readonly Run[]
  readonly length: number
  readonly flow: Flow
}
const lengthOf = (runs: readonly Run[]): number => runs.reduce((all, { length }) => all + length, 0)
const SHOWN_LINE = runsIn(Uint8Array.from(shownAs(NEW_LINE)))
/** What a call of a writer looks like on the terminal. It has no other signs than new lines. */
const shownBy = (bytes: Uint8Array): readonly Run[] =>
  runsIn(bytes).flatMap((run) => (run.writer === NOBODYS ? SHOWN_LINE : [run]))

/** What one writer still has to print. */
class Text {
  private readonly runs = new Queue<Run>()
  /** Where its calls end. */
  private readonly ends = new Set<number>([0])
  private printed = 0
  constructor(calls: readonly Uint8Array[]) {
    for (const call of calls) {
      this.runs.put(shownBy(call))
      this.ends.add(this.runs.held)
    }
  }
  get left(): number {
    return this.runs.held
  }
  get isInCall(): boolean {
    return !this.ends.has(this.printed)
  }
  take(length: number): readonly Run[] {
    this.printed += length
    return this.runs.take(length)
  }
}

export class Output {
  private readonly texts: readonly Text[]
  /** What the page has not taken yet. */
  private readonly held = new Queue<Piece>()
  private end = 0
  private flow = RUNNING
  /** At this step a key has started the output again. */
  private startedAt = 0
  /** The writer that has printed a part of its call. */
  private turn = NOBODY
  /** How many bytes the call of each writer has moved since its last answer. */
  private readonly moved = new Map<number, number>()
  /** From where on output was there when the one who has the lock took it. */
  private tailBefore = 0
  /**
   * Up to here the page may see it when a key stops it now, see `MOST_HIDDEN`. That is up to where it went when the lock was taken, or
   * up to where the page may have looked since. Whoever throws the input away looks at the keys twice with one lock.
   */
  private seenTo = 0

  constructor(
    private readonly rules: Rules,
    plan: TerminalPlan,
  ) {
    this.texts = plan.writers.map((writer, i) => new Text(callsOf(writer, i)))
  }
  get isStopped(): boolean {
    return this.flow.stopsAt !== undefined
  }
  /** The page has not got everything, and nothing keeps it from that. */
  get isWaiting(): boolean {
    return !this.isStopped && this.held.held > 0
  }
  /** The same, but a key may show or not that was typed after this step, or while the output was stopped until after it. */
  isLeftSince(step: number): boolean {
    const mustShow = ({ isEcho, step: at }: Piece): boolean =>
      !isEcho || Math.max(at, this.startedAt) < step
    return !this.isStopped && this.held.some(mustShow)
  }
  private get tail(): number {
    return this.end - this.held.held
  }
  /** Whether there was room to show these keys when the one who has the lock took it. The page may have made more since. */
  hasRoomFor(keys: readonly number[], isShown: boolean): boolean {
    const { end, tailBefore } = this
    return end - tailBefore + this.echoOf(keys, isShown, tailBefore).length <= RINGS.out
  }
  /** What this writer has not printed. */
  unprinted(writer: number): number {
    return this.texts[writer]!.left
  }
  /** Somebody else has the lock now. */
  begins(): void {
    this.tailBefore = this.tail
    this.seenTo = this.end
  }

  /** From now on the page may take what is there up to this position. */
  letsSee(to: number): void {
    this.seenTo = Math.max(this.seenTo, to)
  }

  // Writers

  prints(writer: number, change: Changed): void {
    const { rules, turn } = this
    const [text, length] = [this.texts[writer]!, change.by(Saw.OUT)]
    rules.always(
      STOPS,
      !this.isStopped,
      "somebody prints although a key has stopped the output",
      change.where,
    )
    rules.always(
      TURNS,
      turn === NOBODY || turn === writer,
      "a writer prints in the middle of another one's call",
      `writer ${writer} in a call of ${turn}, ${change.where}`,
    )
    rules.always(
      SCREEN,
      length > 0 && length <= text.left,
      "a writer prints more than it has",
      change.where,
    )
    const runs = text.take(length)
    this.put(runs, false, change.step)
    this.moved.set(writer, (this.moved.get(writer) ?? 0) + bytesIn(runs))
    this.turn = text.isInCall ? writer : NOBODY
  }
  answers(writer: number, answer: number, step: number): void {
    const moved = this.moved.get(writer) ?? 0
    this.moved.delete(writer)
    this.rules.always(
      ANSWERS,
      answer === moved || (answer < 0 && moved === 0),
      "write did not say how many bytes it has moved",
      `writer ${writer} was told ${answer} at step ${step}, and it was ${moved}`,
    )
  }
  /** Its call ends here, by itself or because it is stopped or ended. */
  passesOn(writer: number): void {
    if (this.turn === writer) this.turn = NOBODY
  }
  get writes(): number {
    return this.turn
  }
  private put(runs: readonly Run[], isEcho: boolean, step: number): void {
    this.held.put(runs.map((run) => ({ ...run, isEcho, step })))
    this.end += lengthOf(runs)
  }

  // Typed keys

  /**
   * What the terminal shows of the keys that it has looked at. When this change can't come from them, the answer says what is wrong,
   * and nothing has happened here. The key that interrupts takes back what those before it have shown and nobody has seen yet.
   */
  shows(change: Changed, keys: readonly number[], view: View): Wrong | undefined {
    const { isShown, isInterrupted } = view
    const length = change.by(Saw.OUT)
    // The page may have taken something while the terminal looked at them.
    const first = this.echoOf(keys, isShown, this.tailBefore)
    const last = this.echoOf(keys, isShown, this.tail)
    const whole = [first, last].find((echo) => echo.length === length)
    // When some of it is taken back, it can't have been more than there is room for now.
    const echo = whole ?? last
    if (!whole && !(isInterrupted && length < echo.length))
      return { property: ECHO, cause: "the terminal does not show what was typed" }
    // For want of room it goes on before that key counts.
    const goesOn =
      isInterrupted &&
      change.now(Saw.FLOW) === 0 &&
      !this.hasRoomFor(keys.concat(Key.INTERRUPT), isShown)
    const isLeftOut =
      isInterrupted && !this.isStoppedAfter(change) && this.mayLeaveStopOut(keys, isShown)
    if (isLeftOut) this.rules.sometimes(STOP_LEFT_OUT)
    if (echo.length > first.length) this.rules.sometimes(MORE_ROOM)
    const flow = goesOn || isLeftOut ? RUNNING : echo.flow
    if (this.isStoppedAfter(change) !== (flow.stopsAt !== undefined))
      return { property: STOPS, cause: "another key than planned stops the output or starts it" }
    this.put(echo.runs, true, change.step)
    if (this.isStopped && flow.stopsAt === undefined) this.startedAt = change.step
    this.flow = flow
    this.takeBack(echo.length - length, change)
    if (keys.includes(Key.INTERRUPT)) this.interrupted(isShown)
    if (this.flow.isMuted) this.rules.sometimes(MUTED)
    return undefined
  }
  /** The first key without room waits for some. If one that interrupts comes later, all before it are left out, also the one that stops. */
  private mayLeaveStopOut(keys: readonly number[], isShown: boolean): boolean {
    const stops = keys.lastIndexOf(Key.STOP)
    return stops > 0 && !this.hasRoomFor(keys.slice(0, stops), isShown)
  }
  /** What the terminal says of its flow. */
  private isStoppedAfter(change: Changed): boolean {
    const now = change.now(Saw.FLOW)
    return now === undefined ? this.isStopped : now !== 0
  }
  private echoOf(keys: readonly number[], isShown: boolean, tail: number): Echo {
    let { flow, end } = this
    const bytes: number[] = []
    for (const key of keys) {
      if (key === (Key.STOP as number) && flow === RUNNING)
        flow = {
          stopsAt: end,
          stopsFrom: Math.max(this.seenTo, end - MOST_HIDDEN),
          isMuted: false,
        }
      if (key === (Key.START as number) || key === (Key.INTERRUPT as number)) flow = RUNNING
      if (key === (Key.STOP as number) || key === (Key.START as number)) continue
      const shown = shownAs(key)
      const isFull = flow.stopsAt !== undefined && end - tail + shown.length > RINGS.out
      if (isShown && isFull) flow = { ...flow, isMuted: true }
      if (!isShown || flow.isMuted) continue
      bytes.push(...shown)
      end += shown.length
    }
    return { runs: runsIn(Uint8Array.from(bytes)), length: bytes.length, flow }
  }
  /** The key has taken back what others had shown, also in earlier looks while the output was stopped. Only its own sign comes after that. */
  private interrupted(isShown: boolean): void {
    const sign = isShown ? shownAs(Key.INTERRUPT).length : 0
    this.seenTo = Math.min(this.seenTo, this.end - sign)
  }
  /** What nobody will see of the end of the output. */
  private takeBack(length: number, change: Changed): void {
    if (length === 0) return
    const taken = this.held.takeLast(length)
    this.end -= length
    this.rules.always(
      ECHO,
      lengthOf(taken) === length && taken.every(({ isEcho }) => isEcho),
      "something was taken back that a program has printed, or that the page has seen",
      `${length} bytes, ${change.where}`,
    )
    this.rules.sometimes(TerminalMoment.TAKEN_BACK)
  }
  /** The page looks at nothing any more. What a key had stopped may go, and nothing more is shown. */
  hangsUp(change: Changed): void {
    const { end, tail, flow } = this
    const now = end + change.by(Saw.OUT)
    this.rules.always(
      SCREEN,
      now <= end && now >= Math.max(tail, Math.min(end, flow.stopsFrom)),
      "the end of the terminal has thrown away output that the page could have seen, or it shows more",
      change.where,
    )
    if (flow.stopsAt !== undefined && now < flow.stopsAt) this.rules.sometimes(HIDDEN_WHEN_SHUT)
    this.held.takeLast(end - now)
    this.end = now
    this.flow = RUNNING
  }

  // Whoever looks

  /** Somebody takes the oldest bytes away: the page to show them, or the shell to throw them away. */
  leaves(length: number, step: number): readonly Run[] {
    const { flow, tail } = this
    const [most, to] = [flow.stopsAt ?? this.end, tail + length]
    this.rules.always(
      to <= this.end ? STOPS : SCREEN,
      to <= most,
      to <= this.end
        ? "output is shown although a key has stopped it"
        : "the page shows something that is not there yet",
      `up to ${to} of ${this.end} at step ${step}, and it stops at ${most}`,
    )
    return this.held.take(length)
  }
}
