/**
 * The browser ends the Worker of a program behind a lane. The test plays the program and the browser. The page's part and the Worker
 * that answers lanes are the real ones. Each test sets what comes first, and nothing waits for a time to pass.
 */
import { afterEach, expect, test } from "bun:test"
import { notStarted } from "../../../kernel/abi/child-status.ts"
import { ENOEXEC, ENOMEM, SignalMode } from "../../../kernel/abi/wire.ts"
import { FAULT, Reply, Special, WINDOW_START } from "../../../kernel/lane/layout.ts"
import { INIT_PID, Over } from "../../../kernel/tables/apps.ts"
import {
  asleepAt,
  ChildNews,
  Doing,
  exited,
  G,
  LANES,
  P,
  Signal,
  signaled,
  W,
  WORKER_BASE,
} from "../../../kernel/tables/layout.ts"
import { auditKernel } from "../audit/kernel.ts"
import {
  CLAIM,
  comes,
  EXIT,
  GROUP,
  openPrograms,
  type Program,
  type Programs,
  SIGNAL,
  type StartedAs,
  SUSPEND,
} from "./lane-programs.ts"
import { PageRunners } from "./page-runners.ts"

const HANG_MS = 30_000
/** One for which a program has a handler. */
const HANDLED = Signal.HUP
const STATUS = 3
const CANNOT_START = 126
const KILLED = signaled(Signal.KILL)

interface Scene extends Programs {
  /** The browser ends the Worker of this program, and the page tells the one that answers. */
  lose(program: Program): void
  /** Waits until this is so. */
  until(what: string, isSo: () => boolean): Promise<void>
  /** Whether a process waits in a call. */
  isAsleep(program: Program): boolean
  /** Stops a process, and waits until its parent could hear of that. Number 1 goes on. */
  stop(program: Program): Promise<void>
}
let close: (() => void) | undefined
afterEach(() => close?.())
async function open(): Promise<Scene> {
  const page = new PageRunners()
  const programs = await openPrograms({ between: page.between, wanted: page.wanted })
  const { kernel, kill } = programs
  close = () => {
    page.close()
    programs.close()
  }
  const until = async (what: string, isSo: () => boolean): Promise<void> => {
    if (!(await comes(isSo))) throw new Error(`never: ${what}`)
  }
  const wordOf = ({ pid }: Program, field: P): number => kernel.proc(kernel.find(pid), field)
  return {
    ...programs,
    until,
    lose: ({ runner }) => page.lose(runner),
    isAsleep: (program) => wordOf(program, P.Asleep) === asleepAt(wordOf(program, P.Wake)),
    async stop(program) {
      kill(program.pid, Signal.STOP)
      if (program.pid === INIT_PID) return
      await until("it stands still", () => wordOf(program, P.News) === ChildNews.STOPPED)
    },
  }
}
/**
 * How this program has ended, which is the next one that is over. As process number 1 it has ended the system too, with the same
 * status. The page has heard all about it by then.
 */
async function endOf(scene: Scene, { pid, runner }: Program): Promise<number> {
  const { ended, kernel, newsUntil } = scene
  const [who, status] = await ended()
  await newsUntil(runner)
  expect(who).toBe(pid)
  if (pid !== INIT_PID) return status
  expect([kernel.words[G.Over], kernel.words[G.OverStatus]]).toEqual([Over.INIT, status])
  return status
}

// A program that has said nothing of its end

type Prepare = (scene: Scene, program: Program) => Promise<unknown> | void
const waits: Prepare = async ({ isAsleep, until }, program) => {
  program.ask(SUSPEND, 0)
  await until("it waits", () => isAsleep(program))
}
const handles: Prepare = async (_, program) => {
  await program.call(SIGNAL, HANDLED, SignalMode.HANDLE)
  expect(await program.call(SIGNAL, HANDLED, SignalMode.RAISE)).toBe(Reply.Handle)
  await claims(program)
}
const claims = async (program: Program): Promise<void> =>
  void expect(await program.call(CLAIM, WINDOW_START)).toBe(Reply.Done)
/** It has said only that it runs, unless that is still to come. */
const LOST: Readonly<Record<string, Prepare>> = {
  "has a Worker and has not said a word": () => {},
  "says its first word": async ({ holdTurn }, program) => {
    await holdTurn()
    program.ask(Special.Begins)
  },
  "has begun": (_, program) => begins(program),
  computes: async (_, program) => {
    await begins(program)
    await program.call(SIGNAL, 0, 0)
  },
  "waits for a signal": async (scene, program) => {
    await begins(program)
    await waits(scene, program)
  },
  "handles a signal": async (scene, program) => {
    await begins(program)
    await handles(scene, program)
  },
  "was stopped while it computed": async (scene, program) => {
    await begins(program)
    await scene.stop(program)
  },
  "was stopped while it waited for a signal": async (scene, program) => {
    await begins(program)
    await waits(scene, program)
    await scene.stop(program)
  },
  "makes another call that nobody has seen": async ({ holdTurn }, program) => {
    await begins(program)
    await holdTurn()
    program.ask(GROUP, 0)
  },
  "jumped out of the handler that ran before its end, and went on": async (scene, program) => {
    await begins(program)
    await exitsInHandler(scene, program)
    program.depth = 0
    expect(await program.call(GROUP, 0)).toBe(Reply.Done)
  },
  "jumped out of that handler, and makes a call that nobody has seen": async (scene, program) => {
    await begins(program)
    await exitsInHandler(scene, program)
    program.depth = 0
    await scene.holdTurn()
    program.ask(GROUP, 0)
  },
}
const begins = async (program: Program): Promise<void> =>
  void expect(await program.call(Special.Begins)).toBe(Reply.Done)
