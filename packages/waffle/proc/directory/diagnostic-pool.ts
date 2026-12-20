import {
  TaggedCells,
  controlCas,
  controlLoad,
  packedControl,
  type CellValidity,
} from "../control.ts"
import {
  BigInt64ArrayConstructor,
  BigIntConstructor,
  Int32ArrayConstructor,
  NumberConstructor,
  Uint8ArrayConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  bigIntAsIntN,
  isSharedArrayBuffer,
  numberIsInteger,
  sharedArrayBufferByteLength,
  typedArrayLength,
} from "../intrinsics.ts"
import {
  START_DIAGNOSTIC_BYTES,
  START_DIAGNOSTIC_TEXT_WORD,
  START_DIAGNOSTIC_WORDS,
  diagnosticBytes,
  diagnosticText,
} from "../start-diagnostic.ts"
import { ProcessErrno, ProcessError } from "../types.ts"
import {
  DIAGNOSTIC_POOL_CLAIMS_BYTES,
  DIAGNOSTIC_POOL_SLOTS,
  DIAGNOSTIC_POOL_SLOTS_BYTES,
  DIAGNOSTIC_POOL_SLOT_BYTES,
  DiagnosticCellHead,
  DiagnosticPoolClaim,
  DiagnosticSlotState,
  HEADER_BYTES,
  OUTCOME_TAG_MASK,
  OutcomeTag,
  ProcessRow,
  RowPhase,
  WORD_BYTES,
  directoryDiagnosticPoolOffsets,
  directoryDiagnosticPoolSlot,
  phaseToken,
  wakeDirectory,
  type DiagnosticPoolDescriptor,
} from "./admission.ts"

const SETTLE_DIAGNOSTIC_ATTEMPTS = 2

/** Validate a structured-cloned diagnostic pool descriptor before attaching it to an OutcomeCell. */
export function validateDiagnosticPool(pool: DiagnosticPoolDescriptor): DiagnosticPoolDescriptor {
  if (!pool || typeof pool !== "object") throw new TypeError("invalid diagnostic pool transfer")
  const { buffer, claimsByteOffset, slotsByteOffset } = pool
  if (!isSharedArrayBuffer(buffer)) throw new TypeError("invalid diagnostic pool transfer")
  if (
    !numberIsInteger(claimsByteOffset) ||
    !numberIsInteger(slotsByteOffset) ||
    claimsByteOffset < 0 ||
    slotsByteOffset < 0 ||
    claimsByteOffset % WORD_BYTES !== 0 ||
    slotsByteOffset % WORD_BYTES !== 0
  )
    throw new TypeError("invalid diagnostic pool transfer")
  const byteLength = sharedArrayBufferByteLength(buffer)
  const claimsEnd = claimsByteOffset + DIAGNOSTIC_POOL_CLAIMS_BYTES
  const slotsEnd = slotsByteOffset + DIAGNOSTIC_POOL_SLOTS_BYTES
  if (claimsEnd > byteLength || slotsEnd > byteLength)
    throw new TypeError("invalid diagnostic pool transfer")
  if (slotsByteOffset < claimsEnd && claimsByteOffset < slotsEnd)
    throw new TypeError("invalid diagnostic pool transfer")
  return { buffer, claimsByteOffset, slotsByteOffset }
}

function poolClaimsView(pool: DiagnosticPoolDescriptor): BigInt64Array {
  return new BigInt64ArrayConstructor(pool.buffer, pool.claimsByteOffset, DIAGNOSTIC_POOL_SLOTS)
}

function poolSlotView(pool: DiagnosticPoolDescriptor, slotIndex: number): BigInt64Array {
  return new BigInt64ArrayConstructor(
    pool.buffer,
    pool.slotsByteOffset + slotIndex * DIAGNOSTIC_POOL_SLOT_BYTES,
    START_DIAGNOSTIC_WORDS,
  )
}

