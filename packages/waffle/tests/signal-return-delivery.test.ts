import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { SUCCESS } from "../core/control/errno.js"
import { Wasi } from "../core/index.js"
import { createRuntime, type Runtime } from "../index.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { outcomeWord } from "../proc/outcome.js"
import {
  changeSignalMask,
  createSignalState,
  requestSignal,
  setSignalDisposition,
  signalBit,
  SignalDisposition,
  SignalMaskHow,
  takeSignal,
  type SignalTransport,
  type SignalView,
} from "../proc/signals.js"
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
  compileRestartingOpen,
  decodeCallCases,
  JUMPED_RESULT,
  type CallOutcome,
} from "./fixtures/signal-return-guests.js"
import { TestVfs } from "./vfs-test-fs.js"

// As on Linux, a handler that is due runs before a system call returns, whatever the call is and
// whether it succeeds, and the call keeps its result.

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

for (const thread of Object.values(CallThread)) {
  describe(`on the ${thread} thread`, () => {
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
  })
}

const cell = () => new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))

/** The signals of one process that handles SIGINT. */
function transport(): SignalTransport {
  const signals: SignalTransport = {
    signalState: createSignalState(),
    interrupt: cell(),
    requestedSignal: cell(),
    outcome: outcomeWord(),
  }
  setSignalDisposition(signals.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
  return signals
}

function viewOf(signals: SignalTransport): SignalView {
  return {
    physicalOutcome: signals.outcome,
    physicalInterrupt: signals.interrupt,
    signals,
    spawnDiagnostic: "",
  }
}

const dispatcherOf = (view: SignalView) =>
  new SignalDispatcher({ signalView: () => view, checkFatal: () => {} })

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

test("a signal blocked after it was sent stops asking every call for the full check", () => {
  const signals = transport()
  const dispatcher = dispatcherOf(viewOf(signals))
  let runs = 0
  dispatcher.bind(() => {
    takeSignal(signals.signalState, signals.interrupt)
    return ++runs
  })
  const changeMask = (how: number) =>
    changeSignalMask(signals.signalState, how, signalBit(Signal.SIGINT), signals.interrupt)

  requestSignal(signals, Signal.SIGINT, true)
  changeMask(SignalMaskHow.BLOCK)
  expect(dispatcher.deliveryHinted).toBe(true)
  dispatcher.dispatchAfterEffect()
  expect(dispatcher.deliveryHinted).toBe(false)

  changeMask(SignalMaskHow.UNBLOCK)
  expect(dispatcher.deliveryHinted).toBe(true)
  dispatcher.dispatchAfterEffect()
  expect(runs).toBe(1)
  expect(dispatcher.deliveryHinted).toBe(false)
})

test("calls ask for the signals the image has now, as in a fork child's mode", () => {
  const parent = transport()
  const child = transport()
  const view = viewOf(parent)
  const dispatcher = dispatcherOf(view)
  dispatcher.bind(() => 1)
  expect(dispatcher.deliveryHinted).toBe(false)

  requestSignal(child, Signal.SIGINT, true)
  view.signals = child
  expect(dispatcher.deliveryHinted).toBe(true)
  view.signals = parent
  expect(dispatcher.deliveryHinted).toBe(false)
  requestSignal(parent, Signal.SIGINT, true)
  expect(dispatcher.deliveryHinted).toBe(true)
})

test("a blocked signal's handler waits until the signal is unblocked", async () => {
  const [result, runs, unblocked] = await runWords(await compileBlockedCall())
  expect({ result, runs, unblocked }).toEqual({ result: SUCCESS, runs: 0, unblocked: 1 })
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
