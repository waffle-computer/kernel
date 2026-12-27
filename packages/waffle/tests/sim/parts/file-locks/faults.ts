import { ThreadProperty } from "../../engine.ts"
import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { FileLocksProperty } from "./rules.ts"

const { EVENTS, FILE_LOCKS, KERNEL } = Source
const { ALONE, LEFT, REFUSED, ROWS, WAITS } = FileLocksProperty

export const faults = [
  fault(
    "readers-beside-a-writer",
    ALONE,
    FILE_LOCKS,
    "      if (mode !== LockMode.WRITE && words[row + L.Mode] !== (LockMode.WRITE as number)) continue\n",
    "      if (mode !== LockMode.WRITE) continue\n",
  ),
  fault(
    "range-one-byte-too-short",
    ALONE,
    FILE_LOCKS,
    "      if (this.wide(row + L.Start) <= end && start <= this.wide(row + L.End)) return row\n",
    "      if (this.wide(row + L.Start) < end && start <= this.wide(row + L.End)) return row\n",
  ),
  fault(
    "rest-of-a-lock-begins-a-byte-late",
    ROWS,
    FILE_LOCKS,
    "words[row + L.Mode]!, end + 1, to)",
    "words[row + L.Mode]!, Math.min(end + 2, to), to)",
  ),
  fault(
    "circle-seen-where-somebody-only-waits",
    REFUSED,
    FILE_LOCKS,
    "      if (slot < 0 || words[waitOf(slot) + Q.Pid] !== pid) return false\n",
    "      if (slot < 0 || words[waitOf(slot) + Q.Pid] !== pid) return steps > 0\n",
  ),
  fault(
    "flock-in-the-way-of-bytes",
    REFUSED,
    FILE_LOCKS,
    "      if ((other === LockKind.FLOCK) !== (kind === LockKind.FLOCK)) continue\n",
    "",
  ),
  fault(
    "close-takes-the-locks-on-every-file",
    ROWS,
    FILE_LOCKS,
    "this.isRow(row, LockKind.PROCESS, pid) && this.kernel.words[row + L.Inode] === place",
    "this.isRow(row, LockKind.PROCESS, pid)",
  ),
  fault(
    "given-up-by-a-close-and-nobody-told",
    WAITS,
    FILE_LOCKS,
    "    if (this.dropAll((row) => this.isRow(row, LockKind.PROCESS, pid) && this.kernel.words[row + L.Inode] === place)) this.wake(place)\n",
    "    this.dropAll((row) => this.isRow(row, LockKind.PROCESS, pid) && this.kernel.words[row + L.Inode] === place)\n",
  ),
  fault(
    "refused-by-its-own-lock",
    REFUSED,
    FILE_LOCKS,
    "      if (this.isRow(row, kind, owner)) continue\n",
    "",
  ),
  fault(
    "wait-remembered-after-it-is-over",
    REFUSED,
    FILE_LOCKS,
    "      for (let mask = kernel.words[list + part]!; mask !== 0; mask &= mask - 1) this.stopWaiting(part * 32 + 31 - Math.clz32(mask & -mask))\n",
    "",
  ),
  fault(
    "whom-a-process-waits-for-is-not-noted",
    ThreadProperty.PROGRESS,
    FILE_LOCKS,
    "        this.kernel.set(waitOf(slot) + Q.Pid, owner)\n",
    "",
  ),
  // Whoever asks last waits for one that waits for one that waits for it.
  fault(
    "looks-only-two-steps-far-for-a-circle",
    ThreadProperty.PROGRESS,
    FILE_LOCKS,
    "    for (let steps = 0; steps < this.kernel.at.processes; steps++) {\n      if (pid === owner) return true\n",
    "    for (let steps = 0; steps < 2; steps++) {\n      if (pid === owner) return true\n",
  ),
  fault(
    "part-given-up-and-nobody-told",
    WAITS,
    FILE_LOCKS,
    "    if (isLess) this.wake(inode)\n",
    "",
  ),
  // Somebody may have taken a waiter off the list and not called it yet. That one still has to do it.
  fault(
    "taken-off-the-list-and-not-called",
    WAITS,
    KERNEL,
    "        this.wakes.push(PROC_BASE + (part * WORD_BITS + bit) * P.WORDS + P.Wake)\n      }\n",
    "        this.wakes.push(PROC_BASE + (part * WORD_BITS + bit) * P.WORDS + P.Wake)\n        mask = 0\n      }\n",
  ),
  // Somebody ended after it had taken a waiter off the list, and before it called that one.
  fault(
    "nobody-looks-again-after-a-death",
    ThreadProperty.PROGRESS,
    KERNEL,
    "    this.wakeEveryone()\n    if (this.handles) await this.freeOwn(this.handles, worker, isPointless)\n",
    "    if (this.handles) await this.freeOwn(this.handles, worker, isPointless)\n",
  ),
  fault(
    "row-used-again-without-a-note",
    LEFT,
    EVENTS,
    "  kernel.clear(row + 1, row + size)\n",
    "  kernel.words.fill(0, row + 1, row + size)\n",
  ),
  fault(
    "lock-counted-without-a-note",
    LEFT,
    FILE_LOCKS,
    "    kernel.set(G.Locks, kernel.words[G.Locks]! + 1)\n",
    "    kernel.words[G.Locks]!++\n",
  ),
]
