import { EAGAIN } from "../../core/control/errno.js"
import type { DiagnosticDeadline } from "../../core/control/diagnostic.js"
import {
  NumberConstructor,
  Uint8ArrayConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  atomicsWait,
  isInstance,
} from "../../proc/intrinsics/core.js"
import {
  KickFlag,
  PromiseConstructor,
  afterNativePromise,
  cancelTimeout,
  hasAtomicsWaitAsync,
  scheduleTimeout,
  typedArrayByteLength,
  typedArrayCopy,
} from "../../proc/intrinsics/host.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import type { GuestClientOptions, TerminalReply } from "./guest-client-encoding.js"
import { ringGuestDoorbell } from "./guest-request.js"
import type { LaneUse } from "./lane-use.js"
import type { LaneReleaseSection } from "./release-section.js"
import {
  ERRNO_OWNER_LOST,
  EndpointIoOp,
  LANE_PAYLOAD_BYTES,
  LaneState,
  ReplyFlagBit,
  VfsOpcode,
  WORD_ERRNO,
  WORD_FRAME_LEN,
  WORD_FRAME_SEQ,
  WORD_GUEST_FRAME_SEQ,
  WORD_REPLY_EPOCH,
  WORD_REPLY_FLAGS,
  WORD_REPLY_INCARNATION,
  WORD_REPLY_KICK_ARMED,
  WORD_REQUEST_INCARNATION,
  WORD_RES_HI,
  WORD_RES_LO,
  WORD_STATE,
  WORD_WAIT_SEQ,
  WriteFlag,
  loadI64,
  nativeLaneWordWait,
  type LaneView,
  type LaneWordWait,
} from "./lane-layout.js"

const EMPTY_PAYLOAD = new Uint8ArrayConstructor(0)
/** Longest async park before a reply wait rechecks its lane, should a wake be lost. */
const REPLY_RECHECK_MS = 50
const RESOLVED_VOID = new PromiseConstructor<void>((resolve) => resolve())

export class GuestReplyWait {
  wake?: () => void
  private ownerLost = false
  private readonly replyRecheckMs: number | null
  /** Undefined where the engine has no `Atomics.waitAsync`. */
  private readonly replyWait: LaneWordWait | undefined
  constructor(options: GuestClientOptions) {
    this.replyRecheckMs =
      options.replyRecheckMs === undefined ? REPLY_RECHECK_MS : options.replyRecheckMs
    this.replyWait =
      options.replyWait ??
      (hasAtomicsWaitAsync ? nativeLaneWordWait(this.replyRecheckMs) : undefined)
  }
  markLost(): void {
    this.ownerLost = true
    this.wake?.()
  }
  /**
   * Park until the kernel bumps the wait sequence, sends a coalesced reply port kick
   * (`WORD_REPLY_KICK_ARMED`), or the Page reports owner loss.
   */
  wait(ctrl: Int32Array, seq: number): Promise<void> {
    if (this.ownerLost || atomicsLoad(ctrl, WORD_WAIT_SEQ) !== seq) return RESOLVED_VOID
    return new PromiseConstructor<void>((resolve) => {
      this.park(ctrl, seq, resolve)
    })
  }
  private park(ctrl: Int32Array, seq: number, resolve: () => void): void {
    let settled = false
    let timer: ReturnType<typeof scheduleTimeout> | undefined
    const finish = () => {
      if (settled) return
      settled = true
      if (timer !== undefined) {
        cancelTimeout(timer)
        timer = undefined
      }
      if (this.wake === finish) {
        this.wake = undefined
        atomicsStore(ctrl, WORD_REPLY_KICK_ARMED, KickFlag.DISARMED)
      }
      resolve()
    }
    this.wake = finish
    atomicsStore(ctrl, WORD_REPLY_KICK_ARMED, KickFlag.ARMED)
    if (this.ownerLost || atomicsLoad(ctrl, WORD_WAIT_SEQ) !== seq) {
      finish()
      return
    }
    if (this.replyWait) {
      const res = this.replyWait(ctrl, WORD_WAIT_SEQ, seq)
      if (!res.async) {
        finish()
        return
      }
      afterNativePromise(res.value, finish, finish)
      return
    }
    if (this.replyRecheckMs !== null) {
      timer = scheduleTimeout(finish, this.replyRecheckMs)
    }
  }
}

