import {
  NOT_RUNNING_MICROS,
  NS_PER_MICRO,
  startMarkMicros,
  wholeMicrosBigInt,
} from "../../core/control/clock-ticks.js"
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  BigIntConstructor,
  bigIntAsIntN,
  Int32ArrayConstructor,
  NumberConstructor,
  numberIsSafeInteger,
  objectFreeze,
  typedArrayBuffer,
  typedArrayByteOffset,
} from "../intrinsics.ts"
import {
  CPU_SECONDARY_SLOT_WORDS,
  CpuFoldWord,
  directoryCpuRead,
  directoryLiveTypedThreads,
  directoryRow,
  directoryRowCpuFold,
  directorySecondaryCpuPool,
  directorySecondaryCpuPoolUsed,
  phaseToken,
  PROCESS_CHILD_CPU,
  PROCESS_CPU,
  PROCESS_CPU_MAIN,
  PROCESS_EXEC_THREAD_CPU,
  PROCESS_ID,
  PROCESS_KIND,
  ProcessKindWord,
  RowPhase,
  rowCpuFoldInt32Index,
  SLOT_CPU,
} from "./admission.js"
import {
  type BoundCpuSlot,
  clampedSecondaryPoolUsed,
  computeSlotMicros,
  CPU_FOLD_SEQ_STEP,
  CPU_SECONDARY_COUNT_DEC,
  CPU_SECONDARY_COUNT_INC,
  CPU_SLOT_ZERO,
  cpuHalfWords,
  CpuSlotPhase,
  CpuSlotWord,
  extractCpuGen,
  extractCpuPhase,
  extractCpuSeq,
  nextCpuGen,
  packCpuCtrl,
  packOwnerRow,
  packOwnerTid,
  readMainSlotMicros,
  readSecondarySlotMicros,
  rowCpuFoldFromRaw,
  SecondaryMatchMode,
  SlotReadStatus,
} from "./cpu-slots.js"
import {
  identityOf,
  peekDirectoryProcess,
  slotTable,
  slotToken,
  slotWord,
  type DirectoryHandle,
  type SlotTable,
} from "./state.js"

/**
 * CPU time in a process row: finished durations in microseconds, never a timestamp. Workers write
 * only their own two-half ping-pong slot; `ProcessOwner` is the sole finalizer that folds slots
 * into `PROCESS_CPU` and `SLOT_CPU` under per-row `PROCESS_CPU_FOLD_SEQ` seqlocks.
 *
 * A word holds the low 15 bits of the row's pid above 48 bits of time, and stays at its maximum
 * after 8.9 years. Every add checks the pid, so a stale write cannot charge the next process.
 */
const TIME_BITS = 48n
const MAX_TIME = (1n << TIME_BITS) - 1n
const PID_TAG_MASK = 0x7fff
const MAX_FOLD_SEQ_RETRIES = 64
export const MAX_CPU_MICROS = NumberConstructor(MAX_TIME)

const GroupRowStatus = objectFreeze({
  OK: 0,
  COLLECTED: 1,
  RETRY: 2,
} as const)

/** One execution row belonging to a logical process group for `/proc/<pid>/stat` accounting. */
export interface CpuRowSlot {
  readonly slot: number
  readonly pid: number
}

/** Optional typed test seams for deterministic pause-point testing in `foldImageCpuSlot`. */
export interface FoldImageCpuSlotHooks {
  /** Invoked inside `rowFoldSeq` immediately after adding to `PROCESS_CPU` and before `SLOT_CPU`. */
  readonly afterProcessCpuAdd?: () => void
}

/** The word of a process that has used no time. */
export function emptyCpuWord(pid: number): bigint {
  return BigIntConstructor(pid & PID_TAG_MASK) << TIME_BITS
}

/** The microseconds in `word`, or undefined once the row belongs to another process. */
export function cpuMicros(word: bigint, pid: number): number | undefined {
  const used = word - emptyCpuWord(pid)
  return used < 0n || used > MAX_TIME ? undefined : NumberConstructor(used)
}

/** The process a row's CPU words belong to. The bounds are computed once, not at every wait. */
export interface CpuAccount {
  readonly row: BigInt64Array
  readonly empty: bigint
  readonly full: bigint
}

export function cpuAccount(row: BigInt64Array, pid: number): CpuAccount {
  const empty = emptyCpuWord(pid)
  return { row, empty, full: empty + MAX_TIME }
}

