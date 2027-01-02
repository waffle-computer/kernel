import assert from "node:assert/strict"
import { StoreNotes } from "../../../packages/waffle/kernel/shared-memory/exchange/contract.ts"
import { modulePair } from "./module-pair.ts"

const [program, companion] = modulePair()
const memory = new WebAssembly.Memory({ initial: 64, maximum: 128, shared: true })
const imports = {
  env: { memory },
  wasi: { "thread-spawn": () => -1 },
  runtime_proc: {
    __waffle_fatal: () => 0,
    __waffle_wait32: () => 1,
    __waffle_wait64: () => 1,
    __waffle_atomic: () => assert.fail("all addresses are private"),
  },
}
const mode = { normal: 0, captured: 3 } as const
const destination = 3 << 20
const words = new Uint32Array(memory.buffer)
const childTurn = 77
const resumed = 1

function instance(turn: number) {
  const { exports } = new WebAssembly.Instance(program, imports)
  const {
    _start,
    __wafflify_state,
    __wafflify_arena,
    __wafflify_rewind,
    __wafflify_copies,
    store_notes,
    note_turn,
  } = exports
  assert(typeof _start === "function" && typeof __wafflify_state === "function")
  assert(typeof __wafflify_arena === "function" && typeof __wafflify_rewind === "function")
  assert(__wafflify_copies instanceof WebAssembly.Table)
  assert(
    store_notes instanceof WebAssembly.Global && note_turn instanceof WebAssembly.Global,
    "forkable program has store notes",
  )
  note_turn.value = turn
  return {
    exports,
    start: _start,
    state: __wafflify_state,
    arena: __wafflify_arena,
    rewind: __wafflify_rewind,
    copies: __wafflify_copies,
    note: store_notes.value / words.BYTES_PER_ELEMENT + destination / StoreNotes.piece,
  }
}

const parent = instance(50)
parent.start()
assert.equal(parent.state(), mode.captured)
assert.equal(words[destination / words.BYTES_PER_ELEMENT], 0)
assert.equal(words[parent.note], 0)

const child = instance(childTurn)
const { exports: copies } = new WebAssembly.Instance(companion, {
  ...imports,
  __wafflify_main: child.exports,
})
for (const [name, copy] of Object.entries(copies)) {
  if (/^c\d+$/.test(name)) child.copies.set(Number(name.slice(1)), copy)
}
child.rewind(parent.arena())
child.start()
assert.equal(child.state(), mode.normal)
assert.equal(words[destination / words.BYTES_PER_ELEMENT], resumed)
assert.equal(words[child.note], childTurn, "resumed store uses the child's turn")
assert.equal(words[child.note - 1], 0, "only the effective address is noted")
