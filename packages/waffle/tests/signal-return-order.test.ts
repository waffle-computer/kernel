import { afterEach, expect, test } from "bun:test"
import { EBADF, ENOENT, ENOSYS, ESRCH, SUCCESS } from "../core/control/errno.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { DescriptorTable } from "../core/descriptors.js"
import { Wasi, WasiExit } from "../core/index.js"
import { CLOCK_MONOTONIC } from "../core/wasi/constants.js"
import { ProcessABI, type ProcessABIOptions, type ProcessService } from "../proc/abi.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { observeWorkerWrites } from "../proc/intrinsics/core.js"
import { SiCode } from "../proc/owner/timer-codec.js"
import {
  clearQueuedPendingBit,
  fenceSignalClaims,
  publishTimerPendingBit,
  SignalMaskHow,
  signalPending,
  requestSignal,
  SignalClaim,
  type SignalTransport,
} from "../proc/signals.js"
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { transport, viewOf, WatchedHint } from "./fixtures/signal-return-host.js"
import { TestVfs } from "./vfs-test-fs.js"

// What happens as a call returns, in order: a program that died or was replaced ends there and runs
// no handler, and a handler that does run leaves the failed call's own answer in place.

const SIGINFO = 1024
const DURATION = 1536
const TEXT = 2048
const PID = 1
const UNKNOWN_JOB = 99
const POLL_JOB = 1
const EXIT_CODE = 1

const IMPORTS = {
  signal: "(param i32 i32) (result i32)",
  signal_mask: "(param i32 i32 i32) (result i32)",
  getpid: "(result i32)",
  spawn: "(param i32 i32) (result i32)",
  wait_job: "(param i32 i32 i32) (result i32)",
  exec: "(param i32 i32) (result i32)",
  spawn_error: "(param i32 i32 i32) (result i32)",
  claim_signal: "(param i32) (result i32)",
  job_of: "(param i32) (result i32)",
  clock_nanosleep: "(param i32 i32 i32 i32) (result i32)",
} as const

type Calls = Record<keyof typeof IMPORTS, (...args: number[]) => number>

const unused = (): never => {
  throw new Error("unexpected service operation")
}

interface ImageParts {
  readonly signals: SignalTransport
  readonly service?: Partial<ProcessService>
  /** The waits and the clock of the image. */
  readonly time?: Pick<ProcessABIOptions, "wait" | "nowNs">
  readonly signalClaim?: SignalClaim
  /** Ends an image whose process has died. */
  readonly checkFatal?: () => void
  /** Ends an image whose request was refused because it died or was replaced. */
  readonly checkRefusal?: () => void
  readonly handler: (calls: Calls) => void
}

/** One image's `runtime_proc`, through the wrapper that a guest calls it by. */
async function image(parts: ImageParts) {
  const { signals, signalClaim, checkFatal = () => {} } = parts
  const view = viewOf(signals)
  const memory = new WebAssembly.Memory({ initial: 1 })
  const dispatcher = new SignalDispatcher({ signalView: () => view, checkFatal, signalClaim })
  const service: ProcessService = {
    cwd: () => "/",
    startStatus: unused,
    waitJob: unused,
    jobEmpty: unused,
    jobCleanupReady: unused,
    waitid: unused,
    childExited: unused,
    kill: unused,
    killJob: unused,
    jobOf: unused,
    defaultSignal: unused,
    ...parts.service,
  }
  const fs = new TestVfs()
  const abi = new ProcessABI({
    processIdentity: { pid: PID, parentPid: 0 },
    memory,
    descriptors: new DescriptorTable(),
    fs,
    pid: PID,
    signals,
    signalView: view,
    signalDispatcher: dispatcher,
    signalClaim,
    service,
    ...parts.time,
    wake: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
  })
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
    guardImport() {},
    checkRefusal: parts.checkRefusal,
    signalDispatcher: dispatcher,
    namespaces: { runtime_proc: abi.imports },
  })
  const lines = Object.entries(IMPORTS).map(
    ([name, type]) => `(import "runtime_proc" "${name}" (func ${type}))`,
  )
  wasi.bindMemory(memory)
  lines.push('(import "wasi_snapshot_preview1" "fd_close" (func (param i32) (result i32)))')
  const module = new WebAssembly.Module(
    await compileWat("return-order.wat", `(module ${lines.join("\n")})`),
  )
  const imports = wasi.imports(module)
  const calls = imports.runtime_proc as unknown as Calls
  const close = imports.wasi_snapshot_preview1!.fd_close as (fd: number) => number
  // As libc's dispatch: a handler runs only for a signal it claimed.
  dispatcher.bind(() => {
    if (calls.claim_signal(SIGINFO) <= 0) return 0
    parts.handler(calls)
    return 1
  })
  const spawnError = () => {
    const length = calls.spawn_error(0, TEXT, TEXT)
    return new TextDecoder().decode(new Uint8Array(memory.buffer, TEXT, length))
  }
  const request = (value: unknown): [pointer: number, length: number] => {
    const bytes = new TextEncoder().encode(JSON.stringify(value))
    new Uint8Array(memory.buffer).set(bytes)
    return [0, bytes.length]
  }
  const sleepSecond = () => {
    new DataView(memory.buffer).setBigInt64(DURATION, 1n, true)
    return calls.clock_nanosleep(CLOCK_MONOTONIC, 0, DURATION, 0)
  }
  return { calls, close, spawnError, request, sleepSecond }
}

