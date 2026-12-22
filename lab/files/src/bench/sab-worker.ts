/// <reference lib="webworker" />
import { COPY_WASM } from "./copy-wasm.ts"
import { perCall, summary, Summary } from "./stats.ts"

const MIB = 1 << 20
/** Copies between the kernel's shared memory and a guest's private one: `set` against one Wasm instruction. */
function run(): Record<string, unknown> {
  const kernelMemory = new WebAssembly.Memory({ initial: 1024, maximum: 1024, shared: true })
  const guestMemory = new WebAssembly.Memory({ initial: 1024 })
  const kernel = new Uint8Array(kernelMemory.buffer)
  const guest = new Uint8Array(guestMemory.buffer)
  const other = new Uint8Array(64 * MIB)
  const out: Record<string, unknown> = {}
  let copies: { out(to: number, from: number, n: number): void; in(to: number, from: number, n: number): void } | undefined
  try {
    const module = new WebAssembly.Module(Uint8Array.from(atob(COPY_WASM), (c) => c.charCodeAt(0)))
    copies = new WebAssembly.Instance(module, { e: { kernel: kernelMemory, guest: guestMemory } }).exports as never
  } catch (error) {
    out["two memories in one module"] = String((error as Error).message).slice(0, 200)
  }
  for (let i = 0; i < 64 * MIB; i += 4096) kernel[i] = guest[i] = other[i] = i
  // Walk through 32 MiB so that the copies are not all in the smallest cache.
  for (const n of [128, 1024, 4096, 5480, 65536, MIB]) {
    const span = 32 * MIB - n
    const step = Math.max(4096, (n + 4095) & ~4095)
    const count = Math.max(4, Math.min(2000, Math.floor((8 * MIB) / n)))
    let at = 0
    const next = (): number => (at = at + step > span ? 0 : at + step)
    const ways: Record<string, () => number> = {
      "private to private, set": () => perCall(count, () => { const a = next(); guest.set(other.subarray(a, a + n), a) }),
      "shared to private, set": () => perCall(count, () => { const a = next(); guest.set(kernel.subarray(a, a + n), a) }),
      "private to shared, set": () => perCall(count, () => { const a = next(); kernel.set(guest.subarray(a, a + n), a) }),
      "shared to shared, copyWithin": () => perCall(count, () => { const a = next(); kernel.copyWithin(a + 32 * MIB, a, a + n) }),
    }
    if (copies) {
      const c = copies
      ways["shared to private, Wasm"] = () => perCall(count, () => { const a = next(); c.out(a, a, n) })
      ways["private to shared, Wasm"] = () => perCall(count, () => { const a = next(); c.in(a, a, n) })
    }
    const times: Record<string, number[]> = {}
    for (let i = 0; i < 25; i++) for (const [name, way] of Object.entries(ways)) (times[name] ??= []).push(way() * 1000)
    // The first rounds warm the engine up.
    out[`${n} bytes (us)`] = Object.fromEntries(Object.entries(times).map(([name, t]) => [name, summary(t.slice(5)) satisfies Summary]))
  }
  // The other costs of shared state: atomic loads against plain ones, and one uncontended lock round.
  const words = new Int32Array(kernelMemory.buffer)
  const plain = new Int32Array(other.buffer)
  let sum = 0
  const loops: Record<string, () => number> = {
    "plain load, private": () => perCall(1, () => { for (let i = 0; i < 1e6; i++) sum += plain[i & 0xffff]! }),
    "plain load, shared": () => perCall(1, () => { for (let i = 0; i < 1e6; i++) sum += words[i & 0xffff]! }),
    "Atomics.load": () => perCall(1, () => { for (let i = 0; i < 1e6; i++) sum += Atomics.load(words, i & 0xffff) }),
    "Atomics.store": () => perCall(1, () => { for (let i = 0; i < 1e6; i++) Atomics.store(words, i & 0xffff, i) }),
    "lock and unlock": () => perCall(1, () => { for (let i = 0; i < 1e6; i++) { Atomics.compareExchange(words, 7, 0, 1); Atomics.store(words, 7, 0) } }),
  }
  const loopTimes: Record<string, number[]> = {}
  for (let i = 0; i < 15; i++) for (const [name, loop] of Object.entries(loops)) (loopTimes[name] ??= []).push(loop())
  out["one operation (ns)"] = Object.fromEntries(Object.entries(loopTimes).map(([name, t]) => [name, summary(t.slice(5))]))
  out.sink = sum % 7
  return out
}
addEventListener("message", () => {
  try {
    postMessage({ ok: run() })
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
