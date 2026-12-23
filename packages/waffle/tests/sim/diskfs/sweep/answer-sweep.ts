import { Errno, isVfsErrnoError, VfsErrnoError, type ErrnoCode } from "../../../../vfs/errno.js"
import { agrees } from "../oracle/plain-data.js"
import {
  ChangeKind,
  changeInPlace,
  changesIn,
  withChange,
  type PlainChange,
} from "./plain-changes.js"

/** Every way to answer one call wrongly. */
export const WrongKind = {
  /** An error, and nothing was done. */
  REFUSED: "refused",
  /** An error, although everything was done. */
  DONE_BUT_REFUSED: "done, but refused",
  /** An error that no caller can expect. */
  BROKEN: "broken",
  UNANSWERED: "unanswered",
  DONE_BUT_UNANSWERED: "done, but unanswered",
  DONE_TWICE: "done twice",
  /** The answer to the last such call, and nothing was done. */
  STALE: "not done, with the last answer",
  /** The same as the change after the last one. */
  STALE_AS_NEXT: "not done, with the last answer as a new change",
  /** The answer to the last such call, while this one is still being done. */
  EARLY: "the last answer before it was done",
  /** Nothing was done, because there was nothing to do. */
  NOTHING_TO_DO: "not done, as if there was nothing to do",
  /** The right answer but for one value. */
  CHANGED: "changed",
  /** The right answer with one value of the last answer. */
  REPEATED: "repeated",
  /** One value that the caller passed is written to before it is used, or just after. */
  INPUT_BEFORE: "wrote to its input first",
  INPUT_AFTER: "wrote to its input afterwards",
  /** Another first byte arrived where the caller asked for the bytes. */
  OUTPUT: "gave another byte",
} as const
export type WrongKind = (typeof WrongKind)[keyof typeof WrongKind]

/** One wrong answer, as JSON data. */
export interface WrongAnswer {
  readonly kind: WrongKind
  readonly errno?: ErrnoCode
  readonly change?: PlainChange
}

export interface WrongCall {
  /** Counted from the start of the mount. */
  readonly call: number
  readonly wrong: WrongAnswer
}

export interface HeardCall {
  readonly call: number
  readonly name: string
  readonly wrongs: readonly WrongAnswer[]
}

/** What the world wants to know of one side of one mount. */
export interface SweepSetup {
  /** Without a plan every answer is right, and `heard` learns what could be wrong. */
  readonly plan: WrongCall | undefined
  readonly heard: (call: HeardCall) => void
  /** From here on the run is another one, although nobody knows yet whether the answer is wrong. */
  readonly given: () => void
  /** The planned answer is given now. `isWrong` is false when it turned out to be right. */
  readonly answered: (isWrong: boolean) => void
  /** The run asked too often. Whatever fails from here on, the limit is what made it fail. */
  readonly ranOut: () => void
}

/** One call through the interface under test. */
export interface SweptCall<T> {
  readonly name: string
  readonly call: () => Promise<T>
  /** Data that the caller holds too, and that only the caller may write to. */
  readonly inputs?: readonly unknown[]
  /** Where the caller wants a part of the answer. */
  readonly output?: Uint8Array
  /** The answer is a handle, which means something only as a whole. */
  readonly isHandle?: boolean
  /** The call changes nothing, so that it makes no difference whether it was done. */
  readonly isRead?: boolean
  /** What the call would answer if there was nothing to do, given the last answer. */
  readonly nothingToDo?: (last: unknown) => Promise<unknown>
}

type Outcome<T> = { readonly value: T } | { readonly error: unknown }

/** One kind of change for each value of an input is enough to tell whether anybody looks. */
const INPUT_CHANGES: ReadonlySet<ChangeKind> = new Set([
  ChangeKind.HIGHER,
  ChangeKind.FLIPPED,
  ChangeKind.OTHER_TEXT,
  ChangeKind.FIRST_BYTE,
])

/** The number of a change that did nothing is easy to get wrong in each direction. */
const NOTHING_TO_DO: readonly WrongAnswer[] = [
  { kind: WrongKind.NOTHING_TO_DO },
  ...[ChangeKind.LOWER, ChangeKind.HIGHER, ChangeKind.ZERO].map((kind) => ({
    kind: WrongKind.NOTHING_TO_DO,
    change: { path: ["mutationSeq"], kind },
  })),
]

/** What says that a call was done although its answer is wrong, or that it was done twice. */
const ABOUT_DOING: ReadonlySet<WrongKind> = new Set([
  WrongKind.DONE_BUT_REFUSED,
  WrongKind.DONE_BUT_UNANSWERED,
  WrongKind.DONE_TWICE,
  WrongKind.EARLY,
])
const isAboutAnswer = ({ kind }: WrongAnswer): boolean => !ABOUT_DOING.has(kind)

/** These begin with the call as it should be done. Until its end nothing is wrong. */
const WRONG_LATER: ReadonlySet<WrongKind> = new Set([
  WrongKind.DONE_BUT_REFUSED,
  WrongKind.DONE_BUT_UNANSWERED,
  WrongKind.DONE_TWICE,
  WrongKind.CHANGED,
  WrongKind.REPEATED,
  WrongKind.INPUT_AFTER,
  WrongKind.OUTPUT,
])

