/** A request to start a program goes ahead of the call with everything it points to, or is refused before the kernel hears of it. */
import { afterEach, expect, test } from "bun:test"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { Guest } from "../../../kernel/abi/wire.ts"
import { Caller } from "../../../kernel/lane/caller.ts"
import {
  AHEAD_BYTES,
  makeBell,
  makeLane,
  Special,
  WINDOW_BYTES,
  WINDOW_START,
} from "../../../kernel/lane/layout.ts"
import { ASKED_WORDS, type Scripted } from "./scripted-end.ts"

const PROC = "runtime_proc"
const PAGES = 16
const OUTSIDE = PAGES * 65536 - 4
const E2BIG = 1
const EFAULT = 21
const ENOMEM = 48
const PID = 42
/** The words of the record: a path, arguments, an environment, and four more that may be 0. */
const RECORD_WORDS = 7
const RECORD_BYTES = RECORD_WORDS * 4
/** Places in the program's memory. */
const [RECORD, ARGV, ENVP, TEXTS] = [64, 256, 0x1000, 0x10000]
const A = 97
let worker: Worker | undefined
afterEach(() => worker?.terminate())

async function lane(ahead = 0) {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: PAGES }))
  const buffers = makeLane(makeBell())
  const caller = new Caller(buffers, guest)
  const imports = caller.imports([{ module: PROC, name: "spawn" }], NO_STRINGS, NO_STRINGS)
  const asked = new Int32Array(
    new SharedArrayBuffer(2 * ASKED_WORDS * Int32Array.BYTES_PER_ELEMENT),
  )
  worker = new Worker(new URL("./scripted-end.ts", import.meta.url))
  const ready = Promise.withResolvers<unknown>()
  worker.onmessage = ready.resolve
  worker.postMessage({
    lane: buffers,
    asked,
    answers: [{ result: ahead }, { result: PID }],
  } satisfies Scripted)
  await ready.promise
  let free = TEXTS
  /** A text of `bytes` letters and a NUL. */
  const text = (bytes: number): number => {
    const at = free
    guest.bytes.fill(A, at, at + bytes)
    free += bytes + 1
    return at
  }
  const words = (at: number, values: readonly number[]): number => {
    for (const [i, value] of values.entries()) guest.view.setUint32(at + i * 4, value, true)
    return at
  }
  const start = (path: number, argv: readonly number[], envp: readonly number[]): number => {
    words(RECORD, [path, words(ARGV, argv.concat(0)), words(ENVP, envp.concat(0)), 0, 0, 0, 0])
    const spawn = imports[PROC]!.spawn as unknown as (at: number, bytes: number) => number
    return spawn(RECORD, RECORD_BYTES)
  }
  const wasAsked = (): boolean => asked[0] === (Special.Ahead as number)
  const lengthInWindow = (at: number): number => caller.window.indexOf(0, at) - at
  return { caller, asked, text, start, wasAsked, lengthInWindow }
}

test("the kernel gets all texts, with pointers behind the window", async () => {
  const { caller, asked, text, start, lengthInWindow } = await lane()
  expect(start(text(9), [text(3), text(0), text(70_000)], [text(5)])).toBe(PID)
  // All of it was one piece, which is still there.
  const word = (at: number): number => {
    const value = caller.view.getUint32(at, true)
    return value === 0 ? 0 : value - WINDOW_BYTES + WINDOW_START
  }
  expect(asked.slice(ASKED_WORDS + 1, ASKED_WORDS + 3)).toEqual(
    Int32Array.of(WINDOW_BYTES, RECORD_BYTES),
  )
  const record = WINDOW_START
  const [argv, envp] = [word(record + 4), word(record + 8)]
  expect(lengthInWindow(word(record))).toBe(9)
  expect([0, 1, 2].map((i) => lengthInWindow(word(argv + i * 4)))).toEqual([3, 0, 70_000])
  expect([word(argv + 12), lengthInWindow(word(envp)), word(envp + 4)]).toEqual([0, 5, 0])
})
test("texts that are too long together are refused, and the next request is right", async () => {
  const { text, start, wasAsked } = await lane()
  const long = text(WINDOW_BYTES - 1)
  const half = Array<number>(AHEAD_BYTES / WINDOW_BYTES / 2).fill(long)
  expect(start(text(1), half.concat(half), [])).toBe(-E2BIG)
  expect(start(text(1), half, half)).toBe(-E2BIG)
  expect(wasAsked()).toBe(false)
  expect(start(text(1), [text(9)], [])).toBe(PID)
})
test("a request that finds no room is refused", async () => {
  const { asked, text, start } = await lane(ENOMEM)
  expect(start(text(1), [text(9)], [])).toBe(-ENOMEM)
  // It is no write, which could do without.
  expect(asked[4]).toBe(0)
})
test("a text outside the memory is a wrong address", async () => {
  const { text, start, wasAsked } = await lane()
  expect(start(text(1), [OUTSIDE + 8], [])).toBe(-EFAULT)
  expect(wasAsked()).toBe(false)
})
