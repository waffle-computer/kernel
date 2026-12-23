import { MAX_PROCESS_THREADS, MAX_RUNTIME_THREADS } from "../../core/control/thread-limits.ts"
import { packedControl } from "../control.ts"
import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  BigInt64ArrayConstructor,
  BigIntConstructor,
  Int32ArrayConstructor,
  numberIsInteger,
  objectFreeze,
  sharedArrayBufferByteLength,
  Uint32ArrayConstructor,
} from "../intrinsics.ts"
import { START_DIAGNOSTIC_WORDS } from "../start-diagnostic.ts"
import { ProcessErrno, ProcessError } from "../types.ts"

/* The directory is a header, then one row per process slot, then one row per job slot,
 * then the fixed secondary CPU pool, then the fixed 16-slot start-diagnostic tail pool. */
export const HEADER_BYTES = 56
/** Bytes of one BigInt64 word, in the header and in every row. */
export const WORD_BYTES = 8
/** BigInt64 words before the first row. */
export const HEADER_WORDS = HEADER_BYTES / WORD_BYTES
/** Header Int32 word at byte 0: seqlock bumped before (even -> odd) and after (odd -> even)
 * every process-owner membership write so lock-free readers always see a coherent snapshot. */
export const MEMBERSHIP_SEQ_OFFSET = 0
/** Header Int32 word bumped and notified on every change that a waiter may care about. */
const WAKE_OFFSET = 4
/** Header BigInt64 word holding the directory's random identity, written once at creation. */
const DOMAIN_OFFSET = 8
/** Header BigInt64 word packing the active, reserved and intent admission counts. */
const ADMISSION_OFFSET = 16
/** Header BigInt64 word whose low and high halves are one past the highest process and job slot
 * ever claimed. Both halves only grow. */
export const SLOTS_USED = 3
/** Header Int32 word at byte 32: immutable orphan-reaper PID (`0` in library mode, `1` in boot mode). */
const BOOT_REAPER_OFFSET = 32
/** Header Int32 word at byte 36: monotonic high-water mark (`0 .. MAX_RUNTIME_THREADS`) of the secondary CPU pool. */
const SECONDARY_CPU_POOL_USED_OFFSET = 36
/** Header Int32 word at byte 40: count of currently live `processKind: "thread"` rows in this directory. */
const LIVE_TYPED_THREADS_OFFSET = 40
/** Header BigInt64 word at byte 48: when `/proc` last read running time here, in microseconds since
 * boot on the filesystem kernel's clock. */
const CPU_READ_OFFSET = 48
/** Int32 cells of one process's signal state, stored in `ProcessRow.SIGNAL_STATE`. */
export const SIGNAL_STATE_WORDS = 65

