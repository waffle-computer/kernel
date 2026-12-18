import type { ContextKey } from "../../vfs/types.js"
import { bootClock, type BootClock } from "../../core/control/boot-clock.js"
import {
  MICROS_PER_TICK,
  NOT_RUNNING,
  startMark,
  ticksSinceMark,
} from "../../core/control/clock-ticks.js"
import { parkLaneStartMark } from "../../core/control/park-lane.js"
import { controlStore } from "../control.js"
import { directoryRow } from "../directory/admission.js"
import { chargeCpuTime, cpuAccount } from "../directory/cpu-time.js"
import {
  directoryState,
  isCollectedProcess,
  peekDirectoryProcess,
  type DirectoryHandle,
} from "../directory.js"

/**
 * The owner's charge for an image it stops, made once: before the process can be waited for, or when
 * the image retires. A stretch belongs to whoever swaps its mark out, so it never counts twice, and
 * this lane is not read again. The mark comes from another realm's clock, so the charge is at most
 * the time since the image registered here.
 */
export function imageCharge(
  handle: DirectoryHandle,
  lane: SharedArrayBuffer,
  clock: BootClock = bootClock,
): () => void {
  const mark = parkLaneStartMark(lane)
  const registered = startMark(clock.sinceBoot())
  let charged = false
  return () => {
    if (charged) return
    charged = true
    const now = clock.sinceBoot()
    const began = Atomics.exchange(mark, 0, NOT_RUNNING) >>> 0
    const ticks = Math.min(ticksSinceMark(began, now), ticksSinceMark(registered, now))
    if (ticks > 0) chargeImage(handle, ticks * MICROS_PER_TICK)
  }
}

/** A separate-memory thread charges its leader, and nothing once the leader is collected. */
function chargeImage(handle: DirectoryHandle, micros: number): void {
  try {
    const state = directoryState(handle)
    const charged =
      state.processKind === "thread"
        ? peekDirectoryProcess(handle.directory, state.processIdentity.pid)
        : state
    if (!charged) return
    const account = cpuAccount(directoryRow(handle.directory, charged.slot), charged.pid)
    chargeCpuTime(account, directoryRow(handle.directory, handle.slot), micros)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

export function publishControllingTty(
  directory: SharedArrayBuffer,
  pid: number,
  slot: number | undefined,
): void {
  const row = peekDirectoryProcess(directory, pid)
  if (!row) return
  try {
    controlStore(row.controllingTty, 0, slot === undefined ? 0 : slot + 1)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

/** The root's row names the filesystem context its image runs in, as a spawn's row does. */
export function bindRootContext(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
  contextKey: ContextKey,
): void {
  try {
    controlStore(directoryState({ directory, slot, pid }).context, 0, contextKey)
  } catch (error) {
    // A root that is already gone has nothing to show.
    if (!isCollectedProcess(error)) throw error
  }
}
