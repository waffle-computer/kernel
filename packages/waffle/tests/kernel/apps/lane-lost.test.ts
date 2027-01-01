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
import { testSteps } from "../scene.ts"
import { newWorker } from "../world.ts"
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
/** Long enough for something that should not happen. */
const SETTLE_MS = 40
/** The number of a Worker that no program has. */
const SENDER = 3
const KILLED = signaled(Signal.KILL)

interface Scene extends Programs {
  /** The browser ends the Worker of this program, and the page tells the one that answers. */
  lose(program: Program): void
  /** The page ends it, and the browser only when it loses it. */
  endSlowly(program: Program): void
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
    endSlowly: ({ runner }) => page.endSlowly(runner),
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
const untilAsleep: Act = ({ until, wordOf }, program) =>
  until("it waits", () => wordOf(program, P.Asleep) === asleepAt(wordOf(program, P.Wake)))
const waits: Act = async (scene, program) => {
  program.ask(SUSPEND, 0)
  await untilAsleep(scene, program)
}
/** Its Worker had no memory for it, and will be told when to ask again. */
const lacksMemory: Act = async (scene, program) => {
  program.ask(Special.NoMemory)
  await untilAsleep(scene, program)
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
  ["waits for memory", lacksMemory, KILLED],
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
  "a program that waits for memory ends at once when somebody kills it",
  async () => {
    const scene = await open()
    const program = await scene.assign(0)
    await lacksMemory(scene, program)
    scene.kill(program.pid, Signal.KILL)
    expect(await endOf(scene, program)).toBe(KILLED)
    expect(auditKernel(scene.kernel)).toEqual([])
  },
  HANG_MS,
)
test(
  "a Worker that the page has ended counts until the browser has let it go",
  async () => {
    const { begin, endSlowly, lose, kernel, until } = await open()
    const [slow, alone] = [await begin(0), await begin(1)]
    const leaving = (): number => kernel.words[G.Leaving]!
    endSlowly(slow)
    await Bun.sleep(SETTLE_MS)
    expect(leaving()).toBe(1)
    lose(slow)
    await until("it is gone", () => leaving() === 0)
    // The browser has ended this one before the page knew of it.
    lose(alone)
    await Bun.sleep(SETTLE_MS)
    expect(leaving()).toBe(0)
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
    const computes: Act = () => {}
    const orders = [computes, waits].flatMap((act) => [
      { act, isStopped: false },
      { act, isStopped: true },
    ])
    for (const [runner, { act, isStopped }] of orders.entries()) {
      const program = await begin(runner)
      await act(scene, program)
      await holdTurn()
      kill(program.pid, Signal.INT)
      if (isStopped) kill(program.pid, Signal.STOP)
      expect(wordOf(program, P.Kill)).toBe(Signal.INT)
      lose(program)
      expect(await endOf(scene, program)).toBe(signaled(Signal.INT))
    }
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
/** One that waits, whose end is in its row when its Worker is lost. The Worker that answers has read that, and wakes its call. */
async function endsWhileItWakes(
  scene: Scene,
  send: (program: Program) => void,
  act: (program: Program) => unknown,
): Promise<number> {
  const { begin, holdTurn, kernel, lose, whileItWakes, wordOf } = scene
  const program = await begin(0)
  await waits(scene, program)
  await holdTurn()
  send(program)
  expect(wordOf(program, P.Kill)).toBe(Signal.INT)
  await whileItWakes(
    () => lose(program),
    () => act(program),
  )
  const status = await endOf(scene, program)
  expect(auditKernel(kernel)).toEqual([])
  return status
}
test(
  "a program without a Worker ends although a stop comes right before its call is woken",
  async () => {
    const scene = await open()
    const { kill } = scene
    const status = await endsWhileItWakes(
      scene,
      ({ pid }) => kill(pid, Signal.INT),
      ({ pid }) => kill(pid, Signal.STOP),
    )
    expect(status).toBe(signaled(Signal.INT))
  },
  HANG_MS,
)
/** Sends the signal from a Worker that is lost once it is written down. Whoever recovers that Worker takes the signal back. */
function sendsAndIsLost({ kernel, wordOf }: Scene, program: Program, signal: Signal): void {
  const words = new Int32Array(kernel.memory)
  const lost = new Error("its Worker ends here")
  let then: Int32Array | undefined
  const { signals } = newWorker(kernel.memory, kernel.at, SENDER, [], () => {
    if (then || wordOf(program, P.Kill) !== signal) return
    then = words.slice()
    throw lost
  })
  expect(() => signals.kill(program.pid, signal)).toThrow(lost)
  // It would tidy up after an error. One that is lost doesn't.
  words.set(then!)
}
testSteps(
  "a program without a Worker ends although the signal that ended it is taken back before its call is woken",
  async () => {
    const scene = await open()
    const { kernel } = scene
    const status = await endsWhileItWakes(
      scene,
      (program) => sendsAndIsLost(scene, program, Signal.INT),
      async (program) => {
        expect((await kernel.recover(SENDER)).heldLock).toBe(true)
        expect(scene.wordOf(program, P.Kill)).toBe(0)
      },
    )
    // The signal can count or not. Either way the program ends.
    expect([signaled(Signal.INT), KILLED]).toContain(status)
  },
  HANG_MS,
)
