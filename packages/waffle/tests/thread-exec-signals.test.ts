import { afterEach, describe, expect, test } from "bun:test"
import { createWorkerSignalView } from "../browser/worker/fork-controller.js"
import { createRaiseSigpipe } from "../browser/worker/process-bindings.js"
import { RuntimeSignalMode } from "../core/control/signal-restart.js"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI } from "../proc/abi.js"
import { controlLoad } from "../proc/control.js"
import { directoryState } from "../proc/directory.js"
import { MAIN_THREAD_ID } from "../proc/directory/arbiter.js"
import { allocateOwnerRequestArea, type OwnerRequestLane } from "../proc/owner/lane.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import {
  encodeOwnerKillPid,
  encodeOwnerSignalDisposition,
  encodeOwnerSignalMask,
  encodeOwnerSigqueue,
} from "../proc/owner/request-codec.js"
import { encodeOwnerThreadKill } from "../proc/owner/thread-codec.js"
import { readOutcome } from "../proc/outcome.js"
import {
  blockedPendingSignals,
  changeSignalMask,
  requestSelfSignal,
  SignalAction,
  SignalClaim,
  SignalDisposition,
  signalDisposition,
  signalMask,
  SignalMaskHow,
  type SignalTransport,
} from "../proc/signals.js"
import { ProcessErrno, Signal } from "../proc/types.js"
import { WorkerProcessClient } from "../proc/worker-client.js"
import { mainImageOwner } from "./fixtures/image-owner.ts"
import { laneResult, MAIN_IMAGE, ownerWithThreads, ROOT_KEY } from "./fixtures/owner-thread.ts"
import { TestVfs } from "./vfs-test-fs.js"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

const SECONDARY_ID = 2
const QUEUED_VALUE = 42
const SUCCESSOR_CONTEXT = 7
const bit = (...signals: number[]) =>
  signals.reduce((set, signal) => set | (1n << BigInt(signal - 1)), 0n)

/** A process whose second thread seals an exec, and the turns around that seal. */
async function execProcess() {
  const f = await ownerWithThreads(cleanup)
  const secondary = f.secondaries[0]!
  const row = directoryState(f.child)
  const { signalState } = row.signals
  const generation = controlLoad(row.imageAdmission)
  const ask = async (lane: OwnerRequestLane, body: Uint8Array) =>
    expect(await laneResult(lane, lane.publish(body))).toBe(0)
  const setMask = (lane: OwnerRequestLane, mask: bigint) =>
    ask(lane, encodeOwnerSignalMask(SignalMaskHow.SETMASK, mask))
  const target = {
    root: ROOT_KEY,
    slot: f.child.slot,
    pid: f.child.pid,
    generation,
  }
  const requestSeal = (key: number, epoch: number) => {
    const id = f.pages.length + 1
    f.service.handle({
      type: OwnerControlType.EXEC_SEAL,
      id,
      key,
      threadCpuMicros: 0,
      ...target,
      generation: epoch,
    })
    const reply = f.pages.at(-1)
    expect(reply).toMatchObject({ type: OwnerPageType.EXEC_SEALED, id })
    return reply
  }
  const seal = (key: number) => expect(requestSeal(key, generation)).toMatchObject({ ok: true })
  /** Ask for the new image after a proven stop of each of `stopped`. */
  const requestCommit = (stopped: readonly number[]) => {
    for (const key of stopped) {
      f.service.handle({ type: OwnerControlType.RETIRE_IMAGE, key })
      const { root, pid } = target
      const witness = { key, root, pid, logicalPid: pid, generation }
      f.service.handle({ type: OwnerControlType.IMAGE_STOPPED, ...witness })
    }
    const id = f.pages.length + 1
    const request = { id, guest: true, contextKey: SUCCESSOR_CONTEXT, ...target }
    f.service.handle({ type: OwnerControlType.EXEC_COMMIT, ...request })
    const reply = f.pages.find((m) => m.type === OwnerPageType.EXEC_COMMITTED && m.id === id)
    if (reply?.type !== OwnerPageType.EXEC_COMMITTED) throw new Error("missing exec commit")
    return reply
  }
  const commit = () => {
    const reply = requestCommit([MAIN_IMAGE, secondary.key])
    expect(reply.ok).toBe(true)
    return reply.fatal
  }
  const sendProcess = (signal: number) =>
    f.service.handle({
      type: OwnerControlType.SIGNAL_PID,
      id: f.pages.length + 1,
      root: ROOT_KEY,
      pid: f.child.pid,
      signal,
    })
  return {
    child: f.child,
    doorbell: f.doorbell,
    main: f.main,
    secondary,
    signalState,
    outcome: () => readOutcome(row.signals.outcome),
    dispose: (signal: number, mode: number) =>
      ask(f.main, encodeOwnerSignalDisposition(signal, mode)),
    sendThread: (signal: number) => ask(f.main, encodeOwnerThreadKill(SECONDARY_ID, signal)),
    sendMain: (signal: number) =>
      ask(secondary.lane, encodeOwnerThreadKill(MAIN_THREAD_ID, signal)),
    raiseOnMain: (signal: number) => ask(f.main, encodeOwnerThreadKill(MAIN_THREAD_ID, signal)),
    sendProcess,
    queueProcess: (signal: number) =>
      ask(f.main, encodeOwnerSigqueue(f.child.pid, signal, QUEUED_VALUE)),
    setMask,
    seal,
    staleSeal: () => requestSeal(secondary.key, generation + 1),
    requestCommit,
    commit,
  }
}

