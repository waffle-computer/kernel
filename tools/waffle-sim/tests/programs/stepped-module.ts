/** A small module as a tool leaves it that puts a step before each access. */
import { accessesOf, type Site, type WasmParts } from "../../threads/wasm.ts"

/** The accesses, and what the list beside the module says of them in the same order. */
enum At {
  LOAD = 0,
  STORE = 1,
  STORE_BYTE = 2,
  ADD = 3,
  COPY = 4,
  FILL = 5,
  NOTIFY = 6,
  WAIT = 7,
}
const SITES: readonly Site[] = [
  { kind: "load", op: "I32Load" },
  { kind: "store", op: "I32Store" },
  { kind: "store", op: "I32Store8" },
  { kind: "atomic", op: "I32AtomicRmwAdd" },
  { kind: "bulk", op: "MemoryCopy" },
  { kind: "bulk", op: "MemoryFill" },
  { kind: "atomic", op: "MemoryAtomicNotify" },
  { kind: "atomic", op: "MemoryAtomicWait32" },
]
/** What it imports. */
enum Call {
  PAUSE = 0,
  COPY = 1,
  FILL = 2,
  NOTIFY = 3,
  WAIT = 4,
}

const [I32, FUNCTION, END, CALL] = [0x7f, 0x60, 0x0b, 0x10] as const
const [MEMORY, SHARED_WITH_MAXIMUM] = [2, 3] as const
/** The version of the format. */
const HEAD = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00] as const
enum Section {
  TYPES = 1,
  IMPORTS = 2,
  FUNCTIONS = 3,
  EXPORTS = 7,
  CODE = 10,
}

const text = (name: string): readonly number[] =>
  [name.length].concat(Array.from(Buffer.from(name)))
const list = (parts: readonly (readonly number[])[]): readonly number[] =>
  [parts.length].concat(parts.flat())
/** Its length takes two bytes always. */
function section(id: Section, parts: readonly (readonly number[])[]): readonly number[] {
  const bytes = list(parts)
  return [id, (bytes.length & 0x7f) | 0x80, bytes.length >> 7].concat(bytes)
}
const type = (from: number, to: number): readonly number[] =>
  Array.of<number>(FUNCTION).concat(
    list(Array.from({ length: from }, () => [I32])),
    list(Array.from({ length: to }, () => [I32])),
  )

const get = (local: number): readonly number[] => [0x20, local]
const set = (local: number): readonly number[] => [0x21, local]
const number = (value: number): readonly number[] => [0x41, value]
const call = (what: Call, ...values: readonly (readonly number[])[]): readonly number[] =>
  values.flat().concat(CALL, what)
/** Before the access itself. */
const pause = (site: At): readonly number[] => call(Call.PAUSE, number(site), get(0))
interface Offered {
  readonly name: keyof Stepped
  readonly from: number
  readonly to: number
  readonly locals?: number
  readonly body: readonly (readonly number[])[]
}
const offered: readonly Offered[] = [
  {
    name: "add",
    from: 1,
    to: 0,
    locals: 1,
    body: [
      pause(At.LOAD),
      get(0),
      [0x28, 2, 0],
      number(1),
      [0x6a],
      set(1),
      pause(At.STORE),
      get(0),
      get(1),
      [0x36, 2, 0],
    ],
  },
  {
    name: "add_at_once",
    from: 1,
    to: 1,
    body: [pause(At.ADD), get(0), number(1), [0xfe, 0x1e, 2, 0]],
  },
  {
    name: "store_byte",
    from: 2,
    to: 0,
    body: [pause(At.STORE_BYTE), get(0), get(1), [0x3a, 0, 0]],
  },
  {
    name: "copy",
    from: 3,
    to: 0,
    body: [
      call(Call.COPY, number(At.COPY), get(0), get(1), get(2)),
      get(0),
      get(1),
      get(2),
      [0xfc, 0x0a, 0, 0],
    ],
  },
  {
    name: "fill",
    from: 3,
    to: 0,
    body: [
      call(Call.FILL, number(At.FILL), get(0), get(1), get(2)),
      get(0),
      get(1),
      get(2),
      [0xfc, 0x0b, 0],
    ],
  },
  {
    name: "wake",
    from: 2,
    to: 1,
    body: [call(Call.NOTIFY, number(At.NOTIFY), get(0), get(1))],
  },
  {
    name: "wait",
    from: 2,
    to: 1,
    body: [call(Call.WAIT, number(At.WAIT), get(0), get(1))],
  },
]
/** All addresses are in bytes. */
export interface Stepped {
  /** Loads a word, and stores one more. */
  add(address: number): void
  /** The same in one step. Answers what it was. */
  add_at_once(address: number): number
  store_byte(address: number, value: number): void
  copy(to: number, from: number, bytes: number): void
  fill(address: number, value: number, bytes: number): void
  wake(address: number, count: number): number
  wait(address: number, value: number): number
}

interface Imported {
  readonly name: string
  readonly from: number
  readonly to: number
}
const IMPORTS: readonly Imported[] = [
  { name: "pause", from: 2, to: 0 },
  { name: "copy", from: 4, to: 0 },
  { name: "fill", from: 4, to: 0 },
  { name: "notify", from: 3, to: 1 },
  { name: "wait", from: 3, to: 1 },
]
/** As the compiler leaves it, before a tool puts the steps in. Here it lacks those that only call the simulator. */
const plain: readonly Offered[] = offered
  .map((one) => ({ ...one, body: one.body.filter((part) => part.at(-2) !== CALL) }))
  .filter(({ body }) => body.length > 0)
function moduleBytes(
  imported: readonly Imported[],
  offered: readonly Offered[],
): Uint8Array<ArrayBuffer> {
  const memory = [text("kernel"), text("memory"), [MEMORY, SHARED_WITH_MAXIMUM, 1, 1]].flat()
  const functions = imported.map(({ name }, i) => [text("sim"), text(name), [0, i]].flat())
  const codes = offered.map(({ locals = 0, body }) => {
    const code = list(locals > 0 ? [[locals, I32]] : []).concat(body.flat(), END)
    return [code.length].concat(code)
  })
  const types = imported
    .map(({ from, to }) => type(from, to))
    .concat(offered.map(({ from, to }) => type(from, to)))
  return Uint8Array.from(
    Array.from<number>(HEAD).concat(
      section(Section.TYPES, types),
      section(Section.IMPORTS, [memory].concat(functions)),
      section(
        Section.FUNCTIONS,
        offered.map((_, i) => [imported.length + i]),
      ),
      section(
        Section.EXPORTS,
        offered.map(({ name }, i) => text(name).concat(0, imported.length + i)),
      ),
      section(Section.CODE, codes),
    ),
  )
}
export const stepped = async (): Promise<WasmParts> => ({
  bytes: 1,
  codes: {
    stepped: {
      module: await WebAssembly.compile(moduleBytes(IMPORTS, offered)),
      accesses: accessesOf(SITES),
      plain: await WebAssembly.compile(moduleBytes([], plain)),
    },
  },
  numbers: { answer: 42 },
  fingerprint: "stepped",
})
