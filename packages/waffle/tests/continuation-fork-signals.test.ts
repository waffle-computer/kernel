import { expect, test } from "bun:test"
import { controlLoad, controlStore } from "../proc/control.js"
import {
  RowPublishKind,
  directoryState,
  publishReservedDirectoryRow,
  releaseDirectoryStampUnit,
} from "../proc/directory.js"
import {
  NO_SIGCHLD_INFO,
  SigchldCode,
  SigchldFlags,
  packSigchldInfo,
} from "../proc/directory/admission.js"
import { ArbiterState, MAIN_THREAD_ID } from "../proc/directory/arbiter.js"
import { reserveForkChild } from "../proc/owner/fork.js"
import {
  captureForkSignalSnapshot,
  forkCallerInterrupted,
  imageSignalClaim,
  serveExecCommit,
} from "../proc/owner/signals.js"
import type { OwnerImage } from "../proc/owner/spawn.js"
import { requestLogicalStop } from "../proc/owner/stop.js"
import {
  SIGNAL_ANY_PENDING,
  SignalClaim,
  SignalDisposition,
  SignalMaskHow,
  applySignalDisposition,
  changeSignalMask,
  requestSignal,
  signalDisposition,
  signalMask,
} from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { usedTicks } from "./fixtures/cpu-time.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"

const sigBit = (sig: number) => 1n << BigInt(sig - 1)

function assertZeroPendingAndFreshChild(childRow: ReturnType<typeof directoryState>): void {
  for (let sig = 1; sig <= 64; sig++) {
    if (sig === 32 || sig === 33) continue
    expect(controlLoad(childRow.signals.signalState, sig) & SIGNAL_ANY_PENDING).toBe(0)
  }
  expect(Atomics.load(childRow.signals.sigchldInfo!, 0)).toBe(NO_SIGCHLD_INFO)
  expect(controlLoad(childRow.signals.interrupt, 0)).toBe(0)
  expect(controlLoad(childRow.signals.requestedSignal, 0)).toBe(0)
  expect(controlLoad(childRow.signals.jobStop!, 0)).toBe(0)
  expect(controlLoad(childRow.signals.jobStopAck!, 0)).toBe(0)
}

test("cut-time signal snapshot captures dispositions, SIGCHLD flags, and caller mask for main and secondary pthreads, surviving exec", () => {
  const { image: main, root } = makeS2a2OwnerEnv({ capacity: 16 })
  const parentRow = directoryState(root)
  const mainMask = sigBit(Signal.SIGTERM) | sigBit(Signal.SIGUSR2)
  const sigpipeOnly = sigBit(Signal.SIGPIPE)

  // Configure parent dispositions, SIGCHLD flags, main mask, and pending deliveries before the cut.
  applySignalDisposition(
    parentRow.signals.signalState,
    Signal.SIGUSR1,
    SignalDisposition.HANDLE,
    parentRow.signals.interrupt,
  )
  applySignalDisposition(
    parentRow.signals.signalState,
    Signal.SIGINT,
    SignalDisposition.IGNORE,
    parentRow.signals.interrupt,
  )
  changeSignalMask(
    parentRow.signals.signalState,
    SignalMaskHow.SETMASK,
    mainMask,
    parentRow.signals.interrupt,
  )
  controlStore(parentRow.sigchldFlags, 0, SigchldFlags.NOCLDSTOP | SigchldFlags.NOCLDWAIT)
  requestSignal(parentRow.signals, Signal.SIGUSR1)
  requestSignal(parentRow.signals, Signal.SIGTERM)
  Atomics.store(
    parentRow.signals.sigchldInfo!,
    0,
    packSigchldInfo({ pid: 99, code: SigchldCode.CLD_EXITED, status: 0 }),
  )

  const secondaryEmpty: OwnerImage = {
    ...main,
    key: 2,
    holder: main.key,
    threadSignals: { mask: 0n, routed: 0n },
  }
  const secondarySigpipe: OwnerImage = {
    ...main,
    key: 3,
    holder: main.key,
    threadSignals: { mask: sigpipeOnly, routed: 0n },
  }

  // Capture snapshots at the fenced cut for all three callers.
  const mainSnap = captureForkSignalSnapshot(main)
  const emptySnap = captureForkSignalSnapshot(secondaryEmpty)
  const sigpipeSnap = captureForkSignalSnapshot(secondarySigpipe)

  // Mutate parent dispositions, SIGCHLD flags, and mask AFTER the cut; children must see cut-time state.
  applySignalDisposition(
    parentRow.signals.signalState,
    Signal.SIGUSR1,
    SignalDisposition.DEFAULT,
    parentRow.signals.interrupt,
  )
  applySignalDisposition(
    parentRow.signals.signalState,
    Signal.SIGINT,
    SignalDisposition.DEFAULT,
    parentRow.signals.interrupt,
  )
  controlStore(parentRow.sigchldFlags, 0, SigchldFlags.NONE)
  changeSignalMask(
    parentRow.signals.signalState,
    SignalMaskHow.SETMASK,
    0n,
    parentRow.signals.interrupt,
  )

  const publishChild = (
    signals: ReturnType<typeof captureForkSignalSnapshot>,
    contextKey: number,
  ) => {
    const reserved = reserveForkChild(main.root)
    const published = publishReservedDirectoryRow(
      root,
      reserved.slot,
      reserved.pid,
      { kind: RowPublishKind.RESTORE, failed: () => false, signals },
      { contextKey },
    )
    releaseDirectoryStampUnit(published.stamp)
    return { published, row: directoryState(published) }
  }

  const childMain = publishChild(mainSnap, 201)
  const childEmpty = publishChild(emptySnap, 202)
  const childSigpipe = publishChild(sigpipeSnap, 203)

  for (const { row } of [childMain, childEmpty, childSigpipe]) {
    expect(signalDisposition(row.signals.signalState, Signal.SIGUSR1)).toBe(
      SignalDisposition.HANDLE,
    )
    expect(signalDisposition(row.signals.signalState, Signal.SIGINT)).toBe(SignalDisposition.IGNORE)
    expect(signalDisposition(row.signals.signalState, Signal.SIGTERM)).toBe(
      SignalDisposition.DEFAULT,
    )
    expect(controlLoad(row.sigchldFlags)).toBe(SigchldFlags.NOCLDSTOP | SigchldFlags.NOCLDWAIT)
    assertZeroPendingAndFreshChild(row)
    expect(usedTicks({ directory: root.directory, slot: row.slot, pid: row.pid })).toEqual({
      own: 0,
      children: 0,
    })
  }

  expect(signalMask(childMain.row.signals.signalState)).toBe(mainMask)
  expect(signalMask(childEmpty.row.signals.signalState)).toBe(0n)
  expect(signalMask(childSigpipe.row.signals.signalState)).toBe(sigpipeOnly)

  // Run serveExecCommit on the SIGPIPE-only child and confirm its restored mask survives exec.
  const execRow = childSigpipe.row
  controlStore(execRow.imageAdmission, 0, -1)
  controlStore(execRow.signals.arbiter!, 0, ArbiterState.EXECING | MAIN_THREAD_ID)
  const outcome = serveExecCommit(
    main.root,
    childSigpipe.published.slot,
    childSigpipe.published.pid,
    1,
    303,
    false,
  )
  expect(outcome).toEqual({ ok: true, fatal: 0 })
  expect(signalDisposition(execRow.signals.signalState, Signal.SIGUSR1)).toBe(
    SignalDisposition.DEFAULT,
  )
  expect(signalDisposition(execRow.signals.signalState, Signal.SIGINT)).toBe(
    SignalDisposition.IGNORE,
  )
  expect(controlLoad(execRow.sigchldFlags)).toBe(SigchldFlags.NONE)
  expect(signalMask(execRow.signals.signalState)).toBe(sigpipeOnly)
})

