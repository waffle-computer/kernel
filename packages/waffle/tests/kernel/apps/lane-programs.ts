/**
 * Programs behind lanes that the test plays: it writes their lanes itself. The Worker that answers them is the real one.
 */
import {
  Flag,
  Handled,
  L,
  type LaneBuffers,
  Reply,
  ring,
  Special,
  Turn,
  WORDS_PER_ARGUMENT,
} from "../../../kernel/lane/layout.ts"
import { ALWAYS } from "../../../kernel/lane/shapes.ts"
import { LANES } from "../../../kernel/tables/layout.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { build } from "../worker/module.ts"
import { type Lanes, type LanesOptions, openLanes, type Plan, type Told } from "./lane-page.ts"
import { Hold } from "./lane-hold.ts"

/** Longer than any answer takes. */
const NEVER_MS = 10_000
/** Longer than the Worker looks for something to do before it sleeps. */
export const REST_MS = 50
const LANE = "/usr/bin/lane"
/** What each program here can call besides `ALWAYS`. */
const WANTED = ["signal_mask", "itimer_set"]
const NOTHING = build({
  imports: WANTED.map((name) => ({
    module: "runtime_proc",
    name,
    params: [I32, I32, I32],
    results: [I32],
  })),
  functions: [{ code: [], export: "_start" }],
})
const NAMES = WANTED.concat(ALWAYS.map(({ name }) => name))
const indexOf = (name: string): number => NAMES.indexOf(name)
export const MASK = indexOf("signal_mask")
export const SET_TIMER = indexOf("itimer_set")
export const SIGNAL = indexOf("signal")
export const SUSPEND = indexOf("sigsuspend")
export const EXIT = indexOf("proc_exit")
/** What a handler does first: it takes the signal, or that would still be there afterwards. */
export const CLAIM = indexOf("claim_signal")
export const READ = indexOf("fd_read")
export const EXEC = indexOf("exec")
/** Has nothing to do with signals, so it doesn't ask by itself whether its program is stopped. */
export const GROUP = indexOf("getpgid")

/** Whether it is so within `ms`. */
export async function comes(isSo: () => boolean, ms = NEVER_MS): Promise<boolean> {
  for (const end = performance.now() + ms; performance.now() < end; await Bun.sleep(0))
    if (isSo()) return true
  return false
}