function owned(account: CpuAccount, word: bigint): bigint | undefined {
  return word < account.empty || word > account.full ? undefined : word
}

function load(account: CpuAccount, index: number): bigint | undefined {
  return owned(account, atomicsLoad(account.row, index))
}

function update(account: CpuAccount, index: number, next: (word: bigint) => bigint): boolean {
  let before = load(account, index)
  while (before !== undefined) {
    const seen = atomicsCompareExchange(account.row, index, before, next(before))
    if (seen === before) return true
    before = owned(account, seen)
  }
  return false
}

function read(account: CpuAccount, index: number): number | undefined {
  const word = load(account, index)
  return word === undefined ? undefined : NumberConstructor(word - account.empty)
}

function add(account: CpuAccount, index: number, duration: bigint): boolean {
  return update(account, index, (before) => {
    const sum = before + duration
    return sum > account.full ? account.full : sum
  })
}

/** Raw `PROCESS_CPU` word without consulting ping-pong slots (fallback if owner faulted mid-fold). */
export function readRawProcessCpu(account: CpuAccount): number | undefined {
  return read(account, PROCESS_CPU)
}

/**
 * Charge finished microseconds directly to `PROCESS_CPU` and `SLOT_CPU` under per-row seqlock(s).
 * Used by owner/test helpers that credit finished work directly without an active ping-pong slot.
 */
export function chargeCpuTime(account: CpuAccount, machine: BigInt64Array, micros: number): void {
  if (micros <= 0) return
  const duration = BigIntConstructor(micros)
  const sameRow =
    typedArrayBuffer(account.row) === typedArrayBuffer(machine) &&
    typedArrayByteOffset(account.row) === typedArrayByteOffset(machine)
  const machineFold = rowCpuFoldFromRaw(machine)
  const leaderFold = sameRow ? undefined : rowCpuFoldFromRaw(account.row)
  atomicsAdd(machineFold, CpuFoldWord.SEQ, CPU_FOLD_SEQ_STEP)
  if (leaderFold) atomicsAdd(leaderFold, CpuFoldWord.SEQ, CPU_FOLD_SEQ_STEP)
  try {
    if (add(account, PROCESS_CPU, duration)) atomicsAdd(machine, SLOT_CPU, duration)
  } finally {
    if (leaderFold) atomicsAdd(leaderFold, CpuFoldWord.SEQ, CPU_FOLD_SEQ_STEP)
    atomicsAdd(machineFold, CpuFoldWord.SEQ, CPU_FOLD_SEQ_STEP)
  }
}

/**
 * Bind a row's main CPU ping-pong slot (`ProcessOwner` `installMain` and unit tests).
 * If the slot is still `LIVE` (an unretired `exec` predecessor), folds it first using its gen.
 */
export function bindMainCpuSlot(handle: DirectoryHandle, sinceBootMs: number): BoundCpuSlot {
  const raw = directoryRow(handle.directory, handle.slot)
  const ctrlIdx = PROCESS_CPU_MAIN + CpuSlotWord.CTRL
  const existingCtrl = atomicsLoad(raw, ctrlIdx)
  if (extractCpuPhase(existingCtrl) === CpuSlotPhase.LIVE) {
    const predecessor: BoundCpuSlot = {
      words: raw,
      base: PROCESS_CPU_MAIN,
      gen: extractCpuGen(existingCtrl),
      secondary: false,
      poolIndex: -1,
    }
    foldImageCpuSlot(handle, predecessor, sinceBootMs)
  }
  const afterCtrl = atomicsLoad(raw, ctrlIdx)
  const gen = nextCpuGen(extractCpuGen(afterCtrl))
  atomicsStore(raw, PROCESS_CPU_MAIN + CpuSlotWord.HALF_0_SETTLED, CPU_SLOT_ZERO)
  atomicsStore(raw, PROCESS_CPU_MAIN + CpuSlotWord.HALF_0_START, NOT_RUNNING_MICROS)
  atomicsStore(raw, PROCESS_CPU_MAIN + CpuSlotWord.HALF_1_SETTLED, CPU_SLOT_ZERO)
  atomicsStore(raw, PROCESS_CPU_MAIN + CpuSlotWord.HALF_1_START, NOT_RUNNING_MICROS)
  atomicsStore(raw, PROCESS_CPU_MAIN + CpuSlotWord.REGISTERED, startMarkMicros(sinceBootMs))
  atomicsStore(raw, ctrlIdx, packCpuCtrl(gen, CPU_SLOT_ZERO, CpuSlotPhase.LIVE))
  return { words: raw, base: PROCESS_CPU_MAIN, gen, secondary: false, poolIndex: -1 }
}

