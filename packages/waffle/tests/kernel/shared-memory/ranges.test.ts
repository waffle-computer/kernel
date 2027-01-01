import { expect, test } from "bun:test"
import { EXCHANGE_VALUES, StoreNotes } from "../../../kernel/shared-memory/exchange/contract.ts"
import { loadExchange } from "../../../kernel/shared-memory/exchange/exchange.ts"
import { Guest } from "../../../kernel/abi/guest.ts"
import { bind, copy, first, page, piece, programAt, roomAt, scene, turn } from "./fixture.ts"

test("validate the recipe and the room before using them", () => {
  const { guest, program, data } = scene()
  const taken = [first - StoreNotes.header, first, roomAt(0) - 16, roomAt(StoreNotes.rooms) - 16]
  for (const room of taken.concat(roomAt(0) + 8, -16, copy + 8, data.length))
    expect(() => bind(guest, { program, room })).toThrow(RangeError)
  for (const at of [0, StoreNotes.header, first + 1, copy])
    expect(() => bind(guest, { program: programAt(at), room: roomAt(0) })).toThrow(RangeError)
  for (const room of [3, -16, guest.bytes.length - StoreNotes.room + 16])
    expect(() => bind(guest, { room })).toThrow(RangeError)
  const privateGuest = new Guest()
  privateGuest.bind(new WebAssembly.Memory({ initial: 1 }))
  expect(() => bind(privateGuest, { room: 0 })).toThrow(WebAssembly.LinkError)
})

test("reject partial pages, overlapping ranges and hidden backing before selecting any pieces", () => {
  const { run, map, file, twin, data } = scene()
  run.note(copy, 1)
  data[copy] = 49
  const invalid = [
    { copy: copy + 16 },
    { twin: twin - 8 },
    { twin: copy },
    { copy: page },
    { twin: page * 2 },
    { copy: -page },
    { copy: copy + 2 ** 32 },
    { twin: data.length },
    { bytes: 0 },
    { bytes: piece },
    { bytes: page + 1 },
  ]
  for (const patch of invalid) {
    const bad = { ...map, ...patch }
    expect(() => run.hasStores(bad)).toThrow(RangeError)
    expect(() => run.exchange(bad, file)).toThrow(RangeError)
  }
  expect(file.brings).toBe(0n)
  expect(data[twin]).toBe(0)
})

test("a mapping lies neither over the notes nor over a room elsewhere", () => {
  const { guest, program, map, file, twin } = scene()
  const own = { from: twin, end: twin + page }
  const [other, before] = [copy, first - StoreNotes.header]
  for (const room of [own.from, own.end - StoreNotes.room]) {
    const run = bind(guest, { program, room })
    run.setTurn(turn)
    for (const over of [{ twin }, { copy: twin, twin: other }, { twin: before }]) {
      const bad = { ...map, ...over }
      expect(() => run.hasStores(bad)).toThrow(RangeError)
      expect(() => run.exchange(bad, file)).toThrow(RangeError)
      expect(() => run.fill(bad, file)).toThrow(RangeError)
    }
    // The same memory is free for whoever has a reserved room.
    expect(run.hasStores({ ...map, twin: 0 })).toBe(false)
  }
  const reserved = bind(guest, { program, room: roomAt(1) })
  reserved.setTurn(turn)
  expect(reserved.hasStores(map)).toBe(false)
})

test("the held part contains exactly the data and one u64 per piece", () => {
  const { run, map, file } = scene()
  const exact = file.buffer.byteLength
  const buffers = [
    new SharedArrayBuffer(page),
    new SharedArrayBuffer(exact - 1),
    new SharedArrayBuffer(exact + 1),
    new SharedArrayBuffer(exact, { maxByteLength: exact + page }),
  ]
  for (const buffer of buffers)
    expect(() => run.exchange(map, { ...file, buffer })).toThrow(RangeError)
})

test("notes and byte transfers follow the visible size through growth and reject a new program", () => {
  const { run, guest, size, map, notes, file, data } = scene()
  const next = data.length
  const moved = { ...map, twin: next }
  guest.memory.grow(1)
  for (const [at, count] of [
    [next, 1],
    [next - 1, 2],
    [0, -1],
    [-1, 1],
    [2 ** 32, 1],
  ] as const)
    expect(() => run.note(at, count)).toThrow(RangeError)
  expect(notes[next / piece - 1]).toBe(0)
  expect(() => run.exchange(moved, file)).toThrow(RangeError)
  Atomics.add(size.words, 0, 1)
  run.note(next + page - 1, 1)
  expect(notes[(next + page) / piece - 1]).toBe(turn)
  file.data[0] = 87
  file.marks[0] = file.raise()
  expect(run.exchange(moved, file)).toBe(1n)
  expect(guest.bytes[next]).toBe(87)
  const pages = next / page
  guest.bind(new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true }))
  expect(() => run.note(copy, 1)).toThrow(RangeError)
  expect(() => run.exchange(map, file)).toThrow(RangeError)
})

test("a forged list entry traps before a transfer can write over the file notes", () => {
  const { run, map, data, file, room } = scene()
  run.note(copy, page)
  data[copy] = 31
  data[copy + piece] = 92
  const list = new Uint32Array(data.buffer, room, StoreNotes.batch)
  const held = {
    ...file,
    raise() {
      list[0] = page / piece
      return file.raise()
    },
  }
  expect(() => run.exchange(map, held)).toThrow(WebAssembly.RuntimeError)
  expect(file.data[piece]).toBe(92)
  expect(file.data[0]).toBe(0)
  expect(Array.from(file.marks)).toEqual([0n, 1n, 0n, 0n])
})

test("a missing exchange export fails at binding before a part is held", async () => {
  const { guest } = scene()
  const empty = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0))
  const missing = await loadExchange(async () => empty, EXCHANGE_VALUES)
  expect(() => missing(guest, { room: page })).toThrow(WebAssembly.LinkError)
})
