/** The number a program sees can outlive the row where the kernel keeps the file's locks. */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { type Kernel, LockKind, ModuleRows, P } from "../core.ts"

export const LOCKED = "/open/a"

/** Use a fresh file in the old one's place so the file number cannot stand in for its row. */
export function replaceLocked(h: Hand): void {
  const { root } = h.world
  if (root.unlink(LOCKED) !== 0) throw new Error("could not remove the first file")
  root.put(LOCKED, new Uint8Array(), 0o666)
  const file = h.look(LOCKED)
  if (h.world.rowOf(file) === file.ino) throw new Error("the file number still matches the row")
}

/** Count the process's own byte ranges. A waiting rival has no range yet. */
export function requireRanges(kernel: Kernel, slot: number, inode: number, expected: number): void {
  const { Lock, LOCK_BASE, MAX_LOCKS } = ModuleRows
  const { words } = kernel
  const pid = kernel.proc(slot, P.Pid)
  let held = 0
  for (let row = LOCK_BASE; row < LOCK_BASE + MAX_LOCKS * Lock.WORDS; row += Lock.WORDS) {
    if (words[row + Lock.Kind] !== LockKind.PROCESS || words[row + Lock.Owner] !== pid) continue
    if (words[row + Lock.Inode] !== inode) throw new Error("a range is on the wrong file")
    held++
  }
  if (held !== expected) throw new Error(`process ${pid} has ${held} ranges instead of ${expected}`)
}