/** A turn is there for the volume to write to. */
const TURN_FIELD = "turn"

/** Far more calls than any run makes. Something then asks again and again, maybe without an end. */
export const MAX_CALLS_AFTER = 20_000

const never = <T>(): Promise<T> => new Promise<T>(() => {})

async function outcomeOf<T>(call: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { value: await call() }
  } catch (error) {
    return { error }
  }
}

function resultOf<T>(outcome: Outcome<T>): T {
  if ("error" in outcome) throw outcome.error
  return outcome.value
}

const isEqual = (a: unknown, b: unknown): boolean => agrees(a, b) && agrees(b, a)

/**
 * Stands between an interface and whoever calls it, and gives one wrong answer. Everything it does
 * is decided by the plan and the calls before, so a run up to that answer is the same every time.
 */
export class AnswerSweep {
  private calls = 0
  private isOut = false
  private highest = 0n
  private readonly last = new Map<string, unknown>()

  constructor(private readonly setup: SweepSetup) {}

  async call<T>(swept: SweptCall<T>): Promise<T> {
    const { plan } = this.setup
    const call = this.nextCall()
    if (plan?.call === call) return this.answerWrongly(plan.wrong, swept)
    const outcome = await outcomeOf(swept.call)
    if (!plan) this.setup.heard({ call, name: swept.name, wrongs: this.wrongsOf(swept, outcome) })
    if ("value" in outcome) this.remember(swept.name, outcome.value)
    return resultOf(outcome)
  }

  private nextCall(): number {
    const { plan } = this.setup
    if (plan && this.calls > plan.call + MAX_CALLS_AFTER) this.stop()
    return this.calls++
  }

  private stop(): never {
    if (!this.isOut) this.setup.ranOut()
    this.isOut = true
    throw new Error(`Still asking ${MAX_CALLS_AFTER} calls after a wrong answer`)
  }

  private remember(name: string, value: unknown): void {
    this.last.set(name, value)
    const field = numberField(value)
    const number = field && (value as Readonly<Record<string, bigint>>)[field]
    if (number !== undefined && number > this.highest) this.highest = number
  }

  /** The same for a call that answers at once. */
  now<T>(name: string, call: () => T): T {
    const { plan } = this.setup
    const at = this.nextCall()
    if (plan?.call === at) return this.answerNowWrongly(plan.wrong, call)
    const value = call()
    if (plan) return value
    const ways = [WrongKind.BROKEN, WrongKind.DONE_TWICE, WrongKind.STALE]
    const wrongs = value === undefined ? ways.map((kind) => ({ kind })) : changed(value)
    this.setup.heard({ call: at, name, wrongs })
    return value
  }

  private answerNowWrongly<T>({ kind, change }: WrongAnswer, call: () => T): T {
    const { answered } = this.setup
    if (!WRONG_LATER.has(kind)) answered(true)
    if (kind === WrongKind.BROKEN) throw brokenDown()
    if (kind === WrongKind.STALE) return undefined as T
    const value = call()
    answered(true)
    if (kind === WrongKind.DONE_TWICE) call()
    return change ? (withChange(value, change) as T) : value
  }

  private wrongsOf<T>(
    { name, inputs = [], output, isHandle, isRead, nothingToDo }: SweptCall<T>,
    outcome: Outcome<T>,
  ): readonly WrongAnswer[] {
    const isRefusal = "error" in outcome
    const right = isRefusal && isVfsErrnoError(outcome.error) ? outcome.error.errno : undefined
    const errnos = Object.values(Errno).filter((errno) => errno !== right)
    const refused = errnos.map((errno) => ({ kind: WrongKind.REFUSED, errno }))
    const wrongs: WrongAnswer[] = [{ kind: WrongKind.BROKEN }, { kind: WrongKind.UNANSWERED }]
    wrongs.push(...refused)
    const isDone = "value" in outcome && !didNothing(outcome.value)
    if (nothingToDo && (isRefusal || isDone)) wrongs.push(...NOTHING_TO_DO)
    if (this.last.has(name)) wrongs.push(...this.staleAnswers(name, outcome, isRead))
    if (isRefusal) return isRead ? wrongs.filter(isAboutAnswer) : wrongs
    const { value } = outcome
    const all = wrongs.concat(
      errnos.map((errno) => ({ kind: WrongKind.DONE_BUT_REFUSED, errno })),
      { kind: WrongKind.DONE_BUT_UNANSWERED },
      { kind: WrongKind.DONE_TWICE },
      isHandle ? [] : changed(value).concat(this.repeated(name, value)),
      output?.byteLength ? { kind: WrongKind.OUTPUT } : [],
      inputChanges(inputs),
    )
    return isRead ? all.filter(isAboutAnswer) : all
  }