/** Word indexes of a process row. Word 0 is the row token. SLOT_CPU outlives the PID. */
export const ProcessRow = objectFreeze({
  PARENT: 1,
  JOB: 2,
  INTERRUPT: 3,
  REQUESTED_SIGNAL: 4,
  OUTCOME: 5,
  SIGNAL_STATE: 6,
  CONFIRMED: 71,
  JOB_CONFIRMED: 72,
  CONTROL_PARENT: 73,
  ROOT: 74,
  JOB_SLOT: 75,
  TERMINAL_ADMISSION: 76,
  TERMINAL_STOPPED: 77,
  NATIVE_RETURN: 78,
  DIAGNOSTIC_SLOT: 79,
} as const)
/** Low bits of an outcome word: 0 while the process runs, its exit kind once it has exited. */
export const OUTCOME_TAG_MASK = 3n
/** Tag values packed into the low two bits (`OUTCOME_TAG_MASK`) of `ProcessRow.OUTCOME`. */
export const OutcomeTag = objectFreeze({
  LIVE: 0n,
  EXITED: 1n,
  SIGNALED: 2n,
  START_FAILED: 3n,
} as const)
/** Values stored in `ProcessRow.DIAGNOSTIC_SLOT` (packed with the row's PID tag). */
export const DiagnosticSlotState = objectFreeze({
  PENDING: 0,
  COMPLETE_EMPTY: -1,
  SLOT_INDEX_BASE: 1,
} as const)
/** Values stored in `DIAGNOSTIC_POOL_CLAIMS` (`0n` free, `packedControl(pid, CLAIMED)` busy). */
export const DiagnosticPoolClaim = objectFreeze({
  FREE: 0n,
  CLAIMED: 1,
} as const)
/** Values stored in cell 0 of a diagnostic pool slot (packed with the row's PID tag). */
export const DiagnosticCellHead = objectFreeze({
  WRITING: -1,
  SETTLING: 0,
  LENGTH_BASE: 1,
  CLEARED: 0n,
} as const)
/** Word indexes of a job row. Word 0 is the row token. */
export const JobRow = objectFreeze({
  OWNER: 1,
  LEADER: 2,
  OUTCOME: 3,
  PENDING: 4,
  FOREGROUND: 5,
  CONTROL_PARENT: 6,
  ROOT: 7,
  LIFETIME: 8,
  RETIREMENT: 9,
} as const)
/** Low half of a row token: where the row is in its life. */
export const RowPhase = objectFreeze({
  LIVE: 1n,
  RESERVED: 2n,
  RETIRING: 3n,
  COLLECTED: 4n,
} as const)
/** Row token of an unclaimed row. */
export const ROW_FREE = 0n
/** Row token of `id` in `phase`: the id in the high half, packed with captured intrinsics only. */
export function phaseToken(id: number, phase: bigint): bigint {
  return (BigIntConstructor(id) << 32n) | phase
}
/** Values of a job row's lifetime word. */
export const JobLifetimeWord = objectFreeze({
  INDEPENDENT: 0,
  CALLER_FATAL: 1,
  SETTLED: 2,
  CLOSING: 3,
} as const)
/** Words of a process observation lifetime cell: the directory domain, then the observation state. */
export const ObservationWord = objectFreeze({ DOMAIN: 0, STATE: 1 } as const)
export const ObservationState = objectFreeze({ ACTIVE: 1, TERMINATED: 2 } as const)
export const PROCESS_ID = ProcessRow.DIAGNOSTIC_SLOT + 1
export const PROCESS_PARENT = PROCESS_ID + 1
export const PROCESS_KIND = PROCESS_ID + 2
/** Values of the `PROCESS_KIND` word. */
export const ProcessKindWord = objectFreeze({ LEADER: 0, THREAD: 1 } as const)
export const IMAGE_ADMISSION = PROCESS_ID + 3
// POSIX membership: logical pids of the process group and session leaders.
// Only proc/owner/ writes them; guests only read them for getpgid and getsid.
export const PROCESS_PGID = PROCESS_ID + 4
export const PROCESS_SID = PROCESS_ID + 5
// Set to 1 by proc/owner/ when exec-commit succeeds; zeroed automatically on row reuse.
export const PROCESS_EXEC_COMMITTED = PROCESS_ID + 6
/** Row-backed release witness for active ADMISSION_WORD ownership: packedControl(pid, 0 | 1). */
export const STAMP_WITNESS = PROCESS_ID + 7
/** Per-row job-stop control word written by proc/owner/: 0 = running, else (sig & 0x7f) | (token << 7). */
export const PROCESS_JOB_STOP = PROCESS_ID + 8
/** Per-row job-stop quiescence ack written by worker: 0 = running, token = parked, -1 = native futex. */
export const PROCESS_JOB_STOP_ACK = PROCESS_ID + 9
/** ProcessOwner-owned SIGCHLD flags: `SigchldFlags.NOCLDSTOP | SigchldFlags.NOCLDWAIT`. Zeroed on exec and row reuse. */
export const PROCESS_SIGCHLD_FLAGS = PROCESS_ID + 10
/** ProcessOwner-owned tear-free 64-bit SIGCHLD info word: `(si_pid << 20) | (si_code << 16) | si_status`. */
export const PROCESS_SIGCHLD_INFO = PROCESS_ID + 11
/** SIGCHLD info word of a row that has reported no child state change. */
export const NO_SIGCHLD_INFO = 0n
/** The process arbiter (`proc/directory/arbiter.ts`): `RUNNING`, `EXECING(tid)` or `EXITING`. Zeroed on row reuse. */
export const PROCESS_ARBITER = PROCESS_ID + 12
/**
 * The logical process's run state, a `RunState` value. Only `publishRunState` in
 * `proc/owner/stop.ts` writes it, on the anchor row. Zeroed (`RUNNING`) on row reuse.
 */