/**
 * Bind a `FREE` secondary CPU pool slot (`ProcessOwner` `admitThread` and unit tests).
 * Initializes metadata, bumps `SECONDARY_CPU_POOL_USED` and increments `execRow.rowSecondaryCount`
 * strictly before storing `CTRL = LIVE`.
 */
export function bindSecondaryCpuSlot(
  handle: DirectoryHandle,
  logicalPid: number,
  publicTid: number,
  poolIndex: number,
  sinceBootMs: number,
): BoundCpuSlot {
  const pool = directorySecondaryCpuPool(handle.directory)
  const base = poolIndex * CPU_SECONDARY_SLOT_WORDS
  const oldCtrl = atomicsLoad(pool, base + CpuSlotWord.CTRL)
  const gen = nextCpuGen(extractCpuGen(oldCtrl))
  atomicsStore(pool, base + CpuSlotWord.OWNER_ROW, packOwnerRow(handle.pid, handle.slot))
  atomicsStore(pool, base + CpuSlotWord.OWNER_TID, packOwnerTid(logicalPid, publicTid))
  atomicsStore(pool, base + CpuSlotWord.REGISTERED, startMarkMicros(sinceBootMs))
  atomicsStore(pool, base + CpuSlotWord.HALF_0_SETTLED, CPU_SLOT_ZERO)
  atomicsStore(pool, base + CpuSlotWord.HALF_0_START, NOT_RUNNING_MICROS)
  atomicsStore(pool, base + CpuSlotWord.HALF_1_SETTLED, CPU_SLOT_ZERO)
  atomicsStore(pool, base + CpuSlotWord.HALF_1_START, NOT_RUNNING_MICROS)
  raiseSecondaryPoolUsed(handle.directory, poolIndex + 1)
  atomicsAdd(
    directoryRowCpuFold(handle.directory, handle.slot),
    CpuFoldWord.SECONDARY_COUNT,
    CPU_SECONDARY_COUNT_INC,
  )
  atomicsStore(pool, base + CpuSlotWord.CTRL, packCpuCtrl(gen, CPU_SLOT_ZERO, CpuSlotPhase.LIVE))
  return { words: pool, base, gen, secondary: true, poolIndex }
}

/**
 * Move the registration marks of `directory`'s bound slots by `correctionNs`, for an owner whose
 * clock was corrected after it bound them. A mark ahead of the kernel's clock would hide the
 * image's running time until the clock caught up.
 */
export function moveCpuRegistrations(directory: SharedArrayBuffer, correctionNs: bigint): void {
  const micros = correctionNs / NS_PER_MICRO
  const table = slotTable(directory, false)
  for (let slot = 0; slot < table.used; slot++)
    moveRegistration(directoryRow(directory, slot), PROCESS_CPU_MAIN, micros)
  const pool = directorySecondaryCpuPool(directory)
  const used = clampedSecondaryPoolUsed(directory)
  for (let index = 0; index < used; index++)
    moveRegistration(pool, index * CPU_SECONDARY_SLOT_WORDS, micros)
}

function moveRegistration(words: BigInt64Array, base: number, micros: bigint): void {
  if (extractCpuPhase(atomicsLoad(words, base + CpuSlotWord.CTRL)) !== CpuSlotPhase.LIVE) return
  const moved = atomicsLoad(words, base + CpuSlotWord.REGISTERED) + micros
  atomicsStore(
    words,
    base + CpuSlotWord.REGISTERED,
    moved > NOT_RUNNING_MICROS ? moved : startMarkMicros(0),
  )
}

function raiseSecondaryPoolUsed(directory: SharedArrayBuffer, needed: number): void {
  const usedView = directorySecondaryCpuPoolUsed(directory)
  for (;;) {
    const used = atomicsLoad(usedView, 0)
    if (used >= needed) return
    if (atomicsCompareExchange(usedView, 0, used, needed) === used) return
  }
}

