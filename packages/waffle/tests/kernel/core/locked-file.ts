/** The number a program sees can outlive the row where the kernel keeps the file's locks. */
import { requiredVolumes } from "./volume-calls.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { ModuleRows } from "../core.ts"
import type { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import { LockKind } from "../../../kernel/tables/file-locks.ts"
import { P } from "../../../kernel/tables/layout.ts"

export const LOCKED = "/open/a"

/** The mount takes a row without using a file number of the first volume. */
export function replaceLocked(h: Hand): void {
  const { root } = h.world
  requiredVolumes(h.world).mount("/open/d")
  if (root.unlink(LOCKED) !== 0) throw new Error("could not remove the first file")
  root.put(LOCKED, new Uint8Array(), 0o666)
  const file = h.look(LOCKED)
  if (h.world.rowOf(file) === file.ino) throw new Error("the file number still matches the row")
}

/** Count the process's own byte ranges. A waiting rival has no range yet. */
export function requireRanges(
  kernel: TableOwner,
  slot: number,
  inode: number,
  expected: number,
): void {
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