function clearTaggedPoolWord(slotRaw: BigInt64Array, index: number, pidBits: bigint): void {
  for (;;) {
    const previous = atomicsLoad(slotRaw, index)
    if (previous >> 32n !== pidBits) return
    if (atomicsCompareExchange(slotRaw, index, previous, DiagnosticCellHead.CLEARED) === previous)
      return
  }
}

/**
 * Release one diagnostic pool slot owned by `pid` strictly via tagged CAS so a delayed helper
 * can never overwrite cells or clear a claim belonging to a subsequent occupant.
 */
function releaseDiagnosticPoolSlot(
  pool: DiagnosticPoolDescriptor,
  slotIndex: number,
  pid: number,
): void {
  const slotRaw = poolSlotView(pool, slotIndex)
  const pidBits = BigIntConstructor(pid)
  for (let index = 0; index < START_DIAGNOSTIC_WORDS; index++) {
    clearTaggedPoolWord(slotRaw, index, pidBits)
  }
  const claims = poolClaimsView(pool)
  const claimed = packedControl(pid, DiagnosticPoolClaim.CLAIMED)
  atomicsCompareExchange(claims, slotIndex, claimed, DiagnosticPoolClaim.FREE)
}

/** Reclaim any diagnostic pool slots claimed by exact incarnation `pid`. Repeatable across helpers. */
export function reclaimDiagnosticPoolSlots(directory: SharedArrayBuffer, pid: number): boolean {
  const pool = directoryDiagnosticPoolOffsets(directory)
  const claims = poolClaimsView(pool)
  const claimed = packedControl(pid, DiagnosticPoolClaim.CLAIMED)
  let reclaimed = false
  for (let slotIndex = 0; slotIndex < DIAGNOSTIC_POOL_SLOTS; slotIndex++) {
    if (atomicsLoad(claims, slotIndex) !== claimed) continue
    releaseDiagnosticPoolSlot(pool, slotIndex, pid)
    reclaimed = true
  }
  return reclaimed
}

function claimFreeDiagnosticSlot(pool: DiagnosticPoolDescriptor, pid: number): number {
  const claims = poolClaimsView(pool)
  const claimed = packedControl(pid, DiagnosticPoolClaim.CLAIMED)
  for (let slotIndex = 0; slotIndex < DIAGNOSTIC_POOL_SLOTS; slotIndex++) {
    if (
      atomicsCompareExchange(claims, slotIndex, DiagnosticPoolClaim.FREE, claimed) ===
      DiagnosticPoolClaim.FREE
    )
      return slotIndex
  }
  return -1
}

function writeTaggedDiagnosticWords(
  slotRaw: BigInt64Array,
  pid: number,
  bytes: Uint8Array,
  length: number,
): boolean {
  for (let offset = 0; offset < length; offset += Int32ArrayConstructor.BYTES_PER_ELEMENT) {
    const value =
      (bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)
    const cell = START_DIAGNOSTIC_TEXT_WORD + offset / Int32ArrayConstructor.BYTES_PER_ELEMENT
    if (
      atomicsCompareExchange(
        slotRaw,
        cell,
        DiagnosticCellHead.CLEARED,
        packedControl(pid, value),
      ) !== DiagnosticCellHead.CLEARED
    )
      return false
  }
  return true
}

function abortClaimedDiagnosticSlot(
  slotCell: TaggedCells,
  pool: DiagnosticPoolDescriptor,
  pid: number,
  slotIndex: number,
): void {
  releaseDiagnosticPoolSlot(pool, slotIndex, pid)
  if (
    controlCas(slotCell, 0, DiagnosticSlotState.PENDING, DiagnosticSlotState.COMPLETE_EMPTY) ===
      DiagnosticSlotState.PENDING &&
    pool.claimsByteOffset >= HEADER_BYTES &&
    pool.slotsByteOffset >= HEADER_BYTES
  ) {
    wakeDirectory(pool.buffer)
  }
}

