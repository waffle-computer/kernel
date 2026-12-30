import { expect, test } from "bun:test"
import {
  StoreNotes,
  type Exchange,
  type ExchangeImports,
} from "../../../kernel/shared-memory/exchange/contract.ts"
import type { FileAtomic } from "../../../kernel/shared-memory/exchange/exchange.ts"
import { copy, fileOf, page, piece, scene } from "./fixture.ts"

const word = 8
const vector = word * 2

test("a load refreshes the entire mapping and publishes a sibling's adjacent store", () => {
  const { data, file, map, run, twin } = scene()
  const offset = page - word
  file.marks[0] = file.raise()
  file.data[34] = 73
  file.marks[3] = file.raise()
  const values = new BigUint64Array(file.buffer, 0, page / word)
  values[offset / word] = 0x7766_5544_3322_1100n
  const answer = run.exchange(map, file, {
    address: copy + offset,
    width: word,
    canStore: false,
    apply(at) {
      expect(at).toBe(offset)
      expect(data[copy + 34]).toBe(73)
      expect(data[twin + offset + 1]).toBe(0x11)
      expect(file.brings).toBe(2n)
      const before = Atomics.load(values, at / word)
      data[copy + offset - 2] = 0xaa
      data[copy + offset - word - 1] = 0xbb
      return before
    },
  })
  expect(answer).toEqual({ value: 0x7766_5544_3322_1100n, seen: 3n })
  expect(file.data[offset - 2]).toBe(0xaa)
  expect(file.data[offset - word - 1]).toBe(0)
  expect(data[twin + offset - 2]).toBe(0xaa)
  expect(file.marks[3]).toBe(3n)
  expect(file.marks[0]).toBe(1n)
})

test("mark before even a failed compare-exchange, then merge a successful store once", () => {
  const { run, data, twin, file, map } = scene()
  const offset = piece + 2
  const change: FileAtomic = {
    address: copy + offset,
    width: 2,
    canStore: true,
    apply(at) {
      expect(file.marks[1]).toBe(1n)
      expect(file.brings).toBe(1n)
      const words = new Uint16Array(file.buffer, 0, page / 2)
      return BigInt(Atomics.compareExchange(words, at / 2, 8, 9))
    },
  }
  const { seen, value } = run.exchange(map, file, change)
  expect({ seen, value }).toEqual({ seen: 1n, value: 0n })
  expect(file.data[offset]).toBe(0)
  const result = run.exchange({ ...map, seen, alone: true }, file, {
    ...change,
    apply(at) {
      expect(file.marks[1]).toBe(2n)
      data[copy + at - 1] = 73
      Atomics.store(new Uint16Array(file.buffer, 0, page / 2), at / 2, 0xabcd)
      return 0n
    },
  })
  expect(result).toEqual({ seen: 2n, value: 0n })
  expect(file.brings).toBe(2n)
  expect(file.data[offset - 1]).toBe(73)
  expect(data[copy + offset]).toBe(0xcd)
  expect(data[twin + offset + 1]).toBe(0xab)
})

test("a read-only atomic neither stages nor publishes the program's bytes", () => {
  const { file, run, map, room, data } = scene()
  const at = room + StoreNotes.staged
  data.fill(85, at, at + vector)
  file.data[page - 1] = 88
  file.marks[3] = file.raise()
  const load: FileAtomic = {
    canStore: false,
    address: copy + page - 1,
    width: 1,
    apply(offset) {
      expect(data[copy + offset]).toBe(88)
      data[copy + offset - 1] = 17
      return BigInt(Atomics.load(file.data, offset))
    },
  }
  const read = { ...map, twin: 0 }
  expect(run.exchange(read, file, load)).toEqual({ value: 88n, seen: 1n })
  expect(data.slice(at, at + vector)).toEqual(new Uint8Array(vector).fill(85))
  expect(file.data[page - 2]).toBe(0)
  expect(() => run.exchange(read, file, { ...load, canStore: true })).toThrow(RangeError)
  expect(file.brings).toBe(1n)
})

test("the last address, width and alignment are checked before any atomic effect", () => {
  const { run, file, map } = scene()
  const change: FileAtomic = {
    address: copy,
    canStore: true,
    width: 4,
    apply: () => {
      throw new Error("Invalid atomic reached the file")
    },
  }
  for (const address of [copy - 4, copy + 2, copy + page - 1, copy + page, 2 ** 32 + copy]) {
    expect(() => run.exchange(map, file, { ...change, address })).toThrow(RangeError)
  }
  expect(file.brings).toBe(0n)
})

test("the borrow ends on a throw and a second part uses only its own file", () => {
  const { run, file, map, data } = scene()
  const next = fileOf()
  const fault = new Error("File atomic failed")
  const load: FileAtomic = {
    address: copy,
    width: 1,
    canStore: false,
    apply() {
      expect(() => run.exchange(map, next)).toThrow("Nested exchange")
      throw fault
    },
  }
  expect(() => run.exchange(map, file, load)).toThrow(fault)
  next.marks[0] = next.raise()
  next.data[0] = 71
  expect(run.exchange(map, next)).toBe(1n)
  expect(data[copy]).toBe(71)
  expect(file.data[0]).toBe(0)
})

test("a low-word collision preserves just the competing byte at each position", async () => {
  const { guest, data, room } = scene()
  const unexpected = () => {
    throw new Error("merge called home")
  }
  const imports = {
    env: { memory: guest.memory },
    home: { read: unexpected, raise: unexpected, mark: unexpected, write: unexpected },
  } satisfies ExchangeImports
  // Only this direct call may alias the twin. Its high word overwrites the low
  // word of the copy between the sample and the compare-exchange.
  const file = Bun.file(new URL("../../../kernel/core/exchange.wasm", import.meta.url))
  const { instance } = await WebAssembly.instantiate(await file.bytes(), imports)
  const { exports } = instance
  const merge = exports.merge as Exchange["merge"]
  const stage = room + StoreNotes.staged
  const incoming = Uint8Array.of(3, 5, 7, 9, 11, 13, 15, 17)
  for (const byte of incoming.keys()) {
    data.fill(0, copy - word, copy + vector)
    data.set(incoming, stage)
    data.fill(0, stage + word, stage + vector)
    data[stage + word + byte] = 0x99
    expect(merge(copy, copy - word, stage, vector, 0)).toBe(0)
    const expected = incoming.slice()
    expected[byte] = 0x99
    expect(data.slice(copy, copy + word)).toEqual(expected)
  }
})
