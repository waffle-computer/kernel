import { ESTALE } from "../../core/control/errno.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../../core/fd-flags.js"
import { FilesystemError } from "../../core/filesystem.js"
import { SlotKind } from "../../core/slot-kind.js"
import { STATUS_FLAG_APPEND, STATUS_FLAG_NONBLOCK } from "../kernel/slot-table.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import { FcntlFdCmd } from "../transport/lane-layout.js"
import { unpackGenerationStep } from "../transport/slot-description.js"
import { mapErrno } from "./adapter-helpers.js"
import type { HandleRecord } from "./handle-records.js"

/** A handle's open record, when it has one. */
type OpenRecord = Extract<HandleRecord, { kind: "open" }>

/**
 * A descriptor's Preview 1 fdflags, as `F_GETFL` reports them for kernel descriptor `fd`. A pipe or
 * terminal binding reads the kernel's live flags; any other reads its published slot.
 */
export function readFdflags(
  client: VfsGuestClient,
  fd: number,
  open: OpenRecord | undefined,
): number {
  // Use the binding's kind, even if another slot now occupies the number. Pipes and terminals
  // share a live flags cell (including APPEND on terminals) without republishing the slot table.
  const kind = open?.description?.kind
  const slot = kind === SlotKind.PIPE || kind === SlotKind.TTY ? undefined : client.readSlot(fd)
  if (slot !== undefined) {
    // Match F_GETFL: never combine a replacement's flags with the previous binding's grant.
    if (open?.slotIncarnation && slot.slotIncarnation !== open.slotIncarnation)
      throw new FilesystemError(ESTALE)
    return (slot.append ? FDFLAG_APPEND : 0) | (slot.nonBlock ? FDFLAG_NONBLOCK : 0)
  }
  try {
    const raw = Number(client.fcntlFdSync(fd, FcntlFdCmd.F_GETFL, 0n, open?.slotIncarnation))
    return (
      ((raw & STATUS_FLAG_APPEND) !== 0 ? FDFLAG_APPEND : 0) |
      ((raw & STATUS_FLAG_NONBLOCK) !== 0 ? FDFLAG_NONBLOCK : 0)
    )
  } catch (err) {
    throw new FilesystemError(mapErrno(err))
  }
}

/** `F_SETFL` of Preview 1 `flags` on kernel descriptor `fd`; records the step on `open`. */
export function writeFdflags(
  client: VfsGuestClient,
  fd: number,
  open: OpenRecord | undefined,
  flags: number,
): number {
  const expectedIncarnation = open?.slotIncarnation ?? 0
  let statusFlags = 0
  if ((flags & FDFLAG_APPEND) !== 0) statusFlags |= STATUS_FLAG_APPEND
  if ((flags & FDFLAG_NONBLOCK) !== 0) statusFlags |= STATUS_FLAG_NONBLOCK
  try {
    const res = client.fcntlFdSync(fd, FcntlFdCmd.F_SETFL, BigInt(statusFlags), expectedIncarnation)
    if (open) open.flagStep = unpackGenerationStep(res)
    return 0
  } catch (err) {
    return mapErrno(err)
  }
}
