import { OutputRevisions } from "./output-owner.js"
import { DisplayShmError, type DisplayShmErrorCode } from "./protocol.js"

export interface DisplayRevisionCommit {
  readonly group: number
  readonly revision: number
  readonly latchedRevision: number
  readonly applied: boolean
}

const RevisionState = Object.freeze({
  preparing: "preparing",
  ready: "ready",
  latching: "latching",
} as const)
type RevisionState = (typeof RevisionState)[keyof typeof RevisionState]

interface PendingRevision {
  readonly revision: number
  readonly surfaceIds: ReadonlySet<number>
  state: RevisionState
  readonly resolve: (commit: DisplayRevisionCommit) => void
  readonly reject: (error: Error) => void
}

interface GroupRevisionState {
  highestStaged: number
  latching: number | undefined
  readonly pending: Map<number, PendingRevision>
}

export interface LatchRequest {
  readonly group: number
  readonly revision: number
}

/**
 * Page-side state machine for the rAF revision latch handshake.
 * Tracks preparing/ready/latching revisions per group so `requestAnimationFrame`
 * latches at most one ready revision per group and resolves callers only after
 * the display worker acknowledges visible backing resize and bitmap installation.
 */
export class RevisionLatchController {
  readonly outputs = new OutputRevisions()
  readonly #groups = new Map<number, GroupRevisionState>()

  stage(
    group: number,
    revision: number,
    surfaceIds: readonly number[] = [],
  ): Promise<DisplayRevisionCommit> {
    if (!Number.isSafeInteger(group) || group < 1) throw new RangeError("Invalid revision group")
    if (!Number.isSafeInteger(revision) || revision < 1) throw new RangeError("Invalid revision")
    let state = this.#groups.get(group)
    if (!state) {
      state = { highestStaged: 0, latching: undefined, pending: new Map() }
      this.#groups.set(group, state)
    }
    if (revision <= state.highestStaged)
      throw new RangeError("Revision must increase monotonically within a group")
    state.highestStaged = revision
    const members = new Set(surfaceIds)
    return new Promise<DisplayRevisionCommit>((resolve, reject) => {
      state.pending.set(revision, {
        revision,
        surfaceIds: members,
        state: RevisionState.preparing,
        resolve,
        reject,
      })
    })
  }

  markReady(group: number, revision: number): void {
    const entry = this.#groups.get(group)?.pending.get(revision)
    if (!entry || entry.state !== RevisionState.preparing) return
    entry.state = RevisionState.ready
  }

  markFailed(group: number, revision: number, message: string, code?: DisplayShmErrorCode): void {
    const state = this.#groups.get(group)
    if (!state) return
    const entry = state.pending.get(revision)
    if (!entry) return
    state.pending.delete(revision)
    if (state.latching === revision) state.latching = undefined
    entry.reject(code ? new DisplayShmError(code, message) : new Error(message))
  }

  /** Cancel every unlatched revision touching `surfaceId` immediately without waiting for rAF. */
  cancelSurface(surfaceId: number, reason: string): void {
    for (const state of this.#groups.values()) {
      for (const [revision, entry] of Array.from(state.pending)) {
        if (entry.state === RevisionState.latching) continue
        if (!entry.surfaceIds.has(surfaceId)) continue
        state.pending.delete(revision)
        entry.reject(new Error(reason))
      }
    }
  }

  /** Select at most one ready revision per group during `requestAnimationFrame`. */
  collectLatches(): LatchRequest[] {
    const selected: LatchRequest[] = []
    for (const [group, state] of this.#groups) {
      if (state.latching !== undefined) continue
      const best = highestReady(state.pending)
      if (!best) continue
      state.latching = best.revision
      best.state = RevisionState.latching
      selected.push({ group, revision: best.revision })
    }
    return selected
  }

  markLatched(group: number, revision: number): void {
    const state = this.#groups.get(group)
    if (!state) return
    if (state.latching === revision) state.latching = undefined
    const target = state.pending.get(revision)
    for (const [candidate, entry] of Array.from(state.pending)) {
      if (candidate > revision) continue
      state.pending.delete(candidate)
      if (candidate === revision) continue
      entry.resolve({
        group,
        revision: candidate,
        latchedRevision: revision,
        applied: false,
      })
    }
    target?.resolve({
      group,
      revision,
      latchedRevision: revision,
      applied: true,
    })
  }

  failAll(reason: string): void {
    this.outputs.failAll()
    const error = new Error(reason)
    for (const state of this.#groups.values()) {
      state.latching = undefined
      for (const entry of state.pending.values()) entry.reject(error)
      state.pending.clear()
    }
    this.#groups.clear()
  }
}

function highestReady(pending: ReadonlyMap<number, PendingRevision>): PendingRevision | undefined {
  let best: PendingRevision | undefined
  for (const entry of pending.values()) {
    if (entry.state !== RevisionState.ready) continue
    if (!best || entry.revision > best.revision) best = entry
  }
  return best
}
