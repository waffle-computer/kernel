/** Sessions, process groups, and stopping and continuing them. Everything here runs with the kernel's lock held. */
import { CONTINUED, stoppedBy } from "../../../abi/child-status.ts"
import type { Kernel } from "./kernel.ts"
import { ChildNews, Errno, G, Job, NONE, P, PROC_BASE, ProcState, Signal } from "../../../tables/layout.ts"

const bitOf = (signal: number): number => 1 << signal
export const STOPS = bitOf(Signal.STOP) | bitOf(Signal.TSTP) | bitOf(Signal.TTIN) | bitOf(Signal.TTOU)

const rowOf = (slot: number): number => PROC_BASE + slot * P.WORDS
/** A process, and not one more thread of one. */
const isProcess = (kernel: Kernel, slot: number): boolean => kernel.words[rowOf(slot) + P.State] !== ProcState.Free && kernel.words[rowOf(slot) + P.Home] === slot
const isAlive = (kernel: Kernel, row: number): boolean => kernel.words[row + P.State] === ProcState.Running || kernel.words[row + P.State] === ProcState.Ready

/** The parent learns that a child has stopped or goes on: `waitid` finds it, and a signal says so. */
function tellParent(kernel: Kernel, row: number, news: ChildNews, signal: number): void {
  const { words } = kernel
  kernel.set(row + P.News, news)
  kernel.set(row + P.NewsSignal, signal)
  const parent = words[row + P.Parent]!
  if (parent === NONE) return
  const parentRow = rowOf(parent)
  kernel.wakeThreads(parent)
  if (words[parentRow + P.NoChildStop]) return
  kernel.set(parentRow + P.ChildPid, words[row + P.Pid]!)
  kernel.set(parentRow + P.ChildStatus, news === ChildNews.STOPPED ? stoppedBy(signal) : CONTINUED)
  kernel.sendLocked(parent, Signal.CHLD)
}

/**
 * The default action of a stop signal. A thread that runs stops at its next check, and one that waits stays where it is.
 *
 * As on Linux, the parent hears of it when no thread runs any more: whoever collects a stopped child can rely on it doing
 * nothing. Linux counts down the threads that have yet to stop. Here each says in `P.Active` whether it runs. It says so
 * before it looks for a stop, and a stop is written down before anybody looks who runs, so one always sees the other.
 */
export function stop(kernel: Kernel, slot: number, signal: number): void {
  const row = rowOf(slot)
  const { words } = kernel
  if (words[row + P.Stopped]) return
  // Its threads are leaving. Nothing stops that, but the program that follows, if one does.
  if (words[row + P.Exit]) {
    if (words[row + P.After] !== Job.None) kernel.set(row + P.Shared, words[row + P.Shared]! | bitOf(signal))
    return
  }
  // Nobody could continue it, so only SIGSTOP itself does it.
  if (signal !== Signal.STOP && isOrphaned(kernel, words[row + P.Group]!, words[row + P.Session]!, NONE)) return
  kernel.set(row + P.Stops, words[row + P.Stops]! + 1)
  kernel.set(row + P.Stopped, signal)
  Atomics.store(words, row + P.Stopped, signal)
  kernel.set(G.Stopped, words[G.Stopped]! + 1)
  for (let thread = slot; thread !== NONE; thread = kernel.nextThread(thread)) kernel.onAway?.(thread)
  kernel.set(row + P.News, ChildNews.STOPPING)
  Atomics.store(words, row + P.News, ChildNews.STOPPING)
  standsStill(kernel, slot)
}
/** Tells the parent of `slot` that it has stopped, once none of its threads runs. To be asked whenever one no longer does. */
export function standsStill(kernel: Kernel, slot: number): void {
  const row = rowOf(slot)
  const { words } = kernel
  if (words[row + P.News] !== ChildNews.STOPPING || !kernel.isStopped(slot)) return
  for (let thread = slot; thread !== NONE; thread = kernel.nextThread(thread)) if (kernel.proc(thread, P.Active) !== 0) return
  tellParent(kernel, row, ChildNews.STOPPED, words[row + P.Stopped]!)
}
/** SIGCONT continues a process even if it blocks or ignores the signal. */
export function resume(kernel: Kernel, slot: number): void {
  const row = rowOf(slot)
  if (!release(kernel, row)) return
  kernel.wakeThreads(slot)
  tellParent(kernel, row, ChildNews.CONTINUED, Signal.CONT)
}
/** It is no longer stopped, because it goes on or because it is over. */
export function release(kernel: Kernel, row: number): boolean {
  if (!kernel.words[row + P.Stopped]) return false
  kernel.set(row + P.Stopped, 0)
  kernel.set(G.Stopped, kernel.words[G.Stopped]! - 1)
  return true
}

