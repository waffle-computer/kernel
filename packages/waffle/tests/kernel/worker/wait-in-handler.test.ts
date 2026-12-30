/** A thread waits for a word of its memory, and a signal handler runs that waits for another one. */
import { afterAll, expect, test } from "bun:test"
import {
  type BlockingImport,
  parkPlacement,
  type Placement,
  promisedWaits,
  type Seat,
} from "../../../kernel/abi/placement.ts"
import { threadImports } from "../../../kernel/threads/imports.ts"
import { Disposition, WaitResult } from "../../../kernel/tables/process.ts"
import { Signal } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { makeWorld, type World } from "../world.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile } from "../scene.ts"
import { auditKernel } from "../audit/kernel.ts"

// This tries objects and calls that only the core in TypeScript has. The file goes with that one.
await chooseForFile(afterAll, Core.TYPESCRIPT)

const [OUTER, INNER] = [64, 128] as const
const FOR_EVER = -1n
const ALL = 9
/** What the C library answers: whether it ran a handler. */
const [RAN_NONE, RAN] = [0, 1] as const

type Answer = number | Promise<number>
type Wait = (address: number, expected: number) => Answer
/** `whenAsleep`: one function for each time that the thread sleeps, which plays the other threads. */
interface Scene {
  readonly world: World
  readonly wait: Wait
  readonly whenAsleep: (() => void)[]
}
const wake = ({ kernel, seat }: World, address: number): number =>
  kernel.wakeAt(seat.proc.slot, address, ALL)
const interrupt = ({ kernel, seat }: World): void => void kernel.kill(seat.proc.pid, Signal.INT)
/** Somebody wakes `address` just before the thread has the lock the next time. */
function wakeBeforeLock(world: World, address: number): void {
  const { kernel } = world
  const { lock } = kernel
  kernel.lock = () => {
    kernel.lock = lock
    expect(wake(world, address)).toBe(1)
    kernel.lock()
  }
}
const claim = ({ kernel, seat }: World): void =>
  expect(kernel.claimSignal(seat.proc.slot)).toBe(Signal.INT)

const PLACEMENTS: Readonly<Record<string, (world: World, sleep: () => void) => Placement<Task>>> = {
  "that suspends": ({ calls }, sleep) => {
    const waits = promisedWaits(calls, async () => sleep())
    const blocking = (seat: Seat<Task>, spec: BlockingImport) =>
      ((a: number, b: number, timeout: bigint, d: number, e: number) =>
        waits.whole(seat, spec, a, b, Number(timeout), d, e)) as WebAssembly.ImportValue
    return { ...parkPlacement(calls, sleep), blocking }
  },
  "that parks": ({ calls }, sleep) => parkPlacement(calls, sleep),
}

for (const [how, place] of Object.entries(PLACEMENTS)) {
  const scene = (): Scene => {
    const world = makeWorld()
    const { calls, guest, kernel, seat } = world
    kernel.dispose(seat.proc.slot, Signal.INT, Disposition.Handle, false)
    seat.notes.push(calls.noteOf(seat))
    const whenAsleep: (() => void)[] = []
    const placement = place(world, () => {
      const next = whenAsleep.shift()
      if (!next) throw new Error("it sleeps, and nobody would wake it")
      next()
    })
    const make = threadImports(seat, guest, calls, placement)["runtime_proc.__waffle_wait32"]!
    const wait32 = make() as unknown as (...args: readonly unknown[]) => Answer
    return { world, whenAsleep, wait: (at, expected) => wait32(at, expected, FOR_EVER, 0) }
  }

  const isWokenWhere = async (isWokenBefore: boolean): Promise<void> => {
    const { world, wait, whenAsleep } = scene()
    let inner: number | undefined
    world.seat.dispatch = () => {
      claim(world)
      whenAsleep.push(() => {
        expect(wake(world, OUTER)).toBe(0)
        expect(wake(world, INNER)).toBe(1)
      })
      const answer = wait(INNER, 0)
      const end = (result: number): number => {
        inner = result
        return RAN
      }
      return typeof answer === "number" ? end(answer) : answer.then(end)
    }
    whenAsleep.push(() => {
      if (isWokenBefore) expect(wake(world, OUTER)).toBe(1)
      interrupt(world)
    })
    expect(await wait(OUTER, 0)).toBe(WaitResult.Woken)
    expect(inner).toBe(WaitResult.Woken)
    expect(whenAsleep).toEqual([])
    expect(auditKernel(world.kernel)).toEqual([])
  }
  test(`a thread ${how} is woken where its handler waits, and nowhere else`, () =>
    isWokenWhere(false))
  test(`the handler of a thread ${how} sleeps until its own wake-up, also when the thread was woken before`, () =>
    isWokenWhere(true))
  test(`the handler of a thread ${how} doesn't sleep when its word has changed`, async () => {
    const { world, wait, whenAsleep } = scene()
    let inner: Answer | undefined
    world.seat.dispatch = () => {
      claim(world)
      inner = wait(INNER, 1)
      return RAN
    }
    whenAsleep.push(() => interrupt(world))
    expect(await wait(OUTER, 0)).toBe(WaitResult.Woken)
    expect(inner).toBe(WaitResult.Changed)
  })
  const keepsWake = async (comes: (world: World) => void): Promise<void> => {
    const { world, wait, whenAsleep } = scene()
    // Another thread takes the signal first.
    world.seat.dispatch = () => {
      claim(world)
      return RAN_NONE
    }
    whenAsleep.push(() => comes(world))
    // Nobody wakes it a second time.
    expect(await wait(OUTER, 0)).toBe(WaitResult.Woken)
    expect(world.kernel.endWaitAt(world.seat.proc.slot)).toBe(false)
  }
  test(`a thread ${how} keeps the wake-up that came before a signal whose handler doesn't run`, () =>
    keepsWake((world) => {
      expect(wake(world, OUTER)).toBe(1)
      interrupt(world)
    }))
  test(`a thread ${how} keeps the wake-up that comes while it leaves its wait for a handler`, () =>
    keepsWake((world) => {
      interrupt(world)
      wakeBeforeLock(world, OUTER)
    }))
}
