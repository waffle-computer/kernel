import { expect, test } from "bun:test"
import { StoreNotes } from "../../../kernel/shared-memory/exchange/contract.ts"
import {
  batch,
  bind,
  copy,
  fileOf,
  first,
  page,
  piece,
  programAt,
  roomAt,
  scene,
  turn,
} from "./fixture.ts"

test("each thread notes kernel writes with the turn after re-entry, including the last piece", () => {
  const { run, notes, program, guest, map, room, data } = scene()
  const sibling = programAt(first)
  const other = bind(guest, { program: sibling, room: roomAt(0) })
  other.setTurn(turn - 1)
  other.note(copy, 1)
  run.setTurn(turn + 1)
  run.note(copy + 2 * piece - 1, piece + 2)
  run.note(copy, 0)
  expect(program.note_turn.value).toBe(turn + 1)
  expect(sibling.note_turn.value).toBe(turn - 1)
  const start = copy / piece
  expect(Array.from(notes.subarray(start, start + 4))).toEqual([
    turn - 1,
    turn + 1,
    turn + 1,
    turn + 1,
  ])
  const list = new DataView(data.buffer)
  const main = first + StoreNotes.bytes
  list.setUint32(main, 91, true)
  expect(run.hasStores(map)).toBe(true)
  expect(list.getUint32(room, true)).toBe(1)
  expect(list.getUint32(main, true)).toBe(91)
  // Brought is never ahead of what the thread itself could meet.
  other.setTurn(turn + 1)
  expect(other.hasStores({ ...map, brought: turn + 2 })).toBe(false)
})

test("one raise covers two batches, and a crossing from the previous batch is picked", () => {
  const after = batch * piece
  const { run, file, map, data, notes, twin } = scene(after + page)
  notes[(copy + after) / piece - 1] = turn
  data[copy + after + 7] = 19
  expect(run.hasStores(map)).toBe(true)
  run.note(copy + 20, 1)
  data[copy + 20] = 81
  data[copy + 2 * piece + 20] = 48
  const seen = run.exchange(map, file)
  expect(seen).toBe(1n)
  expect(file.brings).toBe(1n)
  expect(file.marks[0]).toBe(1n)
  expect(file.marks[batch]).toBe(1n)
  expect(file.data[20]).toBe(81)
  expect(file.data[after + 7]).toBe(19)
  expect(data[twin + after + 7]).toBe(19)
  expect(file.data[2 * piece + 20]).toBe(0)
  expect(run.exchange({ ...map, seen }, file)).toBe(seen)
})

test("the local check reaches a note in the last batch and ignores an older turn after wrap", () => {
  const { notes, map, run } = scene(batch * piece + page)
  const last = (copy + map.bytes) / piece - 1
  notes.fill(0xffff_fff0)
  const older = { ...map, brought: 0xffff_fffe }
  expect(run.hasStores(older)).toBe(false)
  notes[last] = 0
  expect(run.hasStores(older)).toBe(true)
})

/** The thread's own turn, and how many turns there are between Brought and the last one that counts. */
const SPANS = [turn, 0xffff_ffff, 0xffff_fffe, 2 ** 31 - 1, 2 ** 31].flatMap((own) =>
  [0, 1, 2, 2 ** 30, 2 ** 31, 2 ** 31 + 1, 2 ** 32 - 2].map((span) => [own, span] as const),
)

test("a note counts from Brought up to one turn after the thread's own", () => {
  const { notes, map, run, data, file } = scene()
  const start = copy / piece
  // The first vector of the first piece is what a note in front of the mapping is about.
  data[copy + 3] = 5
  const isNew = (at: number, note: number, brought: number): boolean => {
    notes.fill(brought - 1, start - 1, start + 4)
    notes[at] = note
    return run.hasStores({ ...map, brought: brought >>> 0 })
  }
  for (const [own, span] of SPANS) {
    run.setTurn(own)
    const newest = own + 1
    const oldest = newest - span
    const found = [start - 1, start, start + 3].map((at) =>
      [oldest - 1, oldest, newest, newest + 1].map((note) => isNew(at, note, oldest)),
    )
    const expected = [false, true, true, false]
    expect({ own, span, found }).toEqual({ own, span, found: [expected, expected, expected] })
  }
  run.setTurn(turn)
  notes.fill(turn - 1, start - 1, start + 4)
  notes[start - 1] = turn + 2
  expect(run.exchange(map, file)).toBe(0n)
  notes[start - 1] = turn + 1
  expect(run.exchange(map, file)).toBe(1n)
  expect(file.data[3]).toBe(5)
})

