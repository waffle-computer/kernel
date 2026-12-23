import { startFailureName } from "./start-errno.ts"
import { ProcessExitKind, ProcessErrno, ProcessError, type ProcessExit } from "./types.ts"
import { type TaggedCells, packedControl, type CellValidity } from "../core/control/cells.ts"
import { OUTCOME_TAG_MASK, type DiagnosticPoolDescriptor } from "./directory/admission.ts"
import {
  atomicsLoad,
  BigInt64ArrayConstructor,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteOffset,
  isInstance,
  BigIntConstructor,
  NumberConstructor,
} from "./intrinsics.ts"

const STARTED = 4n
const SIGNAL_CODE_MASK = 0xffn
/** Live-only (tag === 0n) wait-event bits packed into unused high bits 35..42.
 * Terminal encodings (tag 1..3) are unchanged and never interpret these bits. */
const OUTCOME_STOP_SIG_SHIFT = 35n
const OUTCOME_STOP_SIG_MASK = 0x7fn << OUTCOME_STOP_SIG_SHIFT
const OUTCOME_CONT_EVENT = 1n << 42n
const LIVE_EVENT_MASK = OUTCOME_STOP_SIG_MASK | OUTCOME_CONT_EVENT
/** Bitmask of all non-PID live flags in a tag-0 outcome word (STARTED | stop signal | continued). */
export const OUTCOME_LIVE_FLAGS_MASK = STARTED | LIVE_EVENT_MASK
/** An outcome's running sentinel and record identity are captured, never readopted. */
export class OutcomeCell {
  readonly running: bigint
  readonly cells: BigInt64Array
  readonly pid: number
  readonly validity: CellValidity
  readonly diagnostic?: TaggedCells
  readonly diagnosticPool?: DiagnosticPoolDescriptor
  /** The row's process arbiter: a terminal claim moves it to `EXITING` before its own CAS. */
  readonly arbiter?: TaggedCells
  private readonly identity: BigInt64Array
  constructor(
    cells: BigInt64Array,
    pid: number,
    validity: CellValidity,
    diagnostic?: TaggedCells,
    arbiter?: TaggedCells,
    diagnosticPool?: DiagnosticPoolDescriptor,
  ) {
    this.cells = cells
    this.pid = pid
    this.validity = validity
    this.diagnostic = diagnostic
    this.diagnosticPool = diagnosticPool
    this.arbiter = arbiter
    this.running = BigIntConstructor(pid) << 3n
    this.identity = new BigInt64ArrayConstructor(validity.buffer, validity.byteOffset, 1)
  }
  get buffer(): SharedArrayBuffer {
    return typedArrayBuffer(this.cells) as SharedArrayBuffer
  }
  get byteOffset(): number {
    return typedArrayByteOffset(this.cells)
  }
  valid(): boolean {
    return atomicsLoad(this.identity, 0) === packedControl(this.validity.id, 1)
  }
  check(): void {
    if (!this.valid())
      throw new ProcessError(ProcessErrno.SRCH, "process incarnation was collected")
  }
}
export type OutcomeWord = BigInt64Array | OutcomeCell
/** A program that signal `n` ended has the status `SIGNAL_STATUS_BASE + n`. */
export const SIGNAL_STATUS_BASE = 128
export function processOutcome(result: Pick<ProcessExit, "kind" | "code">): ProcessExit {
  const { kind, code } = result
  if (kind === ProcessExitKind.START_FAILED)
    return objectFreeze({ kind, code, error: startFailureName(code), status: null })
  return objectFreeze({
    kind,
    code,
    status: kind === ProcessExitKind.SIGNALED ? SIGNAL_STATUS_BASE + code : code,
  })
}
export function decodeOutcome(encoded: bigint): ProcessExit {
  const tag = encoded & OUTCOME_TAG_MASK
  if (tag === 0n) throw new ProcessError(ProcessErrno.SRCH, "outcome incarnation changed")
  if (tag === 2n) {
    return processOutcome({
      kind: ProcessExitKind.SIGNALED,
      code: NumberConstructor((encoded >> 3n) & SIGNAL_CODE_MASK),
    })
  }
  return processOutcome({
    kind: tag === 1n ? ProcessExitKind.EXITED : ProcessExitKind.START_FAILED,
    code: NumberConstructor(encoded >> 3n),
  })
}
function cells(word: OutcomeWord): BigInt64Array {
  return isInstance(word, OutcomeCell) ? word.cells : word
}
function running(word: OutcomeWord): bigint {
  return isInstance(word, OutcomeCell) ? word.running : 0n
}
function load(word: OutcomeWord): bigint {
  if (isInstance(word, OutcomeCell)) word.check()
  const encoded = atomicsLoad(cells(word), 0)
  if (isInstance(word, OutcomeCell)) word.check()
  // Neither an old pending nor an old started producer may adopt a recycled row.
  if ((encoded & OUTCOME_TAG_MASK) === 0n && (encoded & ~OUTCOME_LIVE_FLAGS_MASK) !== running(word))
    throw new ProcessError(ProcessErrno.SRCH, "outcome incarnation changed")
  return encoded
}
export function readOutcome(word: OutcomeWord): ProcessExit | null {
  const encoded = load(word)
  return (encoded & OUTCOME_TAG_MASK) === 0n ? null : decodeOutcome(encoded)
}
