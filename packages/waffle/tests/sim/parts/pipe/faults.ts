import { ThreadProperty } from "../../engine.ts"
import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { PartProperty } from "../rules.ts"
import { PipeProperty } from "./rules.ts"

const { KERNEL } = Source
const { ANSWERS, BLOCKS, END, LEFT, ORDER, ROOM, TRIES, UNREAD, WAITS, WHOLE } = PipeProperty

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
    "block-taken-without-a-note",
    ROOM,
    KERNEL,
    "    this.set(row + I.Block, block)\n    this.set(row + I.Bytes, BLOCK_BYTES)\n",
    "    words[row + I.Block] = block\n    this.set(row + I.Bytes, BLOCK_BYTES)\n",
  ),
  fault(
    "more-room-without-a-note",
    ROOM,
    KERNEL,
    "    this.set(row + I.Bytes, BLOCK_BYTES)\n",
    "    words[row + I.Bytes] = BLOCK_BYTES\n",
  ),
  fault(
    "block-given-back-and-still-used",
    PartProperty.TABLES,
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
  // The next three are only late: somebody else comes sooner or later and calls the one that sleeps, or ends the pipe.
  fault(
    "reader-called-only-when-there-is-much",
    WAITS,
    KERNEL,
    "    this.set(row + I.Head, (head + count) | 0)\n    this.wakeWaiters(row + I.ReadWait)\n",
    "    this.set(row + I.Head, (head + count) | 0)\n    if (held + count >= PIPE_BUF || room - count < PIPE_BUF) this.wakeWaiters(row + I.ReadWait)\n",
  ),
  fault(
    "writer-called-only-when-all-is-read",
    WAITS,
    KERNEL,
    "    if (need !== 0 && size - held < need && size - held + count >= need) {\n",
    "    if (need !== 0 && held === count) {\n",
  ),
  fault(
    "writers-called-only-when-the-largest-fits",
    WAITS,
    KERNEL,
    "if (need === 0 || bytes < need)",
    "if (need === 0 || bytes > need)",
  ),
  // The others are called in time here. But this one keeps what it has from its program until somebody writes more.
  fault(
    "reader-waits-until-all-is-there",
    PipeProperty.WAITS,
    KERNEL,
    "      this.wakeWaiters(row + I.WriteWait)\n    }\n    return count\n",
    "      this.wakeWaiters(row + I.WriteWait)\n    }\n    if (count < length && words[row + I.Writers] !== 0) return this.waitOn(slot, row + I.ReadWait)\n    return count\n",
  ),
  fault(
    "write-says-that-all-went-in",
    ANSWERS,
    KERNEL,
    "    this.wakeWaiters(row + I.ReadWait)\n    return count\n",
    "    this.wakeWaiters(row + I.ReadWait)\n    return length\n",
  ),
  fault(
    "written-although-nobody-reads",
    UNREAD,
    KERNEL,
    "    if (words[row + I.Readers] === 0) return -Errno.PIPE\n",
    "",
  ),
  fault(
    "nobody-reads-told-while-one-does",
    UNREAD,
    KERNEL,
    "    if (words[row + I.Readers] === 0) return -Errno.PIPE\n",
    "    if (words[row + I.Readers]! <= 1 && words[row + I.Head]! > 0) return -Errno.PIPE\n",
  ),
  fault(
    "writers-not-called-by-the-last-reader",
    WAITS,
    KERNEL,
    "    this.wakeWaiters(row + (kind === FileKind.PipeRead ? I.WriteWait : I.ReadWait))\n",
    "    if (kind !== FileKind.PipeRead) this.wakeWaiters(row + I.ReadWait)\n",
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
  // The next five are about calls that do not want to wait.
  fault(
    "reader-that-tries-sleeps",
    TRIES,
    KERNEL,
    "nonblocking ? -Errno.AGAIN : this.waitOn(slot, row + I.ReadWait)",
    "this.waitOn(slot, row + I.ReadWait)",
  ),
  fault(
    "writer-that-tries-sleeps",
    TRIES,
    KERNEL,
    "nonblocking ? -Errno.AGAIN : this.waitForRoom(",
    "this.waitForRoom(",
  ),
  fault(
    "long-write-turned-away-where-a-part-fits",
    TRIES,
    KERNEL,
    "    if (room === 0 || (length <= PIPE_BUF && room < length))\n",
    "    if (room < Math.min(length, PIPE_BUF))\n",
  ),
  fault(
    "reader-that-tries-never-hears-of-the-end",
    TRIES,
    KERNEL,
    "      if (words[row + I.Writers] === 0) return 0\n      return nonblocking",
    "      if (words[row + I.Writers] === 0 && !nonblocking) return 0\n      return nonblocking",
  ),
  fault(
    "small-write-that-tries-goes-in-where-it-fits",
    WHOLE,
    KERNEL,
    "(length <= PIPE_BUF && room < length)",
    "(length <= PIPE_BUF && !nonblocking && room < length)",
  ),
  fault(
    "closed-with-its-block",
    LEFT,
    KERNEL,
    "    if (words[row + I.Block] !== NONE) this.free(words[row + I.Block]!, 1)\n    this.set(row + I.State, 0)\n",
    "    this.set(row + I.State, 0)\n",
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
    "    Atomics.add(words, at, 1)\n    if (at < PROC_BASE) return void Atomics.notify(words, at)\n",
    `    const called = Atomics.load(words, at - P.Wake + P.Worker)
    if (called >= 0 && called < MAX_WORKERS && called !== this.worker) {
      this.wakeWorker(called)
      return void Atomics.add(words, at, 1)
    }
    Atomics.add(words, at, 1)
`,
  ),
]