/** A program that ends while a call of its own is refused, with a handler due. */
interface Ending {
  readonly title: string
  readonly start: () => {
    readonly parts: Omit<ImageParts, "service" | "handler">
    /** What ends it, before its call gets the answer. */
    readonly end: () => void
  }
}

const ENDINGS: readonly Ending[] = [
  {
    title: "a killed program",
    start: () => {
      const signals = transport()
      let dead = false
      const check = () => {
        if (dead) throw new WasiExit(EXIT_CODE)
      }
      return {
        parts: { signals, checkFatal: check, checkRefusal: check },
        end: () => {
          requestSignal(signals, Signal.SIGINT, true)
          dead = true
        },
      }
    },
  },
  {
    title: "a program that another thread's exec replaces",
    start: () => {
      const signals = transport()
      let replaced = false
      return {
        parts: {
          signals,
          checkRefusal: () => {
            if (replaced) throw new WasiExit(EXIT_CODE)
          },
        },
        end: () => {
          requestSignal(signals, Signal.SIGINT, true)
          replaced = true
          fenceSignalClaims(signals.signalState)
        },
      }
    },
  },
  {
    title: "a second thread that another thread's exec replaces",
    start: () => {
      const threadSignal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
      let replaced = false
      return {
        parts: {
          signals: transport({ threadSignal }),
          signalClaim: SignalClaim.PROCESS_WIDE,
          checkRefusal: () => {
            if (replaced) throw new WasiExit(EXIT_CODE)
          },
        },
        end: () => {
          // Its hint stays set, and the process owner refuses its claim as any other request.
          threadSignal[0] = Signal.SIGINT
          replaced = true
        },
      }
    },
  },
]

const refused = () => new ProcessError(ProcessErrno.SRCH, "image is no longer current")

type Request = Awaited<ReturnType<typeof image>>["request"]
const PROGRAM = { executable: "program", argv: ["program"], env: {}, cwd: "/", fds: [] }

const CALLS: Readonly<Record<string, (calls: Calls, request: Request) => number>> = {
  spawn: (calls, request) => calls.spawn(...request({ ...PROGRAM, job: 0 })),
  wait_job: (calls) => calls.wait_job(UNKNOWN_JOB, POLL_JOB, TEXT),
  job_of: (calls) => calls.job_of(0),
}

async function checkRefusal(start: Ending["start"], call: (typeof CALLS)[string]) {
  const { parts, end } = start()
  let runs = 0
  const refuse = (): never => {
    asked = true
    end()
    throw refused()
  }
  let asked = false
  const { calls, request } = await image({
    ...parts,
    service: {
      requestSpawn: refuse,
      jobEmpty: refuse,
      jobOf: refuse,
      claimQueuedSignal: () => {
        throw refused()
      },
    },
    handler: () => void runs++,
  })
  // The trap that ends a guest for good, which no `catch_all` sees.
  expect(() => call(calls, request)).toThrow(WebAssembly.RuntimeError)
  expect(asked).toBe(true)
  expect(runs).toBe(0)
}

for (const { title, start } of ENDINGS) {
  for (const [name, call] of Object.entries(CALLS)) {
    test(`${title} runs no handler when ${name} is refused`, () => checkRefusal(start, call))
  }
}

test("a live program's refused call runs its handler and keeps its answer", async () => {
  const signals = transport()
  let runs = 0
  const { calls } = await image({
    signals,
    service: {
      jobOf: () => {
        requestSignal(signals, Signal.SIGINT, true)
        throw refused()
      },
    },
    handler: () => void runs++,
  })
  expect(calls.job_of(0)).toBe(-ESRCH)
  expect(runs).toBe(1)
})

test("a handler that spawns leaves the message of the exec it interrupted", async () => {
  const signals = transport()
  const inHandler: unknown[] = []
  const { calls, spawnError, request } = await image({
    signals,
    service: {
      registerRevocation: () => () => {},
      exec: () => {
        requestSignal(signals, Signal.SIGINT, true)
        throw new ProcessError(ENOENT, "no such program: missing")
      },
    },
    handler: (nested) => {
      inHandler.push(nested.spawn(0, 0), spawnError())
    },
  })
  expect(calls.exec(...request(PROGRAM))).toBe(-ENOENT)
  expect(inHandler).toEqual([-ENOSYS, expect.stringContaining("spawn requires a process owner")])
  expect(spawnError()).toContain("no such program: missing")
})

