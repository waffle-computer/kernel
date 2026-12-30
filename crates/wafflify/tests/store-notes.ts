// Run by store_notes.rs. Each memory is sparse, with one test region above the signed boundary.
import assert from "node:assert/strict"
import { modulePair } from "./module-pair.ts"
import { StoreNotes } from "../../../packages/waffle/kernel/shared-memory/exchange/contract.ts"

const [plain, program] = modulePair()
const area = 65536
const piece = 16384
const high = 2 ** 31
const offset = 19
const turn = 42
const result = 0x123456789abcdef0n
const dispatched: [number, number, bigint, bigint][] = []
let checks = 0
function instance(code: WebAssembly.Module) {
  const memory = new WebAssembly.Memory({ initial: 32768 + 128, maximum: 65536, shared: true })
  const runtime_proc = {
    __waffle_fatal() {
      checks++
      current.value = turn + checks
      return 0
    },
    __waffle_wait32: () => 1,
    __waffle_wait64: () => 1,
    __waffle_atomic(op: number, address: number, first: bigint, second: bigint) {
      dispatched.push([op, address >>> 0, first, second])
      return result
    },
  }
  const { exports } = new WebAssembly.Instance(code, {
    env: { memory },
    runtime_proc,
  })
  function run(name: string, ...values: (number | bigint)[]) {
    const fn = exports[name]
    assert(typeof fn === "function")
    return fn(...values)
  }
  return { exports, run, bytes: new Uint8Array(memory.buffer) }
}
const original = instance(plain)
const noted = instance(program)
const current = noted.exports.note_turn
assert(current instanceof WebAssembly.Global)
assert.equal(current.value, 2)
const base = noted.exports.store_notes
assert(base instanceof WebAssembly.Global)
assert.equal(base.value, area + 16)
const notes = new Uint32Array(noted.bytes.buffer, base.value, 2 ** 18)
const bounds = new Uint32Array(noted.bytes.buffer, area, 2)
const edge = high + piece
function clear() {
  current.value = turn
  checks = 0
  notes.fill(0)
}
function compare(name: string, at: number, length: number, ...args: (number | bigint)[]) {
  for (const guest of [original, noted]) guest.bytes.fill(0x37, at - 1, at + length + 1)
  assert.equal(noted.run(name, ...args), original.run(name, ...args), name)
  assert.deepEqual(
    noted.bytes.slice(at - 1, at + length + 1),
    original.bytes.slice(at - 1, at + length + 1),
    name,
  )
}
function scalar(name: string, at: number) {
  clear()
  compare(name, at, 16, at - offset)
  const where = at >>> 14
  assert.deepEqual(Array.from(notes.subarray(where - 1, where + 2)), [0, turn, 0], name)
}
const stores = Object.keys(original.exports).filter((name) => name.includes(".store"))
assert.equal(stores.length, 14)
for (const name of stores) {
  for (const at of [edge - 1, edge, edge + 1, 2 * piece - 1, 2 * piece]) scalar(name, at)
}
// Target the word that notes itself. Reversing the order leaves the turn
// there instead of the original store, even with a single thread.
const self = base.value + (base.value >>> 14) * 4
for (const name of ["i32.store", "fill", "copy", "init"]) {
  clear()
  if (name === "i32.store") compare(name, self, 4, self - offset)
  if (name === "fill") compare(name, self, 4, self, 0x7f, 4)
  if (name === "copy") compare(name, self, 4, self, 0, 4)
  if (name === "init") compare(name, self, 4, self, 4)
}

function bulk(name: string, size: number) {
  clear()
  const at = edge - 2
  const source = edge + 3 * 1024 * 1024
  const args = name === "copy" ? [source, size] : [123, size]
  if (name === "init") args.shift()
  compare(name, at, size, at, ...args)
  const first = at >>> 14
  const past = size ? Math.ceil((at + size) / piece) : first
  assert.equal(notes[first - 1], 0)
  assert.equal(notes[past], 0)
  for (const note of notes.subarray(first, past)) assert.ok(note >= turn, name)
  if (size) assert.equal(notes[past - 1], current.value, name)
}
for (const name of ["fill", "copy", "init"]) {
  for (const length of [0, 1, 2, 3, 8]) bulk(name, length)
}
bulk("short", 4)
// n + 1 forces the short path inside the bulk helper. The direct constant
// and local-length cases above take different paths through instrumentation.
for (const name of ["computedFill", "computedCopy"]) {
  clear()
  compare(name, edge - 2, 4, edge - 2, 3)
  assert.equal(notes[(edge >>> 14) - 1], turn, name)
  assert.equal(notes[edge >>> 14], turn, name)
}
clear()
compare("largeInit", edge - 2, 2048, edge - 2, 2048)
assert(checks > 0, "memory.init must cross a checkpoint")
assert.equal(notes[(edge >>> 14) - 1], current.value, "first piece after checkpoint")
assert.equal(notes[edge >>> 14], current.value, "last piece after checkpoint")
for (const name of ["fill", "copy"]) bulk(name, 2 * 1024 * 1024 + 1)
// memmove from the end. A check can change the turn between the two writes.
clear()
const from = edge - 256
const length = (1 << 20) + piece
for (const guest of [original, noted]) {
  guest.bytes.fill(0x6a, from, from + length)
  guest.bytes.fill(0x59, from, from + 256)
  guest.run("copy", edge, from, length)
}
assert.deepEqual(noted.bytes.slice(edge, edge + length), original.bytes.slice(edge, edge + length))
assert(checks >= 2)
assert.equal(notes[edge >>> 14], current.value)
assert.equal(notes[(edge + length) >>> 14], 0)
assert.equal(notes[(edge >>> 14) - 1], 0)

