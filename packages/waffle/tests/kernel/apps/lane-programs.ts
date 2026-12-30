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
import { build } from "../worker/module.ts"
import { type Lanes, openLanes, type Plan, type Told } from "./lane-page.ts"

/** Longer than any answer takes. */
const NEVER_MS = 10_000
/** Longer than the Worker looks for something to do before it sleeps. */
export const REST_MS = 50
const LANE = "/usr/bin/lane"
const NOTHING = build({ imports: [], functions: [{ code: [], export: "_start" }] })
const indexOf = (name: string): number => ALWAYS.findIndex((each) => each.name === name)
export const SIGNAL = indexOf("signal")
export const SUSPEND = indexOf("sigsuspend")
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
  /** Starts a program, which gets this runner. Its adapter works. `isFirst`: as process number 1 of a system. */
  begin(runner: number, isFirst?: boolean): Promise<Program>
}
/** Whoever opens them closes them. The Worker looks for the next call `spins` times before it takes a turn. */
export async function openPrograms(spins?: number): Promise<Programs> {
  const runners: LaneBuffers[] = []
  let told!: Told
  const plan: Plan = {
    compiled: ({ send }, compiled) => send({ compiled }),
    wanted: (page, number, { lane }) => {
      told = page
      runners[number] = lane
    },
  }
  const page = await openLanes({ lane: NOTHING }, ["lane"], plan, { spins })
  const begin = async (runner: number, isFirst = false): Promise<Program> => {
    const pid = page.start(LANE, {}, isFirst)
    // Once it has its runner, another spare one is wanted.
    while (runners.length < runner + 2) await Bun.sleep(1)
    const program = new Program(runner, pid, runners[runner]!)
    await program.call(Special.Begins)
    return program
  }
  return { ...page, runners, told, begin }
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
    const { words } = this
    words[L.Import] = index
    words[L.Depth] = this.depth
    for (const [i, value] of args.entries()) words[L.Args + i * WORDS_PER_ARGUMENT] = value
    Atomics.store(words, L.Turn, Turn.Kernel)
    ring(this.bell)
  }
  private get isAnswered(): boolean {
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