function sealSlotForFold(slotRef: BoundCpuSlot): bigint | undefined {
  const ctrlIdx = slotRef.base + CpuSlotWord.CTRL
  for (;;) {
    const cur = atomicsLoad(slotRef.words, ctrlIdx)
    if (extractCpuGen(cur) !== slotRef.gen || extractCpuPhase(cur) !== CpuSlotPhase.LIVE) {
      return undefined
    }
    const sealing = packCpuCtrl(slotRef.gen, extractCpuSeq(cur), CpuSlotPhase.SEALING)
    if (atomicsCompareExchange(slotRef.words, ctrlIdx, cur, sealing) === cur) return sealing
  }
}

function resolveFoldLeader(
  directory: SharedArrayBuffer,
  execSlot: number,
  execPid: number,
  execRaw: BigInt64Array,
): { readonly slot: number; readonly pid: number; readonly raw: BigInt64Array } | undefined {
  const kindWord = atomicsLoad(execRaw, PROCESS_KIND)
  const isThread =
    NumberConstructor(kindWord >> 32n) === execPid &&
    NumberConstructor(bigIntAsIntN(32, kindWord)) === ProcessKindWord.THREAD
  if (!isThread) return { slot: execSlot, pid: execPid, raw: execRaw }
  const logicalWord = atomicsLoad(execRaw, PROCESS_ID)
  if (NumberConstructor(logicalWord >> 32n) !== execPid) return undefined
  const logicalPid = NumberConstructor(bigIntAsIntN(32, logicalWord))
  const leader = peekDirectoryProcess(directory, logicalPid)
  if (!leader) return undefined
  return { slot: leader.slot, pid: leader.pid, raw: directoryRow(directory, leader.slot) }
}

function finishSlotControl(
  slotRef: BoundCpuSlot,
  sealedCtrl: bigint,
  execFold: Int32Array | undefined,
): void {
  const { words, base, gen } = slotRef
  if (!slotRef.secondary) {
    atomicsStore(
      words,
      base + CpuSlotWord.CTRL,
      packCpuCtrl(gen, extractCpuSeq(sealedCtrl), CpuSlotPhase.SEALED),
    )
    return
  }
  atomicsStore(
    words,
    base + CpuSlotWord.CTRL,
    packCpuCtrl(nextCpuGen(gen), CPU_SLOT_ZERO, CpuSlotPhase.FREE),
  )
  atomicsStore(words, base + CpuSlotWord.OWNER_ROW, CPU_SLOT_ZERO)
  atomicsStore(words, base + CpuSlotWord.OWNER_TID, CPU_SLOT_ZERO)
  atomicsStore(words, base + CpuSlotWord.REGISTERED, CPU_SLOT_ZERO)
  atomicsStore(words, base + CpuSlotWord.HALF_0_SETTLED, CPU_SLOT_ZERO)
  atomicsStore(words, base + CpuSlotWord.HALF_0_START, NOT_RUNNING_MICROS)
  atomicsStore(words, base + CpuSlotWord.HALF_1_SETTLED, CPU_SLOT_ZERO)
  atomicsStore(words, base + CpuSlotWord.HALF_1_START, NOT_RUNNING_MICROS)
  if (execFold) atomicsAdd(execFold, CpuFoldWord.SECONDARY_COUNT, CPU_SECONDARY_COUNT_DEC)
}

/**
 * A sealed slot's microseconds once its image stopped at `stopped` on the owner's clock. That clock
 * may not have been compared with the kernel's yet, while the image marked its start on the
 * kernel's: so never less than `/proc` has shown, and otherwise never more than the time since the
 * slot was registered, which the owner's clock measures alone.
 */
function stoppedSlotMicros(
  directory: SharedArrayBuffer,
  slotRef: BoundCpuSlot,
  sealedCtrl: bigint,
  stopped: bigint,
): bigint {
  const { words, base } = slotRef
  const half = cpuHalfWords(extractCpuSeq(sealedCtrl) & 1n)
  const settled = atomicsLoad(words, base + half.settled)
  const start = atomicsLoad(words, base + half.start)
  const registered = atomicsLoad(words, base + CpuSlotWord.REGISTERED)
  const upTo = (now: bigint) =>
    computeSlotMicros(settled, start, registered, now, true, CPU_SLOT_ZERO, MAX_TIME)
  const shown = upTo(atomicsLoad(directoryCpuRead(directory), 0))
  const sinceRegistered = stopped + 1n - registered
  const used = upTo(stopped)
  const measured = used < sinceRegistered ? used : sinceRegistered
  return measured > shown ? measured : shown
}

