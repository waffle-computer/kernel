import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { Fault } from "./mistakes.ts"

const { KERNEL, FAST } = Source
const clearNews = "    if (!keep) this.set(row + P.News, ChildNews.NONE)\n"
const sendChildSignal = "  kernel.sendLocked(parent, Signal.CHLD)\n"
export const faults = [
  fault(...Fault.REPEAT, KERNEL, clearNews, ""),
  fault(...Fault.NEWS, Source.JOBS, sendChildSignal, ""),
  fault(
    ...Fault.REPEAT_CONTINUE,
    KERNEL,
    clearNews,
    "    if (!keep && news !== ChildNews.CONTINUED) this.set(row + P.News, ChildNews.NONE)\n",
  ),
  fault(
    ...Fault.CONTINUE_NEWS,
    Source.JOBS,
    sendChildSignal,
    "  if (news !== ChildNews.CONTINUED) kernel.sendLocked(parent, Signal.CHLD)\n",
  ),
  fault(
    ...Fault.ADOPT,
    KERNEL,
    "      if (words[at + P.State] === ProcState.Zombie) this.tellParentOfEnd(other)\n",
    "",
  ),
  fault(...Fault.RESUME, Source.JOBS, "  kernel.wakeThreads(slot)\n", ""),
  fault(...Fault.WAKE, KERNEL, "    this.wakeThreads(parent)\n", ""),
  fault(...Fault.STATUS, KERNEL, "      out[1] = words[row + P.Status]!\n", "      out[1] = 0\n"),
  fault(...Fault.COLLECT, KERNEL, "      if (keep) return 0\n", "      return 0\n"),
  fault(
    ...Fault.PID,
    KERNEL,
    "      if (which === WaitFor.Pid && words[row + P.Pid] !== id) continue\n",
    "",
  ),
  fault(
    ...Fault.IGNORE,
    KERNEL,
    "(words[parentRow + P.Ignored]! & bitOf(Signal.CHLD)) !== 0",
    "false",
  ),
  fault(
    ...Fault.BLOCKED,
    KERNEL,
    "    if (dropped && !blocked) return\n",
    "    if (dropped || blocked) return\n",
  ),
  fault(...Fault.EXIT, KERNEL, "    this.sendLocked(parent, Signal.CHLD)\n", ""),
  fault(
    ...Fault.FIRST,
    FAST,
    "    const heldBack = next & blocked\n",
    "    const heldBack = slot === home ? next & blocked : next\n",
  ),
  fault(
    ...Fault.LEAVE,
    KERNEL,
    "    if (this.words[rowOf(home) + P.Shared]! & held) this.wakeThreads(home)\n",
    "",
  ),
  fault(...Fault.CONTINUE, KERNEL, " : CONTINUED\n", " : 0\n"),
  // A child that ends between the answer and this look wakes nobody.
  fault(
    ...Fault.SLEEP,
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
    ...Fault.NOTE,
    KERNEL,
    "      this.set(row + P.State, ProcState.Zombie)\n",
    "      words[row + P.State] = ProcState.Zombie\n",
  ),
  fault(...Fault.MEMORY, KERNEL, "    this.freeMemoryOf(slot)\n", ""),
]
