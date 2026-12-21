import type { ContextKey } from "../../vfs/types.js"
import { KERNEL_FIFO_HOLDER_PID } from "../../proc/identity.ts"
import type { PipePublicationRegistry, PipeSharedHandle } from "../../proc/pipes.js"
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js"
import type { KernelEndpointServer } from "../../vfs/worker/host-client.js"
import type { ServedAttachments } from "./served-attachments.js"

/**
 * The launched images that may still map each process directory. An image leaves once its
 * physical stop is proven. A stop that proves nothing, such as a memory group member's, leaves
 * the directory possibly mapped for good.
 */
export class MappedDirectories {
  private readonly images = new Map<string, Set<object>>()
  private readonly unproven = new Set<string>()
  private readonly waiters = new Map<string, (() => void)[]>()

  mapped(directory: string, image: object): void {
    const images = this.images.get(directory) ?? new Set<object>()
    this.images.set(directory, images)
    images.add(image)
  }

  stopped(directory: string, image: object, proven: boolean): void {
    const images = this.images.get(directory)
    if (!images?.delete(image)) return
    if (!proven) this.unproven.add(directory)
    if (images.size) return
    this.images.delete(directory)
    for (const wake of this.waiters.get(directory) ?? []) wake()
    this.waiters.delete(directory)
  }

  /** A retired root nobody asks about: drop what is left of its record. */
  forget(directory: string): void {
    this.unproven.delete(directory)
  }

  /**
   * Resolves `true` once no image of `directory` may still map it, or `false` when a stop proved
   * nothing. Never settles while a stop is outstanding, such as one that failed.
   */
  async unmapped(directory: string): Promise<boolean> {
    if (this.images.has(directory)) {
      const stopped = Promise.withResolvers<void>()
      const waiters = this.waiters.get(directory) ?? []
      this.waiters.set(directory, waiters)
      waiters.push(stopped.resolve)
      await stopped.promise
    }
    return !this.unproven.delete(directory)
  }
}

/** The fs kernel maps a pipe no adopted root's directory can be charged for. */
class UnchargedPipeMap extends Error {
  constructor(pipeId: string, rootPid: number | undefined) {
    const root = rootPid === undefined ? "no root" : `root ${rootPid}, which is no longer adopted`
    super(`The fs kernel mapped pipe ${pipeId} of ${root}, so no process directory counts it`)
    this.name = "UnchargedPipeMap"
  }
}

/**
 * One root's kernel pipe holder row: the registry it was enrolled in, captured when the root's
 * first pipe was mapped, since the root's registry lookup ends when the root retires.
 */
interface KernelPipeHolder {
  readonly registry: PipePublicationRegistry
  /** The root's pipes the kernel still maps. */
  readonly mappedPipes: Set<string>
  retired: boolean
  collected: boolean
}

/**
 * The pipes the fs kernel maps, as mappers of their roots' directories. A mapped pipe's shared
 * state includes its root directory's wake word and the root's growable pipe registry, so a
 * command root's refund, which waits for `MappedDirectories.unmapped`, waits for the kernel too.
 * A root's kernel pipe holder row covers FIFO pipes and queued or received pipe ends. It stays
 * enrolled until the root retired and the kernel let go of its last mapped pipe.
 */
export class KernelMappedPipes {
  private readonly pipes = new Map<string, { readonly directory: string; readonly token: object }>()
  /** Each adopted root's holder row, from its first mapped pipe until the root retires. */
  private readonly holders = new Map<number, KernelPipeHolder>()
  /** The holder row each mapped pipe belongs to. */
  private readonly pipeHolders = new Map<string, KernelPipeHolder>()

  /**
   * `directoryOf`: an adopted root's process directory id. `registryFor`: an adopted root's pipe
   * registry.
   */
  constructor(
    private readonly directories: MappedDirectories,
    private readonly directoryOf: (rootPid: number) => string | undefined,
    private readonly registryFor: (rootPid: number) => PipePublicationRegistry | undefined,
  ) {}

  /**
   * A new FIFO pipe of adopted root `rootPid`, made by `make` in the root's registry and charged
   * to its directory from now until `unmapped`; `undefined` for a root that is not adopted. The
   * root's holder row is enrolled once, with its first FIFO pipe.
   */
  createFifo(
    rootPid: number,
    make: (registry: PipePublicationRegistry) => PipeSharedHandle,
  ): PipeSharedHandle | undefined {
    if (this.directoryOf(rootPid) === undefined) return undefined
    const holder = this.holders.get(rootPid) ?? this.enrol(rootPid)
    if (!holder) return undefined
    const handle = make(holder.registry)
    this.mapped(handle.id, rootPid)
    return handle
  }

  private enrol(rootPid: number): KernelPipeHolder | undefined {
    const registry = this.registryFor(rootPid)
    if (!registry) return undefined
    registry.registerProcess(KERNEL_FIFO_HOLDER_PID)
    const holder = { registry, mappedPipes: new Set<string>(), retired: false, collected: false }
    this.holders.set(rootPid, holder)
    return holder
  }

