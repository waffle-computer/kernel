import type { PathTargetValue } from "../../core/node-kinds.js"
import type { CanonicalOfd } from "./canonical-ofd.js"
import type { SlotGrant } from "./grant.js"
import type { SlotKindValue } from "./slot-table.js"

/** A lane borrows the actual entries so narrowing a live grant is visible at every check.
 * Before removing a borrowed slot, the table asks whether the call still needs a reference. */
export interface DescriptorBorrow {
  readonly entries: readonly ProcessFdEntry[]
  readonly retained: boolean
  lookup(fd: number): ProcessFdEntry | undefined
  promote(): void
}

export interface ProcessFdEntry {
  readonly fd: number
  readonly slotId: bigint
  /** Non-zero 32-bit grant incarnation published in `SLOT_INCARNATION`. Preserved across `fork()`
   * so Phase 1 fork child rebinding atomically verifies the exact parent grant snapshotted by
   * `cloneForFork`; every open, dup, dup2, exec, and spawn allocates a fresh incarnation. */
  readonly slotIncarnation: number
  readonly ofd: CanonicalOfd
  cloexec: boolean
  /** Kernel `FD_RIGHT_*` mask that fs-lane operations check; the projection of `grant`. */
  rights: bigint
  /** The slot's exact WASI grant (see `SlotGrant`). */
  grant: SlotGrant
}

/** Options for an operation that installs a slot. */
export interface SlotInstallOptions {
  readonly cloexec?: boolean
  readonly rights?: bigint
  readonly retain?: boolean
  /** The WASI grant the creating operation sets (unrestricted when absent), bounded by `rights`. */
  readonly grant?: SlotGrant
}

/** Everything a lane needs to materialize slot `fd` (one describe lane operation). */
export interface SlotDescription {
  readonly fd: number
  /** The slot generation this description is exact for (`0` without a shared slot table). */
  readonly generation: number
  /** The open description the slot names, as the slot table publishes it. */
  readonly descId: number
  readonly slotIncarnation: number
  readonly kind: SlotKindValue
  readonly endpointId: number
  /** The slot's socket endpoint is a datagram socket; false for every other kind. */
  readonly datagram: boolean
  readonly cloexec: boolean
  /** The slot's published direct-plane access bits (`SlotAccess`) at `generation`. */
  readonly access: number
  readonly grant: SlotGrant
  /**
   * The endpoint's state lives in the realm that made it and no other lane can map it: a lane
   * that misses it reaches it through a relay instead of adopting it.
   */
  readonly relay: boolean
  /**
   * A relayed pipe end's ring notifies the process directory's wake word (`PipeRing`), so a lane
   * that relays it can wait on that word.
   */
  readonly directoryWake: boolean
  /** A terminal description opened through `/dev/tty`. */
  readonly viaCtty: boolean
  /**
   * Only the kernel serves the endpoint, to every lane (a FIFO end): its status flags
   * (`O_NONBLOCK`) are the kernel description's, which every lane reads and sets.
   */
  readonly kernelStatus: boolean
  readonly characterDevice: boolean
  /** A filesystem slot naming a directory, opened or path-only. */
  readonly directory: boolean
  /** The kind of inode a path-only slot names; undefined for every other slot. */
  readonly pathTarget: PathTargetValue | undefined
  /** A filesystem slot whose description appends. */
  readonly append: boolean
}

/**
 * The slot generations just before and just after one flag change (`F_SETFD`/`F_SETFL`), read in
 * the same kernel turn: a lane whose cached grant is exact for `before` stays exact for `after`,
 * because the change touched no grant.
 */
export interface GenerationStep {
  readonly before: number
  readonly after: number
}

/** Pre-reserved FD slot that commits atomically without stranding accepted resources on EMFILE. */
export interface FdSlotReservation {
  readonly fd: number
  commit(ofd: CanonicalOfd, options?: SlotInstallOptions): number
  release(): void
}

/** Non-zero 32-bit slot incarnation derived from a monotonic 64-bit `ProcessFdEntry.slotId`. */
export function slotIncarnationOf(slotId: bigint): number {
  return Number(((slotId - 1n) % 0xffff_ffffn) + 1n)
}

/** Drop each entry's description reference at once, then wait for them together. */
export async function dropEntries(entries: readonly ProcessFdEntry[]): Promise<void> {
  const drops = await Promise.allSettled(Array.from(entries, (entry) => entry.ofd.drop()))
  const failed = drops.find((drop) => drop.status === "rejected")
  if (failed) throw failed.reason
}
