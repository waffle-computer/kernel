import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { RAW_SIGINFO_BYTES, RawSiginfoOffset } from "../core/control/signal-restart.js"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI } from "../proc/abi.js"
import { packSigchldInfo, SigchldCode } from "../proc/directory/admission.js"
import { outcomeWord } from "../proc/outcome.js"
import { SiCode, type ClaimedSignalInfo } from "../proc/owner/timer-codec.js"
import {
  createSignalState,
  publishSignal,
  publishTimerPendingBit,
  setSignalDisposition,
  SignalClaim,
  SignalDisposition,
  type SignalTransport,
} from "../proc/signals.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { makeBaseService } from "./fixtures/process-service-stub.ts"
import { useGlobalWorkerRestore } from "./helpers/test-worker.ts"
import { compileInlineCProbe } from "./linux-parity-libc-build.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"
import { TestVfs } from "./vfs-test-fs.js"

/**
 * The record size published programs reserve, as a number of its own: the programs keep it however
 * the kernel's constant changes.
 */
const RESERVED_BYTES = 24
const GUARD = 0x5ca1_ab1e
const GUARD_WORDS = 8
const UNWRITTEN = 0xa5
const SENDER = { pid: 4, uid: 1000 }
const CHILD = { pid: 42, code: SigchldCode.CLD_EXITED, status: 9 }
const SET_PTR = 64
const SIGNO_PTR = 80
const INFO_PTR = 128

const cleanups: (() => unknown)[] = []
useGlobalWorkerRestore(afterEach)
afterEach(async () => {
  for (const step of cleanups.splice(0).toReversed()) await step()
})

interface RecordCase {
  readonly name: string
  readonly signal: number
  readonly info: ClaimedSignalInfo
  /** The six words of the record: code, pid, status, val_lo, val_hi or uid, overrun. */
  readonly words: readonly number[]
}

const CASES: readonly RecordCase[] = [
  {
    name: "kill",
    signal: Signal.SIGUSR1,
    info: { code: SiCode.SI_USER, pid: 0, uid: 0, value: 0 },
    words: [SiCode.SI_USER, 0, 0, 0, 0, 0],
  },
  {
    name: "SIGCHLD",
    signal: Signal.SIGCHLD,
    info: CHILD,
    words: [CHILD.code, CHILD.pid, CHILD.status, 0, 0, 0],
  },
  {
    name: "sigqueue",
    signal: Signal.SIGUSR1,
    info: { code: SiCode.SI_QUEUE, ...SENDER, value: 41 },
    words: [SiCode.SI_QUEUE, SENDER.pid, 0, 41, SENDER.uid, 0],
  },
  {
    name: "thread_kill",
    signal: Signal.SIGUSR1,
    info: { code: SiCode.SI_TKILL, ...SENDER, value: 0 },
    words: [SiCode.SI_TKILL, SENDER.pid, 0, 0, SENDER.uid, 0],
  },
  {
    name: "timer",
    signal: Signal.SIGUSR1,
    info: { code: SiCode.SI_TIMER, timerId: 7, sivalLo: 5, sivalHi: 6, overrun: 3 },
    words: [SiCode.SI_TIMER, 7, 0, 5, 6, 3],
  },
]

