/**
 * The program's end of a lane reads a list of buffers once, though a signal handler changes it while the call waits. And
 * it refuses by itself what the kernel's end never sees.
 */
import { afterEach, expect, test } from "bun:test"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { EFAULT, EINVAL, Guest } from "../../../kernel/abi/wire.ts"
import { Caller } from "../../../kernel/lane/caller.ts"
import { makeBell, makeLane, WINDOW_BYTES } from "../../../kernel/lane/layout.ts"
import type { Answering } from "./lane-answers.ts"

const WASI = "wasi_snapshot_preview1"
const [LIST, OUT, MINE, OTHER] = [64, 128, 0x10000, 0x60000]
const PAGES = 16
const FD = 3
const ANSWER = 7
let worker: Worker | undefined
afterEach(() => worker?.terminate())

async function lane() {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: PAGES }))
  const buffers = makeLane(makeBell())
  const caller = new Caller(buffers, guest)
  const texts = new Uint8Array(new SharedArrayBuffer(16))
  const names = [
    "fd_read",
    "fd_write",
    "poll_oneoff",
    "args_sizes_get",
    "args_get",
    "random_get",
    "clock_time_get",
  ]
  const imports = caller.imports(
    names.map((name) => ({ module: WASI, name })),
    { bytes: new Uint8Array([0x61, 0]), count: 1 },
    NO_STRINGS,
  )
  worker = new Worker(new URL("./lane-answers.ts", import.meta.url))
  const ready = Promise.withResolvers<unknown>()
  worker.onmessage = ready.resolve
  worker.postMessage({ lane: buffers, texts, answered: ANSWER } satisfies Answering)
  await ready.promise
  const list = (...words: number[]): void =>
    guest.bytes.set(new Uint8Array(Uint32Array.from(words).buffer), LIST)
  const make = (name: string, ...args: (number | bigint)[]): number =>
    (imports[WASI]![name] as unknown as (...args: (number | bigint)[]) => number)(...args)
  const call = (name: string, count: number): number => make(name, FD, LIST, count, OUT)
  return { guest, caller, texts, list, call, make }
}

test("a read fills the buffers that it was given", async () => {
  const { guest, caller, list, call } = await lane()
  list(MINE, 10, MINE + 100, 10)
  caller.dispatch = () => {
    list(OTHER, 1, OTHER + 100, 19)
    return 0
  }
  expect(call("fd_read", 2)).toBe(0)
  expect(guest.view.getUint32(OUT, true)).toBe(20)
  const filled = (at: number): number =>
    guest.bytes.subarray(at, at + 200).filter((byte) => byte === ANSWER).length
  expect([filled(MINE), filled(OTHER)]).toEqual([20, 0])
})
test("a write that is larger than the window goes on with the bytes that it was given", async () => {
  const { guest, caller, texts, list, call } = await lane()
  const length = WINDOW_BYTES * 2
  guest.bytes.fill(1, MINE, MINE + length)
  guest.bytes.fill(2, OTHER, OTHER + length)
  list(MINE, length)
  caller.dispatch = () => {
    list(OTHER, length)
    return 0
  }
  expect(call("fd_write", 1)).toBe(0)
  expect(guest.view.getUint32(OUT, true)).toBe(length)
  expect(Array.from(texts.subarray(0, 4))).toEqual([1, 1, 1, 0])
})
test("an answer needs a place in memory, and a clock must be one of the four", async () => {
  const { guest, list, make } = await lane()
  const across = guest.bytes.length - 2
  expect([0, 1, 2, 3, 4, -1].map((clock) => make("clock_time_get", clock, 0n, OUT))).toEqual(
    [0, 0, 0, 0].concat(EINVAL, EINVAL),
  )
  expect(make("clock_time_get", 0, 0n, across)).toBe(EFAULT)
  expect(make("args_sizes_get", across, OUT)).toBe(EFAULT)
  expect(make("args_sizes_get", OUT, across)).toBe(EFAULT)
  list(MINE, 10)
  expect(make("fd_read", FD, LIST, 1, across)).toBe(EFAULT)
  expect(guest.view.getUint8(MINE)).toBe(0)
  expect(make("fd_write", FD, LIST, 1, across)).toBe(EFAULT)
})
test("an address outside the memory is EFAULT for every call that looks at it here", async () => {
  const { list, make } = await lane()
  const END = PAGES * 65536
  for (const bad of [END - 1, END, 0x7fffffff, -4, -1]) {
    const calls: readonly (readonly [name: string, ...args: number[]])[] = [
      ["fd_read", FD, bad, 1, OUT],
      ["fd_read", FD, LIST, 1, bad],
      ["fd_read", FD, LIST, 2, OUT],
      ["fd_write", FD, LIST, 1, bad],
      ["fd_write", FD, LIST, 2, OUT],
      ["poll_oneoff", bad, OUT, 1, OUT],
      ["poll_oneoff", LIST, bad, 1, OUT],
      ["poll_oneoff", LIST, OUT, 1, bad],
      ["args_sizes_get", bad, OUT],
      ["args_sizes_get", OUT, bad],
      ["args_get", bad, OUT],
      ["args_get", OUT, bad],
      ["random_get", bad, 8],
    ]
    list(MINE, 4, bad, 4)
    for (const [name, ...args] of calls)
      expect([name, args, make(name, ...args)]).toEqual([name, args, EFAULT])
  }
})