test("imageSignalClaim and forkCallerInterrupted distinguish main, deferred main, secondary pthread, and stops", () => {
  const { image: main, root } = makeS2a2OwnerEnv({ capacity: 8 })
  const row = directoryState(root)
  const secondary: OwnerImage = {
    ...main,
    key: 2,
    holder: main.key,
    threadSignals: { mask: 0n, routed: 0n },
  }
  expect(imageSignalClaim(main, row)).toBe(SignalClaim.MAIN)
  expect(imageSignalClaim(secondary, row)).toBe(SignalClaim.PROCESS_WIDE)
  expect(
    imageSignalClaim(secondary, { pid: 99, processIdentity: { pid: row.pid, parentPid: 0 } }),
  ).toBe(SignalClaim.MEMBER)

  // Deliverable catchable signal interrupts undeferred main, NOT deferred main or secondary pthread.
  applySignalDisposition(
    row.signals.signalState,
    Signal.SIGUSR1,
    SignalDisposition.HANDLE,
    row.signals.interrupt,
  )
  requestSignal(row.signals, Signal.SIGUSR1)
  expect(forkCallerInterrupted(main, row, false)).toBe(true)
  expect(forkCallerInterrupted(main, row, true)).toBe(false)
  expect(forkCallerInterrupted(secondary, row, false)).toBe(false)
  expect(forkCallerInterrupted(secondary, row, true)).toBe(false)

  // Clear pending catchable signal; job stop interrupts every caller regardless of deferral.
  applySignalDisposition(
    row.signals.signalState,
    Signal.SIGUSR1,
    SignalDisposition.IGNORE,
    row.signals.interrupt,
  )
  expect(forkCallerInterrupted(main, row, false)).toBe(false)
  requestLogicalStop(main.root, row.processIdentity.pid, Signal.SIGSTOP)
  expect(forkCallerInterrupted(main, row, false)).toBe(true)
  expect(forkCallerInterrupted(main, row, true)).toBe(true)
  expect(forkCallerInterrupted(secondary, row, false)).toBe(true)
  expect(forkCallerInterrupted(secondary, row, true)).toBe(true)

  // Fatal SIGKILL interrupts every caller even when signalsDeferred is true.
  const killEnv = makeS2a2OwnerEnv({ capacity: 8 })
  const killRow = directoryState(killEnv.root)
  const killSecondary: OwnerImage = {
    ...killEnv.image,
    key: 2,
    holder: killEnv.image.key,
    threadSignals: { mask: 0n, routed: 0n },
  }
  requestSignal(killRow.signals, Signal.SIGKILL)
  expect(forkCallerInterrupted(killEnv.image, killRow, true)).toBe(true)
  expect(forkCallerInterrupted(killSecondary, killRow, false)).toBe(true)
  expect(forkCallerInterrupted(killSecondary, killRow, true)).toBe(true)
})