/** An image with `record` pending the way its kind arrives on the main image or on a secondary. */
function imageWithPending(record: RecordCase, claim: SignalClaim) {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const secondary = claim === SignalClaim.PROCESS_WIDE
  const transport: SignalTransport = {
    signalState: createSignalState(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: outcomeWord(),
    park: new Int32Array(new SharedArrayBuffer(4)),
    sigchldInfo: new BigInt64Array(new SharedArrayBuffer(8)),
    ...(secondary ? { threadSignal: new Int32Array(new SharedArrayBuffer(4)) } : {}),
  }
  const descriptors = new DescriptorTable()
  cleanups.push(() => descriptors.dispose())
  const abi = new ProcessABI({
    memory: () => memory,
    descriptors,
    fs: new TestVfs(),
    pid: 2,
    processIdentity: { pid: 2, parentPid: 1 },
    service: makeBaseService({
      claimQueuedSignal: () => record.info,
      threadSignalWait: () => ({ signal: record.signal, info: record.info }),
    }),
    signals: transport,
    park: transport.park!,
    signalClaim: claim,
  })
  const { signalState, interrupt } = transport
  setSignalDisposition(signalState, record.signal, SignalDisposition.HANDLE, interrupt)
  if (secondary) {
    Atomics.store(transport.threadSignal as Int32Array, 0, record.signal)
    return { memory, abi }
  }
  if (record.info.code < SiCode.SI_USER) {
    publishTimerPendingBit(signalState, record.signal, interrupt)
    return { memory, abi }
  }
  Atomics.store(transport.sigchldInfo!, 0, packSigchldInfo(CHILD))
  publishSignal(signalState, record.signal)
  return { memory, abi }
}

function armedRecord(memory: WebAssembly.Memory) {
  new Uint8Array(memory.buffer, INFO_PTR, RESERVED_BYTES).fill(UNWRITTEN)
  const guard = new Uint32Array(memory.buffer, INFO_PTR + RESERVED_BYTES, GUARD_WORDS).fill(GUARD)
  return {
    words: () => Array.from(new Int32Array(memory.buffer, INFO_PTR, RESERVED_BYTES / 4)),
    expectGuarded: () => expect(Array.from(guard)).toEqual(Array(GUARD_WORDS).fill(GUARD)),
  }
}

describe("the signal record stays inside the 24 bytes programs reserve", () => {
  test("its size and the word a sender's uid shares with a timer's value are fixed", () => {
    expect(RAW_SIGINFO_BYTES).toBe(RESERVED_BYTES)
    expect(RawSiginfoOffset.UID).toBe(RawSiginfoOffset.VAL_HI)
    expect(Math.max(...Object.values(RawSiginfoOffset)) + 4).toBe(RESERVED_BYTES)
  })

  for (const claim of [SignalClaim.MAIN, SignalClaim.PROCESS_WIDE]) {
    const image = claim === SignalClaim.MAIN ? "the main thread" : "a secondary"
    for (const record of CASES) {
      test(`claim_signal writes a ${record.name} record on ${image}`, () => {
        const { memory, abi } = imageWithPending(record, claim)
        const armed = armedRecord(memory)
        expect(abi.imports.claim_signal!(INFO_PTR)).toBe(record.signal)
        expect(armed.words()).toEqual(Array.from(record.words))
        armed.expectGuarded()
      })

      test(`sigtimedwait writes a ${record.name} record on ${image}`, () => {
        const { memory, abi } = imageWithPending(record, claim)
        const armed = armedRecord(memory)
        new BigUint64Array(memory.buffer, SET_PTR, 1)[0] = 1n << BigInt(record.signal - 1)
        expect(abi.imports.sigtimedwait!(SET_PTR, SIGNO_PTR, INFO_PTR, 0)).toBe(0)
        expect(new Int32Array(memory.buffer, SIGNO_PTR, 1)[0]).toBe(record.signal)
        expect(armed.words()).toEqual(Array.from(record.words))
        armed.expectGuarded()
      })
    }
  }

  test("a record that ends at the end of memory is in bounds", () => {
    const { memory, abi } = imageWithPending(CASES[0]!, SignalClaim.MAIN)
    const last = memory.buffer.byteLength - RESERVED_BYTES
    expect(abi.imports.claim_signal!(last)).toBe(CASES[0]!.signal)
  })
})

const GUEST = "raw-siginfo-guest"
const GUEST_OUTPUT = [
  `handler: signal=${Signal.SIGUSR1} code=${SiCode.SI_USER} value=0 overwritten=0`,
  `handler: signal=${Signal.SIGUSR1} code=${SiCode.SI_QUEUE} value=41 overwritten=0`,
  `sigtimedwait: signal=${Signal.SIGUSR2} code=${SiCode.SI_USER} value=0 overwritten=0`,
  `sigtimedwait: signal=${Signal.SIGUSR2} code=${SiCode.SI_QUEUE} value=41 overwritten=0`,
  "",
].join("\n")

test.skipIf(!process.env.WASI_SDK_PATH)(
  "a compiled program's handler finds the stack behind its 24-byte record unchanged",
  async () => {
    const source = readFileSync(join(import.meta.dir, `fixtures/${GUEST}.c`), "utf8")
    const bytes = await compileInlineCProbe(GUEST, source, "wasm32-wasip1")
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: new URL("../browser/fs-worker.ts", import.meta.url),
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      },
    })
    cleanups.push(() => runtime.dispose())
    const path = `/bin/${GUEST}`
    await installPrograms(runtime, [
      defineProgramPackage({ name: GUEST, programs: [{ path, source: async () => bytes }] }),
    ])
    const result = await runtime.run(path, [], { deadlineMs: SUBPROCESS_TEST_MS })
    const text = new TextDecoder()
    expect(text.decode(result.stderr.bytes)).toBe("")
    expect(text.decode(result.stdout.bytes)).toBe(GUEST_OUTPUT)
    expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
  },
  SUBPROCESS_TEST_MS,
)
