/** The program's end of a lane reads a list of buffers once, though a signal handler changes it while the call waits. */
import { afterEach, expect, test } from "bun:test"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { Guest } from "../../../kernel/abi/wire.ts"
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
  const imports = caller.imports(
    [
      { module: WASI, name: "fd_read" },
      { module: WASI, name: "fd_write" },
    ],
    NO_STRINGS,
    NO_STRINGS,
  )
  worker = new Worker(new URL("./lane-answers.ts", import.meta.url))
  const ready = Promise.withResolvers<unknown>()
  worker.onmessage = ready.resolve
  worker.postMessage({ lane: buffers, texts, answered: ANSWER } satisfies Answering)
  await ready.promise
  const list = (...words: number[]): void =>
    guest.bytes.set(new Uint8Array(Uint32Array.from(words).buffer), LIST)
  const call = (name: string, count: number): number =>
    (imports[WASI]![name] as unknown as (...args: number[]) => number)(FD, LIST, count, OUT)
  return { guest, caller, texts, list, call }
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