function publishClaimedDiagnosticSlot(
  slotCell: TaggedCells,
  pool: DiagnosticPoolDescriptor,
  pid: number,
  slotIndex: number,
  bytes: Uint8Array,
  length: number,
): void {
  if (controlLoad(slotCell) !== DiagnosticSlotState.PENDING) {
    releaseDiagnosticPoolSlot(pool, slotIndex, pid)
    return
  }
  const slotRaw = poolSlotView(pool, slotIndex)
  const writingWord = packedControl(pid, DiagnosticCellHead.WRITING)
  if (
    atomicsCompareExchange(slotRaw, 0, DiagnosticCellHead.CLEARED, writingWord) !==
    DiagnosticCellHead.CLEARED
  ) {
    abortClaimedDiagnosticSlot(slotCell, pool, pid, slotIndex)
    return
  }
  if (!writeTaggedDiagnosticWords(slotRaw, pid, bytes, length)) {
    abortClaimedDiagnosticSlot(slotCell, pool, pid, slotIndex)
    return
  }
  const slotState = DiagnosticSlotState.SLOT_INDEX_BASE + slotIndex
  if (
    controlCas(slotCell, 0, DiagnosticSlotState.PENDING, slotState) !== DiagnosticSlotState.PENDING
  ) {
    releaseDiagnosticPoolSlot(pool, slotIndex, pid)
    return
  }
  const publishedWord = packedControl(pid, DiagnosticCellHead.LENGTH_BASE + length)
  if (
    atomicsCompareExchange(slotRaw, 0, writingWord, publishedWord) !== writingWord &&
    controlLoad(slotCell) === DiagnosticSlotState.COMPLETE_EMPTY
  ) {
    releaseDiagnosticPoolSlot(pool, slotIndex, pid)
  }
}

/**
 * Publish a startup diagnostic for a directory-backed process outcome. Empty text and pool
 * overflow (all 16 slots busy) publish completed-empty directly without taking a tail slot.
 */
export function writeDirectoryDiagnostic(
  slotCell: TaggedCells,
  pool: DiagnosticPoolDescriptor | undefined,
  pid: number,
  text: string,
): void {
  const bytes = diagnosticBytes(text)
  const length = typedArrayLength(bytes)
  if (length === 0 || !pool) {
    controlCas(slotCell, 0, DiagnosticSlotState.PENDING, DiagnosticSlotState.COMPLETE_EMPTY)
    return
  }
  if (controlLoad(slotCell) !== DiagnosticSlotState.PENDING) return
  const slotIndex = claimFreeDiagnosticSlot(pool, pid)
  if (slotIndex < 0) {
    controlCas(slotCell, 0, DiagnosticSlotState.PENDING, DiagnosticSlotState.COMPLETE_EMPTY)
    return
  }
  try {
    publishClaimedDiagnosticSlot(slotCell, pool, pid, slotIndex, bytes, length)
  } catch (error) {
    releaseDiagnosticPoolSlot(pool, slotIndex, pid)
    throw error
  }
}

/** Complete an unavailable directory diagnostic without clobbering an already-published slot. */
export function settleUnavailableDirectoryDiagnostic(slotCell: TaggedCells): void {
  controlCas(slotCell, 0, DiagnosticSlotState.PENDING, DiagnosticSlotState.COMPLETE_EMPTY)
}

function readSlotBytes(
  slotRaw: BigInt64Array,
  pid: number,
  validity: CellValidity,
  length: number,
): string {
  const slotCells = new TaggedCells(slotRaw, pid, validity)
  const bytes = new Uint8ArrayConstructor(length)
  for (let offset = 0; offset < length; offset += Int32ArrayConstructor.BYTES_PER_ELEMENT) {
    const cell = START_DIAGNOSTIC_TEXT_WORD + offset / Int32ArrayConstructor.BYTES_PER_ELEMENT
    const packed = controlLoad(slotCells, cell)
    bytes[offset] = packed & 0xff
    if (offset + 1 < length) bytes[offset + 1] = (packed >>> 8) & 0xff
    if (offset + 2 < length) bytes[offset + 2] = (packed >>> 16) & 0xff
    if (offset + 3 < length) bytes[offset + 3] = (packed >>> 24) & 0xff
  }
  return diagnosticText(bytes)
}