/** A signal with a handler has come, so that runs before the program ends. */
const isDue: Prepare = async ({ kill, until }, program) => {
  await program.call(SIGNAL, HANDLED, SignalMode.HANDLE)
  kill(program.pid, HANDLED)
  await until("it is to handle a signal", () => program.isWanted)
}
const exitsInHandler: Prepare = async (scene, program) => {
  await isDue(scene, program)
  expect(await program.call(EXIT, STATUS)).toBe(Reply.Handle)
  await claims(program)
}

test(
  "a program ends as if by SIGKILL when its Worker does",
  async () => {
    const scene = await open()
    const got: Record<string, number> = {}
    for (const [runner, [what, prepare]] of Object.entries(LOST).entries()) {
      const program = await scene.assign(runner)
      await prepare(scene, program)
      scene.lose(program)
      got[what] = await endOf(scene, program)
    }
    expect(got).toEqual(Object.fromEntries(Object.keys(LOST).map((what) => [what, KILLED])))
    expect(auditKernel(scene.kernel)).toEqual([])
  },
  HANG_MS,
)
// No signal ends process number 1. But without its Worker it can't go on, and on Linux a system ends with its first process.
for (const [what, prepare] of Object.entries(LOST))
  test(
    `a system ends with its process number 1 that ${what}`,
    async () => {
      const scene = await open()
      const program = await scene.assign(0, { isFirst: true })
      expect(program.pid).toBe(INIT_PID)
      await prepare(scene, program)
      scene.lose(program)
      expect(await endOf(scene, program)).toBe(KILLED)
      expect(auditKernel(scene.kernel)).toEqual([])
    },
    HANG_MS,
  )
