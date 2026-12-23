import type { ProcessExit } from "../../proc/types.js"

type ProcessExitKind = ProcessExit["kind"]

const KIND_TAG = { exited: 1n, signaled: 2n, "start-failed": 3n } as const satisfies Record<
  ProcessExitKind,
  bigint
>
const CODE_SHIFT = 3n
const RUNNING = 0n

/** An outcome of its own, outside the process table: one word that is zero while the program runs. */
export const outcomeWord = (): BigInt64Array => new BigInt64Array(new SharedArrayBuffer(8))

/** Ends the program with `kind` and `code`, unless it has ended already. */
export function claimOutcome(
  word: BigInt64Array,
  { kind, code }: { readonly kind: ProcessExitKind; readonly code: number },
): void {
  Atomics.compareExchange(word, 0, RUNNING, (BigInt(code) << CODE_SHIFT) | KIND_TAG[kind])
}