/**
 * Before `/proc` adds up running time as of `nowMicros`: a fold that seals a slot after this read
 * finds the instant and charges at least as much.
 */
function noteCpuRead(directory: SharedArrayBuffer, nowMicros: bigint): void {
  const last = directoryCpuRead(directory)
  if (nowMicros > atomicsLoad(last, 0)) atomicsStore(last, 0, nowMicros)
}

/**
 * Owner-only finalizer: seals `slotRef` (`LIVE -> SEALING`) gated on `slotRef.gen`, computes its
 * microseconds once, and folds into `PROCESS_CPU`, `SLOT_CPU`, and slot state inside synchronous
 * per-row `PROCESS_CPU_FOLD_SEQ` brackets. Returns folded microseconds (`0` if already folded or
 * superseded by another `gen`).
 */
export function foldImageCpuSlot(
  handle: DirectoryHandle,
  slotRef: BoundCpuSlot,
  sinceBootMs: number,
  hooks?: FoldImageCpuSlotHooks,
): number {
  const sealedCtrl = sealSlotForFold(slotRef)
  if (sealedCtrl === undefined) return 0
  const stopped = wholeMicrosBigInt(sinceBootMs)
  const execRaw = directoryRow(handle.directory, handle.slot)
  const execToken = atomicsLoad(execRaw, 0)
  const execPhase = execToken & 0xffff_ffffn
  const execOwnsRow =
    NumberConstructor(execToken >> 32n) === handle.pid &&
    (execPhase === RowPhase.LIVE || execPhase === RowPhase.RETIRING)
  if (!execOwnsRow) {
    finishSlotControl(slotRef, sealedCtrl, undefined)
    return 0
  }
  const leader = resolveFoldLeader(handle.directory, handle.slot, handle.pid, execRaw)
  const execFold = directoryRowCpuFold(handle.directory, handle.slot)
  const distinctLeader = leader !== undefined && leader.slot !== handle.slot
  const leaderFold = distinctLeader ? directoryRowCpuFold(handle.directory, leader.slot) : undefined
  atomicsAdd(execFold, CpuFoldWord.SEQ, CPU_FOLD_SEQ_STEP)
  if (leaderFold) atomicsAdd(leaderFold, CpuFoldWord.SEQ, CPU_FOLD_SEQ_STEP)
  try {
    // Inside the brackets: a `/proc` read that ends before them is seen, and a later one starts over.
    const finalMicros = stoppedSlotMicros(handle.directory, slotRef, sealedCtrl, stopped)
    if (finalMicros > CPU_SLOT_ZERO && leader !== undefined) {
      add(cpuAccount(leader.raw, leader.pid), PROCESS_CPU, finalMicros)
      hooks?.afterProcessCpuAdd?.()
    }
    if (finalMicros > CPU_SLOT_ZERO) atomicsAdd(execRaw, SLOT_CPU, finalMicros)
    finishSlotControl(slotRef, sealedCtrl, execFold)
    return NumberConstructor(finalMicros)
  } finally {
    if (leaderFold) atomicsAdd(leaderFold, CpuFoldWord.SEQ, CPU_FOLD_SEQ_STEP)
    atomicsAdd(execFold, CpuFoldWord.SEQ, CPU_FOLD_SEQ_STEP)
  }
}

function sumTypedThreadMainSlots(table: SlotTable, leaderSlot: number, leaderPid: number): bigint {
  let sum = 0n
  for (let slot = 0; slot < table.used; slot++) {
    if (slot === leaderSlot) continue
    const id = identityOf(slotToken(table, slot))
    if (id === 0 || slotWord(table, slot, PROCESS_ID, id) !== leaderPid) continue
    const micros = readMainSlotMicros(table, slot, id, 0n, false, 0n, true, MAX_TIME)
    if (micros === SlotReadStatus.COLLECTED) continue
    if (micros === SlotReadStatus.EXHAUSTED) return SlotReadStatus.EXHAUSTED
    sum += micros
  }
  return sum
}

