import type {
  ExecEndpoint,
  ExecSelection,
  ExecSlot,
  ExecSnapshot,
  ExecStream,
} from "../../../vfs/kernel/exec-successor.js"
import { OfdResourceKind } from "../../../vfs/kernel/ofd-resource-kind.js"
import { FilesystemError } from "../../../core/filesystem.js"
import { checkedProcessCwd, ProcessErrno, ProcessError } from "../../../proc/types.js"
import type { ReservedExec } from "../../../proc/worker-broker.js"
import {
  isEndpointKernelFdToken,
  isFilesystemKernelFdToken,
  isSocketKernelFdToken,
} from "../../../proc/filesystem-codec.js"
import { ResourceKind } from "../../../proc/owner/resource-kind.js"
import type { TtyTransferRecord } from "../../../proc/tty/controller.js"
import { allocateTtyFdflags } from "../../../proc/tty/endpoint.js"
import type {
  WorkerDescriptorBinding,
  WorkerProcessTransport,
} from "../../../proc/worker-client.js"
import {
  isWorkerTtyDescriptorToken,
  type WorkerPipeBroker,
  type WorkerTtyDescriptorToken,
} from "../../../proc/worker-pipes.js"
import { deviceEndpointToken } from "../../runtime-terminals.js"
import { RollbackError } from "../../rollback-error.js"
import type { ProcessFilesystem, ReservedSuccessor } from "../contracts.js"
import type { ServedCells } from "../served-cells.js"
import { filesystemIdentity, type DescriptorTransport } from "../descriptor-transport.js"
import type { ThreadParkManager } from "../threads/park.js"
import { NodeKinds } from "../../../core/node-kinds.js"
import { slotTargets, type SourceSlot } from "../../../core/fd-numbering.js"
import type { ImageRecord } from "../../../vfs/kernel/image-record.js"

/**
 * Exec admission on the page. Before the exec commits, the successor gets its own identity and
 * attached lane, kernel clones of the kept files and directories, and its own references to
 * the kept pipe and PTY ends, so the source image can dispose its table safely. Until the
 * commit these are the only holds an exec takes, and a failed exec releases exactly these.
 */
export interface ExecTtyStaging {
  /**
   * The owner image whose epoch holds the source's terminals. Reservation resolves it while that
   * image is current: a secondary's exec retires the former main before its snapshot.
   */
  sourceImage(source: WorkerProcessTransport): TtySourceImage | undefined
  retainTransfer(sourceImage: TtySourceImage, endpointId: number): Promise<TtyTransferRecord>
  releaseTransfer(transferId: number): void
}

/** An owner image by its process's root and its own key. */
export interface TtySourceImage {
  readonly rootPid: number
  readonly key: number
}

/** What a successor's own references need of the source: its filesystem and terminal holder. */
interface StagingSource {
  readonly transport: WorkerProcessTransport
  readonly ttyImage: TtySourceImage | undefined
}

/** Stands for a described pipe end that closed before the successor had its own hold. */
const CLOSED_STREAM = Object.freeze({ kind: "closed" })

export class ExecStaging {
  private readonly successors = new WeakMap<WorkerProcessTransport, ReservedSuccessor>()
  private readonly ttyTransfers = new WeakMap<WorkerProcessTransport, Set<number>>()
  /** Rollbacks that failed during staging, rethrown to the exec's cleanup joins by `discard`. */
  private readonly failedRollbacks = new WeakMap<WorkerProcessTransport, unknown>()

  constructor(
    private readonly filesystem: ProcessFilesystem,
    private readonly pipes: WorkerPipeBroker,
    private readonly descriptors: Pick<DescriptorTransport, "discard">,
    private readonly tty?: ExecTtyStaging,
    private readonly parks?: Pick<
      ThreadParkManager,
      "allocate" | "stageForLane" | "forgetStagedLane"
    >,
    /** The shared offsets of synthetic files that lanes of the source posted. */
    private readonly cells?: Pick<ServedCells, "cell">,
  ) {}

