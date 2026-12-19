import { selectForClone, targetsForClone } from "./fd-selection.js"
import { requireServed } from "./endpoint-holds.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK, FDFLAG_SYNC } from "../../core/fd-flags.js"
import { FIRST_PREOPEN_FD, type SourceSlot } from "../../core/fd-numbering.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { ENDPOINT_RESOURCE } from "../../core/slot-kind.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { SlotGrant } from "./grant.js"
import {
  MAX_OPEN_FDS_PER_PROCESS,
  OfdResourceKind,
  type CanonicalOfdResource,
  type ProcessFdEntry,
  type ProcessFdTable,
} from "./ofd.js"
import type { FsContext } from "./process-table.js"

/** Descriptions to validate at admission. Exact exec also names the page-owned streams. */
export interface ExecSelection {
  readonly fds: readonly number[]
  readonly expectedIncarnations?: readonly number[]
  readonly targets?: readonly number[]
  /** Present for exact exec, even with no streams. Explicit exec instead uses the listed targets. */
  readonly streams?: readonly ExecStream[]
  /**
   * The kernel slots an explicit exec's page streams came from. The bind checks each is still
   * the slot the sender exported, as it checks the descriptions it clones.
   */
  readonly streamSources?: readonly SourceSlot[]
}

/** A page stream the sender exported from one kernel slot, by the index of its token. */
export interface ExecStream extends SourceSlot {
  readonly reference: number
}

type SlotResource =
  | typeof NodeKinds.FILE
  | typeof NodeKinds.DIRECTORY
  | typeof NodeKinds.PATH
  | typeof NodeKinds.SOCKET
  | typeof ENDPOINT_RESOURCE

/**
 * A terminal or device end no page stream described, such as one a sibling opened while the
 * executable resolved. The page gives the successor its own reference to it. Slots that share
 * one description carry the same `description` index.
 */
export type ExecEndpoint = Extract<
  CanonicalOfdResource,
  { readonly kind: typeof OfdResourceKind.TTY | typeof OfdResourceKind.DEVICE }
> & { readonly description: number }

export interface ExecSlot {
  readonly fd: number
  readonly grant: SlotGrant
  /**
   * A page-held stream's reference, the kind of the slot the kernel cloned, or an undescribed
   * terminal or device end.
   */
  readonly resource: SlotResource | number | ExecEndpoint
  /** Index of a still-current description, for optional directory cursor metadata. */
  readonly described?: number
  readonly fdflags?: number
}

export interface ExecSnapshot {
  readonly slots: readonly ExecSlot[]
  readonly stagedCwd: string | null
}

/** Identify page transfers by description, so dup2 can move a stream while admission waits. */
export class ExecReservation {
  private readonly streams = new Map<bigint, number>()
  private readonly described = new Map<bigint, number>()
  private readonly selected: readonly ProcessFdEntry[]
  private readonly streamSources: readonly ProcessFdEntry[]
  private readonly exact: boolean
  private consumed = false
  readonly targets: readonly number[]

  constructor(
    readonly source: FsContext,
    selection: ExecSelection,
  ) {
    this.exact = selection.streams !== undefined
    if (selection.streams) {
      this.selected = []
      this.targets = targetsForClone(selection.fds, selection.targets)
    } else {
      const { entries, targets } = selectForClone(source.fds, selection.fds, selection)
      this.selected = entries
      this.targets = targets
    }
    this.streamSources = (selection.streamSources ?? []).map((slot) => currentSlot(source, slot))
    this.checkCapacity(MAX_OPEN_FDS_PER_PROCESS)
    if (selection.streams) this.describe(selection, selection.streams)
  }

  /**
   * Match an exact exec's descriptions to the slots they came from. Another thread may have closed
   * or replaced a slot since the sender listed it. That is no error: the snapshot decides what the
   * successor inherits, and describes whatever the slot holds then.
   */
  private describe(selection: ExecSelection, streams: readonly ExecStream[]): void {
    for (const [index, fd] of selection.fds.entries()) {
      const entry = this.source.fds.get(fd)
      const expected = selection.expectedIncarnations?.[index]
      if (entry && (!expected || entry.slotIncarnation === expected))
        this.described.set(entry.ofd.id, index)
    }
    for (const stream of streams) {
      const entry = this.source.fds.get(stream.fd)
      if (entry?.slotIncarnation === stream.incarnation)
        this.streams.set(entry.ofd.id, stream.reference)
    }
  }

  /** Attach must admit every possible exact slot, including one a sibling opens later. */
  checkCapacity(capacity: number): void {
    const sourceLimit = Math.min(
      this.source.fds.slotTable?.capacity ?? MAX_OPEN_FDS_PER_PROCESS,
      MAX_OPEN_FDS_PER_PROCESS,
    )
    const fits = this.exact ? capacity >= sourceLimit : this.targets.every((fd) => fd < capacity)
    if (!fits) throw new VfsErrnoError(Errno.EMFILE, "Exec slot table is too small")
  }

  /** Only the pipe reservations are needed now. No descriptor or cwd is frozen here. */
  async reserve(child: FsContext): Promise<void> {
    const entries = this.exact
      ? this.exactEntries().filter((entry) => clonesSlot(this.resource(entry)))
      : this.selected
    const unserved = await this.source.fds.inheritHolds(
      child.fds,
      child.taskPid,
      undefined,
      entries,
    )
    // An exact exec leaves out what its snapshot still finds unserved.
    if (!this.exact) requireServed(unserved)
  }

