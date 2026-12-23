/**
 * What it costs to copy bytes between shared and private memory, and to grow a Wasm memory while others live.
 * Usage: bun copies.ts ENGINE [whole]
 */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium", whole] = process.argv.slice(2) as [Engine, string?]
/** Runs in the page, so it uses nothing from outside. */
function measure() {
  const MIB = 1 << 20
  const rate = (from: Uint8Array, into: Uint8Array): number => {
    const rounds = Math.max(4, Math.floor((32 * MIB) / from.length))
    for (let i = 0; i < 4; i++) into.set(from)
    const started = performance.now()
    for (let i = 0; i < rounds; i++) into.set(from)
    return Math.round((rounds * from.length) / MIB / ((performance.now() - started) / 1000))
  }
  const copies: Record<string, number> = {}
  const memory = new WebAssembly.Memory({ initial: 64 })
  for (const size of [4096, 65536, MIB]) {
    const shared = new Uint8Array(new SharedArrayBuffer(size + 64))
    const own = new Uint8Array(size + 64)
    for (const shift of [0, 4, 1]) {
      const into = new Uint8Array(memory.buffer, 4096, size)
      copies[`shared+${shift} to wasm, ${size}`] = rate(shared.subarray(shift, shift + size), into)
      copies[`wasm to shared+${shift}, ${size}`] = rate(into, shared.subarray(shift, shift + size))
      copies[`private+${shift} to wasm, ${size}`] = rate(own.subarray(shift, shift + size), into)
    }
  }
  const grown: Record<string, number> = {}
  const alive: WebAssembly.Memory[] = []
  for (const others of [0, 2, 4, 8, 16, 32]) {
    while (alive.length < others) alive.push(new WebAssembly.Memory({ initial: 17, maximum: 65536 }))
    const one = new WebAssembly.Memory({ initial: 17, maximum: 65536 })
    const started = performance.now()
    for (let i = 0; i < 64; i++) {
      one.grow(16)
      new Uint8Array(one.buffer, one.buffer.byteLength - MIB).fill(1)
    }
    grown[`64 x 1 MiB beside ${others}`] = Math.round((performance.now() - started) * 10) / 10
  }
  return { copies, grown, alive: alive.length }
}
const lab = await openLab(engine, { whole: whole === "whole" })
console.log(engine, lab.version, JSON.stringify(await lab.run(measure), null, 1))
await lab.close()
process.exit(0)
