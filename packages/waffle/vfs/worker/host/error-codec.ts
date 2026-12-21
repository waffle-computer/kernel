import { VfsErrnoError, type ErrnoCode } from "../../errno.js"
import { StatManyStatus, type StatManyOutcome } from "../../public/types.js"
import { vfsErrorFromWire, type WireVfsError } from "../../runtime-error.js"
import { VfsErrorCode } from "../../shared/error-code.js"
import { VfsOwnerLostError } from "../../shared/owner-lost.js"
import type { PathStat } from "../../types.js"
import { REPLY_SEND_FAILED, ReplySendError, UnsupportedFormatError } from "../protocol.js"

/** Wire-safe error payload shared by Worker replies and structured per-item outcomes (`statMany`). */
export interface WireWorkerError {
  readonly errno?: number
  readonly code?: string
  readonly vfsError?: WireVfsError
  readonly succeeded?: true
  readonly message: string
}

type StatManyEntry<E> =
  | { readonly status: typeof StatManyStatus.OK; readonly stat: PathStat }
  | { readonly status: typeof StatManyStatus.MISSING }
  | { readonly status: typeof StatManyStatus.ERROR; readonly error: E }

export type WireStatManyOutcome = StatManyEntry<WireWorkerError>

/** Revive a structured wire error back into the matching typed page error instance. */
export function decodeWorkerError(msg: WireWorkerError): Error {
  if (msg.vfsError) return vfsErrorFromWire(msg.vfsError, msg.message)
  if (msg.code === VfsErrorCode.UnsupportedFormat) return new UnsupportedFormatError(msg.message)
  if (msg.code === REPLY_SEND_FAILED) return new ReplySendError(msg.message, msg.succeeded === true)
  if (msg.code === VfsErrorCode.OwnerLost) return new VfsOwnerLostError(msg.message)
  if (msg.errno !== undefined) return new VfsErrnoError(msg.errno as ErrnoCode, msg.message)
  return new Error(msg.message)
}

/** Transform per-path errors inside a `statMany` result without allocating on ok/missing batches. */
export function mapStatManyErrors<InErr, OutErr>(
  outcomes: readonly StatManyEntry<InErr>[],
  mapError: (error: InErr) => OutErr,
): readonly StatManyEntry<OutErr>[] {
  let mapped: StatManyEntry<OutErr>[] | undefined
  for (let i = 0; i < outcomes.length; i++) {
    const item = outcomes[i]!
    if (item.status !== StatManyStatus.ERROR) {
      if (mapped) mapped.push(item)
      continue
    }
    mapped ??= outcomes.slice(0, i) as StatManyEntry<OutErr>[]
    mapped.push({ status: StatManyStatus.ERROR, error: mapError(item.error) })
  }
  return mapped ?? (outcomes as readonly StatManyEntry<OutErr>[])
}

/** Revive per-path errors inside a Worker `statMany` reply. */
export function reviveStatManyResult(
  outcomes: readonly WireStatManyOutcome[],
): readonly StatManyOutcome[] {
  return mapStatManyErrors(outcomes, decodeWorkerError)
}
