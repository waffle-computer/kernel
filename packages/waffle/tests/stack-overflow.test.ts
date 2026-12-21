import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { noInline } from "bun:jsc"
import { afterEach, expect, test } from "bun:test"
import { EIO } from "../core/control/errno.js"
import { ExitCompletionError } from "../core/control/errors.js"
import { isStackExhaustion } from "../proc/intrinsics/core.js"
import { exitReason, GuestExit, GuestFault } from "../core/control/guest-exit.js"
import { Wasi, WasiExit } from "../core/index.js"
import { importFailureErrno } from "../core/wasi/import-failure.js"
import { hostErrorErrno } from "../proc/abi/host-error.js"
import {
  arrayBufferLength,
  isFailedAllocation,
  isSharedArrayBuffer,
} from "../proc/intrinsics/host.js"
import { Signal } from "../proc/types.js"
import { wasiErrnoFromError } from "../vfs/wasi/errno-map.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { TEST_CAP_MS } from "./fixtures/relay-lanes.js"
import { CallEnd, engineOverflow, inSmallSteps } from "./fixtures/stack-depths.js"
import {
  overflowingGuests,
  overflowOutcome,
  runOverflowingGuest,
} from "./fixtures/stack-overflow-run.js"
import { SweepCall } from "./fixtures/stack-overflow-sweep-layout.js"
import { BUN_SWEEP_OFFSETS, FrameLocals, sweepSources } from "./fixtures/stack-overflow-sweep.js"
import { runSweep, sweepFailure } from "./fixtures/stack-overflow-sweep-run.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { TestVfs } from "./vfs-test-fs.js"

// A guest that runs out of stack ends by SIGSEGV, wherever the stack ran out. No import answers
// with an errno for it, and the programs that share a pipe or a file with it go on.

declare module "bun:jsc" {
  /** Keep the engine from compiling `func` into its callers. Bun has it, but does not declare it. */
  function noInline(func: (...args: never[]) => unknown): void
}

useGlobalWorkerRestore(afterEach)
const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

const EXIT_CODE = 7
/** Above the sweep's own hang cap, so a hang fails there and the run still disposes its runtime. */
const SWEEP_TEST_CAP_MS = 120_000

const thrownBy = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error("nothing was thrown")
}

test("recognises each engine's stack error and nothing else", () => {
  expect(isStackExhaustion(engineOverflow())).toBe(true)
  // The wordings of JavaScriptCore, V8 and SpiderMonkey.
  expect(isStackExhaustion(new RangeError("Maximum call stack size exceeded."))).toBe(true)
  expect(isStackExhaustion(new RangeError("Maximum call stack size exceeded"))).toBe(true)
  const spiderMonkey = Object.assign(new Error("too much recursion"), { name: "InternalError" })
  expect(isStackExhaustion(spiderMonkey)).toBe(true)
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  const others = [
    new RangeError("Out of memory"),
    new Error("Maximum call stack size exceeded"),
    new WebAssembly.RuntimeError("unreachable"),
    "too much recursion",
    undefined,
    null,
    proxy,
  ]
  for (const other of others) expect(isStackExhaustion(other)).toBe(false)
})

test("a failed allocation's check lets out an overflow of the read inside it", () => {
  const overflow = engineOverflow()
  const error = new Proxy(new RangeError(), {
    getPrototypeOf() {
      throw overflow
    },
  })
  expect(thrownBy(() => isFailedAllocation(error))).toBe(overflow)
})

test(
  "the buffer checks let out an overflow of the native call inside them",
  () => {
    const run = fileURLToPath(new URL("./fixtures/forced-overflow-run.ts", import.meta.url))
    const output = execFileSync(process.execPath, [run], {
      encoding: "utf8",
      timeout: CHILD_LIMIT_MS,
    })
    expect(JSON.parse(output)).toEqual({ isSharedArrayBuffer: true, arrayBufferLength: true })
  },
  SUBPROCESS_TEST_MS,
)

// Only the answers: the stack can also end before a check's own `try`, so this cannot tell whether
// the check lets an overflow out. The two tests above do.
const brandChecks: readonly (readonly [(value: unknown) => unknown, unknown])[] = [
  [isSharedArrayBuffer, new SharedArrayBuffer(4)],
  [arrayBufferLength, new ArrayBuffer(4)],
  [isFailedAllocation, new RangeError()],
  [isStackExhaustion, new RangeError("Maximum call stack size exceeded.")],
]
for (const [check, value] of brandChecks)
  test(
    `${check.name} gives only right answers near the end of the stack`,
    () => {
      // Compiled into its caller, a check needs no stack of its own, and the stack cannot end in it.
      noInline(check)
      const ends = new Map<CallEnd, number>()
      let answer: unknown
      let wrong = 0
      inSmallSteps(
        () => {
          answer = undefined
          answer = check(value)
        },
        (end) => {
          ends.set(end, (ends.get(end) ?? 0) + 1)
          if (end === CallEnd.RETURNED && !answer) wrong++
        },
      )
      expect(wrong).toBe(0)
      expect(ends.get(CallEnd.RETURNED)).toBeGreaterThan(0)
      expect(ends.get(CallEnd.OVERFLOWED)).toBeGreaterThan(0)
    },
    TEST_CAP_MS,
  )

