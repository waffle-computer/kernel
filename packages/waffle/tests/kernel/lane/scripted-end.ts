/** The kernel's end of a lane for `lane-window.test.ts`. It answers what the test says, and keeps the arguments of each call. */
import {
  L,
  type LaneBuffers,
  Reply,
  Turn,
  WORDS_PER_ARGUMENT,
} from "../../../kernel/lane/layout.ts"

/** The first word of each call in `asked` is the import, and the others are its arguments. */
export const ASKED_WORDS = 12
export interface ScriptedAnswer {
  readonly result: number
  /** The program's signal handlers run before it. */
  readonly afterHandlers?: boolean
  /** So many bytes of a message go behind those of earlier calls into `Scripted.sent`. */
  readonly takes?: number
  /** So many bytes of 7 where this argument points to. */
  readonly bytes?: { readonly argument: number; readonly count: number }
  /** A number where this argument points to. */
  readonly number?: ScriptedNumber
  /** More of them. */
  readonly others?: readonly ScriptedNumber[]
}
export interface ScriptedNumber {
  readonly argument: number
  readonly value: number
}
export interface Scripted {
  readonly lane: LaneBuffers
  readonly asked: Int32Array<SharedArrayBuffer>
  /** Only for answers with `takes`. */
  readonly sent?: Uint8Array<SharedArrayBuffer>
  readonly answers: readonly ScriptedAnswer[]
}
export const FILL = 7
/** The argument of each send that points to its bytes. */
const MESSAGE = 1

self.onmessage = ({ data: { lane, asked, sent, answers } }: MessageEvent<Scripted>) => {
  const words = new Int32Array(lane.control)
  const view = new DataView(lane.window)
  const argument = (i: number): number => words[L.Args + i * WORDS_PER_ARGUMENT]!
  // Nobody wakes this word for the kernel's end, so look again after a millisecond.
  const asks = (): void => {
    while (Atomics.load(words, L.Turn) !== Turn.Kernel) Atomics.wait(words, L.Turn, Turn.Program, 1)
  }
  const reply = (what: Reply): void => {
    words[L.Reply] = what
    Atomics.store(words, L.Turn, Turn.Program)
    Atomics.notify(words, L.Turn)
  }
  let taken = 0
  const take = (count: number): void => {
    const at = argument(MESSAGE)
    sent!.set(new Uint8Array(lane.window).subarray(at, at + count), taken)
    taken += count
  }
  postMessage("ready")
  for (const [call, answer] of answers.entries()) {
    const { result, afterHandlers, takes = 0, bytes, number, others = [] } = answer
    asks()
    const row = call * ASKED_WORDS
    asked[row] = words[L.Import]!
    for (let i = 0; i < ASKED_WORDS - 1; i++) asked[row + 1 + i] = argument(i)
    if (takes > 0) take(takes)
    if (bytes) {
      const at = argument(bytes.argument)
      new Uint8Array(lane.window).fill(FILL, at, at + bytes.count)
    }
    for (const told of others.concat(number ?? []))
      view.setUint32(argument(told.argument), told.value, true)
    if (afterHandlers) {
      reply(Reply.Handle)
      asks()
    }
    words[L.Result] = result
    reply(Reply.Done)
  }
}