export interface Programs extends Lanes {
  /** The runners that the Worker has asked for. */
  readonly runners: LaneBuffers[]
  readonly told: Told
  /** Starts a program, which gets this runner and has not said a word yet. `isFirst`: as process number 1 of a system. */
  assign(runner: number, isFirst?: boolean): Promise<Program>
  /** The same, and its adapter works. */
  begin(runner: number, isFirst?: boolean): Promise<Program>
  /** The Worker takes a turn, which ends when it hears of a lost Worker or with `endTurn`. It looks at no lane before that. */
  holdTurn(): Promise<void>
  endTurn(): void
  /** Does this while the Worker, which has a held turn, wakes the next call. It hears of the lost Worker after `lose`. */
  whileItWakes(lose: () => void, act: () => unknown): Promise<void>
  /** Does this once the Worker has seen the call that comes with `ask`, before it makes it. It has a held turn, too. */
  beforeCall(ask: () => void, act: () => unknown): Promise<void>
  /** Does this once the Worker has made that call, before the program can have its answer. */
  beforeAnswer(ask: () => void, act: () => unknown): Promise<void>
}
/** What else the page does. */
export interface ProgramsOptions extends Pick<LanesOptions, "spins" | "between"> {
  readonly wanted?: Plan["wanted"]
}
/** Whoever opens them closes them. The Worker looks for the next call `spins` times before it takes a turn. */
export async function openPrograms(options: ProgramsOptions = {}): Promise<Programs> {
  const { wanted, ...rest } = options
  const runners: LaneBuffers[] = []
  let told!: Told
  const plan: Plan = {
    compiled: ({ send }, compiled) => send({ compiled }),
    wanted: (page, number, init) => {
      told = page
      runners[number] = init.lane
      return wanted?.(page, number, init)
    },
  }
  const hold = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const page = await openLanes({ lane: NOTHING }, ["lane"], plan, { ...rest, hold })
  const assign = async (runner: number, isFirst?: boolean): Promise<Program> => {
    const pid = page.start(LANE, {}, isFirst)
    // Once it has its runner, another spare one is wanted.
    while (runners.length < runner + 2) await Bun.sleep(1)
    return new Program(runner, pid, runners[runner]!)
  }
  const begin = async (runner: number, isFirst?: boolean): Promise<Program> => {
    const program = await assign(runner, isFirst)
    await program.call(Special.Begins)
    return program
  }
  const holdTurn = async (): Promise<void> => {
    Atomics.store(hold, 0, Hold.Wanted)
    page.kernel.wakeWorker(LANES)
    const isHeld = await comes(() => Atomics.load(hold, 0) === (Hold.Held as number))
    if (!isHeld) throw new Error("the Worker takes no turn")
  }
  const whileHeld =
    (wanted: Hold, held: Hold) =>
    async (start: () => void, act: () => unknown): Promise<void> => {
      Atomics.store(hold, 0, wanted)
      start()
      const isHeld = await comes(() => Atomics.load(hold, 0) === (held as number))
      try {
        if (!isHeld) throw new Error("the Worker comes to no call")
        await act()
      } finally {
        Atomics.store(hold, 0, Hold.No)
        Atomics.notify(hold, 0)
      }
    }
  const whileItWakes = whileHeld(Hold.WakeWanted, Hold.WakeHeld)
  const endTurn = (): void => told.send({ turnEnds: true })
  const beforeCall: Programs["beforeCall"] = (ask, act) =>
    whileItWakes(() => {
      ask()
      endTurn()
    }, act)
  const beforeAnswer = whileHeld(Hold.AnswerWanted, Hold.AnswerHeld)
  const holds = { holdTurn, endTurn, whileItWakes, beforeCall, beforeAnswer }
  return { ...page, ...holds, runners, told, assign, begin }
}

export class Program {
  /** The signal handlers that run, as its Worker counts them. */
  depth = 0
  private readonly words: Int32Array
  readonly bell: Int32Array
  readonly window: DataView
  constructor(
    readonly runner: number,
    readonly pid: number,
    { control, bell, window }: LaneBuffers,
  ) {
    this.words = new Int32Array(control)
    this.bell = new Int32Array(bell)
    this.window = new DataView(window)
  }
  ask(index: number, ...args: readonly number[]): void {
    const { words } = this
    words[L.Import] = index
    words[L.Depth] = this.depth
    for (const [i, value] of args.entries()) words[L.Args + i * WORDS_PER_ARGUMENT] = value
    Atomics.store(words, L.Turn, Turn.Kernel)
    ring(this.bell)
  }
  get isAnswered(): boolean {
    return Atomics.load(this.words, L.Turn) === Turn.Program
  }
  get result(): number {
    return this.words[L.Result]!
  }
  /** Its next loop check has to make a call. */
  get isWanted(): boolean {
    return Atomics.load(this.words, L.Attention) === Flag.Up
  }
  /** The kind of the answer, or undefined when none comes within `ms`. The test has the thread of the page, so it doesn't sleep. */
  async reply(ms = NEVER_MS): Promise<Reply | undefined> {
    return (await comes(() => this.isAnswered, ms)) ? this.words[L.Reply] : undefined
  }
  /** The same without a turn of the event loop, so that the test goes on as soon as the program could. */
  replyAtOnce(): Reply | undefined {
    for (const end = performance.now() + NEVER_MS; performance.now() < end;)
      if (this.isAnswered) return this.words[L.Reply]
    return undefined
  }
  async call(index: number, ...args: readonly number[]): Promise<Reply | undefined> {
    this.ask(index, ...args)
    const reply = await this.reply()
    if (reply === Reply.Handle) this.depth++
    return reply
  }
  /** The innermost handler returns. */
  async returns(): Promise<Reply | undefined> {
    const reply = await this.call(Special.Handled, Handled.RAN)
    this.depth--
    return reply
  }
}
