/** What one import call costs, by the way it is made. */
import { gate, meter } from "../abi/gate.ts"
import { Jspi } from "../abi/placement.ts"

const I32 = 0x7f
const section = (id: number, body: readonly number[]): number[] => [id, body.length].concat(body)
/** `run(n)` calls the import, which takes and returns i32s, n times. */
function callerModule(arity: number): WebAssembly.Module {
  const params = Array.from({ length: arity }, () => I32)
  const args = params.flatMap(() => [0x20, 0])
  const code = [0, 0x03, 0x40].concat(args, [0x10, 0, 0x1a, 0x20, 0, 0x41, 1, 0x6b, 0x22, 0, 0x0d, 0, 0x0b, 0x0b])
  return new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
    section(1, [2, 0x60, arity].concat(params, [1, I32, 0x60, 1, I32, 0])),
    section(2, [1, 1, 0x6d, 1, 0x66, 0, 0]),
    section(3, [1, 1]),
    section(7, [1, 3, 0x72, 0x75, 0x6e, 0, 1]),
    section(10, [1, code.length].concat(code)),
  )))
}
export interface ImportCost {
  readonly way: string
  readonly arity: number
  /** Nanoseconds per call, one per batch. */
  readonly batchesNs: readonly number[]
  readonly callsPerBatch: number
}
const BATCH_MS = 10
const BATCHES = 15

async function time(way: string, arity: number, value: WebAssembly.ImportValue): Promise<ImportCost> {
  const run = Jspi.promising(new WebAssembly.Instance(callerModule(arity), { m: { f: value } }).exports.run)
  let calls = 256
  let ms = 0
  while (ms < BATCH_MS) {
    calls *= 2
    const started = performance.now()
    await run(calls)
    ms = performance.now() - started
  }
  const batchesNs: number[] = []
  for (let i = 0; i < BATCHES; i++) {
    const started = performance.now()
    await run(calls)
    batchesNs.push(((performance.now() - started) / calls) * 1e6)
  }
  return { way, arity, batchesNs, callsPerBatch: calls }
}

export async function importCosts(): Promise<ImportCost[]> {
  const rows: ImportCost[] = []
  let sum = 0
  const calls: readonly ((...args: number[]) => number)[] = [() => sum++ & 1, (a, b, c, d) => (sum = (a! + b! + c! + d!) | 0)]
  for (const plain of calls) {
    const arity = plain.length
    const suspending = new Jspi.Suspending(plain)
    const budget = new WebAssembly.Global({ value: "i32", mutable: true }, 256)
    const giveWay = new Jspi.Suspending((() => {}) as () => never)
    const isOver = (): number => (budget.value = 256) - 256
    rows.push(await time("plain import", arity, plain))
    rows.push(await time("suspending import that does not wait", arity, suspending))
    rows.push(await time("gate in front of a suspending import", arity, gate("i".repeat(arity), plain, suspending)))
    rows.push(await time("plain import with a call counter", arity, meter("i".repeat(arity), plain, isOver, giveWay, budget)))
    rows.push(await time("suspending import that waits for a resolved promise", arity, new Jspi.Suspending((...args) => Promise.resolve(plain(...args)))))
  }
  return rows
}