test("an import that runs out of stack ends the guest by SIGSEGV for good", () => {
  const overflow = engineOverflow()
  const exit = new GuestExit()
  // Firefox lets a guest catch a stack error that JavaScript caught before, but never a trap.
  const overflows = exit.boundary(() => {
    throw overflow
  })
  const trap = thrownBy(overflows)
  expect(trap).toBeInstanceOf(WebAssembly.RuntimeError)
  let reached = 0
  expect(exit.boundary(() => ++reached)).toThrow(WebAssembly.RuntimeError)
  expect(reached).toBe(0)
  const reason = exit.reason(trap)
  expect(exitReason(trap)).toBe(reason)
  expect(reason).toBeInstanceOf(GuestFault)
  expect((reason as GuestFault).signal).toBe(Signal.SIGSEGV)
})

for (const [next, later] of [
  ["calls the host again", `(drop (call $yield)) (i32.store (i32.const 0) (i32.const 1))`],
  ["returns", ""],
] as const)
  test(`a guest that caught its overflow still ends by SIGSEGV when it ${next}`, async () => {
    const fs = new TestVfs()
    cleanup.push(() => fs.close())
    let instance: WebAssembly.Instance | undefined
    const embedder = {
      overflow: () => {
        throw engineOverflow()
      },
      // Bun never lets a guest catch a stack error, so JavaScript between two guest frames does it.
      catchOverflow() {
        thrownBy(instance!.exports.overflow as () => void)
      },
    }
    const wasi = new Wasi({
      args: [],
      env: {},
      fs,
      preopens: {},
      stdout() {},
      stderr() {},
      sleep() {},
      namespaces: { embedder },
    })
    const bytes = await compileWat(
      "caught-overflow",
      `(module
        (import "wasi_snapshot_preview1" "sched_yield" (func $yield (result i32)))
        (import "embedder" "overflow" (func $overflow))
        (import "embedder" "catchOverflow" (func $catch))
        (memory (export "memory") 1)
        (func (export "overflow") (call $overflow))
        (func (export "_start") (call $catch) ${later}))`,
    )
    const module = new WebAssembly.Module(bytes)
    const started = new WebAssembly.Instance(module, wasi.imports(module))
    instance = started
    const fault = thrownBy(() => wasi.launch(started))
    expect(fault).toBeInstanceOf(GuestFault)
    expect((fault as GuestFault).signal).toBe(Signal.SIGSEGV)
    const { buffer } = started.exports.memory as WebAssembly.Memory
    expect(new Int32Array(buffer)[0]).toBe(0)
  })

test("a guest that already exited keeps its status when its stack runs out later", () => {
  const exit = new GuestExit()
  const decided = new WasiExit(EXIT_CODE)
  const leave = exit.boundary(() => {
    throw decided
  })
  expect(leave).toThrow(WebAssembly.RuntimeError)
  expect(exit.reason(engineOverflow())).toBe(decided)
})

test("a stack overflow inside an import never becomes an errno", () => {
  const overflow = engineOverflow()
  const reports: Uint8Array[] = []
  const stderr = (bytes: Uint8Array) => void reports.push(bytes)
  expect(thrownBy(() => importFailureErrno({ stderr }, "fd_write", overflow))).toBe(overflow)
  expect(reports).toEqual([])
  expect(thrownBy(() => hostErrorErrno(overflow))).toBe(overflow)
  const notice = new ExitCompletionError(new Error("revoked"), overflow)
  expect(thrownBy(() => hostErrorErrno(notice))).toBe(overflow)
  expect(thrownBy(() => wasiErrnoFromError(overflow))).toBe(overflow)
  expect(exitReason(overflow)).toBe(overflow)
  expect(wasiErrnoFromError(new Error("another host error"))).toBe(EIO)
})

// Through the real runtime and Workers.
for (const guest of overflowingGuests)
  test(
    `a guest that runs out of stack ${guest.name} ends by SIGSEGV`,
    async () => {
      expect(await runOverflowingGuest(guest, true)).toEqual(overflowOutcome)
    },
    TEST_CAP_MS,
  )

test(
  "the page learns how the program ended when the stack ends again in the Worker's report",
  async () => {
    const worker = new URL("./fixtures/stack-overflow-lost-report-worker.ts", import.meta.url)
    const { exit, ranOn, next } = await runOverflowingGuest(overflowingGuests[0]!, true, worker)
    expect({ exit, ranOn, next }).toEqual({
      exit: overflowOutcome.exit,
      ranOn: false,
      next: overflowOutcome.next,
    })
  },
  TEST_CAP_MS,
)

for (const call of Object.values(SweepCall))
  test(
    `a stack that ends inside ${call} ends only that program`,
    async () => {
      const outcome = await runSweep(
        await sweepSources(call, BUN_SWEEP_OFFSETS, FrameLocals.BUN),
        true,
      )
      expect(sweepFailure(outcome, BUN_SWEEP_OFFSETS.count)).toBeUndefined()
    },
    SWEEP_TEST_CAP_MS,
  )
