import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ENOSYS } from "../core/control/errno.js"
import { DescriptorTable } from "../core/descriptors.js"
import { SignalfdSiginfoLayout } from "../core/wasi/event-fd-constants.js"
import { ProcessABI, type ProcessService } from "../proc/abi.js"
import { directoryState } from "../proc/directory.js"
import { outcomeWord, readOutcome } from "../proc/outcome.js"
import {
  decodeOwnerRequestFrame,
  encodeOwnerSigqueue,
  OwnerRequestKind,
} from "../proc/owner/request-codec.js"
import {
  serveClaimSignalfd,
  serveGuestKillPid,
  serveGuestSigqueue,
  SignalfdMaskStore,
} from "../proc/owner/signals.js"
import { serveGuestSignalDisposition, serveGuestSignalMask } from "../proc/owner/stop.js"
import {
  decodeClaimQueuedSignalReply,
  encodeClaimQueuedSignalReply,
  SiCode,
  type ClaimedQueuedSignal,
} from "../proc/owner/timer-codec.js"
import { createOwnerTimerStore, type OwnerTimerStore } from "../proc/owner/timers.js"
import {
  blockedPendingSignals,
  createSignalState,
  PendingSource,
  SignalDisposition,
  SignalMaskHow,
  takeMaskedPendingSignalWithInfo,
  takeSignalWithInfo,
  type SignalTransport,
} from "../proc/signals.js"
import { ProcessErrno, ProcessError, ProcessExitKind, Signal } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts"
import { useGlobalWorkerRestore } from "./helpers/test-worker.ts"
import { compileInlineCProbe } from "./linux-events-libc-build.ts"
import { TestVfs } from "./vfs-test-fs.js"

useGlobalWorkerRestore(afterEach)

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const step of cleanups.splice(0).toReversed()) await step()
})

const CAN_COMPILE_LIBC = Boolean(process.env.WASI_SDK_PATH)
const DECODER = new TextDecoder()
const QUEUED_RT_SIGNAL = 40
const INVALID_SIGNAL = 65
const QUEUED_VALUE = 0x1234
const LATER_VALUE = 0x5678
const SENDER_UID = 1000
const OTHER_PID = 7

function signalBit(signal: number): bigint {
  return 1n << BigInt(signal - 1)
}

interface RecordedSend {
  readonly pid: number
  readonly signal: number
  readonly value?: number
}

function createAbi(service: Partial<ProcessService>) {
  const transport: SignalTransport = {
    signalState: createSignalState(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: outcomeWord(),
  }
  const base: ProcessService = {
    cwd: () => "/",
    wait: () => null,
    waitid: () => null,
    childExited: () => false,
    waitJob: () => null,
    jobEmpty: () => false,
    jobCleanupReady: () => false,
    kill: () => {},
    killJob: () => {},
    defaultSignal: () => {},
    startStatus: () => 0,
    jobOf: () => 1,
  }
  const abi = new ProcessABI({
    memory: () => new WebAssembly.Memory({ initial: 1 }),
    descriptors: new DescriptorTable(),
    fs: new TestVfs(),
    pid: 2,
    processIdentity: { pid: 2, parentPid: 1 },
    service: { ...base, ...service },
    signals: transport,
    signalView: {
      physicalOutcome: transport.outcome,
      physicalInterrupt: transport.interrupt,
      signals: transport,
      spawnDiagnostic: "",
    },
  })
  return abi.imports
}

function createOwnerEnv(uid = SENDER_UID) {
  const env = makeS2a2OwnerEnv()
  const timers: OwnerTimerStore = createOwnerTimerStore(() => env.image.root)
  ;(env.image.root as { timers?: OwnerTimerStore }).timers = timers
  cleanups.push(() => timers.dispose())
  const image = { ...env.image, caller: { ...env.image.caller, uid } }
  const row = directoryState(env.image.handle)
  return { image, timers, row, logicalPid: row.processIdentity.pid }
}

function expectErrno(fn: () => unknown, errno: number): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(ProcessError)
  expect((caught as ProcessError).errno).toBe(errno)
}

