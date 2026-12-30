/**
 * The browser ends the Worker of a program behind a lane. The test plays the program and the browser. The page's part and the Worker
 * that answers lanes are the real ones. Each test sets what comes first, and nothing waits for a time to pass.
 */
import { afterEach, expect, test } from "bun:test"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { Reply, Special, WINDOW_START } from "../../../kernel/lane/layout.ts"
import { INIT_PID, Over } from "../../../kernel/tables/apps.ts"
import {
  asleepAt,
  ChildNews,
  exited,
  G,
  P,
  Signal,
  signaled,
} from "../../../kernel/tables/layout.ts"
import { auditKernel } from "../audit/kernel.ts"
import {
  CLAIM,
  comes,
  EXIT,
  openPrograms,
  type Program,
  type Programs,
  SIGNAL,
  SUSPEND,
} from "./lane-programs.ts"
import { PageRunners } from "./page-runners.ts"

const HANG_MS = 30_000
/** One for which a program has a handler. */
const HANDLED = Signal.HUP
const STATUS = 3
const KILLED = signaled(Signal.KILL)

interface Scene extends Programs {
  /** The browser ends the Worker of this program, and the page tells the one that answers. */
  lose(program: Program): void
  /** Waits until this is so. */
  until(what: string, isSo: () => boolean): Promise<void>
  wordOf(program: Program, field: P): number
}
let close: (() => void) | undefined
afterEach(() => close?.())
async function open(): Promise<Scene> {
  const page = new PageRunners()
  const programs = await openPrograms({ between: page.between, wanted: page.wanted })
  const { kernel } = programs
  close = () => {
    page.close()
    programs.close()
  }
  return {
    ...programs,
    lose: ({ runner }) => page.lose(runner),
    async until(what, isSo) {
      if (!(await comes(isSo))) throw new Error(`never: ${what}`)
    },
    wordOf: ({ pid }, field) => kernel.proc(kernel.find(pid), field),
  }
}
/**
 * What the parent of this program hears from `wait`, for which it is the next one that is over. As process number 1 it has ended the
 * system too, with the same status. The page has heard all about it by then.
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

type Act = (scene: Scene, program: Program) => Promise<unknown> | void
/** Its adapter works, and then it does this. */
const begun =
  (act: Act): Act =>
  async (scene, program) => {
    expect(await program.call(Special.Begins)).toBe(Reply.Done)
    await act(scene, program)
  }
const waits: Act = async ({ until, wordOf }, program) => {
  program.ask(SUSPEND, 0)
  await until("it waits", () => wordOf(program, P.Asleep) === asleepAt(wordOf(program, P.Wake)))
}
/** Its parent could hear that it has stopped. Process number 1 goes on. */
const stops: Act = async ({ kill, until, wordOf }, program) => {
  kill(program.pid, Signal.STOP)
  if (program.pid === INIT_PID) return
  await until("it stands still", () => wordOf(program, P.News) === ChildNews.STOPPED)
}
/** What the C library does before it calls a handler. */
async function claims(program: Program): Promise<void> {
  expect(await program.call(CLAIM, WINDOW_START)).toBe(Reply.Done)
  expect(await program.call(SIGNAL, 0, SignalMode.CRITICAL_EXIT)).toBe(Reply.Done)
}
/** What a program does when its Worker is lost, and how it ends. */
const LOST: readonly (readonly [what: string, act: Act, status: number])[] = [
  ["has not said a word", () => {}, KILLED],
  ["computes", begun((_, program) => program.call(SIGNAL, 0, 0)), KILLED],
  ["waits for a signal", begun(waits), KILLED],
  [
    "handles a signal",
    begun(async (_, program) => {
      await program.call(SIGNAL, HANDLED, SignalMode.HANDLE)
      expect(await program.call(SIGNAL, HANDLED, SignalMode.RAISE)).toBe(Reply.Handle)
      await claims(program)
    }),
    KILLED,
  ],
  [
    "handles a signal before it exits",
    begun(async ({ kill, until }, program) => {
      await program.call(SIGNAL, HANDLED, SignalMode.HANDLE)
      kill(program.pid, HANDLED)
      await until("it is to handle a signal", () => program.isWanted)
      expect(await program.call(EXIT, STATUS)).toBe(Reply.Handle)
      await claims(program)
    }),
    KILLED,
  ],
  ["stopped while it computed", begun(stops), KILLED],
  [
    "stopped while it waited for a signal",
    begun(async (scene, program) => {
      await waits(scene, program)
      await stops(scene, program)
    }),
    KILLED,
  ],
  // Both can come at the same moment. Whichever is heard first decides, see `Turn`.
  [
    "exits, and the loss is heard first",
    begun(async ({ holdTurn }, program) => {
      await holdTurn()
      program.ask(EXIT, STATUS)
    }),
    KILLED,
  ],
  [
    "exits, and that is heard first",
    begun(async (_, program) => expect(await program.call(EXIT, STATUS)).toBe(Reply.Gone)),
    exited(STATUS),
  ],
]
for (const [what, act, status] of LOST)
  for (const isFirst of [false, true])
    test(
      `${isFirst ? "a system ends when its process number 1" : "a program ends when it"} loses its Worker: it ${what}`,
      async () => {
        const scene = await open()
        const program = await scene.assign(0, isFirst)
        expect(program.pid === INIT_PID).toBe(isFirst)
        await act(scene, program)
        scene.lose(program)
        expect(await endOf(scene, program)).toBe(status)
        expect(auditKernel(scene.kernel)).toEqual([])
      },
      HANG_MS,
    )
test(
  "all other programs end with a process number 1 whose Worker is lost",
  async () => {
    const scene = await open()
    const { begin, ended, kernel } = scene
    const first = await begin(0, true)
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
test(
  "an end that the kernel has recorded keeps its status when the Worker is lost after that",
  async () => {
    const scene = await open()
    const { begin, holdTurn, kernel, kill, lose, wordOf } = scene
    for (const [runner, act] of [() => {}, waits].entries()) {
      const program = await begin(runner)
      await act(scene, program)
      await holdTurn()
      kill(program.pid, Signal.TERM)
      expect(wordOf(program, P.Kill)).toBe(Signal.TERM)
      lose(program)
      expect(await endOf(scene, program)).toBe(signaled(Signal.TERM))
    }
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
