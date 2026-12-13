import { allocateSharedControl } from "../../memory/control.js"
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"
import type { DisplayGpuClient } from "./gpu-bindings.js"
import { validGraphicsOpen, settleGraphicsOpen } from "./open.js"
import {
  GPU_ERRNO,
  GPU_TERMINAL,
  GrantRevocation,
  type GraphicsConnection,
  type GraphicsGrant,
  type GraphicsOpen,
} from "./protocol.js"

export interface GraphicsSession {
  revoke(): void
}

interface ImageEligibility {
  readonly pid: number
  readonly generation: number
  readonly signal: AbortSignal
  active(): boolean
}

export interface PrimaryImage extends ImageEligibility {
  opened(client: DisplayGpuClient): void
}

export interface LaunchPorts {
  readonly port: MessagePort
  readonly connection: GraphicsConnection
}

interface SessionOwner {
  readonly display: object
  readonly signal: AbortSignal
  launch(image: ImageEligibility): GraphicsGrant
}

const sessions = new WeakMap<GraphicsSession, SessionOwner>()

export function graphicsSessionOwner(session: GraphicsSession, display: object): SessionOwner {
  const owner = sessions.get(session)
  if (owner?.display !== display) throw new Error("Foreign graphics session")
  if (owner.signal.aborted) throw new Error("Revoked graphics session")
  return owner
}

export function createLaunchPorts(
  commandBytes: number,
  completionBytes: number,
  gpu: boolean,
  surfaces: GraphicsConnection["surfaces"],
): LaunchPorts {
  const channel = new MessageChannelConstructor()
  const revocation = allocateSharedControl(64)
  return {
    port: channel.port1,
    connection: { port: channel.port2, revocation, surfaces, gpu, commandBytes, completionBytes },
  }
}

type Mint = (
  ports: LaunchPorts,
  image: PrimaryImage,
  launch: GraphicsGrant,
) => { grant: GraphicsGrant; open(data: GraphicsOpen): void }

export function createGraphicsSession(
  display: object,
  opened: PrimaryImage["opened"],
  commandBytes: number,
  completionBytes: number,
  mint: Mint,
): GraphicsSession {
  const controller = new AbortController()
  const session = Object.freeze({ revoke: () => controller.abort() })
  sessions.set(session, {
    display,
    signal: controller.signal,
    launch(image) {
      if (controller.signal.aborted || !image.active()) throw new Error("Stale GPU image")
      const ports = createLaunchPorts(commandBytes, completionBytes, true, [])
      return lazyLaunch(ports, { ...image, opened }, mint)
    },
  })
  return session
}

/** The endpoint has no grant identity, service, connection slot or surface until OPEN. */
function lazyLaunch(ports: LaunchPorts, image: PrimaryImage, mint: Mint): GraphicsGrant {
  const { port, connection } = ports
  let primary: GraphicsGrant | undefined
  let revoked = false
  const retirement = Promise.withResolvers<void>()
  const dispose = () => {
    if (revoked) return
    revoked = true
    image.signal.removeEventListener("abort", dispose)
    if (primary) {
      primary.dispose()
      retirement.resolve(primary.retired())
      return
    }
    const view = new Int32Array(connection.revocation)
    Atomics.store(view, GrantRevocation.flag, GrantRevocation.revoked)
    Atomics.notify(view, GrantRevocation.flag)
    port.close()
    retirement.resolve()
  }
  const launch = { connection, dispose, retired: () => retirement.promise }
  image.signal.addEventListener("abort", dispose, { once: true })
  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!validGraphicsOpen(data, connection.commandBytes, connection.completionBytes)) return
    if (revoked || !image.active()) {
      settleGraphicsOpen(data, GPU_ERRNO.terminal, GPU_TERMINAL.revoked)
      dispose()
      return
    }
    try {
      const minted = mint(ports, image, launch)
      primary = minted.grant
      minted.open(data)
    } catch {
      settleGraphicsOpen(data, GPU_ERRNO.terminal, GPU_TERMINAL.service)
      dispose()
    }
  }
  return launch
}
