// The test-only module calls mark(width) after each compare-exchange in merge.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const module = new WebAssembly.Module(readFileSync(0))
const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
const bytes = new Uint8Array(memory.buffer)
const copy = 64
const high = copy + 8
const staged = 128
const words = new Uint32Array(memory.buffer, high, 2)
const halves = new Uint16Array(memory.buffer, high, 4)
const value = 0x55555555
const sibling = 0xab

function observeCollision(hit: number) {
  const otherWord = Math.floor(hit / 4) ^ 1
  const otherHalf = Math.floor(hit / 2) ^ 1
  const counts = new Map<number, number>()
  let replaced = false
  function mark(width: number) {
    counts.set(width, (counts.get(width) ?? 0) + 1)
    const word = Atomics.load(words, otherWord)
    const half = Atomics.load(halves, otherHalf)
    assert(word === 0 || word === value, "mixed aligned u32")
    assert(half === 0 || half === (value & 0xffff), "mixed aligned u16")
    // A later store of the sampled value must survive. Retrying a successful
    // half, or splitting it again, would install the incoming value a second time.
    if (width !== 4 || word !== value || replaced) return
    Atomics.store(words, otherWord, 0)
    replaced = true
  }
  const unexpected = () => assert.fail("merge called the host")
  const home = { read: unexpected, raise: unexpected, mark, write: unexpected }
  const { merge } = new WebAssembly.Instance(module, { env: { memory }, home }).exports
  assert(typeof merge === "function")
  // The twin store puts a sibling byte in lane two between sampling and CAS.
  bytes.fill(0)
  bytes[staged + hit] = sibling
  bytes.fill(value & 0xff, staged + 8, staged + 16)
  assert.equal(merge(copy, high, staged, 16, 0), 0)
  assert.equal(bytes[high + hit], sibling)
  assert(replaced, "intact half never arrived")
  assert.equal(words[otherWord], 0, "successful half was retried")
  assert.equal(halves[otherHalf], value & 0xffff)
  // Two full lanes, then only the two children of each failed operation.
  for (const width of [8, 4, 2, 1]) assert.equal(counts.get(width), 2, "attempts at width " + width)
}
for (let byte = 0; byte < 8; byte++) observeCollision(byte)
