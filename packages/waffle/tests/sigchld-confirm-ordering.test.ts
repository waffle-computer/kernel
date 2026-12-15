import { expect, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.js"
import { RuntimeSignalFlags } from "../core/control/signal-restart.js"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI } from "../proc/abi.js"
import { RuntimeSignalMode } from "../proc/abi/signal-handlers.js"
import { waitIdDirectory } from "../proc/abi/waitid.js"
import { controlLoad, type ControlCells } from "../proc/control.js"
import {
  type DirectoryHandle,
  confirmDirectoryProcess,
  directoryJob,
  directoryState,
  directoryWake,
  reserveDirectorySpawn,
} from "../proc/directory.js"
import { JobLifetimeWord, SigchldCode, packSigchldInfo } from "../proc/directory/admission.js"
import type { ProcessIdentityAllocator } from "../proc/identity.js"
import { claimOutcome } from "../proc/outcome.js"
import { serveChildConfirmed } from "../proc/owner/sigchld.js"
import { serveGuestSignalDisposition, serveGuestSignalMask } from "../proc/owner/stop.js"
import {
  clearSignalPendingBit,
  SIGNAL_PENDING,
  SignalMaskHow,
  takeMaskedPendingSignalWithInfo,
} from "../proc/signals.js"
import { JobLifetime, ProcessExitKind, Signal, WaitIdOptions, WaitIdType } from "../proc/types.js"
import { TestVfs } from "./vfs-test-fs.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts"

const SIGCHLD_BIT = 1n << BigInt(Signal.SIGCHLD - 1)
const SIGUSR1_BIT = 1n << BigInt(Signal.SIGUSR1 - 1)

function spawnConfirmedOrphan(
  parentHandle: DirectoryHandle,
  identities: ProcessIdentityAllocator,
): DirectoryHandle {
  const parent = directoryState(parentHandle)
  const orphanHandle = reserveDirectorySpawn(
    parentHandle,
    identities.pid(),
    parent.job,
    parent.pid,
    parent.jobSlot,
    false,
    JobLifetime.INDEPENDENT,
    "process",
  )
  const orphan = directoryState(orphanHandle)
  claimOutcome(orphan.signals.outcome, { kind: ProcessExitKind.EXITED, code: 7 })
  confirmDirectoryProcess(orphanHandle)
  return orphanHandle
}

function spawnOwnedCallerFatalJob(
  ownerHandle: DirectoryHandle,
  identities: ProcessIdentityAllocator,
): { readonly jobId: number; readonly jobSlot: number } {
  const owner = directoryState(ownerHandle)
  const jobId = identities.job()
  const memberHandle = reserveDirectorySpawn(
    ownerHandle,
    identities.pid(),
    jobId,
    owner.pid,
    undefined,
    false,
    JobLifetime.CALLER_FATAL,
    "process",
  )
  return { jobId, jobSlot: directoryState(memberHandle).jobSlot }
}

interface OrderingOptions {
  readonly withConfirmedOrphan?: boolean
  readonly withCallerFatalJob?: boolean
}

