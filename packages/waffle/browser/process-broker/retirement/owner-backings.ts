import { sharedSpawnBacking } from "../../../proc/owner/backing.js"
import type { OwnerControlMessage } from "../../../proc/owner/service.js"

/*
 * The shared buffers the page keeps referenced while the process owner's Worker may still map them.
 */

export interface LaunchedBacking {
  readonly aliases: readonly SharedArrayBuffer[]
  readonly inherited?: LaunchedBacking
}

interface RegistrationBacking {
  readonly epoch?: import("../../../proc/owner/spawn.js").DiagnosticEpoch
  readonly registration: OwnerControlMessage
  readonly root?: RegistrationBacking
  readonly inherited?: LaunchedBacking
}

interface LaneBacking {
  readonly buffers: readonly SharedArrayBuffer[]
}

export type OwnerBacking = RegistrationBacking | LaneBacking

/** The originals a page-held attachment port sent: attachments by id, notices by sequence. */
export interface PageSent {
  readonly attachments: Map<number, SharedArrayBuffer[]>
  readonly pipes: Map<number, SharedArrayBuffer[]>
  pipesPosted: number
  released: boolean
}

/** Remember the shared buffers `value` carries under `index`, if it carries any. */
export function recordSent(
  sent: Map<number, SharedArrayBuffer[]>,
  index: number,
  value: unknown,
): void {
  const buffers = Array.from(sharedSpawnBacking(value))
  if (buffers.length) sent.set(index, buffers)
}
