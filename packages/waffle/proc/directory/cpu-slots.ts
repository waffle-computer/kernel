import { NOT_RUNNING_MICROS } from "../../core/control/clock-ticks.js"
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  BigIntConstructor,
  Int32ArrayConstructor,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteOffset,
} from "../intrinsics.ts"
import {
  CPU_SECONDARY_SLOT_WORDS,
  CpuFoldWord,
  directoryRow,
  directorySecondaryCpuPool,
  directorySecondaryCpuPoolUsed,
  phaseToken,
  PROCESS_CPU_FOLD_SEQ,
  PROCESS_CPU_MAIN,
  RowPhase,
  SECONDARY_CPU_POOL_SLOTS,
  SLOT_CPU,
} from "./admission.js"
import { slotToken, type SlotTable } from "./state.js"

const WORD_BYTES = 8
const PHASE_MASK = 3n
const SEQ_SHIFT = 2n
export const CPU_PUBLISH_SEQ_MASK = 0x3fff_ffffn
const GEN_SHIFT = 32n
const MAX_GEN = 0x7fff_ffffn
const FIRST_GEN = 1n
const LOWER_32_MASK = 0xffff_ffffn
const MAX_SLOT_READ_RETRIES = 64
export const CPU_SLOT_ZERO = 0n
export const CPU_FOLD_SEQ_STEP = 1
const CPU_SECONDARY_COUNT_ZERO = 0
export const CPU_SECONDARY_COUNT_INC = 1
export const CPU_SECONDARY_COUNT_DEC = -1

/** Phases stored in bits [1:0] of a CPU ping-pong slot's `CTRL` word. */
export const CpuSlotPhase = objectFreeze({
  FREE: 0n,
  LIVE: 1n,
  SEALING: 2n,
  SEALED: 3n,
} as const)

/** Word offsets within a main (6-word) or secondary (8-word) CPU ping-pong slot. */
export const CpuSlotWord = objectFreeze({
  CTRL: 0,
  REGISTERED: 1,
  HALF_0_SETTLED: 2,
  HALF_0_START: 3,
  HALF_1_SETTLED: 4,
  HALF_1_START: 5,
  OWNER_ROW: 6,
  OWNER_TID: 7,
} as const)

/** Sentinel return codes for zero-allocation `read*SlotMicros` helpers. */
export const SlotReadStatus = objectFreeze({
  COLLECTED: -1n,
  EXHAUSTED: -2n,
} as const)

/** How a reader matches a secondary pool slot's ownership words. */
export const SecondaryMatchMode = objectFreeze({
  LOGICAL_PID: 0,
  EXEC_SLOT: 1,
} as const)
export type SecondaryMatchMode = (typeof SecondaryMatchMode)[keyof typeof SecondaryMatchMode]

/** A bound CPU ping-pong slot owned by one image incarnation (`gen`). */
export interface BoundCpuSlot {
  readonly words: BigInt64Array
  readonly base: number
  readonly gen: bigint
  readonly secondary: boolean
  readonly poolIndex: number
}

export function packCpuCtrl(gen: bigint, publishSeq: bigint, phase: bigint): bigint {
  return (
    ((gen & MAX_GEN) << GEN_SHIFT) |
    ((publishSeq & CPU_PUBLISH_SEQ_MASK) << SEQ_SHIFT) |
    (phase & PHASE_MASK)
  )
}

export function extractCpuGen(ctrl: bigint): bigint {
  return (ctrl >> GEN_SHIFT) & MAX_GEN
}

export function extractCpuSeq(ctrl: bigint): bigint {
  return (ctrl >> SEQ_SHIFT) & CPU_PUBLISH_SEQ_MASK
}

export function extractCpuPhase(ctrl: bigint): bigint {
  return ctrl & PHASE_MASK
}

export function nextCpuGen(gen: bigint): bigint {
  return gen >= MAX_GEN || gen < FIRST_GEN ? FIRST_GEN : gen + 1n
}

