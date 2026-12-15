import {
  registerPrimaryGrant,
  registerSession,
  type GraphicsSession,
  type ImageEligibility,
} from "./eligibility.js"
import { allocateSharedControl } from "../../memory/control.js"
import { MessageChannelConstructor } from "../../proc/intrinsics/host.js"
import type { DisplayGpuClient } from "./gpu-bindings.js"
import { validGraphicsOpen, settleGraphicsOpen } from "./open.js"
import { GrantPortHub, registerGrantPortHub } from "./threaded-grant.js"
import {
  GPU_ERRNO,
  GPU_TERMINAL,
  GrantRevocation,
  type GraphicsConnection,
  type GraphicsGrant,
  type GraphicsOpen,
} from "./protocol.js"

export interface PrimaryImage extends ImageEligibility {
  opened(client: DisplayGpuClient): void
}

export interface LaunchPorts {
  readonly port: MessagePort
  readonly connection: GraphicsConnection
}

export function createLaunchPorts(
  commandBytes: number,
  completionBytes: number,
  gpu: boolean,
  surfaces: GraphicsConnection["surfaces"],
  primary?: true,
): LaunchPorts {
  const channel = new MessageChannelConstructor()
  const revocation = allocateSharedControl(64)
  return {
    port: channel.port1,
    connection: {
      port: channel.port2,
      revocation,
      surfaces,
      gpu,
      commandBytes,
      completionBytes,
      primary,
    },
  }
}

type Mint = (
  ports: LaunchPorts,
  image: PrimaryImage,
  launch: GraphicsGrant,
) => { grant: GraphicsGrant; open(data: GraphicsOpen): void }

export function createGraphicsSession(
  display: object,
  lifetime: AbortSignal,
  opened: PrimaryImage["opened"],
  commandBytes: number,
  completionBytes: number,
  mint: Mint,
): GraphicsSession {
  return registerSession(display, lifetime, (image) => {
    if (!image.active()) throw new Error("Stale GPU image")
    const ports = createLaunchPorts(commandBytes, completionBytes, true, [], true)
    return lazyLaunch(ports, { ...image, opened }, mint)
  })
}

/** The endpoint has no grant identity, service, connection slot or surface until OPEN. */
function lazyLaunch(ports: LaunchPorts, image: PrimaryImage, mint: Mint): GraphicsGrant {
  const { port, connection } = ports
  const hub = new GrantPortHub(port, connection.port)
  let primary: GraphicsGrant | undefined
  let revoked = false
  const retirement = Promise.withResolvers<void>()
  // The minted grant shares this revocation word, so it reports revocation before and after OPEN.
  const revocation = new Int32Array(connection.revocation)
  const dispose = () => {
    if (revoked) return
    revoked = true
    image.signal.removeEventListener("abort", dispose)
    if (primary) {
      primary.dispose()
      retirement.resolve(primary.retired())
      return
    }
    Atomics.store(revocation, GrantRevocation.flag, GrantRevocation.revoked)
    Atomics.notify(revocation, GrantRevocation.flag)
    hub.revokeAll(GPU_TERMINAL.revoked)
    retirement.resolve()
  }
  const launch = { connection, dispose, retired: () => retirement.promise }
  registerGrantPortHub(launch, hub)
  registerPrimaryGrant(
    launch,
    () => Atomics.load(revocation, GrantRevocation.flag) !== GrantRevocation.revoked,
  )
  image.signal.addEventListener("abort", dispose, { once: true })
  hub.setHandler((data: unknown) => {
    if (!validGraphicsOpen(data, connection.commandBytes, connection.completionBytes)) return
    const open = hub.resolveSharedOpen(data)
    if (!open) {
      settleGraphicsOpen(data, GPU_ERRNO.invalid, GPU_TERMINAL.protocol)
      return
    }
    if (revoked || !image.active()) {
      settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.revoked)
      dispose()
      return
    }
    try {
      const minted = mint(ports, image, launch)
      primary = minted.grant
      minted.open(open)
    } catch {
      settleGraphicsOpen(open, GPU_ERRNO.terminal, GPU_TERMINAL.service)
      dispose()
    }
  })
  return launch
}