function sumSecondarySlots(
  directory: SharedArrayBuffer,
  matchMode: SecondaryMatchMode,
  matchValue: bigint,
  nowMicros: bigint,
  includeLive: boolean,
  fallbackStartMicros: bigint,
): bigint {
  const poolUsed = clampedSecondaryPoolUsed(directory)
  if (poolUsed === 0) return 0n
  const pool = directorySecondaryCpuPool(directory)
  let sum = 0n
  for (let index = 0; index < poolUsed; index++) {
    const micros = readSecondarySlotMicros(
      pool,
      index,
      nowMicros,
      includeLive,
      fallbackStartMicros,
      matchMode,
      matchValue,
      MAX_TIME,
    )
    if (micros === SlotReadStatus.EXHAUSTED) return SlotReadStatus.EXHAUSTED
    sum += micros
  }
  return sum
}

/**
 * Settled process CPU time in microseconds (`includeLive = false`) bracketed by the leader row's
 * `rowFoldSeq`. Strictly O(1) when `rowSecondaryCount === 0` and `LIVE_TYPED_THREADS === 0`.
 * Returns `undefined` when the leader is collected or on bounded retry exhaustion.
 */
export function processCpuTime(
  directory: SharedArrayBuffer,
  leaderSlot: number,
  leaderPid: number,
): number | undefined {
  const table = slotTable(directory, false)
  const int32s = new Int32ArrayConstructor(directory)
  const liveTypedView = directoryLiveTypedThreads(directory)
  const foldBase = rowCpuFoldInt32Index(leaderSlot)
  const liveLeaderToken = phaseToken(leaderPid, RowPhase.LIVE)
  const leaderCpuIndex = table.base + leaderSlot * table.stride + PROCESS_CPU
  const logicalPidBig = BigIntConstructor(leaderPid >>> 0)
  for (let attempt = 0; attempt < MAX_FOLD_SEQ_RETRIES; attempt++) {
    if (slotToken(table, leaderSlot) !== liveLeaderToken) return undefined
    const seq1 = atomicsLoad(int32s, foldBase + CpuFoldWord.SEQ)
    if ((seq1 & 1) !== 0) continue
    const baseMicros = cpuMicros(atomicsLoad(table.words, leaderCpuIndex), leaderPid)
    if (baseMicros === undefined) return undefined
    const mainMicros = readMainSlotMicros(
      table,
      leaderSlot,
      leaderPid,
      0n,
      false,
      0n,
      true,
      MAX_TIME,
    )
    if (mainMicros === SlotReadStatus.COLLECTED) return undefined
    if (mainMicros === SlotReadStatus.EXHAUSTED) continue
    let total = BigIntConstructor(baseMicros) + mainMicros
    const secCount = atomicsLoad(int32s, foldBase + CpuFoldWord.SECONDARY_COUNT)
    const liveTyped = atomicsLoad(liveTypedView, 0)
    if (liveTyped > 0) {
      const typedMicros = sumTypedThreadMainSlots(table, leaderSlot, leaderPid)
      if (typedMicros === SlotReadStatus.EXHAUSTED) continue
      total += typedMicros
    }
    if (secCount > 0 || liveTyped > 0) {
      const secMicros = sumSecondarySlots(
        directory,
        SecondaryMatchMode.LOGICAL_PID,
        logicalPidBig,
        0n,
        false,
        0n,
      )
      if (secMicros === SlotReadStatus.EXHAUSTED) continue
      total += secMicros
    }
    if (slotToken(table, leaderSlot) !== liveLeaderToken) return undefined
    if (atomicsLoad(int32s, foldBase + CpuFoldWord.SEQ) !== seq1) continue
    return NumberConstructor(total > MAX_TIME ? MAX_TIME : total)
  }
  return undefined
}

/** The time of the children this process waited for, and of those they waited for. */
export function childrenCpuTime(account: CpuAccount): number | undefined {
  return read(account, PROCESS_CHILD_CPU)
}

/** Credit a collected child's time to its parent. A parent that is gone gets nothing. */
export function creditChildCpuTime(account: CpuAccount, micros: number): void {
  if (micros > 0) add(account, PROCESS_CHILD_CPU, BigIntConstructor(micros))
}

/**
 * What `waitid(WUSAGE)` and `collectWaitedChild` report: settled process time (`includeLive = false`)
 * plus waited children's time. Falls back to raw `PROCESS_CPU` if the row is still `LIVE` with a
 * stuck-odd `rowFoldSeq` after an owner fault.
 */