export function cpuHalfWords(activeIdx: number): {
  readonly settled: number
  readonly start: number
} {
  return activeIdx === 0
    ? { settled: CpuSlotWord.HALF_0_SETTLED, start: CpuSlotWord.HALF_0_START }
    : { settled: CpuSlotWord.HALF_1_SETTLED, start: CpuSlotWord.HALF_1_START }
}

export function packOwnerRow(execPid: number, execSlot: number): bigint {
  return (BigIntConstructor(execPid >>> 0) << 32n) | BigIntConstructor(execSlot >>> 0)
}

export function packOwnerTid(logicalPid: number, publicTid: number): bigint {
  return (BigIntConstructor(logicalPid >>> 0) << 32n) | BigIntConstructor(publicTid >>> 0)
}

/** 2-element Int32 view (`[rowFoldSeq, rowSecondaryCount]`) derived from a process row view. */
export function rowCpuFoldFromRaw(raw: BigInt64Array): Int32Array {
  const offset = typedArrayByteOffset(raw) + PROCESS_CPU_FOLD_SEQ * WORD_BYTES
  return new Int32ArrayConstructor(typedArrayBuffer(raw) as SharedArrayBuffer, offset, 2)
}

/** Clamped high-water mark (`0 .. SECONDARY_CPU_POOL_SLOTS`) of the secondary CPU pool. */
export function clampedSecondaryPoolUsed(directory: SharedArrayBuffer): number {
  const used = atomicsLoad(directorySecondaryCpuPoolUsed(directory), 0)
  if (used <= 0) return 0
  return used > SECONDARY_CPU_POOL_SLOTS ? SECONDARY_CPU_POOL_SLOTS : used
}

/** Find the lowest `FREE` secondary CPU pool index, or `undefined` when all 64 slots are busy. */
export function findFreeSecondaryCpuSlot(directory: SharedArrayBuffer): number | undefined {
  const pool = directorySecondaryCpuPool(directory)
  for (let index = 0; index < SECONDARY_CPU_POOL_SLOTS; index++) {
    const ctrl = atomicsLoad(pool, index * CPU_SECONDARY_SLOT_WORDS + CpuSlotWord.CTRL)
    if (extractCpuPhase(ctrl) === CpuSlotPhase.FREE) return index
  }
  return undefined
}

/** Locate the owner-bound `LIVE` main CPU slot for `(directory, slot)`, or `undefined`. */
export function locateMainCpuSlot(
  directory: SharedArrayBuffer,
  slot: number,
): BoundCpuSlot | undefined {
  const raw = directoryRow(directory, slot)
  const ctrl = atomicsLoad(raw, PROCESS_CPU_MAIN + CpuSlotWord.CTRL)
  if (extractCpuPhase(ctrl) !== CpuSlotPhase.LIVE) return undefined
  return {
    words: raw,
    base: PROCESS_CPU_MAIN,
    gen: extractCpuGen(ctrl),
    secondary: false,
    poolIndex: -1,
  }
}

/** Locate the owner-bound `LIVE` secondary CPU slot matching `(execSlot, execPid, publicTid)`. */
export function locateSecondaryCpuSlot(
  directory: SharedArrayBuffer,
  execSlot: number,
  execPid: number,
  publicTid: number,
): BoundCpuSlot | undefined {
  if (publicTid <= 0) return undefined
  const pool = directorySecondaryCpuPool(directory)
  const used = clampedSecondaryPoolUsed(directory)
  const expectedRow = packOwnerRow(execPid, execSlot)
  const expectedTid = BigIntConstructor(publicTid >>> 0)
  for (let index = 0; index < used; index++) {
    const base = index * CPU_SECONDARY_SLOT_WORDS
    const c1 = atomicsLoad(pool, base + CpuSlotWord.CTRL)
    if (extractCpuPhase(c1) !== CpuSlotPhase.LIVE) continue
    const ownerRow = atomicsLoad(pool, base + CpuSlotWord.OWNER_ROW)
    const ownerTid = atomicsLoad(pool, base + CpuSlotWord.OWNER_TID)
    const c2 = atomicsLoad(pool, base + CpuSlotWord.CTRL)
    if (c1 !== c2) continue
    if (ownerRow !== expectedRow || (ownerTid & LOWER_32_MASK) !== expectedTid) continue
    return {
      words: pool,
      base,
      gen: extractCpuGen(c1),
      secondary: true,
      poolIndex: index,
    }
  }
  return undefined
}

