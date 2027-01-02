import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  StoreNotes,
  type Exchange,
  type ExchangeImports,
} from "../../../packages/waffle/kernel/shared-memory/exchange/contract.ts"

const wasm = new WebAssembly.Module(readFileSync(0))
const { piece, batch, staged } = StoreNotes
const notes = 65536
const room = notes + StoreNotes.bytes
const copy = 2 ** 21
const turn = 10
const page = 65536
const empty = 0n
const signedEnd = 2n ** 63n - 1n

type File = ReturnType<typeof fileOf>
function fileOf(count: number) {
  const length = count * piece
  const bytes = new Uint8Array(length + count * 8)
  return { count, length, bytes, marks: new BigUint64Array(bytes.buffer, length), brings: empty }
}

function machine(file: File, own = copy) {
  const twin = own + file.length
  // An invalid next piece would still lie inside memory. Only the part check can reject it.
  const pages = Math.ceil((twin + file.length) / page) + 1
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
  const data = new Uint8Array(memory.buffer)
  const turns = new Uint32Array(memory.buffer, notes, StoreNotes.bytes / 4)
  const list = new Uint32Array(memory.buffer, room, batch)
  const state = {
    seen: empty,
    brought: turn,
    ahead: 1,
    raised: false,
    marked: -1,
    forge: false,
    reads: 0,
  }
  const home: ExchangeImports["home"] = {
    read(from, to, length) {
      if (from >>> 0 < file.length) state.reads++
      data.set(file.bytes.subarray(from >>> 0, (from >>> 0) + length), to >>> 0)
      if (state.forge && from >>> 0 < file.length) list[0] = file.count
    },
    raise() {
      assert(!state.raised)
      state.raised = true
      file.brings++
    },
    mark(index) {
      assert(state.raised)
      assert.equal(state.marked, -1)
      state.marked = index
      file.marks[index] = file.brings
    },
    write(to, from, length) {
      assert.equal(state.marked, to >>> 14)
      assert.equal(file.marks[state.marked], file.brings)
      assert.ok((to >>> 0) + length <= file.length)
      state.marked = -1
      file.bytes.set(data.subarray(from >>> 0, (from >>> 0) + length), to >>> 0)
    },
  }
  const { exports } = new WebAssembly.Instance(wasm, { env: { memory }, home })
  for (const name of ["exchange", "pick", "merge", "note"])
    assert.equal(typeof exports[name], "function")
  const loops = exports as unknown as Exchange
  function sync(alone: 0 | 1 = 1, mirror = twin, base = notes) {
    state.raised = false
    const answer = loops.exchange(
      own,
      mirror,
      base,
      room,
      file.count,
      state.brought,
      state.brought + state.ahead,
      state.seen,
      file.brings === state.seen ? 0 : 1,
      alone,
    )
    assert.equal(answer, Number(state.raised))
    assert.equal(state.marked, -1)
    state.seen = file.brings
    return answer
  }
  return { data, own, twin, turns, list, state, loops, sync }
}

function kernelWrites() {
  const { loops, turns } = machine(fileOf(4))
  loops.note(notes, 2 ** 31 - 1, 2 + piece, turn)
  const middle = 2 ** 31 / piece
  assert.deepEqual(Array.from(turns.subarray(middle - 2, middle + 3)), [0, turn, turn, turn, 0])
  loops.note(notes, -piece, piece, turn)
  assert.equal(turns.at(-1), turn)
  assert.equal(turns.at(-2), 0)
  loops.note(notes, 0, 0, turn)
  loops.note(0, 0, piece, turn)
  assert.equal(turns[0], 0)
  assert.throws(() => loops.note(notes, -piece, piece + 1, turn), WebAssembly.RuntimeError)
}

