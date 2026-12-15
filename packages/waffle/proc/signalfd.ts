import { SIGNALFD_MAX_CLAIM_BATCH, SignalfdSiginfoLayout } from "../core/wasi/event-fd-constants.js"
import { controlLoad } from "./control.js"
import { directoryState } from "./directory.js"
import { unpackSigchldInfo } from "./directory/admission.js"
import { readOutcome } from "./outcome.js"
import { SignalClaim, takeMaskedPendingSignalWithInfo, type SignalTransport } from "./signals.js"
import { ProcessErrno, ProcessError, Signal } from "./types.js"
import type { OwnerImage } from "./owner/spawn.js"
import { SI_TIMER } from "./owner/timer-codec.js"

const SI_USER = 0
const EMPTY_SIGNALFD_REPLY = new Uint8Array(0)

interface SignalfdRecord {
  readonly signo: number
  readonly code: number
  readonly pid?: number
  readonly status?: number
  readonly tid?: number
  readonly overrun?: number
  readonly sivalLo?: number
  readonly sivalHi?: number
}

/** Per-owner registry mapping `signalfd` `CanonicalOfd.id` to its committed 64-bit signal mask. */
export class SignalfdMaskStore {
  private readonly masks = new Map<bigint, bigint>()

  set(ofdId: bigint, mask: bigint): void {
    this.masks.set(ofdId, mask)
  }

  get(ofdId: bigint): bigint | undefined {
    return this.masks.get(ofdId)
  }

  delete(ofdId: bigint): void {
    this.masks.delete(ofdId)
  }
}

/** Write one 128-byte Linux `struct signalfd_siginfo` record at `byteOffset`. */
function encodeSignalfdSiginfo(view: DataView, byteOffset: number, record: SignalfdRecord): void {
  view.setUint32(byteOffset + SignalfdSiginfoLayout.SIGNO, record.signo >>> 0, true)
  view.setInt32(byteOffset + SignalfdSiginfoLayout.CODE, record.code | 0, true)
  if (record.pid !== undefined) {
    view.setUint32(byteOffset + SignalfdSiginfoLayout.PID, record.pid >>> 0, true)
  }
  if (record.tid !== undefined) {
    view.setUint32(byteOffset + SignalfdSiginfoLayout.TID, record.tid >>> 0, true)
  }
  if (record.overrun !== undefined) {
    view.setUint32(byteOffset + SignalfdSiginfoLayout.OVERRUN, record.overrun >>> 0, true)
  }
  if (record.status !== undefined) {
    view.setInt32(byteOffset + SignalfdSiginfoLayout.STATUS, record.status | 0, true)
  }
  if (record.sivalLo !== undefined || record.sivalHi !== undefined) {
    const lo = (record.sivalLo ?? 0) >>> 0
    const hi = (record.sivalHi ?? 0) >>> 0
    view.setInt32(byteOffset + SignalfdSiginfoLayout.INT, lo | 0, true)
    view.setBigUint64(
      byteOffset + SignalfdSiginfoLayout.PTR,
      (BigInt(hi) << 32n) | BigInt(lo),
      true,
    )
  }
}

function recordForStandardSignal(signal: number, sigchldInfoWord: bigint): SignalfdRecord {
  if (signal !== Signal.SIGCHLD) return { signo: signal, code: SI_USER }
  const info = unpackSigchldInfo(sigchldInfoWord)
  return {
    signo: Signal.SIGCHLD,
    code: info.code,
    pid: info.pid,
    status: info.status,
  }
}

function encodeSignalfdBatch(records: readonly SignalfdRecord[]): Uint8Array {
  if (records.length === 0) return EMPTY_SIGNALFD_REPLY
  const out = new Uint8Array(records.length * SignalfdSiginfoLayout.BYTES)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  for (let i = 0; i < records.length; i++) {
    encodeSignalfdSiginfo(view, i * SignalfdSiginfoLayout.BYTES, records[i]!)
  }
  return out
}

