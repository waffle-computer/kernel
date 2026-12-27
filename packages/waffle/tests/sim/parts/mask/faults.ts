import { ThreadProperty } from "../../engine.ts"
import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { PartProperty } from "../rules.ts"
import { MaskProperty } from "./rules.ts"

const { FAST, KERNEL, TABLES } = Source
const { ARRIVES, FIRST, HELD } = MaskProperty

export const faults = [
  fault(
    "held-back-although-it-came-before",
    FIRST,
    FAST,
    "    const heldBack = next & blocked\n",
    "    const heldBack = next\n",
  ),
  fault(
    "only-the-first-thread-looks-at-a-signal-for-all",
    ARRIVES,
    KERNEL,
    "    if (pending !== home + P.Shared) return this.settle(row)\n",
    "    if (pending !== NONE) return this.settle(row)\n",
  ),
  fault(
    "let-in-and-left-waiting",
    ARRIVES,
    KERNEL,
    "    this.set(row + P.Blocked, next & ~UNCATCHABLE)\n    this.settle(row)\n",
    "    this.set(row + P.Blocked, next & ~UNCATCHABLE)\n",
  ),
  fault(
    "signal-stays-after-its-handler",
    ARRIVES,
    KERNEL,
    "    this.set(from, words[from]! & ~bitOf(signal))\n    this.set(row + P.Taken, this.isFromThread ? 0 : signal)\n",
    "    this.set(row + P.Taken, this.isFromThread ? 0 : signal)\n",
  ),
  fault(
    "let-in-without-a-look-for-signals",
    ARRIVES,
    FAST,
    " || ((Atomics.load(words, row + P.Pending) | Atomics.load(words, process + P.Shared)) & ~heldBack) !== 0) {\n",
    ") {\n",
  ),
  fault(
    "held-back-without-a-look-for-a-sender",
    HELD,
    FAST,
    "      const holdsMore = (next & ~blocked) !== 0\n",
    "      const holdsMore = false\n",
  ),
  // The store and the look the other way round, as a compiler or a processor could have them.
  fault(
    "looked-for-a-sender-before-the-mask-changed",
    HELD,
    FAST,
    "      publish(row + P.Blocked, next)\n      const holdsMore = (next & ~blocked) !== 0\n      if ((holdsMore && isSending(row, process))",
    "      const holdsMore = (next & ~blocked) !== 0\n      const isSent = isSending(row, process)\n      publish(row + P.Blocked, next)\n      if ((holdsMore && isSent)",
  ),
  // Only a thread that is over may have such a mask.
  fault(
    "holds-back-what-nobody-can",
    PartProperty.TABLES,
    KERNEL,
    "    this.set(row + P.Blocked, next & ~UNCATCHABLE)\n    this.settle(row)\n",
    "    this.set(row + P.Blocked, next | UNCATCHABLE)\n    this.settle(row)\n",
  ),
  fault(
    "called-before-the-word-changes",
    ThreadProperty.PROGRESS,
    KERNEL,
    `    Atomics.add(this.words, at, 1)
    if (worker === this.bell?.worker) return ring(this.bell.words)
    Atomics.notify(this.words, at)
`,
    `    Atomics.notify(this.words, at)
    Atomics.add(this.words, at, 1)
`,
  ),
  fault(
    "slept-without-a-second-look",
    ThreadProperty.PROGRESS,
    TABLES,
    "  sleep(kernel.words, kernel.workerWakeAt, seen, limitMs)\n",
    "  sleep(kernel.words, kernel.workerWakeAt, kernel.workerWake, limitMs)\n",
  ),
]