function checkOrdering(blocked: boolean, autoReap: boolean, options: OrderingOptions = {}) {
  const { image, identities } = makeS2a2OwnerEnv()
  const parent = directoryState(image.handle)
  const mode = RuntimeSignalMode.HANDLE | (autoReap ? RuntimeSignalFlags.NOCLDWAIT : 0)
  expect(serveGuestSignalDisposition(image, Signal.SIGCHLD, mode).result).toBe(0)
  if (blocked) {
    expect(serveGuestSignalMask(image, SignalMaskHow.BLOCK, SIGCHLD_BIT).result).toBe(0)
  }
  const pid = identities.pid()
  const handle = reserveDirectorySpawn(
    image.handle,
    pid,
    parent.job,
    parent.pid,
    parent.jobSlot,
    false,
    JobLifetime.INDEPENDENT,
    "process",
  )
  const child = directoryState(handle)
  const orphanHandle = options.withConfirmedOrphan
    ? spawnConfirmedOrphan(handle, identities)
    : undefined
  const callerFatalJob = options.withCallerFatalJob
    ? spawnOwnedCallerFatalJob(handle, identities)
    : undefined
  claimOutcome(child.signals.outcome, { kind: ProcessExitKind.EXITED, code: 33 })
  const wake = directoryWake(image.root.directory)
  const initialWake = Atomics.load(wake, 0)
  const pending = controlLoad(child.jobPending)
  const { signalState, interrupt } = parent.signals
  const info = packSigchldInfo({ pid, code: SigchldCode.CLD_EXITED, status: 33 })
  let publications = 0
  const observePending = (): void => {
    publications++
    expect(controlLoad(signalState, Signal.SIGCHLD) & SIGNAL_PENDING).toBe(SIGNAL_PENDING)
    expect(Atomics.load(parent.sigchldInfo, 0)).toBe(info)
    expect(Atomics.load(wake, 0)).toBe(initialWake)
    if (!blocked && autoReap) {
      expect(() => directoryState(handle)).toThrow()
      expect(controlLoad(parent.jobPending)).toBe(pending - 1)
      if (!callerFatalJob) return
      const job = directoryJob(image.root.directory, callerFatalJob.jobSlot, callerFatalJob.jobId)
      expect(controlLoad(job.lifetime)).toBe(JobLifetimeWord.SETTLED)
      return
    }
    expect(controlLoad(child.confirmed)).toBe(blocked ? 0 : 1)
    expect(controlLoad(child.jobPending)).toBe(blocked ? pending : pending - 1)
  }
  const confirm = () => serveChildConfirmed(image.root, handle.slot, pid, false, observePending)
  expect(confirm()).toMatchObject({ confirmed: true, autoReaped: autoReap })
  expect(publications).toBe(1)
  expect(Atomics.load(wake, 0)).toBeGreaterThan(initialWake)
  if (orphanHandle) expect(() => directoryState(orphanHandle)).toThrow()
  expect(controlLoad(signalState, Signal.SIGCHLD) & SIGNAL_PENDING).toBe(SIGNAL_PENDING)
  clearSignalPendingBit(signalState, Signal.SIGCHLD, interrupt)
  Atomics.store(parent.sigchldInfo, 0, 0n)
  expect(confirm().confirmed).toBe(false)
  expect(publications).toBe(1)
  expect(controlLoad(signalState, Signal.SIGCHLD) & SIGNAL_PENDING).toBe(0)
  expect(Atomics.load(parent.sigchldInfo, 0)).toBe(0n)
}

function makeManagedParentAbi(
  image: ReturnType<typeof makeS2a2OwnerEnv>["image"],
  onSignalMask: (how: number, set?: bigint) => bigint,
  options?: {
    readonly park?: Int32Array
    readonly wait?: (milliseconds: number, word: ControlCells, expected: number) => void
  },
) {
  const parent = directoryState(image.handle)
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 })
  const descriptors = new DescriptorTable()
  const abi = new ProcessABI({
    processIdentity: parent.processIdentity,
    memory,
    descriptors,
    fs: new TestVfs(),
    pid: parent.pid,
    signals: parent.signals,
    ...(options?.park ? { park: options.park } : {}),
    ...(options?.wait ? { wait: options.wait } : {}),
    service: {
      cwd: () => "/",
      waitid: () => null,
      childExited: () => false,
      startStatus: () => 0,
      waitJob: () => null,
      jobEmpty: () => true,
      jobCleanupReady: () => true,
      kill: () => {},
      killJob: () => {},
      jobOf: () => parent.job,
      defaultSignal: () => {},
      signalMask: (_pid, how, set) => onSignalMask(how, set),
    },
  })
  return { abi, descriptors, view: new DataView(memory.buffer) }
}

test("blocked SIGCHLD is pending before waitid can observe exit", () => checkOrdering(true, false))
test("blocked SIGCHLD is pending before SA_NOCLDWAIT retires the child", () =>
  checkOrdering(true, true))
test("a SIGCHLD handler can reap the child before directory waiters wake", () =>
  checkOrdering(false, false))
test("unblocked SA_NOCLDWAIT retires the child and defers directory wake until SIGCHLD is pending", () =>
  checkOrdering(false, true))
test("unblocked normal exit retiring a confirmed orphan defers directory wake until SIGCHLD is pending", () =>
  checkOrdering(false, false, { withConfirmedOrphan: true }))
test("unblocked SA_NOCLDWAIT settling a caller-fatal job defers directory wake until SIGCHLD is pending", () =>
  checkOrdering(false, true, { withCallerFatalJob: true }))

