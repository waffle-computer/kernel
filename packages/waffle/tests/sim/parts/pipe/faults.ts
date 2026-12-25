import { ThreadProperty } from "../../engine.ts"
import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { PipeProperty } from "./rules.ts"

const { KERNEL } = Source
const { ANSWERS, BLOCKS, END, LEFT, ORDER, WHOLE } = PipeProperty

export const faults = [
  fault(
    "block-taken-back-with-bytes-in-it",
    ORDER,
    KERNEL,
    "words[row + I.Block] === NONE || this.held(pipe) > 0) continue",
    "words[row + I.Block] === NONE) continue",
  ),
  fault(
    "moved-to-a-block-only-up-to-the-end-of-the-ring",
    ORDER,
    KERNEL,
    "      at = (at + count) | 0\n    }\n    this.set(row + I.Block, block)\n",
    "      at = head\n    }\n    this.set(row + I.Block, block)\n",
  ),
  fault(
    "block-given-back-and-still-used",
    BLOCKS,
    KERNEL,
    "      this.free(words[row + I.Block]!, 1)\n      this.set(row + I.Block, NONE)\n      this.set(row + I.Bytes, SMALL_PIPE_BYTES)\n",
    "      this.free(words[row + I.Block]!, 1)\n",
  ),
  fault(
    "no-block-taken-back-from-an-empty-pipe",
    BLOCKS,
    KERNEL,
    "    const found = first === NONE && this.takeBack() ? this.freeRun(count, end) : first\n",
    "    const found = first\n",
  ),
  fault(
    "small-write-goes-in-where-it-fits",
    WHOLE,
    KERNEL,
    "    if (room === 0 || (length <= PIPE_BUF && room < length))\n",
    "    if (room === 0)\n",
  ),
  fault(
    "write-says-that-all-went-in",
    ANSWERS,
    KERNEL,
    "    this.wakeWaiters(row + I.ReadWait)\n    return count\n",
    "    this.wakeWaiters(row + I.ReadWait)\n    return length\n",
  ),
  fault(
    "end-told-while-bytes-are-left",
    END,
    KERNEL,
    "    if (held === 0) {\n      if (words[row + I.Writers] === 0) return 0\n",
    "    if (words[row + I.Writers] === 0) return 0\n    if (held === 0) {\n",
  ),
  fault(
    "end-told-when-nothing-is-left",
    END,
    KERNEL,
    "    if (held === 0) {\n      if (words[row + I.Writers] === 0) return 0\n",
    "    if (held === 0) {\n      if (words[row + I.Writers] === 0 || tail > 0) return 0\n",
  ),
  fault(
    "closed-with-its-block",
    LEFT,
    KERNEL,
    "    if (words[row + I.Block] !== NONE) this.free(words[row + I.Block]!, 1)\n    this.set(row + I.State, 0)\n",
    "    this.set(row + I.State, 0)\n",
  ),
  fault(
    "grown-without-telling-those-who-wait-for-room",
    ThreadProperty.PROGRESS,
    KERNEL,
    "    if (words[row + I.Need] !== 0) this.wakeWaiters(row + I.WriteWait)\n    this.set(row + I.Need, 0)\n    return true\n",
    "    return true\n",
  ),
  fault(
    "wait-noted-after-letting-others-in",
    ThreadProperty.PROGRESS,
    KERNEL,
    "this.parkedAt = Atomics.load(this.words, PROC_BASE + slot * P.WORDS + P.Wake)\n    return WOULD_BLOCK",
    "this.commit()\n    this.parkedAt = Atomics.load(this.words, PROC_BASE + slot * P.WORDS + P.Wake)\n    this.mutex.take()\n    return WOULD_BLOCK",
  ),
  fault(
    "worker-called-before-its-process",
    ThreadProperty.PROGRESS,
    KERNEL,
    `    Atomics.add(words, at, 1)
    if (at < PROC_BASE) return void Atomics.notify(words, at)
    const slot = Math.floor((at - PROC_BASE) / P.WORDS)
    const worker = Atomics.load(words, PROC_BASE + slot * P.WORDS + P.Worker)
`,
    `    const slot = Math.floor((at - PROC_BASE) / P.WORDS)
    const worker = Atomics.load(words, PROC_BASE + slot * P.WORDS + P.Worker)
    if (worker !== this.worker) this.wakeWorker(worker)
    Atomics.add(words, at, 1)
`,
  ),
]
