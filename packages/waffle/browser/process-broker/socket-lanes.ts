import { WasmImportModule } from "../../memory/wasm-format.js"
import { bytes, type BufferCharge, type RuntimeReservations } from "../../memory/reservations.js"
import { isSocketKernelFdToken } from "../../proc/filesystem-codec.js"
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js"
import {
  closeSocketLane,
  NET_LANE_BYTES,
  type SocketLaneCloseReason,
  type SocketLaneConnection,
} from "../net/socket-lane-layout.js"
import type {
  AttachedSocketLaneHandle,
  AttachSocketLaneOptions,
  KernelSocketRouter,
  SocketForkResumeTarget,
} from "../net/socket-router.js"
import type { WorkerLaunchOptions } from "./contracts.js"
import { ThreadParkRecipient, type ThreadParkHold } from "./threads/park.js"

/** What a lane's process brings to the router: outbound authority and image identity. */
export type LaneProcess = Pick<AttachSocketLaneOptions, "egress" | "image">

/** Tracks a 68 KiB socket lane SAB and its guest + router I13 release witnesses. */
export interface SocketLaneHold {
  readonly lane: SharedArrayBuffer
  readonly charge?: BufferCharge
  exposed: boolean
  routerFailed?: boolean
  readonly pagePort: MessagePort
  readonly guestPort: MessagePort
  readonly connection: SocketLaneConnection
  threadPark?: ThreadParkHold
  postedToGuest: boolean
  guestSettled: boolean
  guestProven: boolean
  routerSettled: boolean
  detached: boolean
  released: boolean
  imageKey?: number
  router?: KernelSocketRouter
  attached?: Promise<AttachedSocketLaneHandle | undefined>
  detachPromise?: Promise<void>
}

export interface SocketLaneBrokerHost {
  readonly reservations: RuntimeReservations
  readonly activateSocketRouter?: () => Promise<KernelSocketRouter | undefined>
  readonly currentSocketRouter?: () => KernelSocketRouter | undefined
  suspended(): boolean
  report(error: unknown): void
}

function attachFailureReason(error: unknown): SocketLaneCloseReason {
  if (error instanceof Error && /pin table|reservation|budget|memory/i.test(error.message)) {
    return "nobufs"
  }
  return "io"
}

function moduleImportsRuntimeNet(module: WebAssembly.Module): boolean {
  try {
    const imports = WebAssembly.Module.imports(module)
    for (let i = 0; i < imports.length; i++) {
      if (imports[i]!.module === WasmImportModule.RuntimeNet) return true
    }
    return false
  } catch {
    return false
  }
}

function needsSocketLaneFor(
  module: WebAssembly.Module,
  transport: WorkerProcessTransport,
): boolean {
  if (moduleImportsRuntimeNet(module)) return true
  for (let i = 0; i < transport.resources.length; i++) {
    if (isSocketKernelFdToken(transport.resources[i])) return true
  }
  return false
}

function needsSocketLane(options: WorkerLaunchOptions, transport: WorkerProcessTransport): boolean {
  return needsSocketLaneFor(options.request.module, transport)
}

function prepareSocketLane(
  host: SocketLaneBrokerHost,
  options: WorkerLaunchOptions,
  transport: WorkerProcessTransport,
  filesystem: FilesystemIdentity,
): SocketLaneHold | undefined {
  if (!host.activateSocketRouter || !filesystem.slotTable) return undefined
  if (!needsSocketLane(options, transport)) return undefined
  const lane = host.reservations.buffer("control", {
    kind: "fixed-buffer",
    length: bytes(NET_LANE_BYTES),
  })
  let channel: MessageChannel
  try {
    channel = new MessageChannelConstructor()
  } catch (error) {
    host.reservations.release("control", lane)
    throw error
  }
  const charge = host.reservations.charge("control", lane)
  charge?.defer()
  return {
    lane,
    charge,
    exposed: false,
    pagePort: channel.port1,
    guestPort: channel.port2,
    connection: { lane, port: channel.port2 },
    postedToGuest: false,
    guestSettled: false,
    guestProven: false,
    routerSettled: false,
    detached: false,
    released: false,
  }
}