  private staleAnswers<T>(
    name: string,
    outcome: Outcome<T>,
    isRead = false,
  ): readonly WrongAnswer[] {
    const last = this.last.get(name)
    const isNumbered = numberField(last) !== undefined
    const asNext: readonly WrongAnswer[] = isNumbered ? [{ kind: WrongKind.STALE_AS_NEXT }] : []
    if ("error" in outcome) return asNext.concat({ kind: WrongKind.STALE })
    // Without a value the answer says only that the call is done, unless it says what was read.
    if (isEqual(last, outcome.value) && (isRead || last !== undefined)) return asNext
    return asNext.concat({ kind: WrongKind.STALE }, { kind: WrongKind.EARLY })
  }

  /** What this answer could have kept from the one before. */
  private repeated(name: string, value: unknown): readonly WrongAnswer[] {
    const last = this.last.get(name)
    if (!isRecord(last) || !isRecord(value)) return []
    return Object.entries(last)
      .filter(([field, held]) => held !== undefined && !isEqual(held, value[field]))
      .map(([field]) => ({
        kind: WrongKind.REPEATED,
        change: { path: [field], kind: ChangeKind.LEFT_OUT },
      }))
  }

  private async answerWrongly<T>(wrong: WrongAnswer, swept: SweptCall<T>): Promise<T> {
    const { kind, errno, change } = wrong
    const { name, inputs = [], output, call } = swept
    const { given, answered } = this.setup
    const last = this.last.get(name)
    const done = async (): Promise<Outcome<T>> => {
      const outcome = await outcomeOf(call)
      answered(true)
      return outcome
    }
    if (!WRONG_LATER.has(kind)) answered(true)
    switch (kind) {
      case WrongKind.REFUSED:
        throw new VfsErrnoError(errno!, "a wrong refusal")
      case WrongKind.DONE_BUT_REFUSED:
        await done()
        throw new VfsErrnoError(errno!, "a wrong refusal")
      case WrongKind.BROKEN:
        throw brokenDown()
      case WrongKind.UNANSWERED:
        return never()
      case WrongKind.DONE_BUT_UNANSWERED:
        await done()
        return never()
      case WrongKind.DONE_TWICE: {
        const first = await call()
        given()
        const second = await outcomeOf(call)
        answered("value" in second && !didNothing(second.value))
        return first
      }
      case WrongKind.STALE:
        return last as T
      case WrongKind.STALE_AS_NEXT:
        return { ...(last as object), [numberField(last)!]: this.highest + 1n } as T
      case WrongKind.EARLY:
        void outcomeOf(call)
        return last as T
      case WrongKind.NOTHING_TO_DO: {
        const answer = await swept.nothingToDo!(last)
        return (change ? withChange(answer, change) : answer) as T
      }
      case WrongKind.CHANGED:
        return withChange(resultOf(await done()), change!) as T
      case WrongKind.REPEATED: {
        const field = change!.path[0]!
        const held = isRecord(last) ? last[field] : undefined
        const right = await call()
        answered(!isEqual(held, (right as Readonly<Record<string, unknown>>)[field]))
        return { ...right, [field]: held }
      }
      case WrongKind.INPUT_BEFORE:
        changeInPlace(inputs, change!)
        return call()
      case WrongKind.INPUT_AFTER: {
        const value = resultOf(await done())
        changeInPlace(inputs, change!)
        return value
      }
      case WrongKind.OUTPUT: {
        const value = resultOf(await done())
        output![0]! ^= 1
        return value
      }
    }
  }
}

/** Whether an answer says that the volume already was as asked. A page hears `false` instead. */
function didNothing(answer: unknown): boolean {
  if (!isRecord(answer)) return answer === false
  return answer.noMutation === true || answer.replayed === true
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function brokenDown(): TypeError {
  return new TypeError("a wrong answer broke down")
}

function changed(value: unknown): readonly WrongAnswer[] {
  return changesIn(value).map((change) => ({ kind: WrongKind.CHANGED, change }))
}

/** Only what the caller holds as well can be written to. */
function inputChanges(inputs: readonly unknown[]): readonly WrongAnswer[] {
  const isInput = ({ path, kind }: PlainChange): boolean =>
    INPUT_CHANGES.has(kind) && !path.includes(TURN_FIELD)
  const changes = inputs.flatMap((input, index) =>
    typeof input === "object" ? changesIn(input, [String(index)]).filter(isInput) : [],
  )
  return changes.flatMap((change) => [
    { kind: WrongKind.INPUT_BEFORE, change },
    { kind: WrongKind.INPUT_AFTER, change },
  ])
}

/** The fields that number a change, in an answer of the driver or of the kernel. */
const NUMBER_FIELDS = ["mutationSeq", "mutation"] as const

function numberField(answer: unknown): (typeof NUMBER_FIELDS)[number] | undefined {
  if (typeof answer !== "object" || answer === null) return undefined
  return NUMBER_FIELDS.find((field) => field in answer)
}

export function describeWrong({ kind, errno, change }: WrongAnswer): string {
  const number = Object.entries(Errno).find(([, value]) => value === errno)?.[0]
  const what =
    change && `${change.path.join(".")} ${kind === WrongKind.REPEATED ? "" : change.kind}`
  return [kind, number ?? what].filter(Boolean).join(": ").trim()
}