test("managed SIG_BLOCK of SIGCHLD serializes on the owner across child exit confirmation", () => {
  const { image, identities } = makeS2a2OwnerEnv()
  const parent = directoryState(image.handle)
  expect(serveGuestSignalDisposition(image, Signal.SIGCHLD, RuntimeSignalMode.HANDLE).result).toBe(
    0,
  )
  const childPid = identities.pid()
  const childHandle = reserveDirectorySpawn(
    image.handle,
    childPid,
    parent.job,
    parent.pid,
    parent.jobSlot,
    false,
    JobLifetime.INDEPENDENT,
    "process",
  )
  const child = directoryState(childHandle)
  claimOutcome(child.signals.outcome, { kind: ProcessExitKind.EXITED, code: 33 })
  const ownerCalls: Array<{ readonly how: number; readonly set: bigint | undefined }> = []
  const { abi, descriptors, view } = makeManagedParentAbi(image, (how, set) => {
    ownerCalls.push({ how, set })
    // Model an in-flight owner confirmation completing immediately ahead of this SIGNAL_MASK request.
    expect(serveChildConfirmed(image.root, childHandle.slot, childPid).confirmed).toBe(true)
    return serveGuestSignalMask(image, how, set).previous
  })
  try {
    const setPtr = 256
    const pendingPtr = 272
    view.setBigUint64(setPtr, SIGUSR1_BIT, true)
    expect(abi.imports.signal_mask!(SignalMaskHow.BLOCK, setPtr, 0)).toBe(0)
    expect(ownerCalls).toEqual([])

    view.setBigUint64(setPtr, SIGCHLD_BIT, true)
    expect(abi.imports.signal_mask!(SignalMaskHow.BLOCK, setPtr, 0)).toBe(0)
    expect(ownerCalls).toEqual([{ how: SignalMaskHow.BLOCK, set: SIGCHLD_BIT }])
    expect(controlLoad(child.confirmed)).toBe(1)
    expect(abi.imports.signal_pending!(pendingPtr)).toBe(0)
    expect(view.getBigUint64(pendingPtr, true)).toBe(SIGCHLD_BIT)

    // Reverse serialization order: SIG_BLOCK commits on the owner before a second child confirms.
    const nextPid = identities.pid()
    const nextHandle = reserveDirectorySpawn(
      image.handle,
      nextPid,
      parent.job,
      parent.pid,
      parent.jobSlot,
      false,
      JobLifetime.INDEPENDENT,
      "process",
    )
    const nextChild = directoryState(nextHandle)
    claimOutcome(nextChild.signals.outcome, { kind: ProcessExitKind.EXITED, code: 44 })
    clearSignalPendingBit(parent.signals.signalState, Signal.SIGCHLD, parent.signals.interrupt)
    let observedBeforeConfirm = false
    expect(
      serveChildConfirmed(image.root, nextHandle.slot, nextPid, false, () => {
        observedBeforeConfirm = true
        expect(controlLoad(nextChild.confirmed)).toBe(0)
      }).confirmed,
    ).toBe(true)
    expect(observedBeforeConfirm).toBe(true)
    expect(abi.imports.signal_pending!(pendingPtr)).toBe(0)
    expect(view.getBigUint64(pendingPtr, true)).toBe(SIGCHLD_BIT)
  } finally {
    descriptors.dispose()
  }
})

test("root confirmation wakes directory waiters without a parent", () => {
  const { image } = makeS2a2OwnerEnv()
  const root = directoryState(image.handle)
  expect(root.parentPid).toBe(0)
  claimOutcome(root.signals.outcome, { kind: ProcessExitKind.EXITED, code: 0 })
  const wake = directoryWake(image.root.directory)
  const before = Atomics.load(wake, 0)
  expect(serveChildConfirmed(image.root, image.handle.slot, root.pid).confirmed).toBe(true)
  expect(Atomics.load(wake, 0)).toBeGreaterThan(before)
})