function edges() {
  const file = fileOf(batch + 4)
  const { own, twin, data, state, turns, sync } = machine(file, 2 ** 31)
  const starts = [0, 2, 4, batch, batch + 3]
  for (const i of starts) {
    turns[own / piece + i - 1] = turn
    data[own + i * piece + 14] = i + 1
  }
  // An old note is ignored. An unchanged first vector does not select its piece.
  data[own + 8 * piece + 16] = 99
  turns[own / piece + 7] = turn
  turns[own / piece + 8] = turn - 1
  assert.equal(sync(), 1)
  assert.equal(file.brings, 1n)
  assert.equal(file.bytes[8 * piece + 16], 0)
  for (const i of starts) {
    assert.equal(file.marks[i], 1n)
    assert.equal(data[twin + i * piece + 14], (i + 1) & 255)
  }
  // Turns go round, so 0 is newer than the last ones before it.
  turns.fill(0xffff_fff0)
  state.brought = 0xffff_fffe
  state.ahead = 2
  turns[own / piece + 8] = 0
  assert.equal(sync(0), 1)
  assert.equal(file.bytes[8 * piece + 16], 99)
  assert.equal(file.marks[8], 2n)
  assert.equal(sync(), 0)
  assert.equal(file.brings, 2n)
  file.brings = signedEnd + 1n
  file.marks[batch + 2] = file.brings
  file.bytes[(batch + 2) * piece] = 67
  state.seen = signedEnd
  assert.equal(sync(0), 0)
  assert.equal(data[own + (batch + 2) * piece], 67)
}

/** Every place of a note in two groups, and the one in front of the first piece, against both ends of what counts. */
function ends() {
  const count = 8
  const file = fileOf(count)
  const { data, turns, own, twin, loops } = machine(file)
  const first = own / piece
  data[own] = 1
  for (const brought of [0, turn, 2 ** 31 - 2, 2 ** 31, 2 ** 32 - 2, 2 ** 32 - 1])
    for (const span of [0, 1, 2, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 3]) {
      const newest = (brought + span) >>> 0
      const picked = () => loops.pick(own, twin, notes, room, count, brought, newest, empty, 0)
      for (let at = first - 1; at < first + count; at++)
        for (const [after, expected] of [
          [-1, 0],
          [0, 1],
          [span, 1],
          [span + 1, 0],
        ] as const) {
          turns.fill(brought - 1, first - 1, first + count)
          turns[at] = brought + after
          assert.equal(
            picked(),
            expected,
            `${at - first}: ${after} after ${brought}, up to ${span}`,
          )
        }
    }
}

function selection() {
  const file = fileOf(4)
  const { data, turns, own, state, twin, loops, sync } = machine(file)
  file.brings = 2n
  file.marks.set([1n, 2n, 0n, 1n])
  file.bytes.fill(7, 0, file.length)
  state.seen = 1n
  turns.fill(turn)
  data[own] = 42
  assert.equal(sync(1, 0), 0)
  assert.equal(file.bytes[0], 7)
  assert.equal(state.reads, 1)
  assert.equal(data[own], 42)
  assert.equal(data[own + piece], 7)
  assert.equal(data[twin + piece], 0)
  assert.equal(loops.pick(own, twin, 0, room, 4, turn, turn, 0n, 0), 4)
  assert.equal(loops.pick(own, 0, notes, room, 4, turn, turn, 0n, 0), 0)
  for (const count of [0, 1, batch + 4]) {
    assert.throws(
      () => loops.pick(own, twin, notes, room, count, turn, turn, 0n, 0),
      WebAssembly.RuntimeError,
    )
  }
}

function forgedList() {
  const file = fileOf(4)
  const { data, own, state, sync } = machine(file)
  state.forge = true
  data[own] = 1
  data[own + piece] = 2
  assert.throws(() => sync(1, own + file.length, 0), WebAssembly.RuntimeError)
  assert.equal(state.reads, 1)
}

// An atomic load on a read-only mapping has already refreshed the copy under Busy.
function readOnlyAtomic() {
  const { data, own, loops } = machine(fileOf(4))
  const file = room + staged
  data.fill(0x11, 0, 16)
  data.fill(0x22, own, own + 16)
  data.fill(0x33, file, file + 16)
  const before = data.slice()
  for (const alone of [0, 1] as const) {
    assert.equal(loops.merge(own, 0, file, 16, alone), 0, "no twin, no publication")
    assert.deepEqual(data, before, "read-only merge must leave memory alone")
    assert.equal(loops.merge(-1, 0, -1, 0, alone), 0, "no twin, no access")
  }
}