test("a secondary's exec keeps its mask, both pending sets and only ignored dispositions", async () => {
  const f = await execProcess()
  const own = bit(Signal.SIGUSR1, Signal.SIGUSR2, Signal.SIGHUP)
  await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
  await f.dispose(Signal.SIGHUP, RuntimeSignalMode.IGNORE)
  await f.setMask(f.main, bit(Signal.SIGUSR1, Signal.SIGTERM))
  await f.setMask(f.secondary.lane, own)
  f.sendProcess(Signal.SIGUSR1)
  await f.sendThread(Signal.SIGUSR2)
  f.seal(f.secondary.key)
  expect(f.commit()).toBe(0)
  expect(signalMask(f.signalState)).toBe(own)
  expect(blockedPendingSignals(f.signalState)).toBe(bit(Signal.SIGUSR1, Signal.SIGUSR2))
  expect(signalDisposition(f.signalState, Signal.SIGUSR1)).toBe(SignalDisposition.DEFAULT)
  expect(signalDisposition(f.signalState, Signal.SIGHUP)).toBe(SignalDisposition.IGNORE)
})

// An old image that could still wake would end the new program with a status of its own.
test("an exec never commits while an old image has no proven stop", async () => {
  const f = await execProcess()
  f.seal(f.secondary.key)
  expect(f.requestCommit([MAIN_IMAGE])).toMatchObject({ ok: false, errno: ProcessErrno.SRCH })
  expect(f.requestCommit([f.secondary.key])).toMatchObject({ ok: true, fatal: 0 })
})

test("a refused exec keeps both private sets intact until a successful seal", async () => {
  const f = await execProcess()
  const set = bit(Signal.SIGHUP, Signal.SIGTERM)
  await f.setMask(f.main, set)
  await f.setMask(f.secondary.lane, set)
  await f.sendMain(Signal.SIGTERM)
  await f.sendThread(Signal.SIGHUP)
  expect(f.staleSeal()).toMatchObject({ ok: false, errno: ProcessErrno.SRCH })
  expect(blockedPendingSignals(f.signalState)).toBe(bit(Signal.SIGTERM))
  f.seal(f.secondary.key)
  expect(f.requestCommit([MAIN_IMAGE])).toMatchObject({ ok: false, errno: ProcessErrno.SRCH })
  expect(f.requestCommit([f.secondary.key])).toMatchObject({ ok: true, fatal: 0 })
  expect(blockedPendingSignals(f.signalState)).toBe(bit(Signal.SIGHUP))
})

test("a signal sent between the seal and the commit meets the caller's mask", async () => {
  const f = await execProcess()
  await f.setMask(f.secondary.lane, bit(Signal.SIGTERM))
  f.seal(f.secondary.key)
  f.sendProcess(Signal.SIGTERM)
  expect(f.outcome()).toBeNull()
  // The old main image blocks most signals in its own Worker, which can still run here.
  changeSignalMask(f.signalState, SignalMaskHow.BLOCK, bit(Signal.SIGUSR2))
  expect(f.commit()).toBe(0)
  expect(signalMask(f.signalState)).toBe(bit(Signal.SIGTERM))
  expect(blockedPendingSignals(f.signalState)).toBe(bit(Signal.SIGTERM))
})

