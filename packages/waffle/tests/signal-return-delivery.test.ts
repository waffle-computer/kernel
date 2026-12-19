import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { SUCCESS } from "../core/control/errno.js"
import { Wasi } from "../core/index.js"
import { createRuntime, type Runtime } from "../index.js"
import { requestSignal, takeSignal } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import {
  CALL_CASES,
  CallThread,
  compileBlockedCall,
  compileCallCases,
  compileCallInHandler,
  compileJumpedOpen,
  compileQuietMaskRead,
  compileRestartingOpen,
  decodeCallCases,
  JUMPED_RESULT,
  type CallOutcome,
} from "./fixtures/signal-return-guests.js"
import { dispatcherOf, transport, viewOf } from "./fixtures/signal-return-host.js"
import { TestVfs } from "./vfs-test-fs.js"

// As on Linux, a handler for a signal that is pending as a system call returns runs first, whatever
// the call is and whether it succeeds, and the call keeps its result. The call is the import: a
// signal that arrives after it returned to libc waits for the next delivery point.

const HANG_CAP_MS = 60_000
let runtime: Runtime | undefined
let installed = 0

beforeAll(async () => {
  runtime = createRuntime({ filesystem: { storage: "memory" } })
  await runtime.filesystem.writeFile("/file", new Uint8Array(1))
})
afterAll(async () => {
  await runtime?.dispose()
})

/** Runs `bytes` and returns what it wrote. */
async function run(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const path = `/bin/signal-return-${installed++}`
  await installPrograms(runtime!, [
    defineProgramPackage({ name: path, programs: [{ path, source: async () => bytes }] }),
  ])
  const chunks: Uint8Array[] = []
  const handle = runtime!.spawn(path, [], {
    deadlineMs: HANG_CAP_MS,
    stdout: { onChunk: (chunk) => void chunks.push(chunk.slice()) },
  })
  expect((await handle.result).exit).toEqual({ kind: "exited", code: 0, status: 0 })
  return new Uint8Array(Buffer.concat(chunks))
}

async function runWords(bytes: Uint8Array<ArrayBuffer>): Promise<number[]> {
  const output = await run(bytes)
  return Array.from(new Int32Array(output.buffer, output.byteOffset, output.byteLength / 4))
}

function registerCalls(thread: CallThread) {
  let outcomes: readonly CallOutcome[] = []
  beforeAll(async () => {
    outcomes = decodeCallCases(await run(await compileCallCases(thread)))
  }, HANG_CAP_MS)
  for (const { name, result } of CALL_CASES) {
    test(`the handler runs before ${name} returns`, () => {
      const outcome = outcomes.find((entry) => entry.name === name)!
      expect(outcome.runs).toBe(1)
      if (result === undefined) expect(outcome.result).toBeGreaterThanOrEqual(0)
      else expect(outcome.result).toBe(result)
    })
  }
}

for (const thread of Object.values(CallThread)) {
  describe(`on the ${thread} thread`, () => registerCalls(thread))
}

test("a signal that arrives during a successful stat runs its handler before stat returns", async () => {
  const signals = transport()
  const dispatcher = dispatcherOf(viewOf(signals))
  const fs = new TestVfs()
  fs.writeFile("/file", "x")
  const stat = fs.stat.bind(fs)
  let arrived = 0
  fs.stat = (handle) => {
    if (arrived++ === 0) requestSignal(signals, Signal.SIGINT, true)
    return stat(handle)
  }
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    stdout() {},
    stderr() {},
    sleep() {},
    signalDispatcher: dispatcher,
  })
  const memory = new WebAssembly.Memory({ initial: 1 })
  wasi.bindMemory(memory)
  const module = new WebAssembly.Module(
    await compileWat(
      "stat-import.wat",
      `(module (import "wasi_snapshot_preview1" "path_filestat_get"
        (func (param i32 i32 i32 i32 i32) (result i32))))`,
    ),
  )
  const pathFilestatGet = wasi.imports(module).wasi_snapshot_preview1!.path_filestat_get as (
    ...args: number[]
  ) => number
  const path = new TextEncoder().encode("file")
  new Uint8Array(memory.buffer).set(path, 0)
  const out = 64
  const sizeAt = out + 32
  let sizeInHandler: bigint | undefined
  dispatcher.bind(() => {
    expect(takeSignal(signals.signalState, signals.interrupt)).toBe(Signal.SIGINT)
    sizeInHandler = new DataView(memory.buffer).getBigUint64(sizeAt, true)
    return 1
  })

  expect(pathFilestatGet(3, 1, 0, path.length, out)).toBe(SUCCESS)
  expect(arrived).toBeGreaterThan(0)
  // The handler already sees the whole answer.
  expect(sizeInHandler).toBe(1n)
})

test("a blocked signal's handler waits until the signal is unblocked", async () => {
  const [result, runs, unblocked] = await runWords(await compileBlockedCall())
  expect({ result, runs, unblocked }).toEqual({ result: SUCCESS, runs: 0, unblocked: 1 })
})

test("signal_mask with NO_DISPATCH leaves the handler to the next call", async () => {
  const [result, quiet, later] = await runWords(await compileQuietMaskRead())
  expect({ result, quiet, later }).toEqual({ result: SUCCESS, quiet: 0, later: 1 })
})

test("a call made in a handler runs another signal's handler before it returns", async () => {
  const [inner, innerRuns, outer, outerRuns] = await runWords(await compileCallInHandler())
  expect({ inner, innerRuns, outer, outerRuns }).toEqual({
    inner: SUCCESS,
    innerRuns: 2,
    outer: SUCCESS,
    outerRuns: 2,
  })
})

for (const [title, compile, result] of [
  ["an open that succeeded is not repeated under SA_RESTART", compileRestartingOpen, SUCCESS],
  [
    "a handler that jumps out of an open leaves its descriptor open",
    compileJumpedOpen,
    JUMPED_RESULT,
  ],
] as const) {
  test(title, async () => {
    const [opened, runs, distance, closed] = await runWords(await compile())
    expect({ opened, runs, distance, closed }).toEqual({
      opened: result,
      runs: 1,
      distance: 1,
      closed: SUCCESS,
    })
  })
}
