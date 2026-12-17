import { afterEach, describe, expect, test } from "bun:test"
import { EAGAIN, EFAULT, EINTR, EINVAL, ENOSYS } from "../core/control/errno.js"
import { NO_THREAD_SIGNAL } from "../core/control/park-lane.js"
import {
  DispatchFlags,
  RAW_SIGINFO_BYTES,
  RawSiginfoOffset,
  SIGSET_BYTES,
} from "../core/control/signal-restart.js"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI, type ProcessService } from "../proc/abi.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { createManagedSignalBackend, RuntimeSignalMode } from "../proc/abi/signal-handlers.js"
import { controlLoad, type ControlCells } from "../proc/control.js"
import { directoryState } from "../proc/directory.js"
import { packSigchldInfo, SigchldCode } from "../proc/directory/admission.js"
import { outcomeWord } from "../proc/outcome.js"
import type { ThreadSignalWaitClaim } from "../proc/owner/thread-codec.js"
import {
  SiCode,
  TimerClock,
  TimerNotify,
  type ClaimedQueuedSignal,
} from "../proc/owner/timer-codec.js"
import { PendingSignals } from "../proc/owner/thread-signals/store.ts"
import {
  createOwnerTimerStore,
  type TimerClockHooks,
  type TimerHandle,
} from "../proc/owner/timers.js"
import {
  blockedPendingSignals,
  changeSignalMask,
  createSignalState,
  publishSignal,
  publishTimerPendingBit,
  requestSignal,
  setSignalDisposition,
  SignalClaim,
  SignalDisposition,
  SignalMaskHow,
  signalPending,
  takeMaskedPendingSignalWithInfo,
  type SignalTransport,
  type SignalView,
} from "../proc/signals.js"
import { ProcessError, Signal } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntime } from "../runtime.js"
import { commandSignalImports } from "../../../tools/program-wasi-command.ts"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts"
import { makeBaseService } from "./fixtures/process-service-stub.ts"
import { TestVfs } from "./vfs-test-fs.js"

const NS_PER_MS = 1_000_000n

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const step of cleanups.splice(0).toReversed()) await step()
})

function sigBit(sig: number): bigint {
  return 1n << BigInt(sig - 1)
}

function writeTimespec(view: DataView, ptr: number, sec: bigint, nsec: number): void {
  view.setBigInt64(ptr, sec, true)
  view.setInt32(ptr + 8, nsec, true)
  view.setInt32(ptr + 12, 0, true)
}

function readRawSiginfo(view: DataView, ptr: number) {
  return {
    code: view.getInt32(ptr + RawSiginfoOffset.CODE, true),
    pid: view.getInt32(ptr + RawSiginfoOffset.PID, true),
    status: view.getInt32(ptr + RawSiginfoOffset.STATUS, true),
    valLo: view.getUint32(ptr + RawSiginfoOffset.VAL_LO, true),
    valHi: view.getUint32(ptr + RawSiginfoOffset.VAL_HI, true),
    overrun: view.getInt32(ptr + RawSiginfoOffset.OVERRUN, true),
    uid: view.getUint32(ptr + RawSiginfoOffset.UID, true),
  }
}

interface SigtimedwaitFixtureOptions {
  readonly signalClaim?: SignalClaim
  readonly nowNs?: () => bigint
  readonly wait?: (ms: number, word: ControlCells, expected: number) => void
  readonly parkIfStopped?: () => void
  readonly claimQueuedSignal?: (
    pid: number,
    signo: number,
    allowBlocked?: boolean,
  ) => ClaimedQueuedSignal | null
  readonly threadSignalWait?: ProcessService["threadSignalWait"]
  /** A secondary's park-lane hint, which only a secondary's transport carries. */
  readonly threadSignal?: Int32Array
}