/** The process is stopped, so what becomes pending on it next cannot act before the exec does. */
async function stoppedProcess() {
  const f = await execProcess()
  await f.setMask(f.main, bit(Signal.SIGTERM, Signal.SIGWINCH))
  f.sendProcess(Signal.SIGSTOP)
  return f
}

test("a pending signal that only main blocked acts on the new image", async () => {
  const f = await stoppedProcess()
  f.sendProcess(Signal.SIGTERM)
  f.sendProcess(Signal.SIGWINCH)
  f.seal(f.secondary.key)
  // The old main image changes its mask in its own Worker, which takes nothing from the exec.
  expect(changeSignalMask(f.signalState, SignalMaskHow.BLOCK, bit(Signal.SIGUSR2)).fatal).toBe(0)
  expect(f.outcome()).toBeNull()
  expect(f.commit()).toBe(Signal.SIGTERM)
  expect(f.outcome()).toMatchObject({ code: Signal.SIGTERM })
  expect(blockedPendingSignals(f.signalState)).toBe(0n)
})

test("a queued signal that only main blocked acts on the new image", async () => {
  const f = await stoppedProcess()
  await f.queueProcess(Signal.SIGTERM)
  f.seal(f.secondary.key)
  expect(f.outcome()).toBeNull()
  expect(f.commit()).toBe(Signal.SIGTERM)
  expect(f.outcome()).toMatchObject({ code: Signal.SIGTERM })
})

test("a caught signal sent to the process after the seal ends the program that cannot catch it", async () => {
  const f = await execProcess()
  await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
  await f.setMask(f.main, bit(Signal.SIGUSR1))
  f.seal(f.secondary.key)
  f.sendProcess(Signal.SIGUSR1)
  expect(f.commit()).toBe(Signal.SIGUSR1)
})

test("the owner refuses every signal main still sends itself after the seal", async () => {
  const f = await execProcess()
  await f.setMask(f.secondary.lane, bit(Signal.SIGPIPE, Signal.SIGTSTP))
  f.seal(f.secondary.key)
  const { pid } = f.child
  const sends = [Signal.SIGSTOP, Signal.SIGTSTP, Signal.SIGCONT, Signal.SIGUSR1]
    .map((signal) => encodeOwnerKillPid(pid, signal))
    .concat(
      [Signal.SIGPIPE, Signal.SIGTSTP].map((signal) =>
        encodeOwnerThreadKill(MAIN_THREAD_ID, signal),
      ),
    )
  for (const body of sends)
    expect(await laneResult(f.main, f.main.publish(body))).toBe(-ProcessErrno.SRCH)
  expect(f.outcome()).toBeNull()
  expect(f.commit()).toBe(0)
  expect(blockedPendingSignals(f.signalState)).toBe(0n)
})

test("a secondary's exec drops the signals pending on main alone", async () => {
  const f = await execProcess()
  const both = bit(Signal.SIGUSR1, Signal.SIGUSR2)
  await f.setMask(f.main, bit(Signal.SIGTERM) | both)
  await f.setMask(f.secondary.lane, both)
  for (const signal of [Signal.SIGTERM, Signal.SIGUSR1, Signal.SIGUSR2]) await f.sendMain(signal)
  f.sendProcess(Signal.SIGUSR1)
  f.seal(f.secondary.key)
  expect(f.commit()).toBe(0)
  expect(f.outcome()).toBeNull()
  expect(blockedPendingSignals(f.signalState)).toBe(bit(Signal.SIGUSR1))
})

test("a secondary's exec drops a caught signal main has not handled yet", async () => {
  const f = await execProcess()
  await f.dispose(Signal.SIGUSR1, RuntimeSignalMode.HANDLE)
  // What main's `raise` sends once the process has a second thread.
  await f.raiseOnMain(Signal.SIGUSR1)
  f.seal(f.secondary.key)
  expect(f.commit()).toBe(0)
  expect(f.outcome()).toBeNull()
  expect(controlLoad(f.signalState, Signal.SIGUSR1)).toBe(SignalDisposition.DEFAULT)
})

test("a secondary's exec leaves no cell fenced", async () => {
  const f = await execProcess()
  await f.setMask(f.secondary.lane, bit(Signal.SIGUSR2))
  f.seal(f.secondary.key)
  expect(f.commit()).toBe(0)
  const { signals } = directoryState(f.child)
  expect(requestSelfSignal(signals, Signal.SIGWINCH).action).toBe(SignalAction.IGNORE)
  expect(requestSelfSignal(signals, Signal.SIGUSR2).action).toBe(SignalAction.BLOCKED)
})

