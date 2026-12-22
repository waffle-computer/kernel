import {
  markUnmappableEndpoint,
  UnmappableEndpoint,
  type KeptDescription,
} from "../../core/descriptor-adopt.js"
import type { DescriptorTable, Stream } from "../../core/descriptors.js"
import type { AdoptedSlot, FileHandle } from "../../core/filesystem.js"
import { SlotKind } from "../../core/slot-kind.js"
import { ProcessError } from "../../core/control/errors.ts"
import { isInstance } from "../intrinsics.ts"
import type { DecodedTtyEndpoint, OwnerTtyTransport, TtyEndpoint } from "./endpoint.js"

/** What adopting a terminal needs of a lane's owner transport. */
type RelayedTerminalTransport = Pick<
  OwnerTtyTransport,
  "close" | "describe" | "wrapRelayedEndpoint"
>

/**
 * Install the terminal materializer of a lane that adopts its process's descriptors from another
 * realm (a thread or a restored image): an adopted terminal slot whose hold the kernel keeps for the process is served
 * through this lane's own owner request area (`tty`), as a view that holds nothing itself. The
 * owner checks the process holds the endpoint before it describes it. The owner keeps the hold per
 * process, so the lane that closes the last slot gives it back, whichever lane installed it.
 * One the process kept through a sleep is a view too, but maps its own flags again.
 */
export function installRelayedTerminals(
  table: DescriptorTable,
  tty: RelayedTerminalTransport | (() => RelayedTerminalTransport),
): void {
  const transport = typeof tty === "function" ? tty : () => tty
  table.releaseTerminalsWith((endpointId) => transport().close(endpointId))
  table.setSlotMaterializer(SlotKind.TTY, (slot, kept) =>
    slot.relay ? relayedTerminal(slot, transport(), kept) : undefined,
  )
}

function relayedTerminal(
  slot: AdoptedSlot,
  tty: RelayedTerminalTransport,
  kept: KeptDescription | undefined,
): Stream | undefined {
  let info: DecodedTtyEndpoint
  try {
    info = tty.describe(slot.endpointId)
  } catch (error) {
    // The process no longer holds the endpoint: the slot stays an unmappable one.
    if (isInstance(error, ProcessError)) return undefined
    throw error
  }
  // Opened through `/dev/tty` in another lane, it names that device here too.
  const described = slot.viaCtty ? { ...info, viaCtty: true } : info
  // The image that slept mapped these flags, so this one does, and carries the terminal as it did.
  if (kept?.cell) return tty.wrapRelayedEndpoint(described, undefined, kept.cell)
  return relayedView(described, tty, slot.binding.handle)
}

/**
 * A relayed terminal uses F_GETFL/F_SETFL on its kernel slot handle, so the new view needs no
 * shared fdflags cell. Only the owner reaches the endpoint by the
 * process's hold, so spawn and an explicit exec cannot carry it; an exact exec or fork snapshot
 * does.
 */
function relayedView(
  described: DecodedTtyEndpoint,
  tty: RelayedTerminalTransport,
  handle: FileHandle,
): TtyEndpoint {
  const view = tty.wrapRelayedEndpoint(described, handle)
  view.withHandle = (next) => relayedView(described, tty, next)
  return markUnmappableEndpoint(view, UnmappableEndpoint.SNAPSHOT)
}