export const PROCESS_RUN_STATE = PROCESS_ID + 13
/**
 * The filesystem context key the image on this row runs in, written by the owner turn that binds
 * it: spawn and fork commit, exec commit, root registration, and a fork child that exits without
 * exec, which names its own retired context. Every publication writes it, as
 * `NO_CONTEXT` for a row that names none. A change of this word marks a new image for `/proc`
 * readers.
 */
export const PROCESS_CONTEXT = PROCESS_ID + 14
/** The `PROCESS_CONTEXT` value of a row that names no filesystem context. */
export const NO_CONTEXT = 0
/** PID, image field and linear pages. The first image starts at zero on row publication. */
export const PROCESS_MEMORY_PAGES = PROCESS_ID + 15
/** One plus the controlling PTY slot. The zero value on publication means no terminal. */
export const PROCESS_CTTY = PROCESS_MEMORY_PAGES + 1
/** CPU time of this process, of its waited children, and what a thread left at an exec or sleep. */
export const PROCESS_CPU = PROCESS_CTTY + 1
export const PROCESS_CHILD_CPU = PROCESS_CPU + 1
export const PROCESS_EXEC_THREAD_CPU = PROCESS_CHILD_CPU + 1
/** Machine accounting for this slot across *all* occupants, in microseconds. Never cleared on reuse. */
export const SLOT_CPU = PROCESS_EXEC_THREAD_CPU + 1
/** Secondary images share the process row. Each has one owner-published task id. */
export const PROCESS_THREAD_IDS = SLOT_CPU + 1
export const NO_THREAD = 0
/**
 * Per-row CPU fold seqlock (low Int32 word, `+0` bytes) and live secondary CPU slot count
 * (high Int32 word, `+4` bytes). Accessed only via 32-bit Int32 views.
 */
export const PROCESS_CPU_FOLD_SEQ = PROCESS_THREAD_IDS + MAX_PROCESS_THREADS
/** Main image two-half ping-pong CPU slot (6 BigInt64 words = 48 bytes). */
export const PROCESS_CPU_MAIN = PROCESS_CPU_FOLD_SEQ + 1
export const CPU_MAIN_SLOT_WORDS = 6
export const CPU_SECONDARY_SLOT_WORDS = 8
export const SECONDARY_CPU_POOL_SLOTS = MAX_RUNTIME_THREADS
export const SECONDARY_CPU_POOL_BYTES =
  SECONDARY_CPU_POOL_SLOTS * CPU_SECONDARY_SLOT_WORDS * WORD_BYTES
export const DIAGNOSTIC_POOL_SLOTS = 16
export const DIAGNOSTIC_POOL_CLAIMS_BYTES = DIAGNOSTIC_POOL_SLOTS * WORD_BYTES
export const DIAGNOSTIC_POOL_SLOT_BYTES = START_DIAGNOSTIC_WORDS * WORD_BYTES
export const DIAGNOSTIC_POOL_SLOTS_BYTES = DIAGNOSTIC_POOL_SLOTS * DIAGNOSTIC_POOL_SLOT_BYTES
export const DIAGNOSTIC_POOL_BYTES = DIAGNOSTIC_POOL_CLAIMS_BYTES + DIAGNOSTIC_POOL_SLOTS_BYTES
const DIRECTORY_TAIL_BYTES = SECONDARY_CPU_POOL_BYTES + DIAGNOSTIC_POOL_BYTES
export const PROCESS_WORDS = PROCESS_CPU_MAIN + CPU_MAIN_SLOT_WORDS