test("main's exec keeps the signals pending on main alone", async () => {
  const f = await execProcess()
  await f.setMask(f.main, bit(Signal.SIGTERM))
  await f.sendMain(Signal.SIGTERM)
  f.seal(MAIN_IMAGE)
  expect(f.commit()).toBe(0)
  expect(blockedPendingSignals(f.signalState)).toBe(bit(Signal.SIGTERM))
})

test("main's exec keeps main's mask whatever its threads block", async () => {
  const f = await execProcess()
  await f.setMask(f.main, bit(Signal.SIGUSR1))
  await f.setMask(f.secondary.lane, bit(Signal.SIGTERM))
  await f.sendThread(Signal.SIGTERM)
  f.seal(MAIN_IMAGE)
  expect(f.commit()).toBe(0)
  expect(signalMask(f.signalState)).toBe(bit(Signal.SIGUSR1))
  expect(blockedPendingSignals(f.signalState)).toBe(0n)
})

const unused = (): never => {
  throw new Error("unexpected call")
}

/** The main image's own Worker, which an exec seal leaves running until the page stops it. */
function mainWorker(f: Awaited<ReturnType<typeof execProcess>>) {
  const descriptors = new DescriptorTable()
  cleanup.push(() => descriptors.dispose())
  const area = allocateOwnerRequestArea()
  const client = new WorkerProcessClient({
    transport: f.child,
    descriptors,
    codec: { import: unused, export: unused, discard: unused },
    postMessage() {},
    ...mainImageOwner({
      ...area,
      doorbell: f.doorbell,
      fault: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
      attachments: { postMessage: unused },
    }),
  })
  const signals: SignalTransport = client.signals
  const abi = new ProcessABI({
    processIdentity: client.processIdentity,
    memory: new WebAssembly.Memory({ initial: 1 }),
    descriptors,
    fs: new TestVfs(),
    pid: client.pid,
    service: client,
    signals,
    wake: client.wake,
  })
  const sigpipe = createRaiseSigpipe({
    signalClaim: SignalClaim.MAIN,
    signalView: createWorkerSignalView(signals),
    defaultSignal: unused,
    checkFatal() {},
    runtimeProcess: () => client,
  })
  return {
    raise: (signal: number) => abi.imports.signal!(signal, RuntimeSignalMode.RAISE),
    kill: (signal: number) => client.kill(client.pid, signal),
    /** What a write to a broken pipe raises. */
    sigpipe,
  }
}

// Between the seal and main's stop the cells hold the caller's mask, not main's, and they belong to
// the new program. Linux has already ended main there, so nothing main sends itself can act.
describe("main, still running after a secondary sealed an exec", () => {
  type Main = ReturnType<typeof mainWorker>
  const sends = [
    {
      name: "raise",
      signal: Signal.SIGTERM,
      refused: (main: Main) => expect(main.raise(Signal.SIGTERM)).toBe(-ProcessErrno.SRCH),
    },
    {
      name: "kill",
      signal: Signal.SIGTERM,
      refused: (main: Main) =>
        expect(() => main.kill(Signal.SIGTERM)).toThrow("signaling image is no longer current"),
    },
    { name: "a broken pipe", signal: Signal.SIGPIPE, refused: (main: Main) => main.sigpipe() },
  ]
  const states = [
    { name: "a signal main blocked", mode: RuntimeSignalMode.DEFAULT, blocked: true },
    { name: "a caught signal main blocked", mode: RuntimeSignalMode.HANDLE, blocked: true },
    { name: "a caught signal main left unblocked", mode: RuntimeSignalMode.HANDLE, blocked: false },
  ]
  for (const { name: sender, signal, refused } of sends) {
    test.each(states)(`${sender} cannot send the exec $name`, async ({ mode, blocked }) => {
      const f = await execProcess()
      await f.dispose(signal, mode)
      await f.setMask(f.main, blocked ? bit(signal) : 0n)
      const main = mainWorker(f)
      f.seal(f.secondary.key)
      refused(main)
      expect(f.outcome()).toBeNull()
      expect(f.commit()).toBe(0)
      expect(f.outcome()).toBeNull()
      expect(controlLoad(f.signalState, signal)).toBe(SignalDisposition.DEFAULT)
    })
  }
})
