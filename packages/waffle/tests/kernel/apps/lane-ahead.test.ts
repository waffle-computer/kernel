/** What programs behind lanes send ahead of their calls has one limit for all of them. The Worker that answers is the real one. */
import { afterEach, expect, test } from "bun:test"
import { ENOENT, ENOMEM, SignalMode } from "../../../kernel/abi/wire.ts"
import { AHEAD_BYTES, Reply, Special, WINDOW_START } from "../../../kernel/lane/layout.ts"
import { Signal } from "../../../kernel/tables/layout.ts"
import {
  CLAIM,
  EXEC,
  GROUP,
  openPrograms,
  type Program,
  type Programs,
  SIGNAL,
  SUSPEND,
} from "./lane-programs.ts"

/** So many of the longest requests have room. */
const LONGEST = 4
const EXEC_BYTES = 12
const INFO = WINDOW_START + BigUint64Array.BYTES_PER_ELEMENT
let programs: Programs | undefined
afterEach(() => programs?.close())

/** The first bytes of the longest request. Answers 0, or why there is no room. */
async function sends(program: Program): Promise<number> {
  expect(await program.call(Special.Ahead, 0, 8, AHEAD_BYTES, 0)).toBe(Reply.Done)
  return program.result
}
/** Asks for a program that isn't there, in a request that fits into the window. Answers what it is told. */
async function startsNothing(program: Program): Promise<number> {
  const [record, path] = [WINDOW_START, WINDOW_START + EXEC_BYTES]
  const { window } = program
  new Uint8Array(window.buffer, path).set(new TextEncoder().encode("/not/there\0"))
  for (const [i, pointer] of [path, 0, 0].entries()) window.setUint32(record + i * 4, pointer, true)
  expect(await program.call(EXEC, record, EXEC_BYTES)).toBe(Reply.Done)
  return program.result
}
test("handlers inside each other can't have more than that, and the end of the program gives all of it back", async () => {
  programs = await openPrograms()
  const { begin, kill, ended } = programs
  const program = await begin(0)
  await program.call(SIGNAL, Signal.INT, SignalMode.HANDLE)
  for (let inside = 0; inside < LONGEST; inside++) {
    expect(await sends(program)).toBe(0)
    program.window.setBigUint64(WINDOW_START, 0n, true)
    program.ask(SUSPEND, WINDOW_START, BigUint64Array.BYTES_PER_ELEMENT)
    kill(program.pid, Signal.INT)
    expect(await program.reply()).toBe(Reply.Handle)
    program.depth++
    // As a dispatcher does it, so that the next one may come while this handler runs.
    await program.call(CLAIM, INFO)
    await program.call(SIGNAL, 0, SignalMode.CRITICAL_EXIT)
  }
  expect(await sends(program)).toBe(ENOMEM)
  const other = await begin(1)
  expect(await sends(other)).toBe(ENOMEM)
  // A short request needs nothing of that.
  expect(await startsNothing(other)).toBe(-ENOENT)
  kill(program.pid)
  program.ask(SIGNAL, 0, 0)
  expect((await ended())[0]).toBe(program.pid)
  expect(await sends(other)).toBe(0)
})
test("bytes ahead are given back with the program's next call, whatever that is", async () => {
  programs = await openPrograms()
  const first = await programs.begin(0)
  expect(await sends(first)).toBe(0)
  await first.call(GROUP, 0)
  for (let runner = 1; runner <= LONGEST; runner++)
    expect(await sends(await programs.begin(runner))).toBe(0)
  expect(await sends(first)).toBe(ENOMEM)
})