/**
 * Single-realm / Phase 1 fork child fallback: dequeue up to `maxRecords` ordinary pending signals
 * matching `mask` directly from `signals`.
 */
export function claimSignalfdLocal(
  signals: SignalTransport,
  mask: bigint,
  maxRecords: number,
): Uint8Array {
  const limit = Math.min(Math.max(0, maxRecords | 0), SIGNALFD_MAX_CLAIM_BATCH)
  if (limit === 0 || mask === 0n) return EMPTY_SIGNALFD_REPLY
  const records: SignalfdRecord[] = []
  while (records.length < limit) {
    const claimed = takeMaskedPendingSignalWithInfo(
      signals.signalState,
      mask,
      signals.interrupt,
      signals.sigchldInfo,
    )
    if (claimed.signal === 0 || claimed.source !== "standard") break
    records.push(recordForStandardSignal(claimed.signal, claimed.sigchldInfoWord))
  }
  return encodeSignalfdBatch(records)
}

function ownerImageSignalClaim(
  image: OwnerImage,
  logicalPid: number,
  processKind: string,
): SignalClaim {
  if (logicalPid !== image.handle.pid) return SignalClaim.MEMBER
  if (processKind === "thread" || image.holder !== image.key) return SignalClaim.PROCESS_WIDE
  return SignalClaim.MAIN
}

/**
 * Owner-serialized `CLAIM_SIGNALFD(ofdId, maxRecords)`: atomically dequeues ordinary and POSIX
 * timer signals matching `store.get(ofdId)` in a single `ProcessOwner` turn, formatting exact
 * 128-byte Linux `struct signalfd_siginfo` records. Secondary pthreads always claim 0 records.
 */
export function serveClaimSignalfd(
  image: OwnerImage,
  store: SignalfdMaskStore,
  ofdId: bigint,
  maxRecords: number,
): { readonly result: number; readonly replyPayload: Uint8Array } {
  const selfRow = directoryState(image.handle)
  if (
    controlLoad(selfRow.imageAdmission) !== image.generation ||
    readOutcome(selfRow.signals.outcome)
  ) {
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current")
  }
  const logicalPid = selfRow.processIdentity.pid
  if (ownerImageSignalClaim(image, logicalPid, selfRow.processKind) !== SignalClaim.MAIN) {
    return { result: 0, replyPayload: EMPTY_SIGNALFD_REPLY }
  }
  const limit = Math.min(Math.max(0, maxRecords | 0), SIGNALFD_MAX_CLAIM_BATCH)
  const mask = store.get(ofdId)
  if (limit === 0 || mask === undefined || mask === 0n) {
    return { result: 0, replyPayload: EMPTY_SIGNALFD_REPLY }
  }
  const timers = image.root.timers
  const records: SignalfdRecord[] = []
  let activeMask = mask
  while (records.length < limit && activeMask !== 0n) {
    const claimed = takeMaskedPendingSignalWithInfo(
      selfRow.signals.signalState,
      activeMask,
      selfRow.signals.interrupt,
      selfRow.signals.sigchldInfo,
    )
    if (claimed.signal === 0) break
    if (claimed.source === "standard") {
      records.push(recordForStandardSignal(claimed.signal, claimed.sigchldInfoWord))
      continue
    }
    const timer = timers?.claimTimerSignal(logicalPid, selfRow, claimed.signal, true) ?? null
    if (!timer) {
      if (!timers) activeMask &= ~(1n << BigInt(claimed.signal - 1))
      continue
    }
    records.push({
      signo: claimed.signal,
      code: SI_TIMER,
      tid: timer.timerId,
      overrun: timer.overrun,
      sivalLo: timer.sivalLo,
      sivalHi: timer.sivalHi,
    })
  }
  return { result: records.length, replyPayload: encodeSignalfdBatch(records) }
}
