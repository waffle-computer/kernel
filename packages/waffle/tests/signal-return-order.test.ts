import { describe, expect, test } from "bun:test"
import { ENOSYS, ESRCH } from "../core/control/errno.js"
import { DescriptorTable } from "../core/descriptors.js"
import { Wasi, WasiExit } from "../core/index.js"
import { ProcessABI, type ProcessService } from "../proc/abi.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import {
  fenceSignalClaims,
  requestSignal,
  SignalClaim,
  type SignalTransport,
} from "../proc/signals.js"
import { ProcessErrno, ProcessError, Signal } from "../proc/types.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { transport, viewOf } from "./fixtures/signal-return-host.js"
import { TestVfs } from "./vfs-test-fs.js"

// What happens as a call returns, in order: a program that died or was replaced ends there and runs
// no handler, and a handler that does run leaves the failed call's own answer in place.

const SIGINFO = 1024
const TEXT = 2048
const PID = 1
const UNKNOWN_JOB = 99
const POLL_JOB = 1
const EXIT_CODE = 1

const IMPORTS = {
  spawn: "(param i32 i32) (result i32)",
  wait_job: "(param i32 i32 i32) (result i32)",
  exec: "(param i32 i32) (result i32)",
  spawn_error: "(param i32 i32 i32) (result i32)",
  claim_signal: "(param i32) (result i32)",
  job_of: "(param i32) (result i32)",
} as const

type Calls = Record<keyof typeof IMPORTS, (...args: number[]) => number>

const unused = (): never => {
  throw new Error("unexpected service operation")
}

interface ImageParts {
  readonly signals: SignalTransport
  readonly service?: Partial<ProcessService>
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
  const module = new WebAssembly.Module(
    await compileWat("return-order.wat", `(module ${lines.join("\n")})`),
  )
  const calls = wasi.imports(module).runtime_proc as unknown as Calls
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
  return { calls, spawnError, request }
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
  spawn: (calls, request) => calls.spawn(...request(PROGRAM)),
  wait_job: (calls) => calls.wait_job(UNKNOWN_JOB, POLL_JOB, TEXT),
  job_of: (calls) => calls.job_of(0),
}

for (const { title, start } of ENDINGS) {
  describe(`${title} runs no handler`, () => {
    for (const [name, call] of Object.entries(CALLS)) {
      test(`when ${name} is refused`, async () => {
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
            waitJob: refuse,
            jobOf: refuse,
            claimQueuedSignal: () => {
              throw refused()
            },
          },
          handler: () => void runs++,
        })
        expect(() => call(calls, request)).toThrow(WasiExit)
        expect(asked).toBe(true)
        expect(runs).toBe(0)
      })
    }
  })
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
        throw new ProcessError(ProcessErrno.NOENT, "no such program: missing")
      },
    },
    handler: (nested) => {
      inHandler.push(nested.spawn(0, 0), spawnError())
    },
  })
  expect(calls.exec(...request(PROGRAM))).toBeLessThan(0)
  expect(inHandler).toEqual([-ENOSYS, expect.stringContaining("spawn requires a process owner")])
  expect(spawnError()).toContain("no such program: missing")
})
