import { atomicsStore, atomicsLoad } from "../../proc/intrinsics/core.js"
import {
  afterNativePromise,
  cancelTimeout,
  hasAtomicsWaitAsync,
  KickFlag,
  PromiseConstructor,
  scheduleTimeout,
} from "../../proc/intrinsics/host.js"
import {
  WORD_REPLY_KICK_ARMED,
  WORD_WAIT_SEQ,
  type LaneWordWait,
  nativeLaneWordWait,
} from "./lane-layout.js"
import type { GuestClientOptions } from "./guest-client-encoding.js"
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
