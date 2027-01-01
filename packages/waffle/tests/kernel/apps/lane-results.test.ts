/** A signal handler that runs before a call returns behind a lane: whether the call is over by then, and what it has told. */
import { afterEach, expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { Reply, WINDOW_START } from "../../../kernel/lane/layout.ts"
import { Signal } from "../../../kernel/tables/layout.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import {
  MASK,
  openPrograms,
  type Program,
  type Programs,
  SIGNAL,
  SUSPEND,
} from "./lane-programs.ts"

const BEFORE = WINDOW_START + BigUint64Array.BYTES_PER_ELEMENT
const NOBODY_ASKS = 0
const ONLY = 1n << BigInt(Signal.INT - 1)

let programs: Programs | undefined
afterEach(() => programs?.close())
/** It catches a signal, holds it back, and one waits. */
async function begin(): Promise<Program> {
  programs = await openPrograms()
  const program = await programs.begin(0)
  expect(await program.call(SIGNAL, Signal.INT, SignalMode.HANDLE)).toBe(Reply.Done)
  program.window.setBigUint64(WINDOW_START, ONLY, true)
  expect(await program.call(MASK, MaskChange.Set, WINDOW_START, NOBODY_ASKS)).toBe(Reply.Done)
  programs.kill(program.pid, Signal.INT)
  return program
}

test("a call that is over says its result before a handler runs, and has told the rest", async () => {
  const program = await begin()
  program.window.setBigUint64(WINDOW_START, 0n, true)
  expect(await program.call(MASK, MaskChange.Set, WINDOW_START, BEFORE)).toBe(Reply.Handle)
  expect(program.result).toBe(0)
  expect(program.window.getBigUint64(BEFORE, true)).toBe(ONLY)
})
test("a call that waits says so before a handler runs", async () => {
  const program = await begin()
  program.window.setBigUint64(WINDOW_START, 0n, true)
  expect(await program.call(SUSPEND, WINDOW_START, BigUint64Array.BYTES_PER_ELEMENT)).toBe(
    Reply.Handle,
  )
  expect(program.result).toBe(BLOCK)
})