/** Compute `settled + live elapsed` clamped to `maxTime`. */
export function computeSlotMicros(
  settled: bigint,
  start: bigint,
  registered: bigint,
  nowMicros: bigint,
  includeLive: boolean,
  fallbackStartMicros: bigint,
  maxTime: bigint,
): bigint {
  let total = settled
  if (includeLive && start !== NOT_RUNNING_MICROS) {
    const floorStart = registered > 0n ? registered - 1n : fallbackStartMicros
    const startMicros = start - 1n
    const effectiveStart = startMicros > floorStart ? startMicros : floorStart
    if (nowMicros > effectiveStart) total += nowMicros - effectiveStart
  }
  if (total < 0n) return 0n
  return total > maxTime ? maxTime : total
}

/**
 * Read a row's main CPU ping-pong slot. When `requireIdentity` is true, validates
 * `slotToken(table, slot) === phaseToken(pid, RowPhase.LIVE)` both before `c1` and after `c2`.
 */
export function readMainSlotMicros(
  table: SlotTable,
  slot: number,
  pid: number,
  nowMicros: bigint,
  includeLive: boolean,
  fallbackStartMicros: bigint,
  requireIdentity: boolean,
  maxTime: bigint,
): bigint {
  const base = table.base + slot * table.stride + PROCESS_CPU_MAIN
  const liveToken = requireIdentity ? phaseToken(pid, RowPhase.LIVE) : 0n
  for (let attempt = 0; attempt < MAX_SLOT_READ_RETRIES; attempt++) {
    if (requireIdentity && slotToken(table, slot) !== liveToken) return SlotReadStatus.COLLECTED
    const c1 = atomicsLoad(table.words, base + CpuSlotWord.CTRL)
    const phase = extractCpuPhase(c1)
    if (phase !== CpuSlotPhase.LIVE && phase !== CpuSlotPhase.SEALING) return 0n
    const half = cpuHalfWords(Number(extractCpuSeq(c1) & 1n))
    const settled = atomicsLoad(table.words, base + half.settled)
    const start = includeLive ? atomicsLoad(table.words, base + half.start) : NOT_RUNNING_MICROS
    const registered = includeLive ? atomicsLoad(table.words, base + CpuSlotWord.REGISTERED) : 0n
    const c2 = atomicsLoad(table.words, base + CpuSlotWord.CTRL)
    if (c1 !== c2) continue
    if (requireIdentity && slotToken(table, slot) !== liveToken) return SlotReadStatus.COLLECTED
    return computeSlotMicros(
      settled,
      start,
      registered,
      nowMicros,
      includeLive,
      fallbackStartMicros,
      maxTime,
    )
  }
  return SlotReadStatus.EXHAUSTED
}

/**
 * Read one secondary CPU pool slot. Ownership (`OWNER_TID` or `OWNER_ROW`) is validated inside
 * the `c1`/`c2` bracket so concurrent fold and reuse cannot misattribute the slot.
 */
