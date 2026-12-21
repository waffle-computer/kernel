// The one shared memory of a threaded process's epoch: created with its main image, sealed by exit
// or exec, and retired after the `images` fence once every image's Worker stopped.

import { allocateSharedControl } from "../../../memory/control.js"
import { FIRST_IMAGE_GENERATION } from "../../../proc/types.js"
import { sharedMemoryModuleDeclaration } from "../../../memory/declarations.js"
import { RECHECK_MS } from "../../../core/lifetime.js"
import type { BrokerPumpClock } from "../../process-broker.js"
import type { SharedMemoryModuleDeclaration } from "../../../memory/declarations.js"
import type { RuntimeReservations } from "../../../memory/reservations.js"
import { ChargeState } from "../../../memory/shared-guest.js"
import { MAIN_THREAD_ID } from "../../../proc/directory/arbiter.js"
import { readOutcome } from "../../../proc/outcome.js"
import type { ProcessContext } from "../../../proc/types.js"
import {
  workerProcessDirectoryId,
  type WorkerProcessTransport,
} from "../../../proc/worker-client.js"
import type { WorkerLaunchOptions } from "../contracts.js"
import type { RuntimeChild, SharedGuestImages } from "../image-records.js"
import type { DetachedWorkerExit } from "../worker-image.js"

/** An exited child can leave the live image table before its Worker reports physical exit.
 * Keep only the outstanding retirements, and give them one shared deadline at disposal.
 * Expiry leaves the ordinary ledger rules for unproven exits intact. */
export class SharedMemoryHost {
  readonly #pending = new Set<Promise<void>>()

  constructor(
    readonly reservations: RuntimeReservations,
    readonly report: (error: unknown) => void,
    private readonly clock: BrokerPumpClock,
  ) {}

  async track(pending: Promise<void>): Promise<void> {
    this.#pending.add(pending)
    try {
      await pending
    } catch (error) {
      this.report(error)
    } finally {
      this.#pending.delete(pending)
    }
  }

