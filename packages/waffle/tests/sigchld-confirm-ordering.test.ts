import { expect, spyOn, test } from "bun:test"
import { RuntimeSignalFlags } from "../core/control/signal-restart.js"
import { RuntimeSignalMode } from "../proc/abi/signal-handlers.js"
import { TaggedCells, controlLoad } from "../proc/control.js"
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
import { clearSignalPendingBit, SIGNAL_PENDING, SignalMaskHow } from "../proc/signals.js"
import { JobLifetime, ProcessExitKind, Signal } from "../proc/types.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.ts"

// Observe the successful pending-bit CAS synchronously, before the owner can take another step.
function observePending(signalState: TaggedCells, observe: () => void): () => void {
  const original = TaggedCells.prototype.compareExchangeCommitted
  const spy = spyOn(TaggedCells.prototype, "compareExchangeCommitted").mockImplementation(function (
    this: TaggedCells,
    index,
    expected,
    replacement,
  ) {
    const committed = original.call(this, index, expected, replacement)
    if (
      committed &&
      this.buffer === signalState.buffer &&
      this.byteOffset === signalState.byteOffset &&
      index === Signal.SIGCHLD &&
      (replacement & SIGNAL_PENDING) !== 0
    )
      observe()
    return committed
  })
  return () => spy.mockRestore()
}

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
    const mask = 1n << BigInt(Signal.SIGCHLD - 1)
    expect(serveGuestSignalMask(image, SignalMaskHow.BLOCK, mask).result).toBe(0)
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
  const restore = observePending(signalState, () => {
    publications++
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
  })
  try {
    const confirm = () => serveChildConfirmed(image.root, handle.slot, pid)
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
  } finally {
    restore()
  }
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
