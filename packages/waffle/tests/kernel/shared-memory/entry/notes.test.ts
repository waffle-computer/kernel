import { expect, test } from "bun:test"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import { MEMORY_OBJECT_BASE, MemoryPart } from "../../../../kernel/tables/regions.ts"
import { LazyExchange } from "../../../../kernel/shared-memory/entry/lazy.ts"
import { NO_ROOM, NoteHeader } from "../../../../kernel/shared-memory/entry/notes.ts"
import { OwnRoom } from "../../../../kernel/shared-memory/entry/own-room.ts"
import { busyOver } from "../../../../kernel/shared-memory/entry/waiting.ts"
import { bind, copy, fileOf, first, page, programAt, roomAt, scene } from "../fixture.ts"

const MEMORY = 3
const memory = (): WebAssembly.Memory =>
  new WebAssembly.Memory({ initial: copy / page, maximum: copy / page, shared: true })

test("the bounds take in every mapping, also at the end of the address space", () => {
  const shared = memory()
  const header = new NoteHeader(shared, first)
  expect(header.mapped).toBeUndefined()
  header.widen(5 * page, page)
  header.widen(9 * page, 2 * page)
  header.widen(7 * page, page)
  expect(header.mapped).toEqual({ from: 5 * page, bytes: 6 * page })
  header.widen(2 ** 32 - page, page)
  const [low, high] = new Uint32Array(shared.buffer, first + StoreNotes.low, 2)
  expect([low, high]).toEqual([5 * page, 2 ** 32 - 1])
  header.clear()
  expect(header.mapped).toBeUndefined()
})

test("each thread has a reserved room of its own, as long as there are some", () => {
  const shared = memory()
  const header = new NoteHeader(shared, first)
  const sibling = new NoteHeader(shared, first)
  const [others, linked]: [number, number[]] = [2 ** 31 - 1, []]
  header.addOther(others, (before) => linked.push(before))
  const rooms = Array.from({ length: StoreNotes.rooms }, (_, i) =>
    (i % 2 ? header : sibling).takeRoom(),
  )
  expect(rooms).toEqual(Array.from({ length: StoreNotes.rooms }, (_, i) => roomAt(i)))
  expect(header.takeRoom()).toBe(NO_ROOM)
  expect(sibling.giveRoom(roomAt(7))).toBe(true)
  for (const at of [roomAt(-1), roomAt(StoreNotes.rooms), copy])
    expect(sibling.giveRoom(at)).toBe(false)
  expect(header.takeRoom()).toBe(roomAt(7))
  header.addOther(5, (before) => linked.push(before))
  expect([header.others, linked]).toEqual([5, [0, others]])
  header.beginWith(4)
  expect([header.others, header.takeRoom()]).toEqual([4, roomAt(0)])
})

test("the exchange comes with the first mapping, and a thread has no buffer before that", async () => {
  const { guest, map, data, file } = scene()
  const program = programAt(first)
  let loads = 0
  const buffers = { get: () => file.buffer, request: () => Promise.resolve(0) }
  const load = () => {
    loads++
    return loads === 1 ? Promise.reject(new Error("refused")) : Promise.resolve(bind)
  }
  let isMapped = false
  const hasMaps = (memory: number): boolean => memory === MEMORY && isMapped
  const lazy = new LazyExchange({ load, buffers, hasMaps }, guest, {
    memory: MEMORY,
    program,
    roomOf: () => ({ program, room: roomAt(0) }),
  })
  lazy.run.setTurn(9)
  expect(program.note_turn.value).toBe(9)
  lazy.run.note(copy, 1)
  // From now on that would be lost, and nobody would know.
  isMapped = true
  expect(() => lazy.run.note(copy, 1)).toThrow("before the exchange")
  expect(lazy.run.hasStores(map)).toBe(true)
  expect(lazy.homes.get(1)).toBeUndefined()
  expect(() => lazy.run.exchange(map, fileOf())).toThrow("not here yet")
  expect(loads).toBe(0)
  await expect(lazy.ready()).rejects.toThrow("refused")
  expect(lazy.isReady).toBe(false)
  await Promise.all([lazy.ready(), lazy.ready()])
  expect(loads).toBe(2)
  expect(lazy.homes.get(1)).toBe(file.buffer)
  data[copy] = 5
  lazy.run.note(copy, 1)
  expect(lazy.run.exchange(map, file)).toBe(1n)
  expect(file.data[0]).toBe(5)
})

test("an exchange gets the turn from before it came, and each one after that", async () => {
  const { guest } = scene()
  const program = programAt(first)
  const turns: number[] = []
  const noting: typeof bind = (...given) => {
    const bound = bind(...given)
    return { ...bound, setTurn: (turn) => void (turns.push(turn), bound.setTurn(turn)) }
  }
  const host = {
    load: () => Promise.resolve(noting),
    buffers: { get: () => undefined, request: () => Promise.resolve(0) },
    hasMaps: () => true,
  }
  const owner = { memory: MEMORY, program, roomOf: () => ({ program, room: roomAt(0) }) }
  const lazy = new LazyExchange(host, guest, owner)
  lazy.run.setTurn(8)
  lazy.run.setTurn(9)
  expect(turns).toEqual([])
  await lazy.ready()
  expect(turns).toEqual([9])
  lazy.run.setTurn(10)
  expect(turns).toEqual([9, 10])
  expect(program.note_turn.value).toBe(10)
  // One that comes before the thread is in has no turn yet.
  turns.length = 0
  await new LazyExchange(host, guest, owner).ready()
  expect(turns).toEqual([])
})

test("a program without notes grows by one page for all of its exchanges, and by another when that page is somebody else's now", () => {
  const { guest, size } = scene()
  const has = size.words[0]!
  let grown = 0
  const grow = (pages: number): number => {
    grown++
    const had = guest.memory.grow(pages)
    size.words[0]! += pages
    return had
  }
  const room = new OwnRoom(guest, grow)
  expect(grown).toBe(0)
  const at = room.take()
  expect(at).toBe(has * page)
  // What an exchange leaves there is no matter.
  guest.bytes.fill(1, at, at + StoreNotes.room)
  expect(room.take()).toBe(at)
  expect(grown).toBe(1)
  guest.bytes.fill(1, at, at + page)
  expect(() => new OwnRoom(guest, () => -1).take()).toThrow(RangeError)
  expect(() => room.take()).toThrow(RangeError)
  expect(grown).toBe(2)
  size.words[0] = has
  expect(() => room.take()).toThrow(RangeError)
  expect(grown).toBe(3)
})

test("a wait for a part is over when its holder lets go, or after a while without that", async () => {
  const words = new Int32Array(
    new SharedArrayBuffer((MEMORY_OBJECT_BASE + 2 * MemoryPart.WORDS) * 4),
  )
  const at = MEMORY_OBJECT_BASE + MemoryPart.WORDS + MemoryPart.Busy
  await busyOver(words, 2, 3)
  words[at] = 3
  const freed = busyOver(words, 2, 3)
  Atomics.store(words, at, 0)
  Atomics.notify(words, at)
  await freed
  words[at] = 3
  await busyOver(words, 2, 3)
  expect(words[at]).toBe(3)
})