/** Int32 word offsets inside `PROCESS_CPU_FOLD_SEQ`. */
export const CpuFoldWord = objectFreeze({
  SEQ: 0,
  SECONDARY_COUNT: 1,
} as const)

/** Values of `PROCESS_RUN_STATE`. An exited process's state comes from its outcome instead. */
export const RunState = objectFreeze({
  RUNNING: 0,
  /** A job-control stop that not every image has acknowledged yet. */
  SLEEPING: 1,
  /** A completed job stop. */
  STOPPED: 2,
} as const)
export type RunState = (typeof RunState)[keyof typeof RunState]
export const JOB_WORDS = 10
/** Each unit of capacity is one process row and one job row. */
const SLOT_BYTES = (PROCESS_WORDS + JOB_WORDS) * WORD_BYTES

export const SigchldFlags = objectFreeze({
  NONE: 0,
  NOCLDSTOP: 1 << 0,
  NOCLDWAIT: 1 << 1,
} as const)

export const SigchldCode = objectFreeze({
  SI_USER: 0,
  CLD_EXITED: 1,
  CLD_KILLED: 2,
  CLD_DUMPED: 3,
  CLD_TRAPPED: 4,
  CLD_STOPPED: 5,
  CLD_CONTINUED: 6,
} as const)

export interface SigchldInfo {
  readonly pid: number
  readonly code: number
  readonly status: number
}

export function packSigchldInfo(info: SigchldInfo): bigint {
  return (
    (BigIntConstructor(info.pid >>> 0) << 20n) |
    (BigIntConstructor(info.code & 0xf) << 16n) |
    BigIntConstructor(info.status & 0xffff)
  )
}

export function unpackSigchldInfo(word: bigint): SigchldInfo {
  return {
    pid: Number((word >> 20n) & 0xffffffffn) | 0,
    code: Number((word >> 16n) & 0xfn),
    status: Number(word & 0xffffn),
  }
}

const ACTIVE_MASK = 0xffffn
const RESERVED_SHIFT = 16n
const RESERVED_MASK = 0xffffn
const RESERVED_STEP = 1n << RESERVED_SHIFT
const INTENT_SHIFT = 32n
const INTENT_STEP = 1n << INTENT_SHIFT

export const DIRECTORY_MAX_ACTIVE = 0xffffn
export const DIRECTORY_MAX_RESERVED = 0xffffn
export const DIRECTORY_MAX_INTENT = 0x7fffffffn

export function directoryBytes(capacity: number): number {
  return HEADER_BYTES + capacity * SLOT_BYTES + DIRECTORY_TAIL_BYTES
}

export function directoryCapacity(directory: SharedArrayBuffer): number {
  const capacity =
    (sharedArrayBufferByteLength(directory) - HEADER_BYTES - DIRECTORY_TAIL_BYTES) / SLOT_BYTES
  if (!numberIsInteger(capacity) || capacity < 1) throw new TypeError("invalid process directory")
  return capacity
}

/** Byte offsets of the fixed 16-slot start-diagnostic tail pool within one directory SAB. */
export interface DiagnosticPoolDescriptor {
  readonly buffer: SharedArrayBuffer
  readonly claimsByteOffset: number
  readonly slotsByteOffset: number
}

/** Compute the directory's diagnostic pool descriptor using captured intrinsics only. */
export function directoryDiagnosticPoolOffsets(
  directory: SharedArrayBuffer,
): DiagnosticPoolDescriptor {
  const capacity = directoryCapacity(directory)
  const claimsByteOffset = HEADER_BYTES + capacity * SLOT_BYTES + SECONDARY_CPU_POOL_BYTES
  return {
    buffer: directory,
    claimsByteOffset,
    slotsByteOffset: claimsByteOffset + DIAGNOSTIC_POOL_CLAIMS_BYTES,
  }
}