function createSigtimedwaitFixture(options?: SigtimedwaitFixtureOptions) {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const sigchldInfo = new BigInt64Array(new SharedArrayBuffer(8))
  const park = new Int32Array(new SharedArrayBuffer(4))
  const transport: SignalTransport = {
    signalState: createSignalState(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: outcomeWord(),
    park,
    sigchldInfo,
    ...(options?.threadSignal ? { threadSignal: options.threadSignal } : {}),
  }
  const view: SignalView = {
    physicalOutcome: transport.outcome,
    physicalInterrupt: transport.interrupt,
    signals: transport,
    spawnDiagnostic: "",
  }
  const service = makeBaseService({
    ...(options?.claimQueuedSignal ? { claimQueuedSignal: options.claimQueuedSignal } : {}),
    ...(options?.threadSignalWait ? { threadSignalWait: options.threadSignalWait } : {}),
  })
  let landingCheck: (() => boolean) | undefined
  const dispatcher = new SignalDispatcher({
    signalView: () => view,
    checkFatal: () => {},
    hasPendingLanding: () => landingCheck?.() ?? false,
    ...(options?.signalClaim ? { signalClaim: options.signalClaim } : {}),
  })
  const abi = new ProcessABI({
    memory: () => memory,
    descriptors: new DescriptorTable(),
    fs: new TestVfs(),
    pid: 2,
    processIdentity: { pid: 2, parentPid: 1 },
    service,
    signals: transport,
    signalView: view,
    park,
    signalDispatcher: dispatcher,
    ...(options?.signalClaim ? { signalClaim: options.signalClaim } : {}),
    ...(options?.nowNs ? { nowNs: options.nowNs } : {}),
    ...(options?.wait ? { wait: options.wait } : {}),
    ...(options?.parkIfStopped ? { parkIfStopped: options.parkIfStopped } : {}),
  })
  landingCheck = () => abi.isLandingPending
  return { memory, dataView: new DataView(memory.buffer), transport, dispatcher, abi, park }
}

/**
 * A secondary's `sigtimedwait(SIGUSR1)` against an owner whose every reply advances the park word,
 * as the process owner's does. `onAsk` runs before the reply's wake and says whether this reply
 * finds the signal. A sleep is the real one's: it returns at once when the word is not the
 * expected value, and otherwise takes `sleepNs` unless `onSleep` ends it.
 */
function secondaryWait(options: {
  readonly onAsk?: (ask: number, park: Int32Array) => boolean
  readonly lateReplyWake?: boolean
  readonly sleepNs: bigint
}) {
  let now = 0n
  let asks = 0
  let sleeps = 0
  let owedWakes = 0
  const fixture = createSigtimedwaitFixture({
    signalClaim: SignalClaim.PROCESS_WIDE,
    threadSignal: new Int32Array(new SharedArrayBuffer(4)).fill(NO_THREAD_SIGNAL),
    threadSignalWait: () => {
      const found = options.onAsk?.(++asks, fixture.park) === true
      if (options.lateReplyWake) owedWakes++
      else Atomics.add(fixture.park, 0, 1)
      if (!found) return undefined
      const info = { code: SiCode.SI_USER, pid: 0, status: 0 }
      return { signal: Signal.SIGUSR1, info }
    },
    nowNs: () => now,
    wait: (_ms, word, expected) => {
      if (controlLoad(word, 0) !== expected) return
      sleeps++
      if (owedWakes === 0) now += options.sleepNs
      Atomics.add(fixture.park, 0, owedWakes)
      owedWakes = 0
    },
  })
  const setPtr = 64
  const signoPtr = 80
  const timeoutPtr = 128
  fixture.dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)
  writeTimespec(fixture.dataView, timeoutPtr, 0n, 10_000_000)
  const { sigtimedwait } = fixture.abi.imports
  return {
    run: () => sigtimedwait!(setPtr, signoPtr, 0, timeoutPtr),
    signo: () => fixture.dataView.getInt32(signoPtr, true),
    asks: () => asks,
    sleeps: () => sleeps,
  }
}

async function waitForOutput(chunks: readonly Uint8Array[], expected: string): Promise<void> {
  const decoder = new TextDecoder()
  const deadline = performance.now() + 8_000
  while (performance.now() < deadline) {
    const joined = chunks.map((chunk) => decoder.decode(chunk)).join("")
    if (joined.includes(expected)) return
    await Bun.sleep(10)
  }
  throw new Error(`timed out waiting for stdout containing ${JSON.stringify(expected)}`)
}

function assertInSetRaceConsumed(withDispatcher: boolean): void {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const dataView = new DataView(memory.buffer)
  const park = new Int32Array(new SharedArrayBuffer(4))
  const transport: SignalTransport = {
    signalState: createSignalState(),
    interrupt: new Int32Array(new SharedArrayBuffer(4)),
    requestedSignal: new Int32Array(new SharedArrayBuffer(4)),
    outcome: outcomeWord(),
    park,
    sigchldInfo: new BigInt64Array(new SharedArrayBuffer(8)),
  }
  const view: SignalView = {
    physicalOutcome: transport.outcome,
    physicalInterrupt: transport.interrupt,
    signals: transport,
    spawnDiagnostic: "",
  }
  let checkFatalCalls = 0
  let injected = false
  let handlerCalls = 0
  const dispatcher = withDispatcher
    ? new SignalDispatcher({
        signalView: () => view,
        checkFatal: () => {},
        hasPendingLanding: () => false,
      })
    : undefined
  const backend = createManagedSignalBackend({
    service: { kill: () => {}, defaultSignal: () => {} },
    pid: 2,
    signalView: view,
    signals: transport,
    ...(dispatcher ? { dispatcher } : {}),
    park,
    inChildMode: () => false,
    hasPendingLanding: () => false,
    assertNotLanding: () => {},
    checkActive: () => {},
    checkFatal: () => {
      checkFatalCalls++
      // Call 3 runs inside claimNextSignal right after takeMaskedPendingSignalWithInfo
      // misses and strictly before runSigtimedwaitWait checks for interrupting signals.
      if (checkFatalCalls === 3 && !injected) {
        injected = true
        requestSignal(transport, Signal.SIGUSR1, true)
      }
    },
    afterJobControlAction: () => {},
    notifyLocalWake: () => {},
    view: (ptr, length) => new DataView(memory.buffer, ptr >>> 0, length),
    runResult: (operation) => {
      try {
        return operation()
      } catch (error) {
        if (error instanceof ProcessError) return -error.errno
        throw error
      }
    },
    exitWasi: () => {
      throw new Error("unexpected exitWasi")
    },
    exitSignal: () => {
      throw new Error("unexpected exitSignal")
    },
  })
  dispatcher?.bind(() => {
    handlerCalls++
    backend.claimSignal(256)
    return DispatchFlags.RAN
  })

  expect(backend.signal(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)).toBe(0)
  checkFatalCalls = 0

  const setPtr = 64
  const signoPtr = 80
  const infoPtr = 96
  dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)

  expect(backend.sigtimedwait(setPtr, signoPtr, infoPtr, 0)).toBe(0)
  expect(injected).toBe(true)
  expect(handlerCalls).toBe(0)
  expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGUSR1)
  expect(signalPending(transport)).toBe(false)
}