export function waitedCpuTime(directory: SharedArrayBuffer, slot: number, pid: number): number {
  const raw = directoryRow(directory, slot)
  const account = cpuAccount(raw, pid)
  const children = childrenCpuTime(account) ?? 0
  const own = processCpuTime(directory, slot, pid)
  if (own !== undefined) return own + children
  if (atomicsLoad(raw, 0) !== phaseToken(pid, RowPhase.LIVE)) return children
  return (readRawProcessCpu(account) ?? 0) + children
}

function sumGroupRowSlots(
  table: SlotTable,
  int32s: Int32Array,
  leaderSlot: number,
  leaderPid: number,
  cpuRowSlots: readonly CpuRowSlot[],
  nowMicros: bigint,
  fallbackStartMicros: bigint,
): {
  readonly status: (typeof GroupRowStatus)[keyof typeof GroupRowStatus]
  readonly micros: bigint
  readonly anySecondary: boolean
} {
  let micros = 0n
  let anySecondary = false
  for (const rowSlot of cpuRowSlots) {
    const main = readMainSlotMicros(
      table,
      rowSlot.slot,
      rowSlot.pid,
      nowMicros,
      true,
      fallbackStartMicros,
      true,
      MAX_TIME,
    )
    if (main === SlotReadStatus.EXHAUSTED) {
      return { status: GroupRowStatus.RETRY, micros: 0n, anySecondary: false }
    }
    if (main === SlotReadStatus.COLLECTED) {
      if (rowSlot.slot === leaderSlot && rowSlot.pid === leaderPid) {
        return { status: GroupRowStatus.COLLECTED, micros: 0n, anySecondary: false }
      }
      continue
    }
    micros += main
    if (
      slotToken(table, rowSlot.slot) === phaseToken(rowSlot.pid, RowPhase.LIVE) &&
      atomicsLoad(int32s, rowCpuFoldInt32Index(rowSlot.slot) + CpuFoldWord.SECONDARY_COUNT) > 0
    ) {
      anySecondary = true
    }
  }
  return { status: GroupRowStatus.OK, micros, anySecondary }
}

/**
 * `/proc/<pid>/stat` CPU total in microseconds (`includeLive = true`) inside one
 * `leaderRow.rowFoldSeq` bracket. Preserves open stretches across `SIGKILL` and lane detach.
 */
export function readGroupCpuMicros(
  directory: SharedArrayBuffer,
  leaderSlot: number,
  leaderPid: number,
  cpuRowSlots: readonly CpuRowSlot[],
  nowMicros: bigint,
  fallbackStartMicros: bigint,
): number {
  noteCpuRead(directory, nowMicros)
  const table = slotTable(directory, false)
  const int32s = new Int32ArrayConstructor(directory)
  const foldBase = rowCpuFoldInt32Index(leaderSlot)
  const liveLeaderToken = phaseToken(leaderPid, RowPhase.LIVE)
  const leaderCpuIndex = table.base + leaderSlot * table.stride + PROCESS_CPU
  const logicalPidBig = BigIntConstructor(leaderPid >>> 0)
  for (let attempt = 0; attempt < MAX_FOLD_SEQ_RETRIES; attempt++) {
    if (slotToken(table, leaderSlot) !== liveLeaderToken) return 0
    const seq1 = atomicsLoad(int32s, foldBase + CpuFoldWord.SEQ)
    if ((seq1 & 1) !== 0) continue
    const baseMicros = cpuMicros(atomicsLoad(table.words, leaderCpuIndex), leaderPid)
    if (baseMicros === undefined) return 0
    const rowsResult = sumGroupRowSlots(
      table,
      int32s,
      leaderSlot,
      leaderPid,
      cpuRowSlots,
      nowMicros,
      fallbackStartMicros,
    )
    if (rowsResult.status === GroupRowStatus.COLLECTED) return 0
    if (rowsResult.status === GroupRowStatus.RETRY) continue
    let total = BigIntConstructor(baseMicros) + rowsResult.micros
    if (rowsResult.anySecondary) {
      const secMicros = sumSecondarySlots(
        directory,
        SecondaryMatchMode.LOGICAL_PID,
        logicalPidBig,
        nowMicros,
        true,
        fallbackStartMicros,
      )
      if (secMicros === SlotReadStatus.EXHAUSTED) continue
      total += secMicros
    }
    if (slotToken(table, leaderSlot) !== liveLeaderToken) return 0
    if (atomicsLoad(int32s, foldBase + CpuFoldWord.SEQ) !== seq1) continue
    return NumberConstructor(total > MAX_TIME ? MAX_TIME : total)
  }
  return cpuMicros(atomicsLoad(table.words, leaderCpuIndex), leaderPid) ?? 0
}

