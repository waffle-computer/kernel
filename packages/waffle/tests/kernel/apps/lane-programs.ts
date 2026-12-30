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
import { sceneOf } from "../scene.ts"
import { build } from "../worker/module.ts"
import { type Lanes, type LanesOptions, openLanes, type Plan, type Told } from "./lane-page.ts"
import { Hold } from "./lane-hold.ts"
import { execs } from "./one-file/programs.ts"

/** Longer than any answer takes. */
const NEVER_MS = 10_000
/** Longer than the Worker looks for something to do before it sleeps. */
export const REST_MS = 50
const LANE = "/usr/bin/lane"
/** Has no adapter, and goes on as `LANE`. */
const GOES_ON = "/goes-on"
const NOTHING = build({ imports: [], functions: [{ code: [], export: "_start" }] })
const indexOf = (name: string): number => ALWAYS.findIndex((each) => each.name === name)
export const SIGNAL = indexOf("signal")
export const SUSPEND = indexOf("sigsuspend")
export const EXIT = indexOf("proc_exit")
export const WRITE = indexOf("fd_write")
/** What a handler does first: it takes the signal, or that would still be there afterwards. */
export const CLAIM = indexOf("claim_signal")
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
  /** Starts a program, which gets this runner and has not said a word yet. */
  assign(runner: number, as?: StartedAs): Promise<Program>
  /** The same, and its adapter works. */
  begin(runner: number, as?: StartedAs): Promise<Program>
  /** The Worker takes a turn, which ends when it hears of a lost Worker. It looks at no lane before that. */
  holdTurn(): Promise<void>
}
export interface StartedAs {
  /** Process number 1 of a system. */
  readonly isFirst?: boolean
  /** The program of a process that ran another one before. */
  readonly afterExec?: boolean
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
      wanted?.(page, number, init)
    },
  }
  const hold = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const page = await openLanes({ lane: NOTHING }, ["lane"], plan, { ...rest, hold })
  const { root } = await sceneOf(page.host)
  root.put(GOES_ON, execs(LANE), 0o755)
  const assign = async (
    runner: number,
    { isFirst, afterExec }: StartedAs = {},
  ): Promise<Program> => {
    const pid = page.start(afterExec ? GOES_ON : LANE, {}, isFirst)
    // Once it has its runner, another spare one is wanted.
    while (runners.length < runner + 2) await Bun.sleep(1)
    return new Program(runner, pid, runners[runner]!)
  }
  const begin = async (runner: number, as?: StartedAs): Promise<Program> => {
    const program = await assign(runner, as)
    await program.call(Special.Begins)
    return program
  }
  const holdTurn = async (): Promise<void> => {
    Atomics.store(hold, 0, Hold.Wanted)
    page.host.kernel.wakeWorker(LANES)
    const isHeld = await comes(() => Atomics.load(hold, 0) === (Hold.Held as number))
    if (!isHeld) throw new Error("the Worker takes no turn")
  }
  return { ...page, runners, told, assign, begin, holdTurn }
}

export class Program {
  /** The signal handlers that run, as its Worker counts them. */
  depth = 0
  private readonly words: Int32Array
  readonly bell: Int32Array
  constructor(
    readonly runner: number,
    readonly pid: number,
    { control, bell }: LaneBuffers,
  ) {
    this.words = new Int32Array(control)
    this.bell = new Int32Array(bell)
  }
  ask(index: number, ...args: readonly number[]): void {
    this.askSilently(index, ...args)
    ring(this.bell)
  }
  /** Its Worker is gone before it rings. */
  askSilently(index: number, ...args: readonly number[]): void {
    const { words } = this
    words[L.Import] = index
    words[L.Depth] = this.depth
    for (const [i, value] of args.entries()) words[L.Args + i * WORDS_PER_ARGUMENT] = value
    Atomics.store(words, L.Turn, Turn.Kernel)
  }
  get isAnswered(): boolean {
    return Atomics.load(this.words, L.Turn) === Turn.Program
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