/**
 * Read a directory-backed startup diagnostic. Returns `null` while the producer is still writing,
 * `""` on completed-empty (including concurrent dead-producer settlement while the row stays
 * live), or the decoded UTF-8 text. Throws `ProcessError(SRCH)` once the row is collected.
 */
export function readDirectoryDiagnostic(
  slotCell: TaggedCells,
  pool: DiagnosticPoolDescriptor | undefined,
  pid: number,
  validity: CellValidity,
): string | null {
  const slotState = controlLoad(slotCell)
  if (slotState === DiagnosticSlotState.PENDING) return null
  if (slotState === DiagnosticSlotState.COMPLETE_EMPTY) return ""
  const slotIndex = slotState - DiagnosticSlotState.SLOT_INDEX_BASE
  if (slotIndex < 0 || slotIndex >= DIAGNOSTIC_POOL_SLOTS || !pool) return ""
  const slotRaw = poolSlotView(pool, slotIndex)
  const head = atomicsLoad(slotRaw, 0)
  slotCell.check()
  if (head >> 32n !== BigIntConstructor(pid)) {
    const reread = controlLoad(slotCell)
    if (reread === DiagnosticSlotState.COMPLETE_EMPTY) return ""
    if (head === DiagnosticCellHead.CLEARED && reread === slotState) return ""
    throw new ProcessError(ProcessErrno.SRCH, "process incarnation was collected")
  }
  const headValue = NumberConstructor(bigIntAsIntN(32, head))
  if (headValue === DiagnosticCellHead.WRITING) return null
  if (headValue === DiagnosticCellHead.SETTLING || headValue < DiagnosticCellHead.LENGTH_BASE)
    return ""
  const length = headValue - DiagnosticCellHead.LENGTH_BASE
  if (length <= 0 || length > START_DIAGNOSTIC_BYTES) return ""
  return readSlotBytes(slotRaw, pid, validity, length)
}

function isCommittedDiagnosticHead(word: bigint, pidBits: bigint): boolean {
  return (
    word >> 32n === pidBits &&
    NumberConstructor(bigIntAsIntN(32, word)) >= DiagnosticCellHead.LENGTH_BASE
  )
}

function tryCancelPendingHead(slotRaw: BigInt64Array, pid: number, pidBits: bigint): boolean {
  const head = atomicsLoad(slotRaw, 0)
  if (head >> 32n !== pidBits) return true
  const headValue = NumberConstructor(bigIntAsIntN(32, head))
  if (headValue >= DiagnosticCellHead.LENGTH_BASE) return false
  if (headValue !== DiagnosticCellHead.WRITING) return true
  const writing = packedControl(pid, DiagnosticCellHead.WRITING)
  const observed = atomicsCompareExchange(
    slotRaw,
    0,
    writing,
    packedControl(pid, DiagnosticCellHead.SETTLING),
  )
  return observed === writing || !isCommittedDiagnosticHead(observed, pidBits)
}

function cancelPendingDiagnosticSlot(
  directory: SharedArrayBuffer,
  raw: BigInt64Array,
  pid: number,
  slotState: number,
  slotIndex: number,
): boolean {
  const slotRaw = directoryDiagnosticPoolSlot(directory, slotIndex)
  if (!tryCancelPendingHead(slotRaw, pid, BigIntConstructor(pid))) return false
  const expected = packedControl(pid, slotState)
  return (
    atomicsCompareExchange(
      raw,
      ProcessRow.DIAGNOSTIC_SLOT,
      expected,
      packedControl(pid, DiagnosticSlotState.COMPLETE_EMPTY),
    ) === expected
  )
}

