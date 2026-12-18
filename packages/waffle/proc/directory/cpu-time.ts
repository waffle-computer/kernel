import {
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  BigIntConstructor,
  NumberConstructor,
  numberIsSafeInteger,
} from "../intrinsics.ts"
import { PROCESS_CHILD_CPU, PROCESS_CPU, PROCESS_EXEC_THREAD_CPU, SLOT_CPU } from "./admission.js"

/**
 * CPU time in a process row: finished durations in microseconds, never a timestamp. Workers do not
 * share one clock across a device sleep, so each measures its own stretches and adds only those.
 *
 * A word holds the low 15 bits of the row's pid above 48 bits of time, and stays at its maximum
 * after 8.9 years. Every add checks the pid, so a Worker that outlives its process cannot charge
 * the next process on the row.
 */
const TIME_BITS = 48n
const MAX_TIME = (1n << TIME_BITS) - 1n
const PID_TAG_MASK = 0x7fff
export const MAX_CPU_MICROS = NumberConstructor(MAX_TIME)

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

/** `word` when it belongs to the account's process. */
function owned(account: CpuAccount, word: bigint): bigint | undefined {
  return word < account.empty || word > account.full ? undefined : word
}

function load(account: CpuAccount, index: number): bigint | undefined {
  return owned(account, atomicsLoad(account.row, index))
}

/** Replace one of the account's words. False when the row belongs to another process. */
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

/** Add `duration` microseconds to one of the account's words, stopping at its maximum. */
function add(account: CpuAccount, index: number, duration: bigint): boolean {
  return update(account, index, (before) => {
    const sum = before + duration
    return sum > account.full ? account.full : sum
  })
}

/** Charge a finished stretch to the process, and to the machine on the Worker's own row. */
export function chargeCpuTime(account: CpuAccount, machine: BigInt64Array, micros: number): void {
  if (micros <= 0) return
  const duration = BigIntConstructor(micros)
  if (add(account, PROCESS_CPU, duration)) atomicsAdd(machine, SLOT_CPU, duration)
}

/** The time of every finished stretch, or undefined once the process is gone. */
export function processCpuTime(account: CpuAccount): number | undefined {
  return read(account, PROCESS_CPU)
}

/** The time of the children this process waited for, and of those they waited for. */
export function childrenCpuTime(account: CpuAccount): number | undefined {
  return read(account, PROCESS_CHILD_CPU)
}

/** Credit a collected child's time to its parent. A parent that is gone gets nothing. */
export function creditChildCpuTime(account: CpuAccount, micros: number): void {
  if (micros > 0) add(account, PROCESS_CHILD_CPU, BigIntConstructor(micros))
}

/** What `wait4` reports about this process: its own time and that of its waited children. */
export function waitedCpuTime(account: CpuAccount): number {
  return (processCpuTime(account) ?? 0) + (childrenCpuTime(account) ?? 0)
}

/**
 * The thread whose exec won leaves its time for the new program's main thread. The time comes from
 * the caller's Worker, so anything but a whole count of microseconds leaves nothing.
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
