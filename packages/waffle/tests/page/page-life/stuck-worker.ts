/// <reference lib="webworker" />
/**
 * For `stuck.ts`: the real Worker for programs. Once it is told to, it takes the kernel's lock and begins a change, or takes the mapped file
 * that is there and writes into it. Then it computes for ever, or gives the file back when it may.
 */
import { bind } from "../../../kernel/worker/start/join.ts"
import { workerWith } from "../../../kernel/worker/receive.ts"
import type { ToWorker } from "../../../kernel/worker/messages.ts"
import type { WorkerSetup } from "../../../kernel/worker/start/join.ts"
import { G } from "../../../kernel/tables/layout.ts"
import { MEMORY_OBJECT_BASE, MemoryPart } from "../../../kernel/tables/regions.ts"
import { dataBytes } from "../../../kernel/shared-memory/home.ts"
import { LockKeeper } from "../../kernel/lock-keeper.ts"
import { HELD_TEXT, HoldWord, STUCK, type Stuck, type TakeFile } from "./stuck-word.ts"

/** No kernel has so many blocks. */
const UNFINISHED = 77
const LONGS = 2

const { receive } = workerWith(bind)
let setup: WorkerSetup | undefined
/** The buffers of mapped files that this Worker has, by the number of their part. */
const homes = new Map<number, SharedArrayBuffer>()
onmessage = (event: MessageEvent<ToWorker | typeof STUCK.Lock | TakeFile>): unknown => {
  const { data } = event
  if (data === STUCK.Lock) return keepLock(setup!)
  if ("takeFile" in data) return keepFile(setup!, data)
  if ("setup" in data) setup = data.setup
  if ("home" in data) homes.set(data.home, data.buffer)
  if ("forgetPart" in data) homes.delete(data.forgetPart)
  return receive(event as MessageEvent<ToWorker>)
}
function keepLock(tables: WorkerSetup): never {
  const keeper = new LockKeeper(tables, tables.number)
  while (!keeper.tryTake());
  keeper.cutOff(G.Blocks, UNFINISHED)
  return computeForEver(STUCK.Lock)
}
/** There is one file, and one part of it. A Worker without its buffer leaves it to another one. */
function keepFile({ memory, number }: WorkerSetup, { takeFile, isForEver }: TakeFile): void {
  const [first] = homes
  if (!first) return
  const hold = new Int32Array(takeFile)
  if (Atomics.compareExchange(hold, HoldWord.Taker, 0, number + 1) !== 0) return
  const [part, buffer] = first
  const words = new Int32Array(memory)
  const row = MEMORY_OBJECT_BASE + (part - 1) * MemoryPart.WORDS
  while (Atomics.compareExchange(words, row + MemoryPart.Busy, 0, number + 1) !== 0);
  // As each write does it: first the number that says that there is something new, then the note of the piece, then the bytes.
  const longs = new BigInt64Array(memory)
  const brings = Atomics.add(longs, (row + MemoryPart.Brings) / LONGS, 1n) + 1n
  const bytes = dataBytes(buffer)
  new BigInt64Array(buffer, bytes)[0] = brings
  new Uint8Array(buffer, 0, bytes).set(new TextEncoder().encode(HELD_TEXT))
  if (isForEver) return computeForEver(STUCK.File)
  postMessage(STUCK.File)
  Atomics.wait(hold, HoldWord.Over, 0)
  Atomics.store(words, row + MemoryPart.Busy, 0)
  Atomics.notify(words, row + MemoryPart.Busy)
}
function computeForEver(stuck: Stuck): never {
  postMessage(stuck)
  for (;;);
}