/** Directory-wide 16-word diagnostic pool claim table (`0n` free, `packedControl(pid, 1)` busy). */
export function directoryDiagnosticPoolClaims(directory: SharedArrayBuffer): BigInt64Array {
  const { claimsByteOffset } = directoryDiagnosticPoolOffsets(directory)
  return new BigInt64ArrayConstructor(directory, claimsByteOffset, DIAGNOSTIC_POOL_SLOTS)
}

/** View over one 1,025-word diagnostic pool slot (`0 .. DIAGNOSTIC_POOL_SLOTS - 1`). */
export function directoryDiagnosticPoolSlot(
  directory: SharedArrayBuffer,
  slotIndex: number,
): BigInt64Array {
  if (!numberIsInteger(slotIndex) || slotIndex < 0 || slotIndex >= DIAGNOSTIC_POOL_SLOTS)
    throw new TypeError("invalid diagnostic pool slot")
  const { slotsByteOffset } = directoryDiagnosticPoolOffsets(directory)
  return new BigInt64ArrayConstructor(
    directory,
    slotsByteOffset + slotIndex * DIAGNOSTIC_POOL_SLOT_BYTES,
    START_DIAGNOSTIC_WORDS,
  )
}

/** Header Int32 view for `SECONDARY_CPU_POOL_USED` (`0 .. MAX_RUNTIME_THREADS`). */
export function directorySecondaryCpuPoolUsed(directory: SharedArrayBuffer): Int32Array {
  return new Int32ArrayConstructor(directory, SECONDARY_CPU_POOL_USED_OFFSET, 1)
}

/** Header Int32 view for `LIVE_TYPED_THREADS` (count of live `processKind: "thread"` rows). */
export function directoryLiveTypedThreads(directory: SharedArrayBuffer): Int32Array {
  return new Int32ArrayConstructor(directory, LIVE_TYPED_THREADS_OFFSET, 1)
}

/** Header BigInt64 view of when `/proc` last read this directory's running time. */
export function directoryCpuRead(directory: SharedArrayBuffer): BigInt64Array {
  return new BigInt64ArrayConstructor(directory, CPU_READ_OFFSET, 1)
}

/** Directory-wide fixed 64-slot secondary thread CPU pool (8 BigInt64 words per slot). */
export function directorySecondaryCpuPool(directory: SharedArrayBuffer): BigInt64Array {
  const capacity = directoryCapacity(directory)
  return new BigInt64ArrayConstructor(
    directory,
    HEADER_BYTES + capacity * SLOT_BYTES,
    SECONDARY_CPU_POOL_SLOTS * CPU_SECONDARY_SLOT_WORDS,
  )
}

/** Per-row 2-element Int32 view over `PROCESS_CPU_FOLD_SEQ` (`[rowFoldSeq, rowSecondaryCount]`). */
export function directoryRowCpuFold(directory: SharedArrayBuffer, slot: number): Int32Array {
  const capacity = directoryCapacity(directory)
  if (!numberIsInteger(slot) || slot < 0 || slot >= capacity)
    throw new TypeError("invalid process directory slot")
  return new Int32ArrayConstructor(
    directory,
    HEADER_BYTES + (slot * PROCESS_WORDS + PROCESS_CPU_FOLD_SEQ) * WORD_BYTES,
    2,
  )
}

/** Int32 index of `row[slot]`'s `PROCESS_CPU_FOLD_SEQ` low word in a directory-wide `Int32Array`. */
export function rowCpuFoldInt32Index(slot: number): number {
  return (HEADER_WORDS + slot * PROCESS_WORDS + PROCESS_CPU_FOLD_SEQ) * 2
}

export function directoryRow(
  directory: SharedArrayBuffer,
  slot: number,
  job = false,
): BigInt64Array {
  const capacity = directoryCapacity(directory)
  if (!numberIsInteger(slot) || slot < 0 || slot >= capacity)
    throw new TypeError("invalid process directory slot")
  return new BigInt64ArrayConstructor(
    directory,
    HEADER_BYTES +
      (job ? capacity * PROCESS_WORDS + slot * JOB_WORDS : slot * PROCESS_WORDS) * WORD_BYTES,
    job ? JOB_WORDS : PROCESS_WORDS,
  )
}