describe("runtime_proc.sigqueue import", () => {
  test("refuses where kill refuses and probes with signal 0", () => {
    const queued: RecordedSend[] = []
    const killed: RecordedSend[] = []
    let allowed = false
    const imports = createAbi({
      canSignal: () => allowed,
      kill: (pid, signal) => killed.push({ pid, signal }),
      sigqueue: (pid, signal, value) => queued.push({ pid, signal, value }),
    })
    expect(imports.kill!(OTHER_PID, Signal.SIGUSR1)).toBe(-ProcessErrno.PERM)
    expect(imports.sigqueue!(OTHER_PID, Signal.SIGUSR1, QUEUED_VALUE)).toBe(-ProcessErrno.PERM)
    expect(imports.kill!(OTHER_PID, 0)).toBe(-ProcessErrno.PERM)
    expect(imports.sigqueue!(OTHER_PID, 0, QUEUED_VALUE)).toBe(-ProcessErrno.PERM)
    allowed = true
    expect(imports.sigqueue!(OTHER_PID, 0, QUEUED_VALUE)).toBe(0)
    expect(queued).toEqual([])
    expect(imports.sigqueue!(OTHER_PID, QUEUED_RT_SIGNAL, QUEUED_VALUE)).toBe(0)
    expect(queued).toEqual([{ pid: OTHER_PID, signal: QUEUED_RT_SIGNAL, value: QUEUED_VALUE }])
    expect(killed).toEqual([])
  })

  test("pid <= 0 fails ESRCH before the signal is checked; a bad signal fails EINVAL", () => {
    const imports = createAbi({ canSignal: () => true, sigqueue: () => {} })
    expect(imports.sigqueue!(0, Signal.SIGUSR1, QUEUED_VALUE)).toBe(-ProcessErrno.SRCH)
    expect(imports.sigqueue!(-1, Signal.SIGUSR1, QUEUED_VALUE)).toBe(-ProcessErrno.SRCH)
    expect(imports.sigqueue!(-OTHER_PID, Signal.SIGUSR1, QUEUED_VALUE)).toBe(-ProcessErrno.SRCH)
    expect(imports.sigqueue!(0, INVALID_SIGNAL, QUEUED_VALUE)).toBe(-ProcessErrno.SRCH)
    expect(imports.sigqueue!(OTHER_PID, INVALID_SIGNAL, QUEUED_VALUE)).toBe(-ProcessErrno.INVAL)
    expect(imports.kill!(OTHER_PID, INVALID_SIGNAL)).toBe(-ProcessErrno.INVAL)
  })

  test("a service without a process owner answers ENOSYS", () => {
    const imports = createAbi({ canSignal: () => true })
    expect(imports.sigqueue!(OTHER_PID, Signal.SIGUSR1, QUEUED_VALUE)).toBe(-ENOSYS)
  })
})

