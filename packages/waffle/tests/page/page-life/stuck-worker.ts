/// <reference lib="webworker" />
/**
 * For `stuck.ts`: the real Worker for programs. Once it is told to, it takes the kernel's lock and begins a change, or takes the mapped file
 * that is there and says that it writes there. Then it computes for ever.
 */
import { bind } from "../../../kernel/worker/join.ts"
import { workerWith } from "../../../kernel/worker/receive.ts"
import type { ToWorker } from "../../../kernel/worker/messages.ts"
import type { WorkerSetup } from "../../../kernel/worker/join.ts"
import { G } from "../../../kernel/tables/layout.ts"
import {
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"
import { LockKeeper } from "../../kernel/lock-keeper.ts"
import { STUCK, type Stuck } from "./stuck-word.ts"

/** No kernel has so many blocks. */
const UNFINISHED = 77
const LONGS = 2

const { receive } = workerWith(bind)
let setup: WorkerSetup | undefined
onmessage = (event: MessageEvent<ToWorker | Stuck>): unknown => {
  const { data } = event
  if (data === STUCK.Lock) return keepLock(setup!)
  if (data === STUCK.File) return keepFile(setup!)
  if ("setup" in data) setup = data.setup
  return receive(event as MessageEvent<ToWorker>)
}
function keepLock(tables: WorkerSetup): never {
  const keeper = new LockKeeper(tables, tables.number)
  while (!keeper.tryTake());
  keeper.cutOff(G.Blocks, UNFINISHED)
  return computeForEver(STUCK.Lock)
}
/** There is one file, and one part of it. */
function keepFile({ memory, number }: WorkerSetup): never {
  const words = new Int32Array(memory)
  const rows = Array.from(
    { length: MAX_MEMORY_OBJECTS },
    (_, i) => MEMORY_OBJECT_BASE + i * MemoryPart.WORDS,
  )
  const row = rows.find((one) => words[one + MemoryPart.Kind] === MemoryObjectKind.Part)
  if (row === undefined) throw new Error("nobody has mapped a file")
  while (Atomics.compareExchange(words, row + MemoryPart.Busy, 0, number + 1) !== 0);
  Atomics.add(new BigInt64Array(memory), (row + MemoryPart.Brings) / LONGS, 1n)
  return computeForEver(STUCK.File)
}
function computeForEver(stuck: Stuck): never {
  postMessage(stuck)
  for (;;);
}
