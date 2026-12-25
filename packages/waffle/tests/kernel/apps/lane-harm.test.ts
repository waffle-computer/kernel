/**
 * What one program behind a lane can do to the Worker that answers all of them. The test plays the programs and writes their
 * lanes itself. The Worker is the real one.
 */
import { afterEach, expect, test } from "bun:test"
import { Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import {
  Bell,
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
import { exited, signaled } from "../core.ts"
import { build } from "../worker/module.ts"
import { type Lanes, openLanes, type Told } from "./lane-page.ts"

const HANG_MS = 30_000
const NEVER_MS = 10_000
const LANE = "/usr/bin/lane"
const NOTHING = build({ imports: [], functions: [{ code: [], export: "_start" }] })
/** Longer than the Worker looks for something to do before it sleeps. */
const REST_MS = 50
const USR1 = 10
const STATUS = 3
/** More handlers inside each other than fill the stack on Linux. */
const TOO_MANY = 10_000
/** More handlers than may be inside each other. */
const JUMPS = 2500
/** How long the page waits at least before it replaces a spare Worker, the first ones in a row. */
const PAUSES_MS = [250, 500, 1000]
const indexOf = (name: string): number => ALWAYS.findIndex((each) => each.name === name)
const SIGNAL = indexOf("signal")
const SUSPEND = indexOf("sigsuspend")

let lanes: Lanes | undefined
let writer: Worker | undefined
afterEach(() => {
  lanes?.close()
  writer?.terminate()
  writer = undefined
})

interface Programs extends Lanes {
  /** The runners that the Worker has asked for. */
  readonly runners: LaneBuffers[]
  readonly told: Told
  /** Starts a program, which gets this runner. */
  begin(runner: number): Promise<Program>
}
async function open(): Promise<Programs> {
  const runners: LaneBuffers[] = []
  let told!: Told
  const page = await openLanes({ lane: NOTHING }, ["lane"], {
    compiled: ({ send }, compiled) => send({ compiled }),
    wanted: (page, number, { lane }) => {
      told = page
      runners[number] = lane
    },
  })
  lanes = page
  const begin = async (runner: number): Promise<Program> => {
    const pid = page.start(LANE)
    // Once it has its runner, another spare one is wanted.
    while (runners.length < runner + 2) await Bun.sleep(1)
    return new Program(runner, pid, runners[runner]!)
  }
  return { ...page, runners, told, begin }
}

class Program {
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
  /** The kind of the answer, or undefined when none comes. The test has the thread of the page, so it doesn't sleep. */
  async reply(): Promise<Reply | undefined> {
    for (const end = performance.now() + NEVER_MS; performance.now() < end; await Bun.sleep(0))
      if (Atomics.load(this.words, L.Turn) === Turn.Program) return this.words[L.Reply]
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

test(
  "a program that writes into the bell while the Worker sleeps keeps nobody waiting",
  async () => {
    const { begin } = await open()
    const [one, other] = [await begin(0), await begin(1)]
    expect([await one.call(SIGNAL, 0, 0), await other.call(SIGNAL, 0, 0)]).toEqual([0, 0])
    await Bun.sleep(REST_MS)
    const rings = one.bell[Bell.Rings]!
    one.bell.fill(0, Bell.Rings + 1)
    other.ask(SIGNAL, 0, 0)
    // As if nobody had rung.
    one.bell[Bell.Rings] = rings
    expect([await other.reply(), await one.call(SIGNAL, 0, 0)]).toEqual([0, 0])
  },
  HANG_MS,
)
test(
  "a program that writes into the bell all the time keeps nobody waiting",
  async () => {
    const { begin, ended, kernel } = await open()
    const [one, other] = [await begin(0), await begin(1)]
    writer = new Worker(new URL("./bell-writer.ts", import.meta.url))
    const mark = Bell.WORDS - 1
    one.bell[mark] = 1
    writer.postMessage(one.bell)
    while (Atomics.load(one.bell, mark) !== 0) await Bun.sleep(1)
    for (let i = 0; i < 50; i++) {
      expect(await other.call(SIGNAL, 0, 0)).toBe(Reply.Done)
      await Bun.sleep(1)
    }
    expect(await (await begin(2)).call(SIGNAL, 0, 0)).toBe(Reply.Done)
    kernel.kill(other.pid, Signal.KILL)
    expect(await ended()).toEqual([other.pid, signaled(Signal.KILL)])
  },
  HANG_MS,
)
test(
  "signal handlers inside each other end their program at some depth, as a full stack does",
  async () => {
    const { begin, ended, kernel } = await open()
    const program = await begin(0)
    expect(await program.call(SIGNAL, USR1, SignalMode.HANDLE)).toBe(Reply.Done)
    expect(await program.call(SIGNAL, USR1, SignalMode.RAISE)).toBe(Reply.Handle)
    // Each handler makes a call instead of saying that it is through.
    let depth = 1
    while (
      depth < TOO_MANY &&
      (await program.call(SIGNAL, 0, SignalMode.CRITICAL_EXIT)) === Reply.Handle
    )
      depth++
    expect(depth).toBeLessThan(TOO_MANY)
    expect(await ended()).toEqual([program.pid, signaled(Signal.SEGV)])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)

test(
  "a program can report only an end that a process can have",
  async () => {
    const { begin, ended } = await open()
    const FAULTED = exited(1)
    const ends = [
      { signal: 0, status: exited(STATUS) },
      { signal: Signal.SEGV, status: signaled(Signal.SEGV) },
      // It ends no process. For a parent the next ones are a program that has stopped, one that never began, and nothing at all.
      { signal: Signal.CHLD, status: FAULTED },
      { signal: Signal.STOP, status: FAULTED },
      { signal: 0x137f, status: FAULTED },
      { signal: 0x6027e00, status: FAULTED },
      { signal: -1, status: FAULTED },
    ]
    for (const [i, { signal, status }] of ends.entries()) {
      const program = await begin(i)
      expect(await program.call(Special.Ended, signal, STATUS)).toBe(Reply.Gone)
      expect(await ended()).toEqual([program.pid, status])
    }
  },
  HANG_MS,
)

test(
  "a program jumps out of any number of signal handlers",
  async () => {
    const { begin, ended, kernel } = await open()
    const program = await begin(0)
    await program.call(SIGNAL, USR1, SignalMode.HANDLE)
    const replies = new Set<Reply | undefined>()
    for (let i = 0; i < JUMPS; i++) {
      replies.add(await program.call(SIGNAL, USR1, SignalMode.RAISE))
      program.depth = 0
    }
    expect(Array.from(replies)).toEqual([Reply.Handle])
    // A handler inside another one jumps, and the outer one returns.
    expect(await program.call(SIGNAL, USR1, SignalMode.RAISE)).toBe(Reply.Handle)
    expect(await program.call(SIGNAL, USR1, SignalMode.RAISE)).toBe(Reply.Done)
    expect(await program.call(SIGNAL, 0, SignalMode.CRITICAL_EXIT)).toBe(Reply.Handle)
    program.depth = 1
    expect(await program.call(SIGNAL, 0, 0)).toBe(Reply.Done)
    expect(await program.returns()).toBe(Reply.Done)
    expect(await program.call(Special.Ended, 0, STATUS)).toBe(Reply.Gone)
    expect(await ended()).toEqual([program.pid, exited(STATUS)])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test(
  "a program that says a wrong number of signal handlers ends only itself",
  async () => {
    const { begin, ended, kernel } = await open()
    const [one, other] = [await begin(0), await begin(1)]
    await one.call(SIGNAL, USR1, SignalMode.HANDLE)
    await one.call(SIGNAL, USR1, SignalMode.RAISE)
    one.depth = -5
    expect(await one.call(SIGNAL, 0, 0)).toBe(Reply.Done)
    expect(await one.call(Special.Handled, Handled.RAN)).toBe(Reply.Gone)
    expect((await ended())[0]).toBe(one.pid)
    expect(await other.call(SIGNAL, 0, 0)).toBe(Reply.Done)
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)

const LOST: Readonly<Record<string, (program: Program) => Promise<unknown> | void>> = {
  "has made no call yet": () => {},
  computes: (program) => program.call(SIGNAL, 0, 0),
  "waits for a signal": async (program) => {
    program.ask(SUSPEND, 0)
    await Bun.sleep(REST_MS)
  },
  "handles a signal": async (program) => {
    await program.call(SIGNAL, USR1, SignalMode.HANDLE)
    await program.call(SIGNAL, USR1, SignalMode.RAISE)
  },
}
for (const [what, prepare] of Object.entries(LOST))
  test(
    `a program that ${what} ends when its Worker does`,
    async () => {
      const { begin, ended, kernel, told } = await open()
      const program = await begin(0)
      await prepare(program)
      told.send({ lost: program.runner, hasLived: true })
      expect(await ended()).toEqual([program.pid, signaled(Signal.KILL)])
      expect(kernel.audit()).toEqual([])
    },
    HANG_MS,
  )
test(
  "another Worker comes in place of one that ended before it had a program",
  async () => {
    const { begin, ended, runners, told, kernel } = await open()
    told.send({ lost: 0, hasLived: true })
    while (runners.length < 2) await Bun.sleep(1)
    const program = await begin(1)
    expect(await program.call(Special.Ended, 0, STATUS)).toBe(Reply.Gone)
    expect(await ended()).toEqual([program.pid, exited(STATUS)])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test(
  "spare Workers that end one after the other are replaced after longer and longer pauses",
  async () => {
    const { begin, ended, runners, told, kernel } = await open()
    const isLate: boolean[] = []
    for (const [number, pause] of PAUSES_MS.entries()) {
      const from = performance.now()
      told.send({ lost: number, hasLived: true })
      while (runners.length < number + 2) await Bun.sleep(1)
      isLate.push(performance.now() - from >= pause * 0.9)
    }
    expect(isLate).toEqual(PAUSES_MS.map(() => true))
    // The next one comes after a pause too, and a program waits for it.
    const next = PAUSES_MS.length
    told.send({ lost: next, hasLived: true })
    const program = await begin(next + 1)
    expect(await program.call(Special.Ended, 0, STATUS)).toBe(Reply.Gone)
    expect(await ended()).toEqual([program.pid, exited(STATUS)])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
