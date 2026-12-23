/** Int32 cells of one process's signal state, stored in `ProcessRow.SIGNAL_STATE`. */
export const SIGNAL_STATE_WORDS = 65
/** Low bits of an outcome word: 0 while the process runs, its exit kind once it has exited. */
export const OUTCOME_TAG_MASK = 3n

/** Byte offsets of the fixed 16-slot start-diagnostic tail pool within one directory SAB. */
export interface DiagnosticPoolDescriptor {
  readonly buffer: SharedArrayBuffer
  readonly claimsByteOffset: number
  readonly slotsByteOffset: number
}
