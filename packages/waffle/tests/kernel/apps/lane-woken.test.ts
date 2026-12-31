/**
 * A program behind a lane that is woken before each of its waits begins. Its call goes on for ever then, in the Worker that answers
 * all of them, and the others still have their turn.
 */
import { afterEach, expect, test } from "bun:test"
import { Reply, WINDOW_START } from "../../../kernel/lane/layout.ts"
import { asleepAt, P, ProcState, Signal, signaled } from "../../../kernel/tables/layout.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { auditKernel } from "../audit/kernel.ts"
import {
  comes,
  MASK,
  openPrograms,
  type Program,
  type Programs,
  SET_TIMER,
  SIGNAL,
  SUSPEND,
} from "./lane-programs.ts"

const HANG_MS = 30_000
/** Far more often than the program is woken while the Worker comes to another one. */
const MANY_WAKES = 1000
/** Seconds and microseconds, for later rings and for the first: again by the time that anybody looks. */
const ALWAYS_DUE = [0n, 1n, 0n, 1n]
const REAL_TIME = 0
const NOBODY_ASKS = 0

let programs: Programs | undefined
afterEach(() => programs?.close())

interface Scene extends Programs {
  /** Its alarm is always due, and it holds that signal back. */
  readonly woken: Program
  readonly other: Program
  word(program: Program, field: P): number
  /**
   * `woken` begins to wait, and `act` comes before its first wait is over. Answers whether this is so by the time that it was woken
   * many times more. No time is measured.
   */
  isSoon(act: () => void, isSo: () => boolean): Promise<boolean>
}
async function openScene(): Promise<Scene> {
  const scene = (programs = await openPrograms())
  const { begin, kernel, beforeAnswer } = scene
  const other = await begin(0)
  const woken = await begin(1)
  const word: Scene["word"] = ({ pid }, field) => kernel.proc(kernel.find(pid), field)
  woken.window.setBigUint64(WINDOW_START, 1n << BigInt(Signal.ALRM - 1), true)
  expect(await woken.call(MASK, MaskChange.Set, WINDOW_START, NOBODY_ASKS)).toBe(Reply.Done)
  for (const [i, value] of ALWAYS_DUE.entries())
    woken.window.setBigInt64(WINDOW_START + i * BigInt64Array.BYTES_PER_ELEMENT, value, true)
  expect(await woken.call(SET_TIMER, REAL_TIME, WINDOW_START, NOBODY_ASKS)).toBe(Reply.Done)
  const isSoon: Scene["isSoon"] = async (act, isSo) => {
    let before = 0
    await beforeAnswer(
      () => woken.ask(SUSPEND, 0, 0),
      () => {
        act()
        before = word(woken, P.Wake)
      },
    )
    for (;;) {
      // First, because this thread may stand still between the two.
      const isLate = word(woken, P.Wake) - before >= MANY_WAKES
      if (isSo()) return true
      if (isLate) return false
      await Bun.sleep(0)
    }
  }
  return { ...scene, woken, other, word, isSoon }
}
async function endWoken({ woken, kill, ended, kernel }: Scene): Promise<void> {
  expect(woken.isAnswered).toBe(false)
  kill(woken.pid)
  expect(await ended()).toEqual([woken.pid, signaled(Signal.KILL)])
  expect(auditKernel(kernel)).toEqual([])
}

/** What the other program does by the time that it is killed. */
const DOES: Readonly<Record<string, (scene: Scene) => Promise<void>>> = {
  computes: async () => {},
  "waits for a signal": async ({ other, word }) => {
    other.ask(SUSPEND, 0, 0)
    expect(await comes(() => word(other, P.Asleep) === asleepAt(word(other, P.Wake)))).toBe(true)
  },
}
for (const [what, begins] of Object.entries(DOES))
  test(
    `one that ${what} ends when it is killed`,
    async () => {
      const scene = await openScene()
      const { other, word, kill, ended, isSoon } = scene
      await begins(scene)
      const isOver = (): boolean => word(other, P.State) === (ProcState.Zombie as number)
      expect(await isSoon(() => kill(other.pid), isOver)).toBe(true)
      expect(await ended()).toEqual([other.pid, signaled(Signal.KILL)])
      await endWoken(scene)
    },
    HANG_MS,
  )
test(
  "one that makes a call has its answer",
  async () => {
    const scene = await openScene()
    const { other, kill, ended, isSoon } = scene
    expect(
      await isSoon(
        () => other.ask(SIGNAL, 0, 0),
        () => other.isAnswered,
      ),
    ).toBe(true)
    expect(await other.reply()).toBe(Reply.Done)
    kill(other.pid)
    expect(await ended()).toEqual([other.pid, signaled(Signal.KILL)])
    await endWoken(scene)
  },
  HANG_MS,
)