function drainSigwaitinfoAndReapChild(params: {
  readonly view: DataView
  readonly sigtimedwait: (
    setPtr: number,
    signoPtr: number,
    infoPtr: number,
    timeoutPtr: number,
  ) => number
  readonly directory: SharedArrayBuffer
  readonly waitParentPid: number
  readonly waitMembership: ReturnType<typeof directoryState>["membership"]
  readonly childPid: number
  readonly exitCode: number
  readonly setPtr: number
  readonly signoPtr: number
  readonly infoPtr: number
  readonly zeroTimeoutPtr: number
}) {
  const { view, sigtimedwait, setPtr, signoPtr, infoPtr, zeroTimeoutPtr, childPid, exitCode } =
    params
  view.setBigUint64(setPtr, SIGCHLD_BIT, true)
  view.setBigInt64(zeroTimeoutPtr, 0n, true)
  view.setInt32(zeroTimeoutPtr + 8, 0, true)
  view.setInt32(zeroTimeoutPtr + 12, 0, true)

  expect(sigtimedwait(setPtr, signoPtr, infoPtr, 0)).toBe(0)
  expect(view.getInt32(signoPtr, true)).toBe(Signal.SIGCHLD)
  expect(view.getInt32(infoPtr, true)).toBe(SigchldCode.CLD_EXITED)
  expect(view.getInt32(infoPtr + 4, true)).toBe(childPid)
  expect(view.getInt32(infoPtr + 8, true)).toBe(exitCode)

  let reaped = 0
  const waited = waitIdDirectory(
    params.directory,
    params.waitParentPid,
    WaitIdType.P_PID,
    childPid,
    WaitIdOptions.WEXITED | WaitIdOptions.WNOHANG,
    () => controlLoad(params.waitMembership, 0),
    () => {
      reaped++
    },
  )
  expect(reaped).toBe(1)
  expect(waited).toEqual({
    pid: childPid,
    code: SigchldCode.CLD_EXITED,
    status: exitCode,
    uid: 0,
    signo: Signal.SIGCHLD,
  })
}

test("already-running sigwaitinfo cannot consume blocked SIGCHLD before child confirmation publishes", () => {
  const { image, identities } = makeS2a2OwnerEnv()
  const parent = directoryState(image.handle)
  const park = new Int32Array(new SharedArrayBuffer(4))
  const root = {
    ...image.root,
    imageParks: new Map([[parent.pid, new Set([park])]]),
  }
  expect(serveGuestSignalMask(image, SignalMaskHow.BLOCK, SIGCHLD_BIT).result).toBe(0)

  const childPid = identities.pid()
  const childHandle = reserveDirectorySpawn(
    image.handle,
    childPid,
    parent.job,
    parent.pid,
    parent.jobSlot,
    false,
    JobLifetime.INDEPENDENT,
    "process",
  )
  const child = directoryState(childHandle)
  claimOutcome(child.signals.outcome, { kind: ProcessExitKind.EXITED, code: 33 })

  const setPtr = 256
  const signoPtr = 272
  const infoPtr = 288
  const pendingPtr = 320
  const zeroTimeoutPtr = 336

  let waitCalls = 0
  let probedDuringBeforePublish = false
  const { abi, descriptors, view } = makeManagedParentAbi(
    image,
    (how, set) => serveGuestSignalMask(image, how, set).previous,
    {
      park,
      wait: (_ms, word, expected) => {
        waitCalls++
        expect(word).toBe(park)
        expect(waitCalls).toBe(1)
        const outcome = serveChildConfirmed(root, childHandle.slot, childPid, false, () => {
          probedDuringBeforePublish = true
          // Child is not yet confirmed and parent park must not be woken inside beforePublish.
          expect(controlLoad(child.confirmed)).toBe(0)
          expect(Atomics.load(park, 0)).toBe(expected)
          // sigpending still observes SIGCHLD ahead of child confirmation.
          expect(abi.imports.signal_pending!(pendingPtr)).toBe(0)
          expect(view.getBigUint64(pendingPtr, true)).toBe(SIGCHLD_BIT)
          // An already-running sigtimedwait poll cannot steal SIGCHLD while unconfirmed.
          expect(abi.imports.sigtimedwait!(setPtr, signoPtr, infoPtr, zeroTimeoutPtr)).toBe(-EAGAIN)
          expect(
            takeMaskedPendingSignalWithInfo(
              parent.signals.signalState,
              SIGCHLD_BIT,
              parent.signals.interrupt,
              parent.signals.sigchldInfo,
            ).signal,
          ).toBe(0)
        })
        expect(outcome).toMatchObject({ confirmed: true, autoReaped: false })
        // Confirmation and unfence finished, and the post-confirm wake advanced park.
        expect(controlLoad(child.confirmed)).toBe(1)
        expect(Atomics.load(park, 0)).toBeGreaterThan(expected)
      },
    },
  )

  try {
    // Blocking sigwaitinfo (timeoutPtr = 0) races beforePublish -> confirmed and wakes once confirmed.
    drainSigwaitinfoAndReapChild({
      view,
      sigtimedwait: abi.imports.sigtimedwait!,
      directory: root.directory,
      waitParentPid: parent.pid,
      waitMembership: parent.membership,
      childPid,
      exitCode: 33,
      setPtr,
      signoPtr,
      infoPtr,
      zeroTimeoutPtr,
    })
    expect(probedDuringBeforePublish).toBe(true)
    expect(waitCalls).toBe(1)
  } finally {
    descriptors.dispose()
  }
})

