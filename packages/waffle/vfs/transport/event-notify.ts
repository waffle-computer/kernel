import { allocateSharedControl } from "../../memory/allocator.js"
import { KickFlag } from "../../proc/intrinsics/host.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { EventWaitToken } from "../kernel/event-waits.js"
import type { AttachedLaneState, EventWaitSource, SlotWatchTarget } from "./dispatcher-state.js"
import {
  eventNotifyBytes,
  eventNotifyCapacity,
  MAX_ADMITTED_LANES,
  MAX_ADMITTED_LANES_HARD,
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
  private _capacity: number
  private nextSlot = 0
  private readonly recycled: number[] = []

  constructor(
    sab: SharedArrayBuffer | undefined,
    private readonly lookupLane: (laneId: number) => AttachedLaneState | undefined,
    private readonly onWatchWake: ((laneId: number) => void) | undefined,
    capacity = MAX_ADMITTED_LANES,
  ) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_ADMITTED_LANES_HARD) {
      throw new VfsErrnoError(Errno.EINVAL, `maxLanes must be in 1..${MAX_ADMITTED_LANES_HARD}`)
    }
    this._capacity = capacity
    if (sab !== undefined) this.setSab(sab)
  }

  get capacity(): number {
    return this._capacity
  }

  private ensureWords(): Int32Array {
    if (!this.words) {
      this._sab ??= allocateSharedControl(eventNotifyBytes(this._capacity))
      this.words = new Int32Array(this._sab)
    }
    return this.words
  }

  get sab(): SharedArrayBuffer {
    this.ensureWords()
    return this._sab!
  }

  assertReplaceable(): void {
    if (this.nextSlot > 0) {
      throw new VfsErrnoError(
        Errno.EBUSY,
        "Cannot replace event-notify buffer after slots are allocated",
      )
    }
  }

  setSab(sab: SharedArrayBuffer): void {
    const nextCapacity = eventNotifyCapacity(sab)
    this.assertReplaceable()
    this._sab = sab
    this.words = new Int32Array(sab)
    this._capacity = nextCapacity
  }

  allocateSlot(): number {
    const slot = this.recycled.pop()
    if (slot !== undefined) return slot
    if (this.nextSlot >= this._capacity) {
      throw new VfsErrnoError(Errno.EAGAIN, "No free event-notify slots available")
    }
    return this.nextSlot++
  }

  returnSlot(slot: number): void {
    if (slot !== EVENT_NOTIFY_SLOT_UNASSIGNED) this.recycled.push(slot)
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
    this.recycled.push(slot)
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
    source: EventWaitSource,
    tokenId: number,
    waiters: Set<EventWaitToken>,
    slotWatch?: SlotWatchTarget,
  ): void {
    if (tokenId === 0 || state.detached) return
    const existing = state.eventWaitTokens.get(tokenId)
    if (existing) {
      if (
        existing.source === source &&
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
      source,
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
