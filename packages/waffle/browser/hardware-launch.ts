import { WasmImportModule } from "../memory/wasm-format.js"
import { readOutcome } from "../proc/outcome.js"
import type { CommandOptions } from "../proc/start-command.js"
import { ImagePhase, type ProcessTable } from "../proc/table.js"
import type { ProcessContext } from "../proc/types.js"
import type { WorkerProcessTransport } from "../proc/worker-client.js"
import type { Runtime } from "../runtime.js"
import type { OwnedAudioGrant } from "./audio/protocol.js"
import { audioSessions, mediaSessions } from "./grant-handoff.js"
import type { OwnedMediaGrant } from "./media/owner.js"
import type { CommandScopes } from "./process-broker/command-scopes.js"

type Roots = Pick<CommandScopes, "rootFor">
interface HardwareGrants {
  audio?: OwnedAudioGrant
  media?: OwnedMediaGrant
}

interface CommandHardware {
  readonly hostAudio?: number
  readonly hostMedia?: number
  readonly audio?: () => OwnedAudioGrant | undefined
  readonly media?: () => OwnedMediaGrant | undefined
  readonly live: Set<OwnedAudioGrant | OwnedMediaGrant>
  revoke(): void
}

// A terminal root can host overlapping commands with independent session choices.
const roots = new WeakMap<WorkerProcessTransport, Map<number, CommandHardware>>()
let nextCommand = 1

export async function installCommandHardware(
  root: WorkerProcessTransport,
  runtime: Runtime,
  options: CommandOptions,
  stopped: AbortSignal,
): Promise<CommandHardware | undefined> {
  const audio = options.audio && audioSessions.resolve(options.audio, await runtime.audio())
  const media = options.media && mediaSessions.resolve(options.media, await runtime.media())
  if (stopped.aborted || runtime.disposed) return
  if (nextCommand > 0xffffffff) throw new RangeError("Hardware command identities exhausted")
  const id = nextCommand++
  const commands = roots.get(root) ?? new Map<number, CommandHardware>()
  const command: CommandHardware = {
    ...(audio ? { hostAudio: id, audio } : {}),
    ...(media ? { hostMedia: id, media } : {}),
    live: new Set(),
    revoke() {
      if (!commands.delete(id)) return
      for (const grant of command.live) grant.dispose()
      command.live.clear()
    },
  }
  commands.set(id, command)
  roots.set(root, commands)
  return command
}

export function revokeRootHardware(root: WorkerProcessTransport): void {
  const commands = roots.get(root)
  if (!commands) return
  roots.delete(root)
  for (const command of commands.values()) command.revoke()
}

function eligibleImage(context: ProcessContext, table: ProcessTable, commands: Roots) {
  const record = table.get(context.pid)
  if (!record || record.rootPid === undefined) return
  const id = record.commandAudio ?? record.commandMedia
  if (id === undefined) return
  const root = commands.rootFor(record.rootPid)
  const command = root && roots.get(root)?.get(id)
  if (!command || !root) return
  const image = record.image
  const active = () =>
    commands.rootFor(root.pid) === root &&
    roots.get(root)?.get(id) === command &&
    table.get(context.pid) === record &&
    !record.revoked &&
    !readOutcome(record.outcome) &&
    record.image === image &&
    image.generation === context.generation &&
    image.phase === ImagePhase.CURRENT
  if (!active()) return
  const imports = WebAssembly.Module.imports(context.module)
  const audio =
    record.commandAudio === id && imports.some((i) => i.module === WasmImportModule.RuntimeAudio)
  const media =
    record.commandMedia === id && imports.some((i) => i.module === WasmImportModule.RuntimeMedia)
  if (!audio && !media) return
  return { command, audio, media, active }
}

export function hasCommandImageHardware(
  context: ProcessContext,
  table: ProcessTable,
  commands: Roots,
) {
  return eligibleImage(context, table, commands) !== undefined
}

function trackGrant(
  context: ProcessContext,
  command: CommandHardware,
  grant: OwnedAudioGrant | OwnedMediaGrant,
): void {
  command.live.add(grant)
  const unregister = context.registerRevocation(grant.dispose)
  void grant.retired().then(() => {
    command.live.delete(grant)
    unregister()
  })
}

/** Ownership moves to the image's attachment epoch only after both issuers succeed. */
export function commandImageHardware(
  context: ProcessContext,
  table: ProcessTable,
  commands: Roots,
): HardwareGrants {
  const image = eligibleImage(context, table, commands)
  if (!image) return {}
  const { command } = image
  const grants: HardwareGrants = {}
  try {
    if (image.audio && command.audio) grants.audio = command.audio()
    if (image.media && command.media) grants.media = command.media()
    // The audio open callback can stop the command synchronously.
    if (!image.active()) throw new Error("Command image retired during hardware grant")
    if (grants.audio) trackGrant(context, command, grants.audio)
    if (grants.media) trackGrant(context, command, grants.media)
    return grants
  } catch (error) {
    const { audio, media } = grants
    audio?.dispose()
    media?.dispose()
    audio?.connection.port.close()
    media?.connection.port.close()
    audio?.settleCharges({ everPosted: false, guestProven: true })
    media?.settleGuestStop({ everPosted: false, guestProven: true, exposed: false })
    throw error
  }
}
