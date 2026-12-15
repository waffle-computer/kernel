import { wakeEventWaiters, type EventWaitToken } from "./event-waits.js"

/** SIGKILL (9) and SIGSTOP (19) are always stripped from a signalfd mask. */
const SIGNALFD_STRIPPED_MASK = (1n << 8n) | (1n << 18n)
const SIGNALFD_VALID_BITS = 0xffff_ffff_ffff_ffffn & ~SIGNALFD_STRIPPED_MASK

/** Host/ProcessOwner bridge invoked to serialize `signalfd` mask commits and OFD cleanup. */
export interface SignalfdOwnerBridge {
  /** Commit `mask` in `ProcessOwner` before `waffle-fs` exposes it. */
  setMask(ofdId: bigint, mask: bigint): Promise<void>
  /** Delete `ofdId`'s mask entry from `ProcessOwner` on final OFD release. */
  deleteMask(ofdId: bigint): void
}

/** Kernel-owned state for one `signalfd(2)` Open File Description (never creator-bound). */
export interface SignalfdState {
  mask: bigint
  maskEpoch: number
  maskUpdating: Promise<void> | undefined
  readonly waiterTokens: Set<EventWaitToken>
  onMaskCommitted?: ((mask: bigint) => void) | undefined
  closed: boolean
}

/** Mask out `SIGKILL` and `SIGSTOP` and keep bits `0..63`. */
function normalizeSignalfdMask(rawMask: bigint): bigint {
  return BigInt.asUintN(64, rawMask) & SIGNALFD_VALID_BITS
}

/** Construct initial `SignalfdState` (caller commits mask to `ProcessOwner` before exposing fd). */
export function createSignalfdState(rawMask: bigint): SignalfdState {
  return {
    mask: normalizeSignalfdMask(rawMask),
    maskEpoch: 1,
    maskUpdating: undefined,
    waiterTokens: new Set(),
    closed: false,
  }
}

/**
 * Wait until any in-flight mask update on `state` has committed in BOTH `ProcessOwner` and
 * `waffle-fs`, ensuring one strict commit order for poll/read observations.
 */
export async function awaitSignalfdMaskStable(state: SignalfdState): Promise<void> {
  while (state.maskUpdating !== undefined) {
    await state.maskUpdating
  }
}

/**
 * Serialize a mask replacement on `state`:
 * 1. Chain behind any prior in-flight update on `state.maskUpdating`.
 * 2. Commit `setMask(ofdId, nextMask)` in `ProcessOwner` FIRST (while `waffle-fs` observations
 *    of `state` pause on `state.maskUpdating`).
 * 3. Publish `state.mask = nextMask` ONLY after `ProcessOwner` acknowledges.
 * 4. Wake all `state.waiterTokens`.
 */
export async function updateSignalfdMask(
  ofdId: bigint,
  state: SignalfdState,
  rawMask: bigint,
  bridge: SignalfdOwnerBridge | undefined,
): Promise<bigint> {
  const nextMask = normalizeSignalfdMask(rawMask)
  const previous = state.maskUpdating
  const commit = (async () => {
    if (previous) await previous.catch(() => {})
    if (state.closed) return
    if (bridge) await bridge.setMask(ofdId, nextMask)
    if (state.closed) return
    state.mask = nextMask
    state.maskEpoch = (state.maskEpoch + 1) | 0
    wakeEventWaiters(state.waiterTokens)
    state.onMaskCommitted?.(nextMask)
  })()
  state.maskUpdating = commit
  try {
    await commit
  } finally {
    if (state.maskUpdating === commit) state.maskUpdating = undefined
  }
  return nextMask
}

/** Final OFD release hook: notify `ProcessOwner` to delete `ofdId`, wake and clear waiters. */
export function releaseSignalfdState(
  ofdId: bigint,
  state: SignalfdState,
  bridge: SignalfdOwnerBridge | undefined,
): void {
  if (state.closed) return
  state.closed = true
  bridge?.deleteMask(ofdId)
  wakeEventWaiters(state.waiterTokens)
  state.waiterTokens.clear()
}
