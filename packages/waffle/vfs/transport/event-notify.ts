import { allocateSharedControl } from "../../memory/allocator.js"
import { KickFlag } from "../../proc/intrinsics/host.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { EventWaitToken } from "../kernel/event-waits.js"
import type { CanonicalOfd } from "../kernel/ofd.js"
import type { AttachedLaneState, SlotWatchTarget } from "./dispatcher-state.js"
import {
  EVENT_NOTIFY_BYTES,
  EVENT_NOTIFY_SLOTS,
  EVENT_NOTIFY_SLOT_UNASSIGNED,
  WORD_WATCH_KICK_ARMED,
} from "./lane-layout.js"

/**
 * Owns the bounded `EventNotify` SAB (one slot per guest lane), lane-scoped `EventWaitToken`
 * registrations, and seq-cst wakeups for `VfsKernelDispatcher`.
 */
export class VfsEventNotifyManager {
  private _sab: SharedArrayBuffer | undefined
  private words: Int32Array | undefined
  private readonly freeSlots: number[]

  constructor(
    sab: SharedArrayBuffer | undefined,
    private readonly lookupLane: (laneId: number) => AttachedLaneState | undefined,
    private readonly onWatchWake: ((laneId: number) => void) | undefined,
  ) {
    if (sab) this.setSab(sab)
    this.freeSlots = Array.from(
      { length: EVENT_NOTIFY_SLOTS },
      (_, index) => EVENT_NOTIFY_SLOTS - 1 - index,
    )
  }

  private ensureWords(): Int32Array {
    if (!this.words) {
      this._sab ??= allocateSharedControl(EVENT_NOTIFY_BYTES)
      this.words = new Int32Array(this._sab)
    }
    return this.words
  }

  get sab(): SharedArrayBuffer {
    this.ensureWords()
    return this._sab!
  }

  setSab(sab: SharedArrayBuffer): void {
    if (sab.byteLength !== EVENT_NOTIFY_BYTES) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid event-notify buffer size")
    }
    this._sab = sab
    this.words = new Int32Array(sab)
  }

  allocateSlot(): number {
    const slot = this.freeSlots.pop()
    if (slot === undefined) {
      throw new VfsErrnoError(Errno.EAGAIN, "No free event-notify slots available")
    }
    return slot
  }

  returnSlot(slot: number): void {
    if (slot !== EVENT_NOTIFY_SLOT_UNASSIGNED) this.freeSlots.push(slot)
  }

  bumpSlot(slot: number): void {
    if (this.words && slot !== EVENT_NOTIFY_SLOT_UNASSIGNED) Atomics.add(this.words, slot, 1)
  }

  retireLane(state: AttachedLaneState, wakeGuest: boolean): void {
    for (const entry of state.eventWaitTokens.values()) entry.unwatch()
    state.eventWaitTokens.clear()
    if (state.eventNotifySlot === EVENT_NOTIFY_SLOT_UNASSIGNED) return
    const slot = state.eventNotifySlot
    state.eventNotifySlot = EVENT_NOTIFY_SLOT_UNASSIGNED
    if (wakeGuest && this.words) Atomics.add(this.words, slot, 1)
    this.freeSlots.push(slot)
  }

  wakeLane(laneId: number): void {
    const state = this.lookupLane(laneId)
    if (!state || state.detached) return
    if (this.words && state.eventNotifySlot !== EVENT_NOTIFY_SLOT_UNASSIGNED) {
      Atomics.add(this.words, state.eventNotifySlot, 1)
    }
    if (state.park) {
      Atomics.add(state.park, 0, 1)
      Atomics.notify(state.park, 0)
    }
    if (
      this.onWatchWake &&
      Atomics.compareExchange(
        state.view.ctrl,
        WORD_WATCH_KICK_ARMED,
        KickFlag.ARMED,
        KickFlag.DISARMED,
      ) === KickFlag.ARMED
    ) {
      this.onWatchWake(state.view.laneId)
    }
  }

  enrollWait(
    state: AttachedLaneState,
    ofd: CanonicalOfd,
    tokenId: number,
    waiters: Set<EventWaitToken>,
    slotWatch?: SlotWatchTarget,
  ): void {
    if (tokenId === 0 || state.detached) return
    const existing = state.eventWaitTokens.get(tokenId)
    if (existing) {
      if (
        existing.ofd === ofd &&
        waiters.has(existing.token) &&
        sameSlotWatch(existing.slotWatch, slotWatch)
      ) {
        return
      }
      existing.unwatch()
      state.eventWaitTokens.delete(tokenId)
    }
    const laneId = state.view.laneId
    const token: EventWaitToken = {
      laneId,
      tokenId,
      wake: () => this.wakeLane(laneId),
    }
    waiters.add(token)
    const slotAttached = slotWatch
      ? slotWatch.fds.watchSlot(slotWatch.fd, slotWatch.slotId, token)
      : false
    state.eventWaitTokens.set(tokenId, {
      ofd,
      token,
      slotWatch,
      unwatch: () => {
        waiters.delete(token)
        if (slotWatch && slotAttached) slotWatch.fds.unwatchSlot(slotWatch.slotId, token)
      },
    })
    if (slotWatch && !slotAttached) this.wakeLane(laneId)
  }

  unwatchWait(state: AttachedLaneState, tokenId: number): number {
    if (tokenId !== 0) {
      const existing = state.eventWaitTokens.get(tokenId)
      if (existing) {
        existing.unwatch()
        state.eventWaitTokens.delete(tokenId)
      }
    }
    return state.eventNotifySlot
  }
}

function sameSlotWatch(a: SlotWatchTarget | undefined, b: SlotWatchTarget | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.fds === b.fds && a.fd === b.fd && a.slotId === b.slotId
}