  /**
   * Root `rootPid` retired. Its holder row is collected now if the kernel maps none of its
   * pipes, and otherwise once it lets go of the last, so foreign openers keep the pipes.
   */
  rootRetired(rootPid: number): void {
    const holder = this.holders.get(rootPid)
    if (!holder) return
    this.holders.delete(rootPid)
    holder.retired = true
    if (holder.mappedPipes.size === 0) this.collectHolder(holder)
  }

  /** The only place a kernel pipe holder row leaves its registry, at most once. */
  private collectHolder(holder: KernelPipeHolder): void {
    if (holder.collected) return
    holder.collected = true
    holder.registry.collectProcess(KERNEL_FIFO_HOLDER_PID)
  }

  /**
   * The kernel maps pipe `pipeId`, attached for root `rootPid`. Every pipe a process can install
   * was attached for that process's root while the root was adopted, and a mapping needs a live
   * process of it, so a pipe with no adopted root throws: its directory would be refunded while
   * the kernel still maps it.
   */
  mapped(pipeId: string, rootPid: number | undefined): void {
    if (this.pipes.has(pipeId)) return
    const directory = rootPid === undefined ? undefined : this.directoryOf(rootPid)
    if (directory === undefined) throw new UnchargedPipeMap(pipeId, rootPid)
    // An anonymous pipe may acquire a kernel-held reference via SCM_RIGHTS.
    // Keep the registry row live until the last mapping, even across root exit.
    const holder =
      rootPid === undefined ? undefined : (this.holders.get(rootPid) ?? this.enrol(rootPid))
    if (holder) {
      holder.mappedPipes.add(pipeId)
      this.pipeHolders.set(pipeId, holder)
    }
    const token = {}
    this.pipes.set(pipeId, { directory, token })
    this.directories.mapped(directory, token)
  }

  /**
   * The kernel let go of the pipe, or its stop was proven. A retired root's last mapped pipe
   * collects the holder row first, so the registry is quiet before the directory's refund.
   */
  unmapped(pipeId: string): void {
    const holder = this.pipeHolders.get(pipeId)
    if (holder) {
      this.pipeHolders.delete(pipeId)
      holder.mappedPipes.delete(pipeId)
      if (holder.retired && holder.mappedPipes.size === 0) this.collectHolder(holder)
    }
    const pipe = this.pipes.get(pipeId)
    if (!pipe) return
    this.pipes.delete(pipeId)
    this.directories.stopped(pipe.directory, pipe.token, true)
  }
}

/** The page's broker, as the pipes the kernel maps reach it. */
type KernelPipes = Pick<WorkerPipeBroker, "createKernelPipe" | "mapForKernel" | "releaseKernelPipe">

/**
 * Serve the page's pipes to the fs kernel, which counts as a mapper of each pipe's root
 * directory in `ledger` until it lets the pipe go, and the description cells guests posted.
 * `rootOf` names the root of the live process with an fs context, for the kernel's FIFO pipes.
 * A terminal hold the kernel retires goes to `releaseTerminal`, which hands it to the process owner.
 */
export function kernelEndpointServer(
  { pipes, cells }: Pick<ServedAttachments, "pipes" | "cells">,
  ledger: KernelMappedPipes,
  kernelPipes: KernelPipes,
  rootOf: (contextKey: ContextKey) => number | undefined,
  releaseTerminal: (endpointId: number, installer: number) => void,
  report: (error: unknown, pid?: number) => void,
): KernelEndpointServer {
  return {
    rootOf,
    create(opener) {
      const rootPid = rootOf(opener)
      if (rootPid === undefined) return undefined
      return ledger.createFifo(rootPid, (registry) =>
        kernelPipes.createKernelPipe(rootPid, registry),
      )
    },
    async map(pipeId, installer) {
      const handle = await pipes.sharedHandle(pipeId, installer)
      if (!handle || !kernelPipes.mapForKernel(pipeId)) return undefined
      const rootPid = pipes.rootOf(pipeId)
      // A map that cannot be charged is still served: refusing it would leak the ring reference
      // the kernel maps the pipe to release.
      try {
        ledger.mapped(pipeId, rootPid)
      } catch (error) {
        report(error)
      }
      return { ...handle, rootPid }
    },
    release: (reservation, installer) => pipes.release(reservation, installer),
    unmap(pipeId, recipients) {
      kernelPipes.releaseKernelPipe(pipeId, recipients)
      ledger.unmapped(pipeId)
    },
    fault: report,
    cell: (cellId, installer) => cells.cell(cellId, installer),
    cellAllocationId: (cellId) => cells.allocationIdOf(cellId),
    cellReleased: (cellId) => cells.released(cellId),
    terminalReleased: releaseTerminal,
  }
}