// A trapping init observes a bad source only after marking both destinations.
clear()
assert.throws(() => noted.run("init", edge - 2, 9), WebAssembly.RuntimeError)
assert.equal(notes[edge >>> 14], turn)

function atomic(op: number) {
  const shape = (op - 0x10) % 7
  const wide = op === 2 || shape === 1 || shape >= 4
  const first = wide ? 0x1234_5678_90ab_cdefn : 0xfedc_ba98
  const second = wide ? 0x1111_2222_3333_4444n : 0xdead_beef
  const store = op >= 0x17 && op < 0x1e
  const load = op >= 0x10 && op < 0x17
  const args: (number | bigint)[] = [edge - offset]
  if (!load) args.push(first)
  if (op >= 0x48) args.push(second)
  if (op === 1 || op === 2) args.push(0n)
  const name = "op" + op
  bounds.set([edge + 8, edge + 15])
  compare(name, edge, 8, ...args)
  assert.equal(dispatched.length, 0)
  bounds.set([edge - 8, edge - 1])
  compare(name, edge, 8, ...args)
  assert.equal(dispatched.length, 0)
  bounds.set([edge, edge + 7])
  let answer: number | bigint | undefined = Number(BigInt.asIntN(32, result))
  if (wide && op !== 2) answer = result
  if (store) answer = undefined
  assert.equal(noted.run(name, ...args), answer, name)
  assert.deepEqual(dispatched.pop(), [op, edge, BigInt(args[1] ?? 0), BigInt(args[2] ?? 0)], name)
}
for (const op of [0, 1, 2]) atomic(op)
for (let op = 0x10; op <= 0x4e; op++) atomic(op)
// i32.atomic.load8_u on the last byte must still use the mapping.
const byteLoad = 0x12
const last = edge + 7
noted.run("op" + byteLoad, last - offset)
assert.deepEqual(dispatched.pop(), [byteLoad, last, 0n, 0n], "inclusive upper bound")
noted.run("fence")
assert.deepEqual(dispatched.pop(), [3, 0, 0n, 0n])
assert.throws(() => noted.run("op16", edge - offset + 1), WebAssembly.RuntimeError)
bounds.set([0, high])
assert.throws(() => noted.run("op16", -offset + 4), WebAssembly.RuntimeError)
assert.equal(dispatched.length, 0)
bounds.fill(0)
noted.run("fence")
assert.equal(dispatched.length, 0)
console.log("14 scalar and vector stores, 3 bulk operations, 66 address atomics and fence")

// All instances borrow one memory. Keep every slot live while the others write.
const shared = new WebAssembly.Memory({ initial: 64, maximum: 65536, shared: true })
const threads = Array.from({ length: StoreNotes.threads }, (_, i) => {
  const { exports } = new WebAssembly.Instance(program, {
    env: { memory: shared },
    runtime_proc: {
      __waffle_fatal: () => 0,
      __waffle_wait32: () => 1,
      __waffle_wait64: () => 1,
      __waffle_atomic: () => 0n,
    },
  })
  assert(exports.note_turn instanceof WebAssembly.Global)
  exports.note_turn.value = i + turn
  const address = base.value + StoreNotes.bytes + i * StoreNotes.room
  const room = new Uint8Array(shared.buffer, address, StoreNotes.room)
  room.fill(i + 1)
  return { exports, room }
})
for (const [i, thread] of threads.entries()) {
  const store = thread.exports["i32.store8"]
  assert(typeof store === "function")
  store(3 * 1024 * 1024 + i * piece - offset)
  assert(thread.room.every((byte) => byte === i + 1))
  const words = new Uint32Array(shared.buffer, base.value, StoreNotes.bytes / 4)
  assert.equal(words[(3 * 1024 * 1024) / piece + i], i + turn)
}
