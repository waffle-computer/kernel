import {
  graphicsSessionOwner,
  primaryGrantLive,
  sessionEnded,
  type GraphicsSession,
} from "../display/eligibility.js"
import type { RuntimeDisplay } from "../display/owner.js"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"
import type { CommandScopes } from "./command-scopes.js"
import type { ProcessContext } from "../../proc/types.js"
import { ImagePhase, type ProcessTable } from "../../proc/table.js"
import { readOutcome } from "../../proc/outcome.js"
import { importsGpu } from "../display/gpu-imports.js"
import { bindGraphicsLaunch } from "../display/launch-retention.js"
import {
  attachGrantThreadPort,
  bindGrantSharedOpen,
  type GrantThreadPort,
} from "../display/threaded-grant.js"
import type { GraphicsGrant, GraphicsOpen } from "../display/protocol.js"
import type { Ticket } from "../../memory/reservations.js"
import type { LaneImage } from "../net/socket-router-helpers.js"

const originalGraphicsGrants = new WeakMap<GraphicsGrant, GraphicsGrant>()

/** Remember the grant a launch's graphics grant was derived from, so both bind to one retention. */
export function rememberOriginalGraphicsGrant(
  graphics: GraphicsGrant,
  original: GraphicsGrant,
): void {
  originalGraphicsGrants.set(graphics, original)
}

/** Resolve the unwrapped display grant behind a launch wrapper. */
function canonicalGraphicsGrant(graphics: GraphicsGrant): GraphicsGrant {
  return originalGraphicsGrants.get(graphics) ?? graphics
}

/** Issue a distinct per-Worker MessagePort on the single underlying display grant. */
export function attachGraphicsThreadPort(graphics: GraphicsGrant): GrantThreadPort {
  return attachGrantThreadPort(canonicalGraphicsGrant(graphics))
}

/** Bind a threaded process's pre-shared open envelope to its single display grant. */
export function bindSharedGraphicsOpen(graphics: GraphicsGrant, open: GraphicsOpen): void {
  bindGrantSharedOpen(canonicalGraphicsGrant(graphics), open)
}

/**
 * Image `generation` as its socket lanes see it. It is graphics eligible while `graphics` is the
 * unrevoked primary grant a graphics session issued for this image: closing a connection keeps
 * it, while grant or session revocation, exit and exec end it. A direct grant never counts.
 */
export function laneImage(generation: number, graphics: GraphicsGrant | undefined): LaneImage {
  const grant = graphics && canonicalGraphicsGrant(graphics)
  return { generation, graphicsEligible: () => primaryGrantLive(grant) }
}

/** Bind the graphics launch to the ticket's retained controls; a failure aborts the ticket. */
export function retainGraphicsControls(ticket: Ticket, graphics: GraphicsGrant): void {
  try {
    const retention = ticket.retainControlsForGraphics()
    bindGraphicsLaunch(graphics, retention)
    const original = originalGraphicsGrants.get(graphics)
    if (original) bindGraphicsLaunch(original, retention)
  } catch (error) {
    ticket.abort()
    throw error
  }
}

interface CommandGraphics {
  readonly id: number
  readonly session: ReturnType<typeof graphicsSessionOwner>
  readonly signal: AbortSignal
  revoke(): void
}

const roots = new WeakMap<WorkerProcessTransport, Map<number, CommandGraphics>>()
let nextCommand = 1

/** A PTY may outlive a command. Its next leader must opt in independently. */
export function installCommandGraphics(
  root: WorkerProcessTransport,
  session: GraphicsSession,
  display: RuntimeDisplay,
): CommandGraphics {
  const owner = graphicsSessionOwner(session, display)
  if (nextCommand > 0xffffffff) throw new RangeError("Graphics command identities exhausted")
  const id = nextCommand++
  const commands = roots.get(root) ?? new Map<number, CommandGraphics>()
  roots.set(root, commands)
  const controller = new AbortController()
  const revoke = () => {
    for (const end of owner.ends) end.removeEventListener("abort", revoke)
    commands.delete(id)
    controller.abort()
  }
  const command = { id, session: owner, signal: controller.signal, revoke }
  for (const end of owner.ends) end.addEventListener("abort", revoke, { once: true })
  commands.set(id, command)
  return command
}

export function revokeRootGraphics(root: WorkerProcessTransport): void {
  const commands = roots.get(root)
  if (!commands) return
  roots.delete(root)
  for (const command of commands.values()) command.revoke()
}

export function graphicsPolicy(commands: Pick<CommandScopes, "rootFor">, pid: number, id: number) {
  const root = commands.rootFor(pid)
  const command = root && roots.get(root)?.get(id)
  if (!command || !root) return
  const active = () =>
    !command.signal.aborted && !sessionEnded(command.session) && commands.rootFor(pid) === root
  if (active()) return { id, active }
}

export function hasCommandImageGraphics(
  context: ProcessContext,
  table: ProcessTable,
  commands: Pick<CommandScopes, "rootFor">,
): boolean {
  const { pid, generation, module } = context
  const record = table.get(pid)
  if (!record?.commandGraphics || record.rootPid === undefined) return false
  const root = commands.rootFor(record.rootPid)
  const command = root && roots.get(root)?.get(record.commandGraphics.id)
  if (!command || !root || !importsGpu(module)) return false
  return (
    record.commandGraphics.active() &&
    !record.revoked &&
    !readOutcome(record.outcome) &&
    record.image.generation === generation &&
    record.image.phase === ImagePhase.CURRENT
  )
}

export function commandImageGraphics(
  context: ProcessContext,
  table: ProcessTable,
  commands: Pick<CommandScopes, "rootFor">,
): GraphicsGrant | undefined {
  const { pid, generation, module } = context
  const record = table.get(pid)
  if (!record?.commandGraphics || record.rootPid === undefined) return
  const root = commands.rootFor(record.rootPid)
  const command = root && roots.get(root)?.get(record.commandGraphics.id)
  if (!command || !root || !importsGpu(module)) return
  const image = record.image
  const active = () =>
    record.commandGraphics?.active() === true &&
    commands.rootFor(root.pid) === root &&
    table.get(pid) === record &&
    record.rootPid === root.pid &&
    !record.revoked &&
    !readOutcome(record.outcome) &&
    record.image === image &&
    image.generation === generation &&
    image.phase === ImagePhase.CURRENT
  if (!active()) return
  const launch = command.session.launch({ pid, generation, active, signal: command.signal })
  context.registerRevocation(launch.dispose)
  return launch
}