test("read-only copies consume only newer file notes and never publish even with forged turns", () => {
  const { data, twin, notes, run, map } = scene()
  const seen = (1n << 63n) - 1n
  const file = fileOf(page, seen + 1n)
  file.marks.set([seen, file.brings])
  file.data.fill(23)
  data[copy] = 92
  notes.fill(turn)
  const read = { ...map, twin: 0, seen }
  expect(run.hasStores(read)).toBe(false)
  expect(run.exchange(read, file)).toBe(seen + 1n)
  expect(data[copy]).toBe(92)
  expect(file.data[0]).toBe(23)
  expect(data[copy + piece]).toBe(23)
  expect(data[twin + piece]).toBe(0)
  expect(file.brings).toBe(seen + 1n)
})

test("without notes every writable piece participates and only changed vectors go over", () => {
  const { data, guest, file, map, twin, notes } = scene()
  const run = bind(guest, { room: page })
  run.setTurn(turn)
  run.note(copy, page)
  expect(notes[copy / piece]).toBe(0)
  expect(run.hasStores(map)).toBe(true)
  data[copy + page - 1] = 57
  data[copy + 21] = 18
  file.data[22] = 88
  file.data[42] = 49
  const held = {
    ...file,
    raise() {
      expect(Array.from(file.marks)).toEqual([0n, 0n, 0n, 0n])
      expect(file.data[page - 1]).toBe(0)
      return file.raise()
    },
  }
  expect(run.exchange({ ...map, alone: true }, held)).toBe(1n)
  expect(Array.from(file.marks)).toEqual([1n, 0n, 0n, 1n])
  expect(file.data[page - 1]).toBe(57)
  expect(data[twin + page - 1]).toBe(57)
  expect(file.data[21]).toBe(18)
  expect(data[copy + 22]).toBe(88)
  expect(data[copy + 42]).toBe(0)
  expect(file.data[42]).toBe(49)
})

test("a signed Wasm room pointer above 2 GiB still addresses the guest, in both directions", () => {
  const high = 2 ** 31
  const { run, file, map, data, notes, twin } = scene(page, high + copy, high + first)
  const address = map.copy + page - 1
  run.note(address, 1)
  expect(notes[Math.floor(address / piece)]).toBe(turn)
  data[address] = 62
  file.data[page - 2] = 71
  file.marks[3] = file.raise()
  expect(run.exchange(map, file)).toBe(2n)
  expect(file.data[page - 1]).toBe(62)
  expect(data[twin + page - 1]).toBe(62)
  expect(data[address - 1]).toBe(71)
})

test("prepare fills from the held file, including the new twin on upgrade, without copying notes", () => {
  const { data, run, file, map, twin, notes } = scene()
  file.data[0] = 44
  file.data[page - 1] = 77
  file.marks[0] = file.raise()
  data[twin] = 33
  run.fill({ ...map, twin: 0 }, file)
  expect(data[copy]).toBe(44)
  expect(data[copy + page - 1]).toBe(77)
  expect(data[twin]).toBe(33)
  file.data[0] = 88
  data[copy + 4] = 31
  run.fill(map, file)
  expect(data.subarray(copy, twin)).toEqual(file.data)
  expect(data.subarray(twin, twin + page)).toEqual(file.data)
  expect(file.data[4]).toBe(0)
  expect(file.brings).toBe(1n)
  expect(notes[copy / piece]).toBe(0)
})