/** Whether no member's parent is in the same session but another group: then no shell there looks after the group. */
export function isOrphaned(kernel: Kernel, group: number, session: number, without: number): boolean {
  const { words } = kernel
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) {
    const row = rowOf(slot)
    if (slot === without || !isAlive(kernel, row) || words[row + P.Group] !== group) continue
    const parent = words[row + P.Parent]!
    if (parent === NONE || parent === without || !isAlive(kernel, rowOf(parent))) continue
    // As on Linux: process number 1 looks after nobody's jobs.
    if (words[G.First] === parent + 1) continue
    if (words[rowOf(parent) + P.Session] === session && words[rowOf(parent) + P.Group] !== group) return false
  }
  return true
}
function hasStopped(kernel: Kernel, group: number): boolean {
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) if (kernel.words[rowOf(slot) + P.Group] === group && kernel.words[rowOf(slot) + P.Stopped]) return true
  return false
}
/** `slot` ends. Groups that it looked after, or that it was the last link of, may hold stopped processes that nobody would continue. */
export function leaveGroups(kernel: Kernel, slot: number): void {
  const { words } = kernel
  if (!words[G.Stopped]) return
  const row = rowOf(slot)
  const session = words[row + P.Session]!
  const own = words[row + P.Group]!
  const orphans = new Set<number>()
  const parent = words[row + P.Parent]!
  if (parent !== NONE && words[rowOf(parent) + P.Session] === session && words[rowOf(parent) + P.Group] !== own) orphans.add(own)
  for (let child = 0, end = kernel.procHigh; child < end; child++) {
    const at = rowOf(child)
    if (isAlive(kernel, at) && words[at + P.Parent] === slot && words[at + P.Session] === session && words[at + P.Group] !== own) orphans.add(words[at + P.Group]!)
  }
  for (const group of orphans) if (hasStopped(kernel, group) && isOrphaned(kernel, group, session, slot)) hangUp(kernel, group, slot)
}
function hangUp(kernel: Kernel, group: number, without: number): void {
  signalGroup(kernel, group, Signal.HUP, NONE, without)
  signalGroup(kernel, group, Signal.CONT, NONE, without)
}
/** `from` is the process that asks, or `NONE` for the system. An error when the group has no member, or none that it may signal. */
export function signalGroup(kernel: Kernel, group: number, signal: number, from = NONE, without = NONE): number {
  const { words } = kernel
  let errno: number = -Errno.SRCH
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) {
    const row = rowOf(slot)
    if (slot === without || !isProcess(kernel, slot) || words[row + P.Group] !== group) continue
    if (!kernel.maySignal(from, row, signal)) {
      if (errno !== 0) errno = -Errno.PERM
      continue
    }
    errno = 0
    if (signal > 0) kernel.sendLocked(slot, signal)
  }
  return errno
}
export function isGroupIn(kernel: Kernel, group: number, session: number): boolean {
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) {
    const row = rowOf(slot)
    if (isProcess(kernel, slot) && kernel.words[row + P.Group] === group && kernel.words[row + P.Session] === session) return true
  }
  return false
}
/** The session of a group, or 0 when there is no such group. As on Linux, a process that leads none may stand for one. */
export function sessionOfGroup(kernel: Kernel, group: number): number {
  for (let slot = 0, end = kernel.procHigh; slot < end; slot++) {
    const row = rowOf(slot)
    if (isProcess(kernel, slot) && (kernel.words[row + P.Group] === group || kernel.words[row + P.Pid] === group)) return kernel.words[row + P.Session]!
  }
  return 0
}

export function setsid(kernel: Kernel, slot: number): number {
  const { words } = kernel
  const row = rowOf(slot)
  const pid = words[row + P.Pid]!
  for (let other = 0, end = kernel.procHigh; other < end; other++)
    if (isProcess(kernel, other) && words[rowOf(other) + P.Group] === pid) return -Errno.PERM
  kernel.set(row + P.Session, pid)
  kernel.set(row + P.Group, pid)
  kernel.set(row + P.Terminal, 0)
  return pid
}
export function setpgid(kernel: Kernel, caller: number, slot: number, group: number): number {
  const { words } = kernel
  const row = rowOf(slot)
  const session = words[rowOf(caller) + P.Session]!
  if (slot !== caller) {
    if (words[row + P.Parent] !== caller) return -Errno.SRCH
    if (words[row + P.Session] !== session) return -Errno.PERM
    if (words[row + P.Executed]) return -Errno.ACCES
  }
  const pid = words[row + P.Pid]!
  if (words[row + P.Session] === pid) return -Errno.PERM
  const next = group || pid
  if (next !== pid && !isGroupIn(kernel, next, session)) return -Errno.PERM
  kernel.set(row + P.Group, next)
  return 0
}