afterEach(() => observeWorkerWrites(undefined))

/**
 * Runs `step` each time a call has its answer, just before its last check for a due handler. A signal
 * that arrives after that check waits for the next delivery point, so nothing here sends one there.
 */
function beforeReturn(step: () => void): void {
  observeWorkerWrites({
    checkpoint: step,
    park: () => false,
    acknowledgeDrain() {},
    leavePark() {},
    resume() {},
    tryResume: () => true,
    refuse() {},
  })
}

const SECOND_NS = 1_000_000_000n
const FROM_THREAD = { code: SiCode.SI_TKILL, pid: PID, uid: 0, value: 0 }

/** A thread that sleeps for a second on a clock of its own, and how a signal reaches it. */
function sleeper(signalClaim: SignalClaim) {
  const threadSignal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const signals = transport({ threadSignal })
  let now = 0n
  const send = () => {
    if (signalClaim === SignalClaim.MAIN) requestSignal(signals, Signal.SIGINT, true)
    else threadSignal[0] = Signal.SIGINT
  }
  const parts = {
    signals,
    signalClaim,
    service: {
      claimQueuedSignal: () => {
        threadSignal[0] = 0
        return FROM_THREAD
      },
    },
  }
  /** The whole sleep passes, and `step` runs as it ends by itself. */
  const time = (step: () => void = () => {}) => ({
    nowNs: () => now,
    wait: () => {
      now += SECOND_NS
      step()
    },
  })
  return { parts, send, time }
}

function sendOnce(send: () => void): () => void {
  let sent = false
  return () => {
    if (sent) return
    sent = true
    send()
  }
}

for (const [thread, claim] of [
  ["main", SignalClaim.MAIN],
  ["second", SignalClaim.PROCESS_WIDE],
] as const) {
  // The sleep looks for a signal as its time is up, and the call looks once more as it returns. A
  // signal after that second look runs its handler at the next delivery point.
  const title = `a sleep on the ${thread} thread that ends by itself runs the handler first`
  test(`${title} when the signal arrives as the time is up`, async () => {
    const { parts, send, time } = sleeper(claim)
    let runs = 0
    const { sleepSecond } = await image({
      ...parts,
      time: time(send),
      handler: () => void runs++,
    })
    sleepSecond()
    expect(runs).toBe(1)
  })

  test(`${title} when the signal arrives after the sleep's own last look`, async () => {
    const { parts, send, time } = sleeper(claim)
    let runs = 0
    const { sleepSecond } = await image({ ...parts, time: time(), handler: () => void runs++ })
    beforeReturn(sendOnce(send))
    expect(sleepSecond()).toBe(SUCCESS)
    expect(runs).toBe(1)
  })
}

type Image = Awaited<ReturnType<typeof image>>
const RACING_CALLS = {
  signal_mask: ({ calls }: Image) =>
    expect(calls.signal_mask(SignalMaskHow.BLOCK, 0, TEXT)).toBe(SUCCESS),
  getpid: ({ calls }: Image) => expect(calls.getpid()).toBe(PID),
  fd_close: ({ close }: Image) => expect(close(999)).toBe(EBADF),
}

async function checkRepublished(call: (guest: Image) => void) {
  const interrupt = new WatchedHint()
  const signals = transport({ interrupt })
  let runs = 0
  const guest = await image({ signals, handler: () => void runs++ })
  const { signal } = guest.calls
  expect(signal(0, RuntimeSignalMode.CRITICAL_ENTER)).toBe(SUCCESS)
  publishTimerPendingBit(signals.signalState, Signal.SIGINT, interrupt)
  interrupt.beforeClear = () => {
    expect(signal(Signal.SIGINT, RuntimeSignalMode.RAISE)).toBe(SUCCESS)
    expect(runs).toBe(0)
  }
  let returned = false
  interrupt.afterClear = () => {
    expect(signal(0, RuntimeSignalMode.CRITICAL_EXIT)).toBe(SUCCESS)
    expect(signalPending(signals)).toBe(true)
    expect(runs).toBe(0)
    call(guest)
    expect(runs).toBe(1)
    returned = true
  }
  clearQueuedPendingBit(signals.signalState, Signal.SIGINT, interrupt)
  expect(returned).toBe(true)
  call(guest)
  expect(runs).toBe(1)
  expect(signalPending(signals)).toBe(false)
}

for (const [name, call] of Object.entries(RACING_CALLS)) {
  test(`${name} delivers a new SIGINT before timer removal can rearm the hint`, () =>
    checkRepublished(call))
}