function clampFrameLength(raw: number): number {
  if (raw <= 0) return 0
  return raw > LANE_PAYLOAD_BYTES ? LANE_PAYLOAD_BYTES : raw
}

function copyFramePayload(view: LaneView, len: number): Uint8Array {
  if (len === 0) return EMPTY_PAYLOAD
  const copy = new Uint8ArrayConstructor(len)
  typedArrayCopy(copy, 0, view.payload, 0, len)
  return copy
}

export function assertFrameMatch(
  ctrl: Int32Array,
  budget: DiagnosticDeadline | undefined,
  inc: number,
  expectedFrameSeq: number,
): void {
  const replyInc = atomicsLoad(ctrl, WORD_REPLY_INCARNATION)
  const frameSeq = atomicsLoad(ctrl, WORD_FRAME_SEQ)
  if (replyInc !== inc || frameSeq !== expectedFrameSeq) {
    budget?.quarantine("invalid diagnostic frame sequence")
    throw new VfsErrnoError(Errno.EIO, "VFS transport frame sequence/incarnation mismatch")
  }
}

export function terminalReply(
  view: LaneView,
  inc: number,
  releases: LaneReleaseSection,
  budget?: DiagnosticDeadline,
): TerminalReply {
  const ctrl = view.ctrl
  const errno = atomicsLoad(ctrl, WORD_ERRNO)
  if (errno === ERRNO_OWNER_LOST) throw new VfsOwnerLostError()
  if (atomicsLoad(ctrl, WORD_REPLY_INCARNATION) !== inc) {
    budget?.quarantine("invalid diagnostic reply incarnation")
    throw new VfsErrnoError(Errno.EIO, "VFS transport terminal reply incarnation mismatch")
  }
  const res = loadI64(ctrl, WORD_RES_LO, WORD_RES_HI)
  const length = atomicsLoad(ctrl, WORD_FRAME_LEN)
  if (budget && (length < 0 || length > LANE_PAYLOAD_BYTES || errno < 0))
    budget.quarantine("invalid diagnostic filesystem reply")
  const payload = copyFramePayload(view, clampFrameLength(length))
  const replyFlags = releases.claim(ctrl, atomicsLoad(ctrl, WORD_REPLY_FLAGS))
  const replyEpoch = atomicsLoad(ctrl, WORD_REPLY_EPOCH)
  atomicsStore(ctrl, WORD_STATE, LaneState.IDLE)
  return { errno, res, payload, replyFlags, replyEpoch }
}

export function ackReadFrame(
  view: LaneView,
  port: MessagePort,
  inc: number,
  expectedSeq: number,
  onChunk: (chunk: Uint8Array) => void,
): boolean {
  assertFrameMatch(view.ctrl, undefined, inc, expectedSeq)
  const copy = copyFramePayload(view, clampFrameLength(atomicsLoad(view.ctrl, WORD_FRAME_LEN)))
  atomicsStore(view.ctrl, WORD_GUEST_FRAME_SEQ, expectedSeq)
  // Mutually exclusive CAS so guest ACK can never overwrite a concurrent terminal DONE/OWNER_LOST!
  const prev = atomicsCompareExchange(
    view.ctrl,
    WORD_STATE,
    LaneState.FRAME_TO_GUEST,
    LaneState.IN_PROGRESS,
  )
  if (prev !== LaneState.FRAME_TO_GUEST) return false
  ringGuestDoorbell(view.ctrl, port)
  onChunk(copy)
  return true
}

export function decodeDiagnosticWriteReply(
  reply: TerminalReply,
  total: number,
  budget: DiagnosticDeadline,
  unwrap: (reply: TerminalReply) => { readonly res: bigint },
): number {
  if (typedArrayByteLength(reply.payload)) budget.quarantine("invalid diagnostic file payload")
  if (reply.errno === Errno.EAGAIN && reply.replyFlags === ReplyFlagBit.WRITE_REFUSED) {
    budget.refused()
    return -EAGAIN
  }
  const count = NumberConstructor(unwrap(reply).res)
  if (count <= 0 || count > total || reply.replyFlags)
    budget.quarantine("invalid diagnostic file count")
  return count
}