describe("POSIX runtime_proc.sigtimedwait", () => {
  test("drains blocked default-action SIGPIPE with zero timeout so later unblock does not kill the process", () => {
    const { dataView, transport, abi } = createSigtimedwaitFixture()
    const { signal, signal_mask, sigtimedwait } = abi.imports

    const setPtr = 64
    const signoPtr = 80
    const infoPtr = 96
    const timeoutPtr = 128

    // Block SIGPIPE (default disposition is fatal).
    dataView.setBigUint64(setPtr, sigBit(Signal.SIGPIPE), true)
    expect(signal_mask!(SignalMaskHow.BLOCK, setPtr, 0)).toBe(0)

    // Raise SIGPIPE while blocked; it stays pending and wakes park without touching interrupt.
    const parkBefore = Atomics.load(transport.park!, 0)
    expect(signal!(Signal.SIGPIPE, RuntimeSignalMode.RAISE)).toBe(0)
    expect(Atomics.load(transport.park!, 0)).toBeGreaterThan(parkBefore)
    expect(controlLoad(transport.interrupt, 0)).toBe(0)
    expect(blockedPendingSignals(transport.signalState)).toBe(sigBit(Signal.SIGPIPE))

    // Zero-timeout sigtimedwait drains SIGPIPE and populates signo + zeroed SI_USER siginfo.
    writeTimespec(dataView, timeoutPtr, 0n, 0)
    new Uint8Array(dataView.buffer, infoPtr, RAW_SIGINFO_BYTES).fill(0x55)
    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(0)
    expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGPIPE)
    expect(readRawSiginfo(dataView, infoPtr)).toEqual({
      code: 0,
      pid: 0,
      status: 0,
      valLo: 0,
      valHi: 0,
      overrun: 0,
      uid: 0,
    })
    expect(blockedPendingSignals(transport.signalState)).toBe(0n)

    // Subsequent zero-timeout drain returns -EAGAIN.
    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(-EAGAIN)

    // Unblocking SIGPIPE now must succeed without terminating the process.
    expect(signal_mask!(SignalMaskHow.UNBLOCK, setPtr, 0)).toBe(0)
  })

  test("zero-timeout poll returns -EAGAIN immediately without blocking, and infoPtr=0 works", () => {
    let waitCalls = 0
    const { dataView, transport, abi } = createSigtimedwaitFixture({
      wait: () => {
        waitCalls++
      },
    })
    const { signal_mask, sigtimedwait } = abi.imports

    const setPtr = 64
    const signoPtr = 80
    const timeoutPtr = 96
    dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)
    writeTimespec(dataView, timeoutPtr, 0n, 0)

    expect(sigtimedwait!(setPtr, signoPtr, 0, timeoutPtr)).toBe(-EAGAIN)
    expect(waitCalls).toBe(0)

    // Block + publish SIGUSR1, then claim with infoPtr = 0 (NULL).
    expect(signal_mask!(SignalMaskHow.BLOCK, setPtr, 0)).toBe(0)
    requestSignal(transport, Signal.SIGUSR1, true)
    expect(sigtimedwait!(setPtr, signoPtr, 0, timeoutPtr)).toBe(0)
    expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGUSR1)
    expect(waitCalls).toBe(0)
  })

  test("finite timeout measures CLOCK_MONOTONIC and returns -EAGAIN upon expiry", () => {
    let clockNs = 1_000n * NS_PER_MS
    const observedWaits: number[] = []
    const { dataView, abi } = createSigtimedwaitFixture({
      nowNs: () => clockNs,
      wait: (ms) => {
        observedWaits.push(ms)
        // First wait is a spurious early wake (+10ms); second reaches expiry (+20ms).
        clockNs += observedWaits.length === 1 ? 10n * NS_PER_MS : 20n * NS_PER_MS
      },
    })

    const setPtr = 64
    const signoPtr = 80
    const timeoutPtr = 96
    dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)
    writeTimespec(dataView, timeoutPtr, 0n, 25_000_000)

    expect(abi.imports.sigtimedwait!(setPtr, signoPtr, 0, timeoutPtr)).toBe(-EAGAIN)
    expect(observedWaits).toEqual([25, 15])
  })

  test("validates pointers, timeout fields, SIGKILL/SIGSTOP masking, and processWide before consuming", () => {
    const { memory, dataView, transport, abi } = createSigtimedwaitFixture()
    const { signal_mask, sigtimedwait } = abi.imports
    const end = memory.buffer.byteLength

    const setPtr = 64
    const signoPtr = 80
    const infoPtr = 96
    const timeoutPtr = 128

    // Leave a pending blocked SIGUSR1 to verify errors never consume it.
    dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)
    expect(signal_mask!(SignalMaskHow.BLOCK, setPtr, 0)).toBe(0)
    requestSignal(transport, Signal.SIGUSR1, true)

    // Null mandatory pointers return -EFAULT.
    expect(sigtimedwait!(0, signoPtr, 0, 0)).toBe(-EFAULT)
    expect(sigtimedwait!(setPtr, 0, 0, 0)).toBe(-EFAULT)

    // Out-of-bounds spans return -EFAULT.
    expect(sigtimedwait!(end - SIGSET_BYTES + 4, signoPtr, 0, 0)).toBe(-EFAULT)
    expect(sigtimedwait!(setPtr, end - 2, 0, 0)).toBe(-EFAULT)
    expect(sigtimedwait!(setPtr, signoPtr, end - RAW_SIGINFO_BYTES + 4, 0)).toBe(-EFAULT)
    expect(sigtimedwait!(setPtr, signoPtr, 0, end - 8)).toBe(-EFAULT)

    // Invalid timeout fields return -EINVAL.
    writeTimespec(dataView, timeoutPtr, -1n, 0)
    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(-EINVAL)
    writeTimespec(dataView, timeoutPtr, 0n, -1)
    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(-EINVAL)
    writeTimespec(dataView, timeoutPtr, 0n, 1_000_000_000)
    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(-EINVAL)

    // SIGUSR1 must still be pending after all validation failures.
    expect(blockedPendingSignals(transport.signalState)).toBe(sigBit(Signal.SIGUSR1))

    // SIGKILL and SIGSTOP bits are silently masked off.
    const killStopPtr = 160
    dataView.setBigUint64(killStopPtr, sigBit(Signal.SIGKILL) | sigBit(Signal.SIGSTOP), true)
    writeTimespec(dataView, timeoutPtr, 0n, 0)
    expect(sigtimedwait!(killStopPtr, signoPtr, 0, timeoutPtr)).toBe(-EAGAIN)

    // Own-memory members reject sigtimedwait with -EINVAL.
    const member = createSigtimedwaitFixture({ signalClaim: SignalClaim.MEMBER })
    member.dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)
    expect(member.abi.imports.sigtimedwait!(setPtr, signoPtr, 0, 0)).toBe(-EINVAL)

    // Drain the still-pending SIGUSR1 cleanly.
    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(0)
    expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGUSR1)
  })

  test("a secondary thread takes the owner's claim, with its siginfo, and polls to -EAGAIN", () => {
    const sets: bigint[] = []
    const claims: ThreadSignalWaitClaim[] = [
      { signal: Signal.SIGCHLD, info: { code: SigchldCode.CLD_EXITED, pid: 12, status: 3 } },
      { signal: Signal.SIGUSR1, info: { code: SiCode.SI_QUEUE, pid: 4, uid: 1000, value: 9 } },
    ]
    const { dataView, abi } = createSigtimedwaitFixture({
      signalClaim: SignalClaim.PROCESS_WIDE,
      threadSignalWait: (set) => {
        sets.push(set)
        return claims.shift()
      },
    })
    const setPtr = 64
    const signoPtr = 80
    const infoPtr = 96
    const timeoutPtr = 128
    const waitSet = sigBit(Signal.SIGCHLD) | sigBit(Signal.SIGUSR1) | sigBit(Signal.SIGKILL)
    dataView.setBigUint64(setPtr, waitSet, true)
    writeTimespec(dataView, timeoutPtr, 0n, 0)
    const { sigtimedwait } = abi.imports
    new Uint8Array(dataView.buffer, infoPtr, RAW_SIGINFO_BYTES).fill(0x55)
    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(0)
    expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGCHLD)
    expect(readRawSiginfo(dataView, infoPtr)).toEqual({
      code: SigchldCode.CLD_EXITED,
      pid: 12,
      status: 3,
      valLo: 0,
      valHi: 0,
      overrun: 0,
      uid: 0,
    })
    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(0)
    expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGUSR1)
    expect(readRawSiginfo(dataView, infoPtr)).toMatchObject({
      code: SiCode.SI_QUEUE,
      pid: 4,
      uid: 1000,
      valLo: 9,
    })
    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(-EAGAIN)
    // SIGKILL never reaches the owner's set.
    expect(new Set(sets)).toEqual(new Set([sigBit(Signal.SIGCHLD) | sigBit(Signal.SIGUSR1)]))
  })

  test("a secondary's caught signal outside its set interrupts its wait with -EINTR", () => {
    const hint = new Int32Array(new SharedArrayBuffer(4))
    hint[0] = Signal.SIGUSR2
    const claimed: number[] = []
    const { dataView, dispatcher, abi } = createSigtimedwaitFixture({
      signalClaim: SignalClaim.PROCESS_WIDE,
      threadSignal: hint,
      threadSignalWait: () => undefined,
      claimQueuedSignal: (_pid, signo) => {
        claimed.push(signo)
        Atomics.store(hint, 0, NO_THREAD_SIGNAL)
        return { code: SiCode.SI_TKILL, pid: 3, uid: 0, value: 0 }
      },
    })
    let handled = 0
    dispatcher.bind(() => {
      handled = abi.imports.claim_signal!(256)
      return DispatchFlags.RAN | DispatchFlags.SA_RESTART
    })
    const setPtr = 64
    const signoPtr = 80
    dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)
    // The owner's hint names a caught signal the thread leaves unblocked: its handler runs.
    expect(abi.imports.sigtimedwait!(setPtr, signoPtr, 0, 0)).toBe(-EINTR)
    expect(handled).toBe(Signal.SIGUSR2)
    expect(claimed).toEqual([Signal.SIGUSR2])
  })

  test("a secondary's finite wait with nothing to take ends with -EAGAIN", () => {
    let now = 0n
    let waits = 0
    const { dataView, abi } = createSigtimedwaitFixture({
      signalClaim: SignalClaim.PROCESS_WIDE,
      threadSignal: new Int32Array(new SharedArrayBuffer(4)).fill(NO_THREAD_SIGNAL),
      threadSignalWait: () => undefined,
      nowNs: () => now,
      wait: () => {
        waits++
        now += 2_000_000n
      },
    })
    const setPtr = 64
    const signoPtr = 80
    const timeoutPtr = 128
    dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)
    writeTimespec(dataView, timeoutPtr, 0n, 5_000_000)
    expect(abi.imports.sigtimedwait!(setPtr, signoPtr, 0, timeoutPtr)).toBe(-EAGAIN)
    expect(waits).toBeGreaterThan(0)
  })

  test("a secondary with nothing to take asks the owner once and then sleeps", () => {
    const wait = secondaryWait({
      sleepNs: 10n * NS_PER_MS,
      onAsk: (ask) => {
        if (ask > 100) throw new Error("the wait never slept")
        return false
      },
    })
    expect(wait.run()).toBe(-EAGAIN)
    // One ask before the sleep and one after it, at the deadline.
    expect(wait.sleeps()).toBe(1)
    expect(wait.asks()).toBe(2)
  })

  test("a signal that arrives between the owner's empty reply and the sleep is taken", () => {
    const wait = secondaryWait({
      sleepNs: 10n * NS_PER_MS,
      onAsk: (ask, park) => {
        // Sent just after the first claim found nothing: its wake precedes the sleep.
        if (ask === 1) Atomics.add(park, 0, 1)
        return ask > 1
      },
    })
    expect(wait.run()).toBe(0)
    expect(wait.signo()).toBe(Signal.SIGUSR1)
    expect(wait.sleeps()).toBe(0)
  })

  test("a signal whose wake lands before the reply's own is taken when that one lands", () => {
    const wait = secondaryWait({
      sleepNs: 10n * NS_PER_MS,
      lateReplyWake: true,
      onAsk: (ask, park) => {
        if (ask === 1) Atomics.add(park, 0, 1)
        return ask > 1
      },
    })
    expect(wait.run()).toBe(0)
    expect(wait.signo()).toBe(Signal.SIGUSR1)
    expect(wait.sleeps()).toBe(1)
  })

  test("unblocked handled signal outside set interrupts with -EINTR even when SA_RESTART is set", () => {
    const { dataView, transport, dispatcher, abi } = createSigtimedwaitFixture()
    const { signal, claim_signal, sigtimedwait } = abi.imports

    expect(signal!(Signal.SIGUSR2, RuntimeSignalMode.HANDLE)).toBe(0)
    let handledSig = 0
    dispatcher.bind(() => {
      handledSig = claim_signal!(256)
      return DispatchFlags.RAN | DispatchFlags.SA_RESTART
    })

    // Enqueue unblocked SIGUSR2 while sigtimedwait waits for SIGUSR1 (not in set).
    requestSignal(transport, Signal.SIGUSR2, true)
    const setPtr = 64
    const signoPtr = 80
    dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)

    expect(sigtimedwait!(setPtr, signoPtr, 0, 0)).toBe(-EINTR)
    expect(handledSig).toBe(Signal.SIGUSR2)
    expect(signalPending(transport)).toBe(false)
  })

  test("unblocked handled signal inside set arriving after masked scan is consumed without -EINTR or handler dispatch", () => {
    assertInSetRaceConsumed(true)
    assertInSetRaceConsumed(false)
  })

  test("command host drains pending signals immediately, returns -EAGAIN on zero timeout, and returns -ENOSYS on blocking waits", () => {
    const memory = new WebAssembly.Memory({ initial: 1 })
    const dataView = new DataView(memory.buffer)
    const signals = commandSignalImports(() => memory)

    const setPtr = 64
    const signoPtr = 80
    const infoPtr = 96
    const timeoutPtr = 128

    // Block SIGUSR1 so raised signals stay pending for synchronous drain.
    dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)
    expect(signals.signal_mask(SignalMaskHow.BLOCK, setPtr, 0)).toBe(0)

    // 1. Immediate drain succeeds with zero timeout, positive timeout, and null timeout.
    writeTimespec(dataView, timeoutPtr, 0n, 0)
    expect(signals.signal(Signal.SIGUSR1, RuntimeSignalMode.RAISE)).toBe(0)
    new Uint8Array(memory.buffer, infoPtr, RAW_SIGINFO_BYTES).fill(0x55)
    expect(signals.sigtimedwait(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(0)
    expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGUSR1)
    expect(readRawSiginfo(dataView, infoPtr)).toEqual({
      code: 0,
      pid: 0,
      status: 0,
      valLo: 0,
      valHi: 0,
      overrun: 0,
      uid: 0,
    })

    writeTimespec(dataView, timeoutPtr, 1n, 0)
    expect(signals.signal(Signal.SIGUSR1, RuntimeSignalMode.RAISE)).toBe(0)
    expect(signals.sigtimedwait(setPtr, signoPtr, 0, timeoutPtr)).toBe(0)
    expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGUSR1)

    expect(signals.signal(Signal.SIGUSR1, RuntimeSignalMode.RAISE)).toBe(0)
    expect(signals.sigtimedwait(setPtr, signoPtr, infoPtr, 0)).toBe(0)
    expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGUSR1)

    // 2. Zero-timeout poll with no pending signal returns -EAGAIN.
    writeTimespec(dataView, timeoutPtr, 0n, 0)
    expect(signals.sigtimedwait(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(-EAGAIN)

    // 3. Positive timeout with no pending signal returns -ENOSYS (never fabricates elapsed timeout).
    writeTimespec(dataView, timeoutPtr, 1n, 0)
    expect(signals.sigtimedwait(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(-ENOSYS)
    writeTimespec(dataView, timeoutPtr, 0n, 1)
    expect(signals.sigtimedwait(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(-ENOSYS)

    // 4. Null timeout (sigwaitinfo / sigwait) with no pending signal returns -ENOSYS.
    expect(signals.sigtimedwait(setPtr, signoPtr, infoPtr, 0)).toBe(-ENOSYS)

    // 5. Invalid timeout and pointers still validate ahead of drain/ENOSYS.
    writeTimespec(dataView, timeoutPtr, -1n, 0)
    expect(signals.sigtimedwait(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(-EINVAL)
    writeTimespec(dataView, timeoutPtr, 0n, 1_000_000_000)
    expect(signals.sigtimedwait(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(-EINVAL)
    expect(signals.sigtimedwait(0, signoPtr, 0, 0)).toBe(-EFAULT)
    expect(signals.sigtimedwait(setPtr, 0, 0, 0)).toBe(-EFAULT)
  })

  test("populates SIGCHLD and blocked POSIX timer SI_TIMER raw_siginfo records", () => {
    const claimedTimers: { signo: number; allowBlocked: boolean | undefined }[] = []
    const { dataView, transport, abi } = createSigtimedwaitFixture({
      claimQueuedSignal: (_pid, signo, allowBlocked) => {
        claimedTimers.push({ signo, allowBlocked })
        return {
          code: SiCode.SI_TIMER,
          timerId: 7,
          sivalLo: 0x1234_5678,
          sivalHi: 0x9abc_def0,
          overrun: 3,
        }
      },
    })
    const { signal_mask, sigtimedwait } = abi.imports

    const setPtr = 64
    const signoPtr = 80
    const infoPtr = 96
    const timeoutPtr = 128
    writeTimespec(dataView, timeoutPtr, 0n, 0)

    // 1. Blocked SIGCHLD with tear-free PROCESS_SIGCHLD_INFO.
    dataView.setBigUint64(setPtr, sigBit(Signal.SIGCHLD), true)
    expect(signal_mask!(SignalMaskHow.BLOCK, setPtr, 0)).toBe(0)
    Atomics.store(
      transport.sigchldInfo!,
      0,
      packSigchldInfo({ pid: 42, code: SigchldCode.CLD_EXITED, status: 9 }),
    )
    publishSignal(transport.signalState, Signal.SIGCHLD)

    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(0)
    expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGCHLD)
    expect(readRawSiginfo(dataView, infoPtr)).toEqual({
      code: SigchldCode.CLD_EXITED,
      pid: 42,
      status: 9,
      valLo: 0,
      valHi: 0,
      overrun: 0,
      uid: 0,
    })

    // 2. Blocked POSIX timer on SIGALRM via real OwnerTimerStore + allowBlocked flag.
    const ownerEnv = makeS2a2OwnerEnv()
    const ownerRow = directoryState(ownerEnv.image.handle)
    const logicalPid = ownerRow.processIdentity.pid
    const ownerPark = new Int32Array(new SharedArrayBuffer(4))
    const ownerRoot = {
      ...ownerEnv.image.root,
      imageParks: new Map([[ownerRow.pid, new Set([ownerPark])]]),
    }
    let monoNs = 500n * NS_PER_MS
    let nextHandleId = 1
    const scheduled = new Map<number, { cb: () => void }>()
    const clock: TimerClockHooks = {
      nowNs: () => monoNs,
      setTimer: (cb) => {
        const id = nextHandleId++
        scheduled.set(id, { cb })
        return id as unknown as TimerHandle
      },
      clearTimer: (handle) => {
        scheduled.delete(handle as unknown as number)
      },
    }
    const pending = new PendingSignals()
    const timers = createOwnerTimerStore(() => ownerRoot, pending, {}, clock)
    cleanups.push(() => timers.dispose())

    // Block SIGALRM (DEFAULT disposition) and observe blocked wakeup on ownerPark.
    changeSignalMask(ownerRow.signals.signalState, SignalMaskHow.BLOCK, sigBit(Signal.SIGALRM))
    const tid = timers.timerCreate(
      logicalPid,
      TimerClock.MONOTONIC,
      TimerNotify.SIGNAL,
      Signal.SIGALRM,
      0xdead_beef,
      0x0000_0042,
    )
    timers.timerSettime(logicalPid, tid, 0, {
      intervalSec: 0n,
      intervalNsec: 0,
      valueSec: 0n,
      valueNsec: 5_000_000,
    })
    const parkBeforeTimer = Atomics.load(ownerPark, 0)
    monoNs += 10n * NS_PER_MS
    for (const entry of Array.from(scheduled.values())) entry.cb()

    // Firing while blocked must wake the process park word without setting interrupt.
    expect(Atomics.load(ownerPark, 0)).toBeGreaterThan(parkBeforeTimer)
    expect(controlLoad(ownerRow.signals.interrupt, 0)).toBe(0)
    // Regular claim_signal (allowBlocked = false) must NOT claim a blocked timer signal.
    expect(pending.claim(ownerRow, Signal.SIGALRM)).toBeNull()
    // sigtimedwait (allowBlocked = true) DOES claim the blocked timer signal and clears the bit.
    expect(pending.claim(ownerRow, Signal.SIGALRM, true)).toEqual({
      code: SiCode.SI_TIMER,
      timerId: tid,
      sivalLo: 0xdead_beef,
      sivalHi: 0x0000_0042,
      overrun: 0,
    })

    // 3. ProcessABI sigtimedwait writes SI_TIMER raw_siginfo with allowBlocked = true.
    dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR2), true)
    expect(signal_mask!(SignalMaskHow.BLOCK, setPtr, 0)).toBe(0)
    publishTimerPendingBit(transport.signalState, Signal.SIGUSR2, transport.interrupt)
    expect(sigtimedwait!(setPtr, signoPtr, infoPtr, timeoutPtr)).toBe(0)
    expect(dataView.getInt32(signoPtr, true)).toBe(Signal.SIGUSR2)
    expect(claimedTimers).toEqual([{ signo: Signal.SIGUSR2, allowBlocked: true }])
    expect(readRawSiginfo(dataView, infoPtr)).toEqual({
      code: SiCode.SI_TIMER,
      pid: 7,
      status: 0,
      valLo: 0x1234_5678,
      valHi: 0x9abc_def0,
      overrun: 3,
      uid: 0,
    })
  })

  test("returns 1 when a Phase 1 fork landing becomes pending during wait or handler dispatch", () => {
    // Case A: landing triggered during wait.
    let triggerOnWait = false
    const fixtureA = createSigtimedwaitFixture({
      wait: () => {
        if (triggerOnWait) fixtureA.abi.markLandingPending()
      },
    })
    const setPtr = 64
    const signoPtr = 80
    fixtureA.dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)
    triggerOnWait = true
    expect(fixtureA.abi.imports.sigtimedwait!(setPtr, signoPtr, 0, 0)).toBe(1)

    // Case B: landing triggered inside interrupting signal handler.
    const fixtureB = createSigtimedwaitFixture()
    expect(fixtureB.abi.imports.signal!(Signal.SIGUSR2, RuntimeSignalMode.HANDLE)).toBe(0)
    fixtureB.dispatcher.bind(() => {
      fixtureB.abi.imports.claim_signal!(256)
      fixtureB.abi.markLandingPending()
      return DispatchFlags.RAN
    })
    requestSignal(fixtureB.transport, Signal.SIGUSR2, true)
    fixtureB.dataView.setBigUint64(setPtr, sigBit(Signal.SIGUSR1), true)
    expect(fixtureB.abi.imports.sigtimedwait!(setPtr, signoPtr, 0, 0)).toBe(1)
  })

  test("takeMaskedPendingSignalWithInfo picks lowest catchable signal and updates wake hints", () => {
    const state = createSignalState()
    const interrupt = new Int32Array(new SharedArrayBuffer(4))
    setSignalDisposition(state, Signal.SIGUSR1, SignalDisposition.HANDLE, interrupt)
    setSignalDisposition(state, Signal.SIGUSR2, SignalDisposition.HANDLE, interrupt)
    publishSignal(state, Signal.SIGUSR1)
    publishSignal(state, Signal.SIGUSR2)
    Atomics.store(interrupt, 0, Signal.SIGUSR1)

    // Wait for both SIGUSR1 (10) and SIGUSR2 (12): lowest (10) wins, hint re-arms for 12.
    const first = takeMaskedPendingSignalWithInfo(
      state,
      sigBit(Signal.SIGUSR1) | sigBit(Signal.SIGUSR2),
      interrupt,
    )
    expect(first.signal).toBe(Signal.SIGUSR1)
    expect(first.source).toBe("standard")
    expect(Atomics.load(interrupt, 0)).toBe(Signal.SIGUSR2)

    const second = takeMaskedPendingSignalWithInfo(state, sigBit(Signal.SIGUSR2), interrupt)
    expect(second.signal).toBe(Signal.SIGUSR2)
    expect(Atomics.load(interrupt, 0)).toBe(0)
  })

  test("real Worker: async kill wakes blocked sigtimedwait immediately for blocked SIGUSR1", async () => {
    const wasm = await compileWat(
      "sigtimedwait-async.wat",
      `
      (module
        (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
        (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))
        (import "runtime_proc" "signal_mask" (func $rp_mask (param i32 i32 i32) (result i32)))
        (import "runtime_proc" "sigtimedwait" (func $rp_sigtimedwait (param i32 i32 i32 i32) (result i32)))
        (memory (export "memory") 1)
        (data (i32.const 128) "ready\\0a")
        (func (export "_start")
          (local $rc i32)
          ;; Block SIGUSR1 (bit 9 = 512) at offset 32 (DEFAULT disposition = fatal if unblocked while pending)
          (i64.store (i32.const 32) (i64.const 512))
          (drop (call $rp_mask (i32.const 0) (i32.const 32) (i32.const 0)))
          ;; Announce ready on stdout
          (i32.store (i32.const 16) (i32.const 128))
          (i32.store (i32.const 20) (i32.const 6))
          (drop (call $fd_write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24)))
          ;; Infinite sigtimedwait(set=32, signo=48, info=64, timeout=0)
          (local.set $rc (call $rp_sigtimedwait (i32.const 32) (i32.const 48) (i32.const 64) (i32.const 0)))
          ;; Unblock SIGUSR1: must not kill process because sigtimedwait consumed it.
          (drop (call $rp_mask (i32.const 1) (i32.const 32) (i32.const 0)))
          (if (i32.and
                (i32.eq (local.get $rc) (i32.const 0))
                (i32.eq (i32.load (i32.const 48)) (i32.const 10)))
            (then (call $proc_exit (i32.const 0)))
          )
          (call $proc_exit (i32.const 9))
        )
      )
      `,
    )
    const runtime = createRuntime()
    cleanups.push(() => runtime.dispose())
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "sigtimedwait-async",
        programs: [{ path: "/bin/sigtimedwait-async", source: async () => wasm }],
      }),
    ])
    const stdoutChunks: Uint8Array[] = []
    const handle = runtime.spawn("/bin/sigtimedwait-async", [], {
      deadlineMs: 10_000,
      stdout: {
        onChunk: (chunk) => {
          stdoutChunks.push(Uint8Array.from(chunk))
        },
      },
    })
    await waitForOutput(stdoutChunks, "ready\n")
    await handle.signal(Signal.SIGUSR1)
    const result = await handle.result
    expect(result.exit).toEqual({ kind: "exited", code: 0, status: 0 })
  })
})