// Overlap the twin by one lane. Its low half injects a sibling's byte into the
// high half of the copy after sampling and before the first compare-exchange.
function collision() {
  const { data, own, loops } = machine(fileOf(4))
  const file = room + staged
  const incoming = Uint8Array.of(11, 22, 33, 44, 55, 66, 77, 88)
  for (const alone of [0, 1] as const) {
    for (const byte of incoming.keys()) {
      data.fill(0, own, own + 24)
      data.fill(0, file, file + 8)
      data[file + byte] = 0xaa
      data.set(incoming, file + 8)
      assert.equal(loops.merge(own, own + 8, file, 16, alone), 0)
      const expected = incoming.slice()
      if (!alone) expected[byte] = 0xaa
      assert.deepEqual(data.slice(own + 8, own + 16), expected, "collision at byte " + byte)
    }
  }
}

readOnlyAtomic()
kernelWrites()
edges()
ends()
selection()
forgedList()
collision()

// Race-free programs. Each actor owns adjacent data bytes. Some writes cross
// piece boundaries. Other actors may observe them only after a send and receive
// or under a lock. Each synchronized read must match a single coherent memory.
function randomOf(seed: number) {
  let word = seed
  return (below: number) => {
    word = (word + 0x6d2b79f5) | 0
    let mixed = Math.imul(word ^ (word >>> 15), 1 | word)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

const Op = { Store: 0, Load: 1, Locked: 2, Add: 3, Send: 4, Receive: 5, Call: 6 } as const
const ops = Object.values(Op)
const orders = 400
const programs = 64
const world = fileOf(4)
const actors = Array.from({ length: 3 }, () => machine(world))
const counter = 32
const starts = [piece - 1, piece + 1, piece + 3]
const locations = starts.flatMap((at) => [at, at + 1]).concat(counter)
const reference = new Uint8Array(world.length)
type Actor = (typeof actors)[number]
function publish(actor: Actor, threaded: boolean) {
  // With siblings Brought is one turn behind the thread's own, and another one can be one turn ahead of it.
  actor.state.ahead = threaded ? 2 : 1
  actor.sync(threaded ? 0 : 1)
  actor.state.brought++
}
function visible(actor: Actor) {
  for (const at of locations) {
    assert.equal(actor.data[actor.own + at], world.bytes[at])
    assert.equal(actor.data[actor.twin + at], world.bytes[at])
  }
}
function play(order: readonly number[], plan: readonly number[][], threaded: boolean) {
  const pc = [0, 0, 0]
  for (const id of order) {
    const actor = actors[threaded && id === 2 ? 0 : id]!
    const op = plan[id]![pc[id]!]!
    pc[id] = pc[id]! + 1
    const at = starts[id]!
    const siblings = threaded && id !== 1
    if (op === Op.Store || op === Op.Send) {
      actor.turns[(actor.own + at) >>> 14] = actor.state.brought + Number(siblings)
      const value = (id + 3) * 11 + pc[id]!
      actor.data[actor.own + at] = reference[at] = value
      actor.data[actor.own + at + 1] = reference[at + 1] = value + 1
    }
    if (op === Op.Load) assert.equal(actor.data[actor.own + at], reference[at])
    if (op === Op.Store || op === Op.Load) continue
    publish(actor, siblings)
    if (op === Op.Add || op === Op.Locked) {
      assert.equal(actor.data[actor.own + counter], reference[counter])
      world.marks[0] = ++world.brings
      reference[counter] = reference[counter]! + 1
      world.bytes[counter] = reference[counter]!
      publish(actor, siblings)
    }
    if (op === Op.Receive || op === Op.Locked) visible(actor)
  }
  for (const actor of actors) publish(actor, threaded)
  for (const actor of actors) {
    publish(actor, threaded)
    visible(actor)
  }
  for (const at of locations) assert.equal(world.bytes[at], reference[at])
}
for (let seed = 1; seed <= programs; seed++) {
  const random = randomOf(seed * 7919)
  const plan = actors.map(() =>
    Array.from({ length: 1 + random(4) }, () => ops[random(ops.length)]!),
  )
  const order = plan.flatMap((work, id) => work.map(() => id))
  for (let i = 0; i < orders; i++) {
    for (let j = order.length - 1; j > 0; j--) {
      const k = random(j + 1)
      const prior = order[k]!
      order[k] = order[j]!
      order[j] = prior
    }
    play(order, plan, seed % 2 === 0)
  }
}
console.log(programs, "programs,", orders, "schedules each, with and without siblings")