export function runDiagnosticLaneSync<T>(
  budget: DiagnosticDeadline,
  use: LaneUse,
  acquire: () => number,
  waitAttach: () => void,
  run: (inc: number) => T,
  resumeWrites: () => void,
): T {
  let acquired = false
  try {
    const inc = acquire()
    acquired = true
    waitAttach()
    const result = run(inc)
    use.end()
    return result
  } catch (error) {
    if (acquired) {
      use.cutOff = error
      use.keepsCutOff(error)
    }
    if (isInstance(error, VfsOwnerLostError)) budget.quarantine("diagnostic attachment lost")
    throw error
  } finally {
    if (acquired) resumeWrites()
  }
}

export function prepareDiagnosticWriteFrame(
  ctrl: Int32Array,
  budget: DiagnosticDeadline,
  inc: number,
  expectedSeq: number,
  admitted: () => boolean,
  assertLive: () => void,
  waitReply: () => void,
  abandon: () => void,
): boolean {
  if (!admitted() || !budget.remaining()) {
    waitReply()
    return false
  }
  try {
    assertLive()
    assertFrameMatch(ctrl, budget, inc, expectedSeq)
    return true
  } catch (error) {
    abandon()
    throw error
  }
}

export function waitDiagnosticAttach(
  ctrl: Int32Array,
  park: Int32Array | undefined,
  budget: DiagnosticDeadline,
  checkAttachReady: () => boolean,
): void {
  const word = park ?? ctrl
  const index = park ? 0 : WORD_WAIT_SEQ
  for (;;) {
    const sequence = atomicsLoad(word, index)
    if (checkAttachReady()) return
    budget.check()
    atomicsWait(word, index, sequence, budget.remaining())
  }
}

export function recordDiagnosticSubmit(
  budget: DiagnosticDeadline,
  opcode: number,
  flags: number,
  arg2: bigint,
  frameLen: number,
): void {
  if (opcode === VfsOpcode.WRITE && flags === WriteFlag.DIAGNOSTIC) {
    budget.submitting(NumberConstructor(arg2))
    return
  }
  if (opcode === VfsOpcode.ENDPOINT_IO && flags === EndpointIoOp.WRITE) {
    budget.submitting(frameLen)
  }
}

/** Only the publishing attachment can withdraw a still-pending request. Once claimed, the
 * kernel owns settlement, even if the reporting Worker can no longer wait for its reply. */
export function waitDiagnosticReply(
  ctrl: Int32Array,
  park: Int32Array | undefined,
  inc: number,
  budget: DiagnosticDeadline,
  attached: () => boolean,
  cancel: () => void,
  abandon: () => void,
): number {
  const word = park ?? ctrl
  const index = park ? 0 : WORD_WAIT_SEQ
  const verify = () => {
    if (attached() && atomicsLoad(ctrl, WORD_REQUEST_INCARNATION) === inc) return
    abandon()
    budget.quarantine("diagnostic filesystem attachment lost")
  }
  for (;;) {
    const sequence = atomicsLoad(word, index)
    const state = atomicsLoad(ctrl, WORD_STATE)
    verify()
    if (state === LaneState.DONE) return state
    const left = budget.remaining()
    if (!left) break
    if (state === LaneState.FRAME_TO_GUEST) return state
    atomicsWait(word, index, sequence, left)
  }
  verify()
  const previous = atomicsCompareExchange(ctrl, WORD_STATE, LaneState.REQUEST_READY, LaneState.IDLE)
  if (previous === LaneState.REQUEST_READY) {
    budget.refused()
    budget.quarantine("diagnostic filesystem request withdrawn")
  }
  if (previous === LaneState.DONE) return previous
  verify()
  cancel()
  if (atomicsLoad(ctrl, WORD_STATE) === LaneState.DONE && attached()) return LaneState.DONE
  abandon()
  budget.quarantine("diagnostic filesystem request unconfirmed")
}
