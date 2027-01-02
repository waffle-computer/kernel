/** A request to start a program goes to the kernel with everything it points to, or is refused before the kernel hears of it. */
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
const MOST_CALLS = 4
/** The number of the program's only import, and what is there when nothing was asked. */
const [SPAWN, NOTHING] = [0, -99]
/** The words of the record: a path, arguments, an environment, and four more that may be 0. */
const RECORD_WORDS = 7
const RECORD_BYTES = RECORD_WORDS * 4
/** Places in the program's memory. */
const [RECORD, ARGV, ENVP, TEXTS] = [64, 256, 0x1000, 0x10000]
const A = 97
let worker: Worker | undefined
afterEach(() => worker?.terminate())

async function lane(...answers: readonly number[]) {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: PAGES }))
  const buffers = makeLane(makeBell())
  const caller = new Caller(buffers, guest)
  const imports = caller.imports([{ module: PROC, name: "spawn" }], NO_STRINGS, NO_STRINGS)
  const asked = new Int32Array(
    new SharedArrayBuffer(MOST_CALLS * ASKED_WORDS * Int32Array.BYTES_PER_ELEMENT),
  ).fill(NOTHING)
  worker = new Worker(new URL("./scripted-end.ts", import.meta.url))
  const ready = Promise.withResolvers<unknown>()
  worker.onmessage = ready.resolve
  worker.postMessage({
    lane: buffers,
    asked,
    answers: answers.map((result) => ({ result })),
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
  /** The first two things that the kernel's end was asked. */
  const calls = (): number[] => [asked[0]!, asked[ASKED_WORDS]!]
  const lengthInWindow = (at: number): number => caller.window.indexOf(0, at) - at
  return { caller, asked, text, start, calls, lengthInWindow }
}

test("the kernel gets all texts of a request that fits into the window there, and is asked nothing else", async () => {
  const { caller, asked, text, start, calls, lengthInWindow } = await lane(PID)
  expect(start(text(9), [text(3), text(0), text(70_000)], [text(5)])).toBe(PID)
  expect(calls()).toEqual([SPAWN, NOTHING])
  expect(asked.slice(1, 3)).toEqual(Int32Array.of(WINDOW_START, RECORD_BYTES))
  const word = (at: number): number => caller.view.getUint32(at, true)
  const record = WINDOW_START
  const [argv, envp] = [word(record + 4), word(record + 8)]
  expect(lengthInWindow(word(record))).toBe(9)
  expect([0, 1, 2].map((i) => lengthInWindow(word(argv + i * 4)))).toEqual([3, 0, 70_000])
  expect([word(argv + 12), lengthInWindow(word(envp)), word(envp + 4)]).toEqual([0, 5, 0])
})
test("texts that are too long together are refused, and the next request is right", async () => {
  const { text, start, calls } = await lane(PID)
  const long = text(WINDOW_BYTES - 1)
  const half = Array<number>(AHEAD_BYTES / WINDOW_BYTES / 2).fill(long)
  expect(start(text(1), half.concat(half), [])).toBe(-E2BIG)
  expect(start(text(1), half, half)).toBe(-E2BIG)
  expect(calls()).toEqual([NOTHING, NOTHING])
  expect(start(text(1), [text(9)], [])).toBe(PID)
})
test("a longer request goes ahead of the call, and is refused when it finds no room", async () => {
  const { asked, text, start, calls } = await lane(ENOMEM, 0, 0, PID)
  const half = text(WINDOW_BYTES / 2)
  expect(start(text(1), [half, half], [])).toBe(-ENOMEM)
  expect(calls()).toEqual([Special.Ahead, NOTHING])
  // It is no write, which could do without.
  expect(asked[4]).toBe(0)
  expect(start(text(1), [half, half], [])).toBe(PID)
  const last = 3 * ASKED_WORDS
  expect(asked.slice(last, last + 3)).toEqual(Int32Array.of(SPAWN, WINDOW_BYTES, RECORD_BYTES))
})
test("a text outside the memory is a wrong address", async () => {
  const { text, start, calls } = await lane(PID)
  expect(start(text(1), [OUTSIDE + 8], [])).toBe(-EFAULT)
  expect(calls()).toEqual([NOTHING, NOTHING])
})