describe("process owner sigqueue", () => {
  test("the owner names the sender; the value rides the claim", () => {
    const { image, timers, row, logicalPid } = createOwnerEnv()
    serveGuestSignalDisposition(image, Signal.SIGUSR1, SignalDisposition.HANDLE)
    serveGuestSigqueue(image, image.handle.pid, Signal.SIGUSR1, QUEUED_VALUE)
    serveGuestSigqueue(image, image.handle.pid, Signal.SIGUSR1, LATER_VALUE)
    const taken = takeSignalWithInfo(row.signals.signalState, row.signals.interrupt)
    expect(taken.source).toBe(PendingSource.QUEUED)
    expect(timers.claimQueuedSignal(logicalPid, row, Signal.SIGUSR1)).toEqual({
      code: SiCode.SI_QUEUE,
      pid: logicalPid,
      uid: SENDER_UID,
      value: QUEUED_VALUE,
    })
    expect(timers.claimQueuedSignal(logicalPid, row, Signal.SIGUSR1)).toBeNull()
    expect(takeSignalWithInfo(row.signals.signalState, row.signals.interrupt).signal).toBe(0)
    expect(timers.activeProcessCount).toBe(0)
  })

  test("pid <= 0 fails ESRCH and signal 0 probes without queuing", () => {
    const { image, timers } = createOwnerEnv()
    expectErrno(() => serveGuestSigqueue(image, 0, Signal.SIGUSR1, QUEUED_VALUE), ProcessErrno.SRCH)
    expectErrno(
      () => serveGuestSigqueue(image, -1, Signal.SIGUSR1, QUEUED_VALUE),
      ProcessErrno.SRCH,
    )
    expect(serveGuestSigqueue(image, image.handle.pid, 0, QUEUED_VALUE).pids).toEqual([])
    expect(serveGuestKillPid(image, image.handle.pid, 0).pids).toEqual([])
    expect(timers.activeProcessCount).toBe(0)
  })

  test("an ignored signal drops its value, and a later value is not shadowed", () => {
    const { image, timers, row, logicalPid } = createOwnerEnv()
    serveGuestSignalMask(image, SignalMaskHow.BLOCK, signalBit(QUEUED_RT_SIGNAL))
    serveGuestSigqueue(image, image.handle.pid, QUEUED_RT_SIGNAL, QUEUED_VALUE)
    expect(blockedPendingSignals(row.signals.signalState)).toBe(signalBit(QUEUED_RT_SIGNAL))
    serveGuestSignalDisposition(image, QUEUED_RT_SIGNAL, SignalDisposition.IGNORE)
    expect(blockedPendingSignals(row.signals.signalState)).toBe(0n)
    expect(timers.activeProcessCount).toBe(0)
    serveGuestSignalDisposition(image, QUEUED_RT_SIGNAL, SignalDisposition.DEFAULT)
    serveGuestSigqueue(image, image.handle.pid, QUEUED_RT_SIGNAL, LATER_VALUE)
    expect(timers.claimQueuedSignal(logicalPid, row, QUEUED_RT_SIGNAL, true)).toMatchObject({
      code: SiCode.SI_QUEUE,
      value: LATER_VALUE,
    })
  })

  test("an unblocked default action is kill's: the process dies and nothing is queued", () => {
    const { image, timers, row } = createOwnerEnv()
    const outcome = serveGuestSigqueue(image, image.handle.pid, Signal.SIGTERM, QUEUED_VALUE)
    expect(outcome.fatalPids).toEqual([image.handle.pid])
    expect(timers.activeProcessCount).toBe(0)
    expect(readOutcome(row.signals.outcome)).toMatchObject({
      kind: ProcessExitKind.SIGNALED,
      code: Signal.SIGTERM,
    })
  })

  test("exec keeps the signal pending as an ordinary one and drops its value", () => {
    const { image, timers, row, logicalPid } = createOwnerEnv()
    serveGuestSignalMask(image, SignalMaskHow.BLOCK, signalBit(Signal.SIGUSR2))
    serveGuestSigqueue(image, image.handle.pid, Signal.SIGUSR2, QUEUED_VALUE)
    timers.clearQueuedOnExec(logicalPid, row)
    expect(timers.activeProcessCount).toBe(0)
    const taken = takeMaskedPendingSignalWithInfo(
      row.signals.signalState,
      signalBit(Signal.SIGUSR2),
    )
    expect(taken).toMatchObject({ signal: Signal.SIGUSR2, source: PendingSource.STANDARD })
  })

  test("signalfd records carry the sender pid, uid and value", () => {
    const { image, row, logicalPid } = createOwnerEnv()
    const mask = signalBit(Signal.SIGUSR2)
    serveGuestSignalMask(image, SignalMaskHow.BLOCK, mask)
    serveGuestSigqueue(image, image.handle.pid, Signal.SIGUSR2, -QUEUED_VALUE)
    const store = new SignalfdMaskStore()
    const ofdId = 1n
    store.set(ofdId, mask)
    const { result, replyPayload } = serveClaimSignalfd(image, store, ofdId, 4)
    expect(result).toBe(1)
    const view = new DataView(replyPayload.buffer, replyPayload.byteOffset, replyPayload.byteLength)
    expect(view.getUint32(SignalfdSiginfoLayout.SIGNO, true)).toBe(Signal.SIGUSR2)
    expect(view.getInt32(SignalfdSiginfoLayout.CODE, true)).toBe(SiCode.SI_QUEUE)
    expect(view.getUint32(SignalfdSiginfoLayout.PID, true)).toBe(logicalPid)
    expect(view.getUint32(SignalfdSiginfoLayout.UID, true)).toBe(SENDER_UID)
    expect(view.getInt32(SignalfdSiginfoLayout.INT, true)).toBe(-QUEUED_VALUE)
    expect(view.getBigUint64(SignalfdSiginfoLayout.PTR, true)).toBe(BigInt(-QUEUED_VALUE >>> 0))
    expect(blockedPendingSignals(row.signals.signalState)).toBe(0n)
  })

  test("request and claim frames round-trip", () => {
    expect(
      decodeOwnerRequestFrame(encodeOwnerSigqueue(OTHER_PID, QUEUED_RT_SIGNAL, -QUEUED_VALUE)),
    ).toEqual({
      kind: OwnerRequestKind.SIGQUEUE,
      pid: OTHER_PID,
      signal: QUEUED_RT_SIGNAL,
      value: -QUEUED_VALUE,
    })
    const claims: ClaimedQueuedSignal[] = [
      { code: SiCode.SI_QUEUE, pid: OTHER_PID, uid: SENDER_UID, value: -QUEUED_VALUE },
      { code: SiCode.SI_TIMER, timerId: 3, sivalLo: 0xdead_beef, sivalHi: 1, overrun: 2 },
    ]
    for (const claim of claims)
      expect(decodeClaimQueuedSignalReply(encodeClaimQueuedSignalReply(claim))).toEqual(claim)
  })
})