  /** Acquire every fallible transfer before waiting for the final kernel snapshot. */
  async reserve(
    transport: WorkerProcessTransport,
    source: WorkerProcessTransport,
    described: readonly unknown[],
    active: () => boolean,
    image?: ImageRecord,
  ): Promise<ReservedExec> {
    if (!this.filesystem.reserveSuccessor)
      throw new ProcessError(ProcessErrno.NOTSUP, "filesystem cannot stage an exec successor")
    const { selection, keptReferences, bindsBeforeSeal } = execSelection(transport, described)
    const identity = filesystemIdentity(source)
    const origin: StagingSource = { transport: source, ttyImage: this.tty?.sourceImage(source) }
    const park = this.parks?.allocate(transport.pid)
    const staged = await this.filesystem
      .reserveSuccessor(
        identity,
        selection,
        transport.exactDescriptors ? undefined : transport.cwd,
        park?.vfsHold(),
        image,
      )
      .catch((error: unknown) => {
        if (!(error instanceof RollbackError)) throw error
        this.failedRollbacks.set(transport, error.cleanup)
        throw error.refusal
      })
    if (park) this.parks?.stageForLane(staged.identity.laneId, park)
    const tokens: unknown[] = []
    let stagedCwd: string | null | undefined
    const retainedTransfers = new Set<number>()
    try {
      if (!active()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited")
      if (transport.exactDescriptors && staged.stagedCwd !== undefined) {
        stagedCwd = staged.stagedCwd === null ? null : checkedProcessCwd(staged.stagedCwd)
      }
      const clones = staged.kernelFds.values()
      for (const token of described) {
        const next = await this.successorToken(token, origin, clones, transport)
        tokens.push(next)
        if (isWorkerTtyDescriptorToken(next) && next.transferId !== undefined)
          retainedTransfers.add(next.transferId)
      }
      if (!active()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited")
    } catch (error) {
      this.release(tokens, retainedTransfers)
      this.parks?.forgetStagedLane(staged.identity.laneId)
      await staged.rollback().catch((cleanup: unknown) => {
        this.failedRollbacks.set(transport, cleanup)
      })
      throw error
    }
    if (typeof stagedCwd === "string") transport.cwd = stagedCwd
    transport.data = { ...(transport.data as object | undefined), filesystem: staged.identity }
    transport.resources = tokens
    this.successors.set(transport, staged)
    if (retainedTransfers.size) this.ttyTransfers.set(transport, retainedTransfers)
    return {
      populate: async () => {
        const snapshot = await staged.populate().catch((error: unknown) => {
          throw error instanceof FilesystemError
            ? new ProcessError(error.errno, error.message)
            : error
        })
        if (!snapshot) return
        await this.applySnapshot(transport, origin, tokens, keptReferences, snapshot)
        if (snapshot.stagedCwd !== null) transport.cwd = snapshot.stagedCwd
        return snapshot.stagedCwd
      },
      ...(bindsBeforeSeal ? { bindsBeforeSeal } : {}),
      ...(stagedCwd !== undefined ? { stagedCwd } : {}),
      ...(transport.exactDescriptors
        ? { cwdContext: { contextKey: staged.identity.contextKey } }
        : {}),
    }
  }

  /**
   * The snapshot decides membership and rights. Only stream lifetimes and cursor data come from
   * the sender. A stream closed by a sibling no longer needs its transfer, and a terminal end the
   * snapshot keeps, described or opened by a sibling meanwhile, gets the successor's own transfer
   * here. A transfer taken before a failure stays recorded, so `discard` releases it once.
   */
  private async applySnapshot(
    transport: WorkerProcessTransport,
    source: StagingSource,
    tokens: unknown[],
    keptReferences: readonly number[],
    snapshot: ExecSnapshot,
  ): Promise<void> {
    const retained = new Map<number, number>()
    const minted = new Map<number, number>()
    const resources: unknown[] = []
    const bindings: WorkerDescriptorBinding[] = []
    for (const slot of snapshot.slots) {
      const { fd, grant, resource } = slot
      let reference = resources.length
      if (typeof resource === "number") {
        reference = retained.get(resource) ?? reference
        if (!retained.has(resource))
          resources.push(await this.keptStream(transport, source, tokens[resource]))
        retained.set(resource, reference)
      } else if (typeof resource === "object") {
        reference = minted.get(resource.description) ?? reference
        if (!minted.has(resource.description))
          resources.push(await this.endpointToken(transport, source, resource, slot.fdflags ?? 0))
        minted.set(resource.description, reference)
      } else {
        const prior =
          slot.described === undefined ? undefined : tokens[keptReferences[slot.described]!]
        resources.push(snapshotToken(slot, resource, prior))
      }
      bindings.push({
        fd,
        reference,
        rightsBase: grant.base,
        rightsInheriting: grant.inheriting,
        ...(grant.preopen === undefined ? {} : { preopen: grant.preopen }),
      })
    }
    transport.bindings = bindings
    this.release(
      tokens.filter((token, index) => !isKeptKernelSlot(token) && !retained.has(index)),
      this.ttyTransfers.get(transport),
    )
    transport.resources = resources
  }

  /** A described stream the snapshot keeps. A terminal end takes its transfer only now. */
  private async keptStream(
    transport: WorkerProcessTransport,
    source: StagingSource,
    token: unknown,
  ): Promise<unknown> {
    if (token === CLOSED_STREAM)
      throw new ProcessError(ProcessErrno.BADF, "exec kept a pipe end that was closed")
    if (!isWorkerTtyDescriptorToken(token)) return token
    const transfer = await this.retainTransfer(source, token.endpointId)
    this.recordTransfer(transport, transfer.transferId)
    return { ...token, transferId: transfer.transferId }
  }

  private recordTransfer(transport: WorkerProcessTransport, transferId: number): void {
    const transfers = this.ttyTransfers.get(transport) ?? new Set<number>()
    this.ttyTransfers.set(transport, transfers.add(transferId))
  }

  /** The successor's own reference to an end the source holds but no page stream described. */
  private async endpointToken(
    transport: WorkerProcessTransport,
    source: StagingSource,
    endpoint: ExecEndpoint,
    fdflags: number,
  ): Promise<unknown> {
    if (endpoint.kind === OfdResourceKind.TTY) {
      const transfer = await this.retainTransfer(source, endpoint.endpointId)
      this.recordTransfer(transport, transfer.transferId)
      const flags = endpoint.flags
      let fdflagsBuffer: SharedArrayBuffer
      if (flags) {
        const sharedFlags = await this.cells?.cell(flags.id, flags.installer)
        if (!sharedFlags) {
          throw new ProcessError(ProcessErrno.NOTSUP, "staged terminal flags cell is unavailable")
        }
        fdflagsBuffer = sharedFlags
      } else {
        fdflagsBuffer = allocateTtyFdflags(fdflags)
      }
      return {
        kind: ResourceKind.TTY,
        slot: transfer.slot,
        generation: transfer.generation,
        endpointId: transfer.endpointId,
        role: transfer.role,
        ...(endpoint.viaCtty ? { viaCtty: true } : {}),
        fdflags: fdflagsBuffer,
        transferId: transfer.transferId,
      } satisfies WorkerTtyDescriptorToken
    }
    const cursor = endpoint.cursor
    const offset = cursor && (await this.cells?.cell(cursor.id, cursor.installer))
    return deviceEndpointToken(
      { deviceKind: endpoint.deviceKind, unit: endpoint.unit, fdflags },
      { offset, machineId: filesystemIdentity(source.transport).machineId },
    )
  }

  /**
   * A kept kernel fd takes the next clone, and a kernel-backed endpoint's clone carries the
   * successor's own ring reference the kernel took as it staged it. A pipe end the page owns gets
   * the successor's own hold here, as does an explicit exec's TTY end. An exact exec's snapshot
   * decides which TTY ends the successor keeps, so `applySnapshot` transfers those.
   */
  private async successorToken(
    token: unknown,
    source: StagingSource,
    clones: ArrayIterator<number>,
    transport: WorkerProcessTransport,
  ): Promise<unknown> {
    if (isFilesystemKernelFdToken(token)) {
      return {
        kind: "filesystem",
        resource: token.resource,
        kernelFd: clones.next().value,
        ...(token.fdflags !== undefined ? { fdflags: token.fdflags } : {}),
        ...(token.ofd ? { ofd: token.ofd } : {}),
      }
    }
    if (isSocketKernelFdToken(token) || isEndpointKernelFdToken(token)) {
      return { kind: token.kind, kernelFd: clones.next().value }
    }
    if (isWorkerTtyDescriptorToken(token)) {
      if (transport.exactDescriptors) return untransferredTerminal(token)
      const transfer = await this.retainTransfer(source, token.endpointId)
      return { ...token, transferId: transfer.transferId }
    }
    return this.successorPipe(token, transport) ?? token
  }

  /**
   * The successor's own hold of a described pipe end, or `undefined` for another description. An end
   * that another thread of the source closed meanwhile has none, and no slot of an exact exec's
   * snapshot names it.
   */
  private successorPipe(token: unknown, transport: WorkerProcessTransport): unknown {
    try {
      return this.pipes.retainSuccessor(token, transport.pid)
    } catch (error) {
      const closed = error instanceof ProcessError && error.errno === ProcessErrno.BADF
      if (transport.exactDescriptors && closed) return CLOSED_STREAM
      throw error
    }
  }

  private retainTransfer(source: StagingSource, endpointId: number): Promise<TtyTransferRecord> {
    if (!this.tty) throw new ProcessError(ProcessErrno.NOTSUP, "exec cannot stage TTY descriptors")
    if (source.ttyImage === undefined)
      throw new ProcessError(ProcessErrno.SRCH, "exec source image is not registered")
    return this.tty.retainTransfer(source.ttyImage, endpointId)
  }

  async publish(transport: WorkerProcessTransport): Promise<void> {
    const successor = this.successors.get(transport)
    if (!successor) throw new ProcessError(ProcessErrno.SRCH, "exec successor is gone")
    await successor.publish()
  }

  /**
   * The exec did not commit: drop the successor's kernel record and lane. Every caller joins
   * the release, so no exec outcome or retirement is reported while it is still pending.
   */
  async discard(transport: WorkerProcessTransport): Promise<void> {
    const staged = this.successors.get(transport)
    const transfers = this.ttyTransfers.get(transport)
    const failed = this.failedRollbacks.get(transport)
    this.successors.delete(transport)
    this.ttyTransfers.delete(transport)
    this.failedRollbacks.delete(transport)
    if (transfers) {
      for (const id of transfers) this.tty?.releaseTransfer(id)
    }
    if (staged) this.parks?.forgetStagedLane(staged.identity.laneId)
    if (failed !== undefined) throw failed
    await staged?.rollback()
  }

  /** Close the successor references already retained; borrowed tokens discard as no-ops. */
  private release(tokens: readonly unknown[], transfers: Set<number> | undefined): void {
    const codec = this.descriptors.discard()
    for (const token of tokens) {
      if (isWorkerTtyDescriptorToken(token) && token.transferId !== undefined) {
        if (transfers?.delete(token.transferId)) this.tty?.releaseTransfer(token.transferId)
        continue
      }
      try {
        codec.discard(token)
      } catch {
        // A token this page cannot discard holds nothing the successor retained.
      }
    }
  }
}

/**
 * What the kernel checks at admission: the descriptions the successor keeps as kernel slots, and
 * the kernel slot each page stream came from.
 */
function execSelection(
  transport: WorkerProcessTransport,
  described: readonly unknown[],
): { selection: ExecSelection; keptReferences: number[]; bindsBeforeSeal: boolean } {
  const fds: number[] = []
  const expectedIncarnations: number[] = []
  const keptReferences: number[] = []
  for (let reference = 0; reference < described.length; reference++) {
    const token = described[reference]
    if (isKeptKernelSlot(token)) {
      fds.push(token.kernelFd)
      expectedIncarnations.push(token.slotIncarnation ?? 0)
      keptReferences.push(reference)
    } else if (claimsKernelSlot(token)) {
      throw new ProcessError(ProcessErrno.INVAL, "exec kernel descriptor is malformed")
    }
  }
  const targets = slotTargets(transport.bindings, keptReferences)
  const streams = streamSources(transport.bindings, described)
  if (transport.exactDescriptors) {
    const selection = { fds, expectedIncarnations, targets, streams }
    return { selection, keptReferences, bindsBeforeSeal: false }
  }
  const sources = streams.map(({ fd, incarnation }) => ({ fd, incarnation }))
  return {
    selection: {
      fds,
      expectedIncarnations,
      targets,
      ...(sources.length > 0 ? { streamSources: sources } : {}),
    },
    keptReferences,
    // An explicit exec checks its sources once while a refusal can still reach the caller.
    bindsBeforeSeal: fds.length + sources.length > 0,
  }
}

/**
 * The page streams the sender exported from a kernel slot, each with that slot's identity. A
 * stream with no kernel slot names nothing the kernel could check, so it is left out.
 */
function streamSources(
  bindings: readonly WorkerDescriptorBinding[],
  described: readonly unknown[],
): ExecStream[] {
  return bindings.flatMap(({ reference, sourceSlot }) => {
    if (sourceSlot === undefined || isKeptKernelSlot(described[reference])) return []
    const { fd, incarnation } = checkedSourceSlot(sourceSlot)
    return [{ fd, incarnation, reference }]
  })
}

/** The sender wrote it: a page check refuses a malformed one before the kernel sees it. */
function checkedSourceSlot(slot: SourceSlot): SourceSlot {
  if (typeof slot !== "object" || slot === null)
    throw new ProcessError(ProcessErrno.INVAL, "exec stream source is malformed")
  if (!isSlotNumber(slot.fd) || !isSlotNumber(slot.incarnation))
    throw new ProcessError(ProcessErrno.INVAL, "exec stream source is malformed")
  return { fd: slot.fd, incarnation: slot.incarnation }
}

function isSlotNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff
}

/** A described terminal end with no transfer yet: only the page names the one it retains. */
function untransferredTerminal(token: WorkerTtyDescriptorToken): WorkerTtyDescriptorToken {
  return {
    kind: token.kind,
    slot: token.slot,
    generation: token.generation,
    endpointId: token.endpointId,
    role: token.role,
    ...(token.viaCtty ? { viaCtty: true } : {}),
    fdflags: token.fdflags,
  }
}

/** A description the successor keeps as a kernel slot the kernel clones for it. */
function isKeptKernelSlot(
  token: unknown,
): token is { readonly kernelFd: number; readonly slotIncarnation?: number } {
  return (
    isFilesystemKernelFdToken(token) ||
    isSocketKernelFdToken(token) ||
    isEndpointKernelFdToken(token)
  )
}

/**
 * Any description naming the filesystem, a socket or a kernel-backed endpoint must be a
 * well-formed kernel fd description.
 */
function claimsKernelSlot(token: unknown): boolean {
  if (typeof token !== "object" || token === null) return false
  const kind = Reflect.get(token, "kind")
  return kind === "filesystem" || kind === NodeKinds.SOCKET || kind === ResourceKind.ENDPOINT
}

function snapshotToken(
  slot: ExecSlot,
  resource: Exclude<ExecSlot["resource"], number | ExecEndpoint>,
  prior: unknown,
): unknown {
  if (resource === NodeKinds.SOCKET || resource === ResourceKind.ENDPOINT)
    return { kind: resource, kernelFd: slot.fd }
  const metadata = isFilesystemKernelFdToken(prior) ? prior : undefined
  return {
    kind: "filesystem",
    resource,
    kernelFd: slot.fd,
    ...(slot.fdflags === undefined ? {} : { fdflags: slot.fdflags }),
    ...(metadata?.ofd ? { ofd: metadata.ofd } : {}),
  }
}