test("leader parked in sigwaitinfo(SIGCHLD) wakes after confirmation when an own-memory member spawns the child", () => {
  const { image, identities } = makeS2a2OwnerEnv()
  const leader = directoryState(image.handle)
  const leaderPark = new Int32Array(new SharedArrayBuffer(4))
  const memberPark = new Int32Array(new SharedArrayBuffer(4))
  expect(serveGuestSignalMask(image, SignalMaskHow.BLOCK, SIGCHLD_BIT).result).toBe(0)

  const memberHandle = reserveDirectorySpawn(
    image.handle,
    identities.pid(),
    identities.job(),
    leader.pid,
    undefined,
    false,
    JobLifetime.INDEPENDENT,
    "thread",
  )
  const member = directoryState(memberHandle)
  const childPid = identities.pid()
  const childHandle = reserveDirectorySpawn(
    memberHandle,
    childPid,
    identities.job(),
    member.pid,
    undefined,
    false,
    JobLifetime.INDEPENDENT,
    "process",
  )
  const child = directoryState(childHandle)
  expect(child.parentPid).toBe(member.pid)
  expect(child.processIdentity.parentPid).toBe(leader.pid)
  expect(member.pid).not.toBe(leader.pid)
  claimOutcome(child.signals.outcome, { kind: ProcessExitKind.EXITED, code: 19 })

  const root = {
    ...image.root,
    imageParks: new Map([
      [leader.pid, new Set([leaderPark])],
      [member.pid, new Set([memberPark])],
    ]),
  }

  const setPtr = 256
  const signoPtr = 272
  const infoPtr = 288
  const zeroTimeoutPtr = 320
  let waitCalls = 0
  let probedDuringBeforePublish = false
  const { abi, descriptors, view } = makeManagedParentAbi(
    image,
    (how, set) => serveGuestSignalMask(image, how, set).previous,
    {
      park: leaderPark,
      wait: (_ms, word, expected) => {
        waitCalls++
        expect(word).toBe(leaderPark)
        expect(waitCalls).toBe(1)
        const memberBefore = Atomics.load(memberPark, 0)
        const outcome = serveChildConfirmed(root, childHandle.slot, childPid, false, () => {
          probedDuringBeforePublish = true
          expect(controlLoad(child.confirmed)).toBe(0)
          expect(Atomics.load(leaderPark, 0)).toBe(expected)
          expect(Atomics.load(memberPark, 0)).toBe(memberBefore)
          expect(abi.imports.sigtimedwait!(setPtr, signoPtr, infoPtr, zeroTimeoutPtr)).toBe(-EAGAIN)
        })
        expect(outcome).toMatchObject({ confirmed: true, autoReaped: false })
        expect(controlLoad(child.confirmed)).toBe(1)
        expect(Atomics.load(leaderPark, 0)).toBeGreaterThan(expected)
        expect(Atomics.load(memberPark, 0)).toBeGreaterThan(memberBefore)
      },
    },
  )

  try {
    drainSigwaitinfoAndReapChild({
      view,
      sigtimedwait: abi.imports.sigtimedwait!,
      directory: root.directory,
      waitParentPid: member.pid,
      waitMembership: member.membership,
      childPid,
      exitCode: 19,
      setPtr,
      signoPtr,
      infoPtr,
      zeroTimeoutPtr,
    })
    expect(probedDuringBeforePublish).toBe(true)
    expect(waitCalls).toBe(1)
  } finally {
    descriptors.dispose()
  }
})
