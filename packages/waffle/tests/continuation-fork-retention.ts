import { CONTROL_GRANT_BYTES } from "../memory/control.js"
import type { SharedMemorySnapshot } from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import { ENDPOINT_CELL_BYTES } from "../proc/pipe/control.js"
import { pipeReservationBytes } from "../proc/pipe/ring.js"

/**
 * A successful physical stop refunds a Worker's unused control grant and keeps the bytes it
 * consumed as one page-lifetime guest-control debt holder, because transferred endpoints can
 * outlive their creator (docs/shared-memory.md, "Pools, physical stops and quotas").
 */
export const RetainedControl = {
  /** `shareDirectoryOfd` (core/open-file.ts) shares the parent's root directory description once. */
  SHARED_DIRECTORY_OFD: 32,
  /** One guest pipe: its ring buffer and, for each end, a flags and a lifetime cell. */
  PIPE: pipeReservationBytes() + 4 * ENDPOINT_CELL_BYTES,
} as const

export const UNEXPLAINED_DEBT = "Unexplained memory debt"
const UNPROVED_STOP = "Worker stop was not proved"
const GUEST_CONTROL = "guest-control"
const WORKER_SCOPE = "worker"
const FIXED_BUFFER = "fixed-buffer"

type Holder = SharedMemorySnapshot["holders"][number]

function key({ label, scope, shape, state, declaredBytes }: Holder) {
  return `${label}/${scope}/${shape.kind}/${state}/${declaredBytes}`
}

/** Holders in `after` beyond those in `baseline`. The snapshot has no holder identity, so this is
 * a multiset difference over every observable field; debt never clears, so baseline debt stays. */
function added(baseline: SharedMemorySnapshot, after: SharedMemorySnapshot): Holder[] {
  const remaining = new Map<string, number>()
  for (const holder of baseline.holders)
    remaining.set(key(holder), (remaining.get(key(holder)) ?? 0) + 1)
  return after.holders.filter((holder) => {
    const left = remaining.get(key(holder)) ?? 0
    remaining.set(key(holder), left - 1)
    return left <= 0
  })
}

function consumedControl(holder: Holder) {
  return (
    holder.label === GUEST_CONTROL &&
    holder.scope === WORKER_SCOPE &&
    holder.shape.kind === FIXED_BUFFER &&
    holder.declaredBytes !== CONTROL_GRANT_BYTES
  )
}

const ascending = (a: number, b: number) => a - b

/**
 * Returns why the debt a run added differs from exactly `expected` consumed guest-control holders,
 * or undefined when it matches. Each class of retention is reported apart: a control grant still
 * held means its Worker's stop was never proved; any other added debt holder, a missing expected
 * holder, or debt bytes beyond their sum is unexplained. Awaiting-collection bytes are pending
 * page-wide collection, not debt, and appear only as context.
 */
export function retentionMismatch(
  baseline: SharedMemorySnapshot,
  after: SharedMemorySnapshot,
  expected: readonly number[],
): string | undefined {
  const fresh = added(baseline, after)
  const context =
    `debt +${after.debtBytes - baseline.debtBytes} B, ` +
    `awaiting collection +${after.awaitingReleaseBytes - baseline.awaitingReleaseBytes} B`
  const grants = fresh.filter(
    (holder) => holder.label === GUEST_CONTROL && holder.declaredBytes === CONTROL_GRANT_BYTES,
  )
  if (grants.length)
    return `${UNPROVED_STOP}: ${grants.length} control grant(s) still held (${context})`
  const debt = fresh.filter((holder) => holder.state === ChargeState.Debt)
  const retained = debt
    .filter(consumedControl)
    .map((holder) => holder.declaredBytes)
    .toSorted(ascending)
  const other = debt.filter((holder) => !consumedControl(holder)).map(key)
  const want = expected.toSorted(ascending)
  const sum = want.reduce((total, bytes) => total + bytes, 0)
  const exact =
    !other.length &&
    retained.length === want.length &&
    retained.every((bytes, index) => bytes === want[index]) &&
    after.debtBytes - baseline.debtBytes === sum
  if (exact) return undefined
  return (
    `${UNEXPLAINED_DEBT}: expected guest-control [${want}], saw [${retained}]` +
    `${other.length ? ` and other holders ${other.join(", ")}` : ""} (${context})`
  )
}
