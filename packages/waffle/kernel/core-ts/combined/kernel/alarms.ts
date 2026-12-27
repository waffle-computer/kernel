/**
 * The alarm of a process, which `alarm` and `setitimer` set. All its threads share it, and it goes on with the next program.
 *
 * One thread sees to it: the one that has set it, and when that one leaves, another. It wakes when the alarm is due and
 * rings it, so no Worker needs a timer that outlives its program.
 */
import { ofShared, sharedNow } from "../../../../store/clock.ts"
import type { Kernel } from "./kernel.ts"
import { NONE, P, PROC_BASE, ProcState, Signal } from "./layout.ts"

const NOBODY = 0
/** One that is due and hasn't rung yet is still set, and 0 would say that it isn't. The least that a `timeval` can say. */
const LEAST_MS = 1e-3
/** `left` until it rings, or 0 if it isn't set, and then again each `every`, unless that is 0. In milliseconds. */
export interface AlarmSetting {
  left: number
  every: number
}
const rowOf = (slot: number): number => PROC_BASE + slot * P.WORDS
const processOf = (kernel: Kernel, slot: number): number => rowOf(kernel.homeOf(slot))

const scratch = new Float64Array(1)
const halves = new Int32Array(scratch.buffer)
function double({ words }: Kernel, at: number): number {
  halves[0] = words[at]!
  halves[1] = words[at + 1]!
  return scratch[0]!
}
function setDouble(kernel: Kernel, at: number, value: number): void {
  scratch[0] = value
  kernel.set(at, halves[0]!)
  kernel.set(at + 1, halves[1]!)
}

/**
 * When this thread has to ring, on its Worker's own clock, or Infinity. It asks without the lock: only the thread that sees to
 * the alarm goes by the answer, and `ringAlarm` looks again.
 */
export function alarmOf(kernel: Kernel, slot: number): number {
  const row = processOf(kernel, slot)
  return kernel.words[row + P.AlarmBy] === slot + 1 ? ofShared(double(kernel, row + P.AlarmAt)) : Infinity
}
/** Puts the alarm of the process into `out`. */
export function readAlarm(kernel: Kernel, slot: number, out: AlarmSetting): void {
  if (!kernel.core?.exchangeAlarm(slot, out)) kernel.update(() => read(kernel, processOf(kernel, slot), out))
}
function read(kernel: Kernel, row: number, out: AlarmSetting): void {
  const isSet = kernel.words[row + P.AlarmBy] !== NOBODY
  out.left = isSet ? Math.max(LEAST_MS, double(kernel, row + P.AlarmAt) - sharedNow()) : 0
  out.every = isSet ? double(kernel, row + P.AlarmEvery) : 0
}
/** Sets it, or stops it when `left` is 0. Puts what was set before into `old`. */
export function setAlarm(kernel: Kernel, slot: number, next: Readonly<AlarmSetting>, old: AlarmSetting): void {
  if (kernel.core?.exchangeAlarm(slot, old, next)) return
  const { left, every } = next
  kernel.update(() => {
    const row = processOf(kernel, slot)
    read(kernel, row, old)
    // Whoever saw to the one before finds out when that would have been due.
    kernel.set(row + P.AlarmBy, left === 0 ? NOBODY : slot + 1)
    if (left === 0) return
    setDouble(kernel, row + P.AlarmAt, sharedNow() + left)
    setDouble(kernel, row + P.AlarmEvery, every)
  })
}
/** Counted from when it was last due, so that it keeps its beat however late it rings. What it has missed meanwhile doesn't follow. */
const nextDue = (due: number, every: number, now: number): number =>
  due + every * (Math.floor((now - due) / every) + 1)
/** For the thread that sees to it, once it is due. Answers when that thread has to ring the next time, or Infinity. */
export function ringAlarm(kernel: Kernel, slot: number): number {
  if (!kernel.core?.ringAlarm(slot)) ringHere(kernel, slot)
  return alarmOf(kernel, slot)
}
function ringHere(kernel: Kernel, slot: number): void {
  kernel.update(() => {
    const row = processOf(kernel, slot)
    const now = sharedNow()
    const due = double(kernel, row + P.AlarmAt)
    // Another thread may have set it anew meanwhile.
    if (kernel.words[row + P.AlarmBy] !== slot + 1 || due > now) return
    const every = double(kernel, row + P.AlarmEvery)
    if (every > 0) setDouble(kernel, row + P.AlarmAt, nextDue(due, every, now))
    else kernel.set(row + P.AlarmBy, NOBODY)
    kernel.sendLocked(kernel.homeOf(slot), Signal.ALRM)
  })
}
/** Part of the update in which this thread leaves its program: another one sees to the alarm from now on, or the next program. */
export function passAlarmOn(kernel: Kernel, slot: number): void {
  const home = kernel.homeOf(slot)
  const row = rowOf(home)
  if (kernel.words[row + P.AlarmBy] !== slot + 1) return
  const next = successorOf(kernel, slot, home)
  kernel.set(row + P.AlarmBy, next + 1)
  kernel.wakes.push(rowOf(next) + P.Wake)
}
/** One that runs, if there is any: a thread that still waits for a Worker would see to it only once it has one. */
function successorOf(kernel: Kernel, slot: number, home: number): number {
  const { words } = kernel
  const firstLeft = words[rowOf(home) + P.FirstLeft] !== 0
  // If it was the last one, the process ends or goes on with its next program, in this row.
  let next = home
  for (let other = firstLeft ? kernel.nextThread(home) : home; other !== NONE; other = kernel.nextThread(other)) {
    if (other === slot) continue
    if (words[rowOf(other) + P.State] === ProcState.Running) return other
    next = other
  }
  return next
}