const GUEST_OUTPUT = [
  "probe: self ok, missing ESRCH, pid<=0 ESRCH, bad signal EINVAL",
  "sigtimedwait: code=SI_QUEUE pid=self value=0x1234",
  "pending keeps first: value=0x1234",
  "kill stays SI_USER",
  "ignore drops the value: next value=0x5678",
  `real-time signal ${QUEUED_RT_SIGNAL}: value=-7`,
  `signalfd: code=SI_QUEUE pid=self uid=${SENDER_UID} int=0x55aa`,
  "handler: code=SI_QUEUE pid=self",
  "child: kill and sigqueue to its parent both EPERM",
  "child: value=9 from parent",
  "parent: probe and sigqueue to its child ok",
  "",
].join("\n")

describe.skipIf(!CAN_COMPILE_LIBC)("compiled C sigqueue guest", () => {
  test("sigtimedwait, signalfd, handler and parent/child authority", async () => {
    const source = readFileSync(join(import.meta.dir, "fixtures/sigqueue-guest.c"), "utf8")
    const bytes = await compileInlineCProbe("sigqueue-guest", source, "wasm32-wasip1")
    const runtime = createRuntime({
      filesystem: { storage: "memory" },
      workers: {
        fs: new URL("../browser/fs-worker.ts", import.meta.url),
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url),
      },
    })
    cleanups.push(() => runtime.dispose())
    const programPath = "/bin/sigqueue-guest"
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "sigqueue-guest",
        programs: [{ path: programPath, source: async () => bytes }],
      }),
    ])
    const result = await runtime.run(programPath, [], { deadlineMs: 60_000 })
    expect(DECODER.decode(result.stderr.bytes)).toBe("")
    expect(DECODER.decode(result.stdout.bytes)).toBe(GUEST_OUTPUT)
    expect(result.exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
  }, 120_000)
})