test(
  "all other programs end with a process number 1 whose Worker ends",
  async () => {
    const scene = await open()
    const { begin, ended, kernel } = scene
    const first = await begin(0, { isFirst: true })
    const [computes, waiting] = [await begin(1), await begin(2)]
    await waits(scene, waiting)
    scene.lose(first)
    const all = [await ended(), await ended(), await ended()].toSorted(([a], [b]) => a - b)
    expect(all).toEqual([first, computes, waiting].map(({ pid }) => [pid, KILLED] as const))
    expect(kernel.words[G.OverStatus]).toBe(KILLED)
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)

// A program that has said how it ends

interface LastWord {
  readonly as?: StartedAs
  /** Before its last word. */
  readonly prepare?: Prepare
  readonly says: readonly [index: number, ...args: readonly number[]]
  readonly status: number
  /** How often the page hears that its adapter has failed. */
  readonly refused?: number
}
const afterExec: StartedAs = { afterExec: true }
const begun: Prepare = (_, program) => begins(program)
const LAST_WORDS: Readonly<Record<string, LastWord>> = {
  "it has thrown": {
    prepare: begun,
    says: [Special.Ended, 0, FAULT],
    status: exited(FAULT),
  },
  "its stack was full": {
    prepare: begun,
    says: [Special.Ended, Signal.SEGV, FAULT],
    status: signaled(Signal.SEGV),
  },
  "it returned or called exit": { prepare: begun, says: [EXIT, STATUS], status: exited(STATUS) },
  "it called exit, and a signal is to be handled first": {
    async prepare(scene, program) {
      await begins(program)
      await isDue(scene, program)
    },
    says: [EXIT, STATUS],
    status: exited(STATUS),
  },
  "it called exit while it was stopped": {
    async prepare(scene, program) {
      await begins(program)
      await scene.stop(program)
    },
    says: [EXIT, STATUS],
    status: exited(STATUS),
  },
  "it has thrown while it was stopped": {
    async prepare(scene, program) {
      await begins(program)
      await scene.stop(program)
    },
    says: [Special.Ended, 0, FAULT],
    status: exited(FAULT),
  },
  "it called exit after it had jumped out of a signal handler": {
    async prepare(scene, program) {
      await begins(program)
      await handles(scene, program)
      program.depth = 0
    },
    says: [EXIT, STATUS],
    status: exited(STATUS),
  },
  "it has thrown after it had jumped out of a signal handler": {
    async prepare(scene, program) {
      await begins(program)
      await handles(scene, program)
      program.depth = 0
    },
    says: [Special.Ended, 0, FAULT],
    status: exited(FAULT),
  },
  "it called exit in a signal handler": {
    async prepare(scene, program) {
      await begins(program)
      await handles(scene, program)
    },
    says: [EXIT, STATUS],
    status: exited(STATUS),
  },
  "its adapter failed": { says: [Special.Refuses, 0], status: notStarted(ENOEXEC), refused: 1 },
  "it got no memory": { says: [Special.NoMemory], status: notStarted(ENOMEM) },
  "its adapter failed after exec": {
    as: afterExec,
    says: [Special.Refuses, 0],
    status: exited(CANNOT_START),
    refused: 1,
  },
  "it got no memory after exec": {
    as: afterExec,
    says: [Special.NoMemory],
    status: exited(CANNOT_START),
  },
}
type Order = (scene: Scene, program: Program, says: LastWord["says"]) => Promise<void>
const ORDERS: Readonly<Record<string, Order>> = {
  "is seen only after the loss": async ({ holdTurn, lose }, program, says) => {
    await holdTurn()
    program.ask(...says)
    lose(program)
    expect(program.isAnswered).toBe(false)
  },
  // It wakes for the page's message.
  "has not even rung, and the one who answers sleeps": async (scene, program, says) => {
    const { until, kernel, lose } = scene
    const doing = WORKER_BASE + LANES * W.WORDS + W.Doing
    await until("it sleeps", () => Atomics.load(kernel.words, doing) === (Doing.Sleep as number))
    program.askSilently(...says)
    lose(program)
  },
  // An answer can be that the program is gone, that it is to handle a signal first, or that it may write why it can't run.
  "was seen before the loss": async ({ until, isAsleep, lose }, program, says) => {
    program.ask(...says)
    await until("it is seen", () => program.isAnswered || isAsleep(program))
    lose(program)
  },
}
async function endAfter(
  scene: Scene,
  runner: number,
  order: Order,
  word: LastWord,
  isFirst = false,
) {
  const { as, prepare, says } = word
  const program = await scene.assign(runner, { ...as, isFirst })
  await prepare?.(scene, program)
  await order(scene, program, says)
  const status = await endOf(scene, program)
  return { status, refused: scene.refused.length }
}
for (const [when, order] of Object.entries(ORDERS)) {
  test(
    `a program ends as it has said, when that ${when}`,
    async () => {
      const scene = await open()
      const got: Record<string, unknown> = {}
      let before = 0
      for (const [runner, [what, word]] of Object.entries(LAST_WORDS).entries()) {
        const { status, refused } = await endAfter(scene, runner, order, word)
        got[what] = { status, refused: refused - before }
        before = refused
      }
      const right = Object.entries(LAST_WORDS).map(([what, { status, refused = 0 }]) => [
        what,
        { status, refused },
      ])
      expect(got).toEqual(Object.fromEntries(right))
      expect(auditKernel(scene.kernel)).toEqual([])
    },
    HANG_MS,
  )
  for (const [what, word] of Object.entries(LAST_WORDS))
    test(
      `a system ends as its process number 1 has said, when ${what}, and that ${when}`,
      async () => {
        const scene = await open()
        const { status, refused = 0 } = word
        expect(await endAfter(scene, 0, order, word, true)).toEqual({ status, refused })
        expect(auditKernel(scene.kernel)).toEqual([])
      },
      HANG_MS,
    )
}

/** What a program still does after it has said how it ends. */
const BEFORE_ITS_END: Readonly<Record<string, Omit<LastWord, "says"> & { prepare: Prepare }>> = {
  "makes a call in the handler that runs before": {
    async prepare(scene, program) {
      await begins(program)
      await exitsInHandler(scene, program)
    },
    status: exited(STATUS),
  },
  "makes one there that nobody has seen": {
    async prepare(scene, program) {
      await begins(program)
      await exitsInHandler(scene, program)
      await scene.holdTurn()
      program.ask(GROUP, 0)
    },
    status: exited(STATUS),
  },
  "returns from that handler": {
    async prepare(scene, program) {
      await begins(program)
      await exitsInHandler(scene, program)
      await scene.holdTurn()
      program.ask(Special.Handled, 0)
    },
    status: exited(STATUS),
  },
  "writes that it got no memory after exec": {
    as: afterExec,
    async prepare(scene, program) {
      expect(await program.call(Special.NoMemory)).toBe(Reply.Done)
      await scene.holdTurn()
      program.ask(GROUP, 0)
    },
    status: exited(CANNOT_START),
  },
}
test(
  "a program that has said how it ends does so, whatever it does before that",
  async () => {
    const scene = await open()
    const got: Record<string, number> = {}
    for (const [runner, [what, { as, prepare }]] of Object.entries(BEFORE_ITS_END).entries()) {
      const program = await scene.assign(runner, as)
      await prepare(scene, program)
      scene.lose(program)
      got[what] = await endOf(scene, program)
    }
    const right = Object.entries(BEFORE_ITS_END).map(([what, { status }]) => [what, status])
    expect(got).toEqual(Object.fromEntries(right))
    expect(auditKernel(scene.kernel)).toEqual([])
  },
  HANG_MS,
)