export function directoryWake(directory: SharedArrayBuffer): Int32Array {
  return new Int32ArrayConstructor(directory, WAKE_OFFSET, 1)
}

/** Immutable orphan-reaper PID written once at directory creation (`0` library, `1` booted). */
export function directoryReaperPid(directory: SharedArrayBuffer): number {
  return atomicsLoad(new Int32ArrayConstructor(directory, BOOT_REAPER_OFFSET, 1), 0)
}

/** Write the immutable orphan-reaper PID once at directory creation. */
export function setDirectoryReaperPid(directory: SharedArrayBuffer, reaperPid: number): void {
  atomicsStore(new Int32ArrayConstructor(directory, BOOT_REAPER_OFFSET, 1), 0, reaperPid)
}

/** True only for an invisible page-only command root in library mode (`reaperPid === 0`). */
export function isSyntheticRootRow(
  directory: SharedArrayBuffer,
  row: { readonly parentPid: number },
): boolean {
  return row.parentPid === 0 && directoryReaperPid(directory) === 0
}

export function directoryDomain(directory: SharedArrayBuffer): bigint {
  return atomicsLoad(new BigInt64ArrayConstructor(directory, DOMAIN_OFFSET, 1), 0)
}

/** The domain word as its two Uint32 halves. */
export function directoryDomainWords(directory: SharedArrayBuffer): Uint32Array {
  return new Uint32ArrayConstructor(directory, DOMAIN_OFFSET, 2)
}

/** The domain as the string that keys a directory in host maps. */
export function directoryDomainId(directory: SharedArrayBuffer): string {
  const words = directoryDomainWords(directory)
  return `${words[0]}:${words[1]}`
}

export function wakeDirectory(directory: SharedArrayBuffer): void {
  const wake = directoryWake(directory)
  atomicsAdd(wake, 0, 1)
  atomicsNotify(wake, 0)
}

function admissionWord(directory: SharedArrayBuffer): BigInt64Array {
  return new BigInt64ArrayConstructor(directory, ADMISSION_OFFSET, 1)
}

function admissionActive(word: bigint): bigint {
  return word & ACTIVE_MASK
}

function admissionReserved(word: bigint): bigint {
  return (word >> RESERVED_SHIFT) & RESERVED_MASK
}

function admissionIntent(word: bigint): bigint {
  return word >> INTENT_SHIFT
}

/** True when ADMISSION_WORD is idle and permanently saturated with zero live fork reservations. */
export function isDirectoryAdmissionExhausted(version: bigint): boolean {
  return (
    version >= 0n &&
    admissionActive(version) === 0n &&
    admissionReserved(version) === 0n &&
    admissionIntent(version) === DIRECTORY_MAX_INTENT
  )
}

/** Acquire one unreserved active unit in ADMISSION_WORD, enforcing both capacity invariants. */
export function stampDirectoryAdmission(directory: SharedArrayBuffer): BigInt64Array {
  const word = admissionWord(directory)
  for (;;) {
    const before = atomicsLoad(word, 0)
    if (before < 0n)
      throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
    const active = admissionActive(before)
    const reserved = admissionReserved(before)
    const intent = admissionIntent(before)
    if (intent + reserved >= DIRECTORY_MAX_INTENT || active + reserved >= DIRECTORY_MAX_ACTIVE)
      throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
    if (atomicsCompareExchange(word, 0, before, before + INTENT_STEP + 1n) === before) return word
  }
}

/** Release one unarmed active unit acquired by `stampDirectoryAdmission` before witness arming. */
export function releaseUnarmedDirectoryActive(directory: SharedArrayBuffer): void {
  atomicsAdd(admissionWord(directory), 0, -1n)
  wakeDirectory(directory)
}

/** Stamp before spawn preparation can hide a reservation from the page owner. */
export function beginDirectoryAdmission(directory: SharedArrayBuffer): () => void {
  const word = stampDirectoryAdmission(directory)
  let active = true
  return () => {
    if (!active) return
    active = false
    atomicsAdd(word, 0, -1n)
    wakeDirectory(directory)
  }
}