  async joinRetirements(): Promise<void> {
    if (!this.#pending.size) return
    const deadline = Promise.withResolvers<void>()
    const { set, clear } = this.clock
    const timer = set(deadline.resolve, RECHECK_MS)
    try {
      await Promise.race([Promise.allSettled(this.#pending), deadline.promise])
    } finally {
      clear(timer)
      this.#pending.clear()
    }
  }
}

/**
 * The shared memory of a threaded process's epoch, charged once at its declared maximum, and the
 * main image's alias of it.
 */
export function createSharedGuest(
  host: SharedMemoryHost,
  transport: Pick<WorkerProcessTransport, "pid" | "generation" | "directory">,
  declaration: SharedMemoryModuleDeclaration,
): SharedGuestImages {
  const backing = host.reservations.sharedGuests.create({
    ...declaration,
    owner: {
      directory: workerProcessDirectoryId(transport),
      pid: transport.pid,
      generation: transport.generation,
    },
  })
  try {
    const exitClaimant = declaration.threaded
      ? new Int32Array(allocateSharedControl(Int32Array.BYTES_PER_ELEMENT))
      : undefined
    const alias = backing.alias(MAIN_THREAD_ID)
    return {
      threaded: declaration.threaded,
      exitClaimant,
      backing,
      alias,
      threads: new Map(),
      workers: new Set(),
      nextWorker: MAIN_THREAD_ID + 1,
      largestThread: 0,
      sealed: false,
      ended: false,
    }
  } catch (error) {
    void host.track(retireAbandoned(backing))
    throw error
  }
}

/** Reserve against the parent and any staged successor before the owner permits capture. */
export function reserveSharedFork(host: SharedMemoryHost, parent: RuntimeChild, pid: number) {
  const declaration = sharedMemoryModuleDeclaration(parent.continuation!.request.module)
  const source = parent.sharedGuest
  const guard = declaration?.initializerGuard
  if (!declaration?.threaded || !guard || !source?.memory || source.sealed)
    throw new Error("fork: missing supervised memory")
  const shared = createSharedGuest(
    host,
    {
      directory: parent.transport.directory,
      pid,
      generation: FIRST_IMAGE_GENERATION,
    },
    declaration,
  )
  return {
    shared,
    guard,
    copy() {
      if (!source.memory || source.sealed) throw new Error("fork: source retired")
      shared.backing.copyFrom(source.memory, guard)
    },
    inspectCopied<T>(visitor: (bytes: Uint8Array) => T): T {
      return shared.backing.inspectHidden(visitor)
    },
    async abandon() {
      abandonSharedGuest(host, shared)
      await shared.retiring
    },
  }
}

/** A reserved backing belongs to the successor only when that image starts. */
export function bindSharedGuest(
  context: ProcessContext,
  shared: SharedGuestImages,
  launch: WorkerLaunchOptions,
): void {
  shared.launch = launch
  context.registerRevocation(() => sealSharedGuest(context, shared))
}

/** Both process exit (outcome selected) and exec replacement (outcome unset) seal the backing. */
function sealSharedGuest(context: ProcessContext, shared: SharedGuestImages): void {
  if (shared.sealed) return
  const winner = readOutcome(context.outcome)
  shared.backing.seal(winner ? "exit" : "exec")
  shared.sealed = true
}

/**
 * No Worker ever received the backing: it retires at once. A failure is reported, never thrown,
 * so the launch's own error is the one its caller sees.
 */
export function abandonSharedGuest(host: SharedMemoryHost, shared: SharedGuestImages): void {
  try {
    shared.alias.abortBeforeTransfer()
  } catch (error) {
    host.report(error)
  }
  shared.retiring ??= host.track(retireAbandoned(shared.backing))
}

async function retireAbandoned(backing: SharedGuestImages["backing"]): Promise<void> {
  await backing.fence({ kind: "no-agent" })
  backing.retire()
}

/** The main image's alias, transferred once its ticket launched. */
export function transferSharedGuest(shared: SharedGuestImages): WebAssembly.Memory {
  const { memory } = shared.alias.transfer()
  shared.memory = memory
  return memory
}

/**
 * The main image of a threaded process stopped. Its alias settles once its Worker's exit is
 * proven; an unproven exit keeps the backing charged as debt. The backing retires after the
 * `images` fence, which needs every image's stop started first: the thread Workers' stops
 * started with the main image's, and each starts its alias stop before it settles.
 */
export function retireSharedGuest(
  host: SharedMemoryHost,
  child: Pick<RuntimeChild, "revocation">,
  shared: SharedGuestImages,
  observer: DetachedWorkerExit["observer"],
): void {
  const aliasStop = shared.alias.stop({
    idle: () => {},
    terminate: () =>
      new Promise<void>((resolve, reject) =>
        observer.whenExited((proven) =>
          proven ? resolve() : reject(new Error("the main image's Worker exit is unproven")),
        ),
      ),
    cleanup: () => {},
  })
  aliasStop.catch(() => {})
  if (!shared.retiring) {
    shared.retiring = fenceSharedGuest(child, shared, aliasStop)
    // Exec needs the rejecting proof itself. Disposal tracks the same promise and reports failure.
    void host.track(shared.retiring)
  }
}

async function fenceSharedGuest(
  child: Pick<RuntimeChild, "revocation">,
  shared: SharedGuestImages,
  aliasStop: Promise<unknown>,
): Promise<void> {
  await Promise.allSettled(Array.from(shared.workers, ({ exited }) => exited.promise))
  const workersSettled = Promise.allSettled([child.revocation, aliasStop])
  await workersSettled
  try {
    if (!shared.sealed) throw new Error("a shared-memory process stopped without sealing admission")
    await shared.vfsDetach?.()
    await shared.backing.fence({
      kind: "images",
      revoked: workersSettled,
    })
  } catch (error) {
    shared.backing.fail(error)
    throw error
  } finally {
    const { kind } = shared.backing.retire()
    // The process record outlives the memory. Only the ledger may still find it, weakly.
    if (kind === ChargeState.AwaitingCollection) shared.memory = undefined
  }
}