function attachSocketLane(
  host: SocketLaneBrokerHost,
  hold: SocketLaneHold,
  filesystem: FilesystemIdentity,
  imageKey: number | undefined,
  process: LaneProcess,
): void {
  const activate = host.activateSocketRouter
  if (!activate || !filesystem.slotTable || hold.detached) {
    closeSocketLane(hold.lane, "canceled")
    hold.threadPark?.wake()
    hold.pagePort.close()
    hold.routerSettled = true
    hold.threadPark?.settle(ThreadParkRecipient.SOCKET)
    tryReleaseSocketLane(host, hold)
    return
  }
  hold.attached = activate()
    .then(async (router) => {
      if (!router || hold.detached) {
        closeSocketLane(hold.lane, "canceled")
        hold.threadPark?.wake()
        hold.pagePort.close()
        return undefined
      }
      hold.router = router
      const attached = await router.attachWorker({
        contextKey: filesystem.contextKey,
        slotTable: filesystem.slotTable!,
        lane: hold.lane,
        port: hold.pagePort,
        ...(hold.threadPark ? { park: hold.threadPark.sab } : {}),
        ...(imageKey !== undefined ? { imageKey } : {}),
        ...(process.egress ? { egress: process.egress } : {}),
        ...(process.image ? { image: process.image } : {}),
      })
      if (hold.detached) {
        closeSocketLane(hold.lane, "canceled")
        hold.threadPark?.wake()
        await releaseRouterLane(host, hold, attached)
        return undefined
      }
      return attached
    })
    .catch((error) => {
      closeSocketLane(hold.lane, hold.detached ? "canceled" : attachFailureReason(error))
      hold.threadPark?.wake()
      hold.pagePort.close()
      if (!hold.detached && !host.suspended()) host.report(error)
      return undefined
    })
}

async function releaseRouterLane(
  host: SocketLaneBrokerHost,
  hold: SocketLaneHold,
  lane: AttachedSocketLaneHandle,
) {
  try {
    await lane.detach()
  } catch (error) {
    hold.routerFailed = true
    host.report(error)
  }
}

function detachSocketLane(
  host: SocketLaneBrokerHost,
  hold: SocketLaneHold | undefined,
  onSettled?: (hold: SocketLaneHold) => void,
): Promise<void> {
  if (!hold) return Promise.resolve()
  if (hold.detachPromise) return hold.detachPromise
  hold.detached = true
  closeSocketLane(hold.lane, "canceled")
  hold.threadPark?.wake()
  if (!hold.postedToGuest) hold.guestPort.close()
  const pending = hold.attached
  if (!pending) {
    hold.pagePort.close()
    hold.routerSettled = true
    hold.threadPark?.settle(ThreadParkRecipient.SOCKET)
    tryReleaseSocketLane(host, hold)
    onSettled?.(hold)
    hold.detachPromise = Promise.resolve()
    return hold.detachPromise
  }
  hold.detachPromise = pending
    .then((attached) => attached && releaseRouterLane(host, hold, attached))
    .finally(() => {
      hold.pagePort.close()
      hold.routerSettled = true
      hold.threadPark?.settle(ThreadParkRecipient.SOCKET, !hold.routerFailed)
      tryReleaseSocketLane(host, hold)
      onSettled?.(hold)
    })
  return hold.detachPromise
}

/** Broker-side coordinator for per-worker 68 KiB socket lanes and their I13 witnesses. */
export class SocketLaneManager {
  private readonly holdsByImageKey = new Map<number, Set<SocketLaneHold>>()

  private readonly live = new Set<SocketLaneHold>()
  private exposed = false

  constructor(private readonly host: SocketLaneBrokerHost) {}

  exposeAll(): void {
    this.exposed = true
    for (const hold of this.live) {
      hold.exposed = true
      hold.charge?.expose()
    }
  }

  async canSleep(hold: SocketLaneHold | undefined, key: number): Promise<boolean> {
    if (!hold) return true
    const attached = await hold.attached
    return (
      Boolean(attached) &&
      !hold.detached &&
      hold.imageKey === key &&
      hold.router?.canSleep(key) === true
    )
  }

  needsLane(module: WebAssembly.Module, transport: WorkerProcessTransport): boolean {
    return Boolean(this.host.activateSocketRouter) && needsSocketLaneFor(module, transport)
  }

  /** Whether launching `module` on `transport` and `filesystem` will allocate a socket lane. */
  willNeedLane(
    module: WebAssembly.Module,
    transport: WorkerProcessTransport,
    filesystem: FilesystemIdentity,
  ): boolean {
    return Boolean(filesystem.slotTable) && this.needsLane(module, transport)
  }

  prepare(
    options: WorkerLaunchOptions,
    transport: WorkerProcessTransport,
    filesystem: FilesystemIdentity,
  ): SocketLaneHold | undefined {
    const hold = prepareSocketLane(this.host, options, transport, filesystem)
    if (!hold) return
    this.live.add(hold)
    if (this.exposed) {
      hold.exposed = true
      hold.charge?.expose()
    }
    return hold
  }

