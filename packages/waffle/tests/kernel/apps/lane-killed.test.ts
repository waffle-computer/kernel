/**
 * A program behind a lane is killed while the Worker that answers has a call of it. Its own Worker is gone by then, so it makes no
 * other call, in which that Worker would hear of its end. The test plays the program, and nothing waits for a time to pass.
 */
import { afterEach, expect, test } from "bun:test"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { Reply, WINDOW_START } from "../../../kernel/lane/layout.ts"
import { Signal, signaled } from "../../../kernel/tables/layout.ts"
import { auditKernel } from "../audit/kernel.ts"
import {
  openPrograms,
  type Program,
  type Programs,
  READ,
  SIGNAL,
  SUSPEND,
} from "./lane-programs.ts"

const HANG_MS = 30_000
/** One for which a program has a handler. */
const HANDLED = Signal.HUP
/** The program has no such descriptor. */
const NOT_OPEN = 99
/** The core in Rust makes a longer read on a stack that can wait, and answers it later although it doesn't wait. */
const SHORT_BYTES = 4096
const PIECE_BYTES = 8
const BUFFER = WINDOW_START + PIECE_BYTES

let programs: Programs | undefined
afterEach(() => programs?.close())

/** Prepares a program for a call, and answers what makes that call. */
type Prepares = (scene: Programs, program: Program) => Promise<() => void>
const reads =
  (bytes: number): Prepares =>
  async (_, program) => {
    program.window.setUint32(WINDOW_START, BUFFER, true)
    program.window.setUint32(WINDOW_START + PIECE_BYTES / 2, bytes, true)
    const args = [NOT_OPEN, WINDOW_START, 1, BUFFER + bytes]
    expect(await program.call(READ, ...args)).toBe(Reply.Done)
    return () => program.ask(READ, ...args)
  }
const CALLS: Readonly<Record<string, Prepares>> = {
  "a call that is done at once": async (_, program) => () => program.ask(SIGNAL, 0, 0),
  "a short read": reads(SHORT_BYTES),
  "a long read": reads(SHORT_BYTES + 1),
  "a wait that ends for a signal which the C library has put off": async ({ kill }, program) => {
    await program.call(SIGNAL, HANDLED, SignalMode.HANDLE)
    await program.call(SIGNAL, 0, SignalMode.CRITICAL_ENTER)
    kill(program.pid, HANDLED)
    expect(await program.call(SUSPEND, 0)).toBe(Reply.Done)
    return () => program.ask(SUSPEND, 0)
  },
  "the first call after a jump out of a signal handler": async (_, program) => {
    await program.call(SIGNAL, HANDLED, SignalMode.HANDLE)
    expect(await program.call(SIGNAL, HANDLED, SignalMode.RAISE)).toBe(Reply.Handle)
    program.depth = 0
    return () => program.ask(SIGNAL, 0, 0)
  },
}
/** Makes the call, and kills the program at this point of it. */
type Kills = (scene: Programs, ask: () => void, kill: () => void, program: Program) => Promise<void>
const POINTS: Readonly<Record<string, Kills>> = {
  "before it is made": async ({ holdTurn, beforeCall }, ask, kill) => {
    await holdTurn()
    await beforeCall(ask, kill)
  },
  "before it is answered": ({ beforeAnswer }, ask, kill) => beforeAnswer(ask, kill),
  "once it is answered": async ({ holdTurn, endTurn }, ask, kill, program) => {
    ask()
    expect(await program.reply()).toBe(Reply.Done)
    await holdTurn()
    kill()
    endTurn()
  },
}
for (const [what, prepare] of Object.entries(CALLS))
  for (const [when, killAt] of Object.entries(POINTS))
    test(
      `a program that is killed in its last call ends: ${what}, ${when}`,
      async () => {
        const scene = (programs = await openPrograms())
        const { begin, ended, kernel, kill } = scene
        const program = await begin(0)
        const ask = await prepare(scene, program)
        await killAt(scene, ask, () => kill(program.pid), program)
        expect(await ended()).toEqual([program.pid, signaled(Signal.KILL)])
        expect(auditKernel(kernel)).toEqual([])
      },
      HANG_MS,
    )