function readOneSlotCpu(
  directory: SharedArrayBuffer,
  table: SlotTable,
  int32s: Int32Array,
  slot: number,
  nowMicros: bigint,
  includeLive: boolean,
): number {
  const foldBase = rowCpuFoldInt32Index(slot)
  const slotCpuIndex = table.base + slot * table.stride + SLOT_CPU
  const slotBig = BigIntConstructor(slot >>> 0)
  for (let attempt = 0; attempt < MAX_FOLD_SEQ_RETRIES; attempt++) {
    const seq1 = atomicsLoad(int32s, foldBase + CpuFoldWord.SEQ)
    if ((seq1 & 1) !== 0) continue
    let used = atomicsLoad(table.words, slotCpuIndex)
    const mainMicros = readMainSlotMicros(
      table,
      slot,
      0,
      nowMicros,
      includeLive,
      0n,
      false,
      MAX_TIME,
    )
    if (mainMicros === SlotReadStatus.EXHAUSTED) continue
    used += mainMicros
    if (atomicsLoad(int32s, foldBase + CpuFoldWord.SECONDARY_COUNT) > 0) {
      const secMicros = sumSecondarySlots(
        directory,
        SecondaryMatchMode.EXEC_SLOT,
        slotBig,
        nowMicros,
        includeLive,
        0n,
      )
      if (secMicros === SlotReadStatus.EXHAUSTED) continue
      used += secMicros
    }
    if (atomicsLoad(int32s, foldBase + CpuFoldWord.SEQ) !== seq1) continue
    return NumberConstructor(used)
  }
  return NumberConstructor(atomicsLoad(table.words, slotCpuIndex))
}

function accumulateSlotCpu(
  directory: SharedArrayBuffer,
  totals: number[],
  cpus: number | undefined,
  nowMicros: bigint,
  includeLive: boolean,
): void {
  const table = slotTable(directory, false)
  const int32s = new Int32ArrayConstructor(directory)
  for (let slot = 0; slot < table.used; slot++) {
    const used = readOneSlotCpu(directory, table, int32s, slot, nowMicros, includeLive)
    const cpu = cpus === undefined ? slot : slot % cpus
    totals[cpu] = (totals[cpu] ?? 0) + used
  }
}

/**
 * Microseconds of every slot ever used, including live/sealing ping-pong stretches when `nowMicros`
 * is provided. Each row is bracketed independently on its own `rowFoldSeq`.
 */
export function addSlotCpu(
  directory: SharedArrayBuffer,
  totals: number[],
  cpus?: number,
  nowMicros = 0n,
): void {
  noteCpuRead(directory, nowMicros)
  accumulateSlotCpu(directory, totals, cpus, nowMicros, true)
}

/**
 * Non-throwing settled-only slot CPU fold for root retirement (`setDirectory(root, null)`).
 * Falls back to raw `SLOT_CPU` if a row's `rowFoldSeq` is stuck odd after an owner fault.
 */
export function addSlotCpuSettled(directory: SharedArrayBuffer, totals: number[]): void {
  accumulateSlotCpu(directory, totals, undefined, 0n, false)
}

/**
 * The thread whose exec won leaves its time for the new program's main thread, and a program that
 * goes to sleep leaves it for the Worker that wakes it. The time comes from the caller's Worker, so
 * anything but a whole count of microseconds leaves nothing.
 */
export function handOverThreadCpuTime(account: CpuAccount, micros: number): void {
  if (!numberIsSafeInteger(micros) || micros < 0) return
  const next = account.empty + BigIntConstructor(micros > MAX_CPU_MICROS ? MAX_CPU_MICROS : micros)
  update(account, PROCESS_EXEC_THREAD_CPU, () => next)
}

/** The time the previous program's calling thread had used. Zero for a process that never execed. */
export function inheritedThreadCpuTime(account: CpuAccount): number {
  return read(account, PROCESS_EXEC_THREAD_CPU) ?? 0
}
