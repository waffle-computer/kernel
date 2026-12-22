/**
 * What waiting processes cost those that work. Bun only, on the tables alone. Usage: sleepers.ts, in a copy where MAX_PROCS
 * is what COUNT says.
 */
import { SharedStore } from "../files/src/shared/shared-store.ts"
import { Kernel } from "../combined/kernel/kernel.ts"
import { F, MAX_PROCS } from "../combined/kernel/layout.ts"
import { bufferOf, newMemory, storeLayout } from "../combined/kernel/memory.ts"
import "./install.ts"

const at = storeLayout(64)
const memory = newMemory(at)
SharedStore.format(bufferOf(memory), at, false)
const kernel = new Kernel(memory, at, 0)
const first = kernel.createHost(0)
const pipeOf = (fd: number): number => kernel.fileWord(kernel.file(first, fd), F.Object)
const [never] = kernel.pipe(first, false) as readonly [number, number]
const [busy] = kernel.pipe(first, false) as readonly [number, number]
const byte = new Uint8Array(1)
const ROUNDS = 20_000
/** Nanoseconds for one byte in and out of a pipe, where a reader waits each time. */
function trip(): number {
  let best = Infinity
  for (let i = 0; i < 15; i++) {
    const started = performance.now()
    for (let round = 0; round < ROUNDS; round++) {
      kernel.readPipe(first, pipeOf(busy), false, byte)
      kernel.writePipe(first, pipeOf(busy), false, byte)
      kernel.readPipe(first, pipeOf(busy), false, byte)
    }
    best = Math.min(best, (performance.now() - started) / ROUNDS)
  }
  return best * 1e6
}
const alone = trip()
let asleep = 0
for (; asleep < MAX_PROCS - 2; asleep++) {
  const slot = kernel.fork(first)
  if (slot < 0) break
  kernel.readPipe(slot, pipeOf(never), false, byte)
}
console.log(JSON.stringify({ rows: MAX_PROCS, aloneNs: Math.round(alone), asleep, besideThemNs: Math.round(trip()) }))
/** One write that all of them wait for. */
const started = performance.now()
kernel.writePipe(first, pipeOf(never), false, byte)
console.log(JSON.stringify({ woken: asleep, us: +((performance.now() - started) * 1000).toFixed(1) }))
