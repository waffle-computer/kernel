import { ThreadProperty } from "../../engine.ts"
import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { FamilyProperty as Rule } from "./properties.ts"

const { KERNEL, FAST } = Source
export const faults = [
  fault(
    "parent-never-woken",
    ThreadProperty.PROGRESS,
    KERNEL,
    "    this.wakeThreads(parent)\n",
    "",
  ),
  fault(
    "wrong-child-status",
    Rule.STATUS,
    KERNEL,
    "      out[1] = words[row + P.Status]!\n",
    "      out[1] = 0\n",
  ),
  fault(
    "wait-keeps-a-collected-child",
    Rule.WAIT,
    KERNEL,
    "      if (keep) return 0\n",
    "      return 0\n",
  ),
  fault(
    "wait-ignores-the-pid",
    Rule.WAIT,
    KERNEL,
    "      if (which === WaitFor.Pid && words[row + P.Pid] !== id) continue\n",
    "",
  ),
  // Like the known empty answer, but even a child whose exit was discarded still counts.
  fault(
    "ignored-child-still-waitable",
    Rule.WAIT,
    KERNEL,
    "    if (children === 0) return -Errno.CHILD\n",
    "    if (children === 0) return !hang && events === WaitEvent.Stopped ? 0 : -Errno.CHILD\n",
  ),
  fault(
    "blocked-process-signal-dropped",
    Rule.SIGNAL,
    KERNEL,
    "    if (dropped && !blocked) return\n",
    "    if (dropped || blocked) return\n",
  ),
  fault(
    "exit-without-sigchld",
    Rule.NEWS,
    KERNEL,
    "    this.sendLocked(parent, Signal.CHLD)\n",
    "",
  ),
  fault(
    "last-thread-blocks-an-earlier-signal",
    Rule.FIRST,
    FAST,
    "    const heldBack = next & blocked\n",
    "    const heldBack = slot === home ? next & blocked : next\n",
  ),
  fault(
    "signal-stays-with-a-thread-that-leaves",
    ThreadProperty.PROGRESS,
    KERNEL,
    "    if (this.words[rowOf(home) + P.Shared]! & held) this.wakeThreads(home)\n",
    "",
  ),
  fault("continued-child-reported-as-exited", Rule.RESUME, KERNEL, " : CONTINUED\n", " : 0\n"),
  // A child that ends between the answer and this look wakes nobody.
  fault(
    "looks-at-its-wake-word-after-the-answer",
    ThreadProperty.PROGRESS,
    KERNEL,
    "    if (!waited) return this.change(this, this.waitLocked, slot, which, id, hang, out, keep, events)\n",
    `    if (!waited) {
      const answer = this.change(this, this.waitLocked, slot, which, id, hang, out, keep, events)
      return answer === WOULD_BLOCK ? this.block(slot) : answer
    }
`,
  ),
  // When the Worker ends in the same change, all but this is undone, and nobody tells the parent.
  fault(
    "over-without-a-note",
    Rule.NEWS,
    KERNEL,
    "      this.set(row + P.State, ProcState.Zombie)\n",
    "      words[row + P.State] = ProcState.Zombie\n",
  ),
  fault("exit-keeps-its-memory", Rule.LEFT, KERNEL, "    this.freeMemoryOf(slot)\n", ""),
]