function claimPendingSlotAsEmpty(raw: BigInt64Array, pid: number): boolean {
  const pending = packedControl(pid, DiagnosticSlotState.PENDING)
  const empty = packedControl(pid, DiagnosticSlotState.COMPLETE_EMPTY)
  return atomicsCompareExchange(raw, ProcessRow.DIAGNOSTIC_SLOT, pending, empty) === pending
}

function settleLivePendingDiagnostic(
  directory: SharedArrayBuffer,
  raw: BigInt64Array,
  pid: number,
): boolean {
  const pidBits = BigIntConstructor(pid)
  for (let attempt = 0; attempt < SETTLE_DIAGNOSTIC_ATTEMPTS; attempt++) {
    const slotWord = atomicsLoad(raw, ProcessRow.DIAGNOSTIC_SLOT)
    if (slotWord >> 32n !== pidBits) return false
    const slotState = NumberConstructor(bigIntAsIntN(32, slotWord))
    if (slotState === DiagnosticSlotState.COMPLETE_EMPTY) return false
    if (slotState === DiagnosticSlotState.PENDING && claimPendingSlotAsEmpty(raw, pid)) return true
    if (slotState === DiagnosticSlotState.PENDING) continue
    const slotIndex = slotState - DiagnosticSlotState.SLOT_INDEX_BASE
    if (slotIndex < 0 || slotIndex >= DIAGNOSTIC_POOL_SLOTS) return false
    return cancelPendingDiagnosticSlot(directory, raw, pid, slotState, slotIndex)
  }
  return false
}

/**
 * Settle any still-pending startup diagnostic on `raw` to completed-empty by exact PID and
 * pending state so readers observe `""` immediately, preserving committed text and errno.
 * Leaves pool slot claims held until physical producer exit is proven or the collected row frees.
 */
export function settlePendingDiagnostic(
  directory: SharedArrayBuffer,
  raw: BigInt64Array,
  pid: number,
  deferWake = false,
): boolean {
  const liveToken = phaseToken(pid, RowPhase.LIVE)
  if (atomicsLoad(raw, 0) !== liveToken) return false
  if ((atomicsLoad(raw, ProcessRow.OUTCOME) & OUTCOME_TAG_MASK) !== OutcomeTag.START_FAILED)
    return false
  if (atomicsLoad(raw, 0) !== liveToken) return false
  const settled = settleLivePendingDiagnostic(directory, raw, pid)
  if (settled && !deferWake) wakeDirectory(directory)
  return settled
}

/**
 * Once a failed-start producer's physical exit is proven, settle any still-pending diagnostic and
 * reclaim its unclaimed/settled tail pool slots. Preserves committed diagnostics until collection.
 */
export function reclaimSettledPendingDiagnostic(
  directory: SharedArrayBuffer,
  raw: BigInt64Array,
  pid: number,
): boolean {
  const token = atomicsLoad(raw, 0)
  const liveToken = phaseToken(pid, RowPhase.LIVE)
  const collectedToken = phaseToken(pid, RowPhase.COLLECTED)
  if (token !== liveToken && token !== collectedToken) return false
  if ((atomicsLoad(raw, ProcessRow.OUTCOME) & OUTCOME_TAG_MASK) !== OutcomeTag.START_FAILED)
    return false
  if (token === collectedToken)
    return atomicsLoad(raw, 0) === collectedToken && reclaimDiagnosticPoolSlots(directory, pid)
  settlePendingDiagnostic(directory, raw, pid)
  if (atomicsLoad(raw, 0) !== liveToken) return false
  if (
    atomicsLoad(raw, ProcessRow.DIAGNOSTIC_SLOT) !==
    packedControl(pid, DiagnosticSlotState.COMPLETE_EMPTY)
  )
    return false
  return reclaimDiagnosticPoolSlots(directory, pid)
}