  connectionOf(hold: SocketLaneHold | undefined): SocketLaneConnection | undefined {
    return hold?.connection
  }

  closeGuestPort(hold: SocketLaneHold | undefined): void {
    hold?.guestPort.close()
  }

  publish(
    hold: SocketLaneHold | undefined,
    failed: boolean,
    filesystem: FilesystemIdentity,
    imageKey: number | undefined,
    process: LaneProcess,
    threadPark?: ThreadParkHold,
  ): void {
    if (hold && !failed && imageKey !== undefined) {
      hold.imageKey = imageKey
      let set = this.holdsByImageKey.get(imageKey)
      if (!set) {
        set = new Set()
        this.holdsByImageKey.set(imageKey, set)
      }
      set.add(hold)
    }
    publishSocketLane(this.host, hold, failed, filesystem, imageKey, process, threadPark)
  }

  detach(hold: SocketLaneHold | undefined): Promise<void> {
    return detachSocketLane(this.host, hold, (settled) => this.untrackHold(settled))
  }

  settleGuest(hold: SocketLaneHold | undefined, proven: boolean): void {
    settleSocketLaneGuest(this.host, hold, proven)
    if (hold?.released) this.live.delete(hold)
  }

  /**
   * Wait for any in-flight asynchronous socket-lane attachment for `imageKey` before fencing so a
   * Phase 1 fork transition can never overtake `router.attachWorker(...)` (I7).
   */
  async fenceForkContext(imageKey: number): Promise<void> {
    const router = await this.awaitAttachedRouter(imageKey)
    await router?.fenceForkContext(imageKey)
  }

  /** Wait for any in-flight socket-lane attachment for `imageKey`, then resume in `target` context. */
  async resumeForkContext(imageKey: number, target: SocketForkResumeTarget): Promise<void> {
    const router = await this.awaitAttachedRouter(imageKey)
    await router?.resumeForkContext(imageKey, target)
  }

  private async awaitAttachedRouter(imageKey: number): Promise<KernelSocketRouter | undefined> {
    const holds = this.holdsByImageKey.get(imageKey)
    let resolvedRouter = this.host.currentSocketRouter?.()
    if (!holds || holds.size === 0) return resolvedRouter
    const pending: Promise<unknown>[] = []
    for (const hold of Array.from(holds)) {
      if (hold.attached) pending.push(hold.attached)
    }
    if (pending.length > 0) await Promise.allSettled(pending)
    resolvedRouter ??= this.host.currentSocketRouter?.()
    if (resolvedRouter) return resolvedRouter
    for (const hold of Array.from(holds)) {
      if (hold.router) return hold.router
    }
    return undefined
  }

  private untrackHold(hold: SocketLaneHold): void {
    if (hold.released) this.live.delete(hold)
    if (hold.imageKey === undefined) return
    const set = this.holdsByImageKey.get(hold.imageKey)
    if (!set) return
    set.delete(hold)
    if (set.size === 0) this.holdsByImageKey.delete(hold.imageKey)
  }
}

function publishSocketLane(
  host: SocketLaneBrokerHost,
  hold: SocketLaneHold | undefined,
  failed: boolean,
  filesystem: FilesystemIdentity,
  imageKey: number | undefined,
  process: LaneProcess,
  threadPark?: ThreadParkHold,
): void {
  if (!hold || failed) return
  hold.postedToGuest = true
  if (threadPark) {
    hold.threadPark = threadPark
    threadPark.retain(ThreadParkRecipient.SOCKET)
  }
  attachSocketLane(host, hold, filesystem, imageKey, process)
}

function settleSocketLaneGuest(
  host: SocketLaneBrokerHost,
  hold: SocketLaneHold | undefined,
  proven: boolean,
): void {
  if (!hold) return
  hold.guestSettled = true
  hold.guestProven = proven
  tryReleaseSocketLane(host, hold)
}

function tryReleaseSocketLane(host: SocketLaneBrokerHost, hold: SocketLaneHold): void {
  if (hold.released) return
  if (hold.postedToGuest && !hold.guestSettled) return
  if (!hold.routerSettled) return
  hold.released = true
  if (hold.routerFailed || (hold.postedToGuest && !hold.guestProven)) {
    hold.charge?.unproven()
    return
  }
  hold.charge?.undefer()
  if (!hold.exposed) host.reservations.release("control", hold.lane)
}