  /** Snapshot in one kernel turn. Only a newly opened pipe can need another ring reservation. */
  populate(child: ProcessFdTable): ExecSlot[] | undefined {
    if (this.consumed) throw new VfsErrnoError(Errno.ESRCH, "Exec reservation already consumed")
    this.consumed = true
    if (this.exact) return this.populateExact(child)
    for (const entry of this.selected.concat(this.streamSources)) {
      if (this.source.fds.get(entry.fd) !== entry)
        throw new VfsErrnoError(Errno.EBADF, "Explicit exec source was replaced")
    }
    for (const [index, entry] of this.selected.entries())
      cloneSlot(child, entry, this.targets[index]!)
  }

  /** Keep the explicit source slots by identity until the predecessor releases its locks. */
  explicitEntries(): ReadonlySet<ProcessFdEntry> {
    return new Set(this.selected)
  }

  private exactEntries(): ProcessFdEntry[] {
    return this.source.fds.listEntries().filter((entry) => !entry.cloexec)
  }

  private resource(
    entry: ProcessFdEntry,
    endpoints?: Map<bigint, ExecEndpoint>,
  ): SlotResource | number | ExecEndpoint {
    const resource = entry.ofd.resource
    if (resource.kind === OfdResourceKind.VFS)
      return resource.file.directory ? NodeKinds.DIRECTORY : NodeKinds.FILE
    if (resource.kind === OfdResourceKind.PATH) return NodeKinds.PATH
    if (resource.kind === OfdResourceKind.SOCKET_END) return NodeKinds.SOCKET
    const reference = this.streams.get(entry.ofd.id)
    if (reference !== undefined) return reference
    if (this.source.fds.relaysBySlot(entry.ofd)) return ENDPOINT_RESOURCE
    return undescribedEndpoint(entry, resource, endpoints)
  }

  /** Every slot keeps its number here. `placeSurvivors` moves the preopens once. */
  private populateExact(child: ProcessFdTable): ExecSlot[] {
    const endpoints = new Map<bigint, ExecEndpoint>()
    const slots: ExecSlot[] = []
    for (const entry of this.exactEntries()) {
      const resource = this.resource(entry, endpoints)
      if (clonesSlot(resource)) cloneSlot(child, entry, entry.fd)
      slots.push({
        fd: entry.fd,
        grant: entry.grant,
        resource,
        described: this.described.get(entry.ofd.id),
        fdflags: typeof resource === "object" ? endpointFlags(entry) : fileFlags(entry),
      })
    }
    return slots
  }
}

/**
 * The final slots of `child`, the populated table, without the numbers it left out. libc looks for
 * preopens from 3 up to the first free number, so each one moves down into the numbers that are free
 * now. `slots` is in descriptor order.
 */
export function placeSurvivors(
  child: ProcessFdTable,
  slots: readonly ExecSlot[],
  left: ReadonlySet<number>,
): ExecSlot[] {
  const kept = slots.filter((slot) => !left.has(slot.fd))
  const place = preopenPlacement(kept)
  const placed = kept.map((slot) => {
    const fd = slot.grant.preopen === undefined ? slot.fd : place(slot.fd)
    if (fd === slot.fd) return slot
    child.dup2(slot.fd, fd, { move: true })
    return { ...slot, fd }
  })
  placed.sort((a, b) => a.fd - b.fd)
  return placed
}

/** The slot the sender exported a stream from, while it is still that slot. */
function currentSlot(source: FsContext, slot: SourceSlot): ProcessFdEntry {
  const entry = source.fds.get(slot.fd)
  if (entry?.slotIncarnation !== slot.incarnation)
    throw new VfsErrnoError(Errno.EBADF, `Descriptor ${slot.fd} slot incarnation mismatch`)
  return entry
}

/** Compact surviving preopens in descriptor order without moving ordinary descriptors. */
function preopenPlacement(slots: readonly ExecSlot[]) {
  const occupied = new Set(slots.map((slot) => slot.fd))
  let free = FIRST_PREOPEN_FD
  return (fd: number) => {
    while (free < fd && occupied.has(free)) free++
    if (free >= fd) return fd
    occupied.delete(fd)
    return free++
  }
}

/** Whether the successor's table takes the kernel's own clone of the source slot. */
function clonesSlot(resource: SlotResource | number | ExecEndpoint): resource is SlotResource {
  return typeof resource === "string"
}

/** One identity per description, so aliases opened during the window stay aliases. */
function undescribedEndpoint(
  entry: ProcessFdEntry,
  resource: CanonicalOfdResource,
  endpoints: Map<bigint, ExecEndpoint> | undefined,
): ExecEndpoint {
  if (resource.kind !== OfdResourceKind.TTY && resource.kind !== OfdResourceKind.DEVICE)
    throw new VfsErrnoError(Errno.ENOTSUP, "Exec cannot inherit this endpoint")
  const known = endpoints?.get(entry.ofd.id)
  if (known) return known
  const endpoint = { ...resource, description: endpoints?.size ?? 0 }
  endpoints?.set(entry.ofd.id, endpoint)
  return endpoint
}

function cloneSlot(child: ProcessFdTable, entry: ProcessFdEntry, fd: number): void {
  child.installAt(fd, entry.ofd, { retain: true, rights: entry.rights, grant: entry.grant })
}

/** The description's status flags as the kernel records them. */
function endpointFlags(entry: ProcessFdEntry): number {
  return entry.ofd.nonBlock ? FDFLAG_NONBLOCK : 0
}

/** The guest may never have described this file, or changed its flags since then. */
function fileFlags(entry: ProcessFdEntry): number | undefined {
  const resource = entry.ofd.resource
  if (resource.kind !== OfdResourceKind.VFS || resource.file.directory) return
  let flags = entry.ofd.nonBlock ? FDFLAG_NONBLOCK : 0
  if (resource.file.append) flags |= FDFLAG_APPEND
  if (resource.file.syncOnWrite) flags |= FDFLAG_SYNC
  return flags
}