/** Reserve one exclusive terminal admission credit for a Phase 1 fork child. */
export function reserveDirectoryTerminalCredit(directory: SharedArrayBuffer): void {
  const word = admissionWord(directory)
  for (;;) {
    const before = atomicsLoad(word, 0)
    if (before < 0n)
      throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
    const active = admissionActive(before)
    const reserved = admissionReserved(before)
    const intent = admissionIntent(before)
    if (
      intent + reserved >= DIRECTORY_MAX_INTENT ||
      active + reserved >= DIRECTORY_MAX_ACTIVE ||
      reserved >= DIRECTORY_MAX_RESERVED
    )
      throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
    if (atomicsCompareExchange(word, 0, before, before + RESERVED_STEP) === before) return
  }
}

/** Return an unused fork terminal credit and wake idle teardown observers waiting for headroom. */
export function releaseDirectoryTerminalCredit(directory: SharedArrayBuffer): void {
  atomicsAdd(admissionWord(directory), 0, -RESERVED_STEP)
  wakeDirectory(directory)
}

/** Atomically convert one reserved fork terminal credit into an active stamp without failing. */
export function activateDirectoryTerminalCredit(directory: SharedArrayBuffer): void {
  atomicsAdd(admissionWord(directory), 0, INTENT_STEP - RESERVED_STEP + 1n)
}

/**
 * Row-backed release witness for one active ADMISSION_WORD unit. Replaces the legacy
 * owner-allocated 4-byte SAB stamp across both ordinary spawn and fork.
 */
export interface DirectoryStampUnit {
  readonly directory: SharedArrayBuffer
  readonly slot: number
  readonly pid: number
}

/** Arm the row-backed release witness on a claimed phase-2 process row. */
export function armDirectoryStampUnit(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
): DirectoryStampUnit {
  atomicsStore(directoryRow(directory, slot), STAMP_WITNESS, packedControl(pid, 1))
  return { directory, slot, pid }
}

/** One-shot tagged witness settlement; false when another holder already released this unit. */
export function releaseDirectoryStampUnit(unit: DirectoryStampUnit): boolean {
  const raw = directoryRow(unit.directory, unit.slot)
  const armed = packedControl(unit.pid, 1)
  if (atomicsCompareExchange(raw, STAMP_WITNESS, armed, packedControl(unit.pid, 0)) !== armed)
    return false
  atomicsAdd(admissionWord(unit.directory), 0, -1n)
  wakeDirectory(unit.directory)
  return true
}

/** A pending stamp is not a cancellable reservation or permission to wait for a child. */
export function directoryAdmissionVersion(directory: SharedArrayBuffer): bigint {
  const version = atomicsLoad(admissionWord(directory), 0)
  if (admissionActive(version) !== 0n)
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission is unresolved")
  return version
}

/** The page scope can observe an idle stamp without treating an in-flight spawn as an error. */
export function idleDirectoryAdmission(directory: SharedArrayBuffer): bigint | undefined {
  const version = atomicsLoad(admissionWord(directory), 0)
  if (admissionActive(version) === 0n) return version
}

/** Linearize the owner decision against every concurrent earlier spawn intent. No freeze. */
export function commitDirectoryAdmission(directory: SharedArrayBuffer, version: bigint): void {
  if (version < 0n || isDirectoryAdmissionExhausted(version))
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
  if (admissionActive(version) !== 0n)
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission is unresolved")
  if (admissionIntent(version) + admissionReserved(version) >= DIRECTORY_MAX_INTENT)
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission is unresolved")
  const word = admissionWord(directory)
  const observed = atomicsCompareExchange(word, 0, version, version + INTENT_STEP)
  if (observed === version) return
  if (observed < 0n || isDirectoryAdmissionExhausted(observed))
    throw new ProcessError(ProcessErrno.NOTSUP, "process admission identity exhausted")
  throw new ProcessError(ProcessErrno.NOTSUP, "process admission changed during exec")
}