export function readSecondarySlotMicros(
  pool: BigInt64Array,
  poolIndex: number,
  nowMicros: bigint,
  includeLive: boolean,
  fallbackStartMicros: bigint,
  matchMode: SecondaryMatchMode,
  matchValue: bigint,
  maxTime: bigint,
): bigint {
  const base = poolIndex * CPU_SECONDARY_SLOT_WORDS
  for (let attempt = 0; attempt < MAX_SLOT_READ_RETRIES; attempt++) {
    const c1 = atomicsLoad(pool, base + CpuSlotWord.CTRL)
    const phase = extractCpuPhase(c1)
    if (phase !== CpuSlotPhase.LIVE && phase !== CpuSlotPhase.SEALING) return 0n
    const ownerField =
      matchMode === SecondaryMatchMode.LOGICAL_PID
        ? atomicsLoad(pool, base + CpuSlotWord.OWNER_TID) >> 32n
        : atomicsLoad(pool, base + CpuSlotWord.OWNER_ROW) & LOWER_32_MASK
    if (ownerField !== matchValue) return 0n
    const half = cpuHalfWords(Number(extractCpuSeq(c1) & 1n))
    const settled = atomicsLoad(pool, base + half.settled)
    const start = includeLive ? atomicsLoad(pool, base + half.start) : NOT_RUNNING_MICROS
    const registered = includeLive ? atomicsLoad(pool, base + CpuSlotWord.REGISTERED) : 0n
    const c2 = atomicsLoad(pool, base + CpuSlotWord.CTRL)
    if (c1 !== c2) continue
    return computeSlotMicros(
      settled,
      start,
      registered,
      nowMicros,
      includeLive,
      fallbackStartMicros,
      maxTime,
    )
  }
  return SlotReadStatus.EXHAUSTED
}

/**
 * Reset a process row's main CPU slot and secondary count on row reuse (`clearRowWords`).
 * Preserves `rowFoldSeq` (low Int32 word), zeroes `rowSecondaryCount` with a 32-bit store on the
 * high Int32 word, folds any still-`LIVE` settled time into `SLOT_CPU`, and advances `gen` to
 * `FREE` without ever resetting `gen` to `0`.
 */
export function resetMainCpuSlotForReuse(raw: BigInt64Array): void {
  const fold = rowCpuFoldFromRaw(raw)
  const ctrlIdx = PROCESS_CPU_MAIN + CpuSlotWord.CTRL
  let sealedSettled = 0n
  let oldGen = 0n
  for (;;) {
    const cur = atomicsLoad(raw, ctrlIdx)
    oldGen = extractCpuGen(cur)
    if (extractCpuPhase(cur) !== CpuSlotPhase.LIVE) break
    const sealing = packCpuCtrl(oldGen, extractCpuSeq(cur), CpuSlotPhase.SEALING)
    if (atomicsCompareExchange(raw, ctrlIdx, cur, sealing) !== cur) continue
    const half = cpuHalfWords(Number(extractCpuSeq(sealing) & 1n))
    sealedSettled = atomicsLoad(raw, PROCESS_CPU_MAIN + half.settled)
    break
  }
  const nextCtrl = packCpuCtrl(nextCpuGen(oldGen), CPU_SLOT_ZERO, CpuSlotPhase.FREE)
  atomicsAdd(fold, CpuFoldWord.SEQ, CPU_FOLD_SEQ_STEP)
  try {
    if (sealedSettled > CPU_SLOT_ZERO) atomicsAdd(raw, SLOT_CPU, sealedSettled)
    atomicsStore(raw, ctrlIdx, nextCtrl)
    atomicsStore(raw, PROCESS_CPU_MAIN + CpuSlotWord.REGISTERED, CPU_SLOT_ZERO)
    atomicsStore(raw, PROCESS_CPU_MAIN + CpuSlotWord.HALF_0_SETTLED, CPU_SLOT_ZERO)
    atomicsStore(raw, PROCESS_CPU_MAIN + CpuSlotWord.HALF_0_START, NOT_RUNNING_MICROS)
    atomicsStore(raw, PROCESS_CPU_MAIN + CpuSlotWord.HALF_1_SETTLED, CPU_SLOT_ZERO)
    atomicsStore(raw, PROCESS_CPU_MAIN + CpuSlotWord.HALF_1_START, NOT_RUNNING_MICROS)
    atomicsStore(fold, CpuFoldWord.SECONDARY_COUNT, CPU_SECONDARY_COUNT_ZERO)
  } finally {
    atomicsAdd(fold, CpuFoldWord.SEQ, CPU_FOLD_SEQ_STEP)
  }
}
