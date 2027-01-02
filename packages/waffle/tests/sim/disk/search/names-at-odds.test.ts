import { expect, test } from "bun:test"
import { hashOf } from "../../../../kernel/tables/name-hash.ts"
import { SAME_HASH } from "./many-names-input.ts"
import {
  type FolderNames,
  type NameInMemory,
  namesAtOdds,
  type SavedName,
} from "./names-at-odds.ts"

const FOLDER = 7
const [FIRST, SECOND, THIRD] = [11, 12, 13] as const
/** Each file has the number behind the cookie of its name. */
const fileOf = (cookie: number): number => cookie + 100
const onDisk = new Map<number, SavedName>([
  [FIRST, { name: "a", file: fileOf(FIRST) }],
  [SECOND, { name: "b", file: fileOf(SECOND) }],
])
const here = (cookie: number, name: string, isUnsaved = false): [number, NameInMemory] => [
  cookie,
  { name, file: fileOf(cookie), isUnsaved },
]
const first = here(FIRST, "a")
const all = new Map([first, here(SECOND, "b")])
const onlyFirst = new Map([first])
const second = new Set([SECOND])
const folder = (names: Partial<FolderNames>): FolderNames => ({
  folder: FOLDER,
  count: 2,
  onDisk,
  inMemory: all,
  removed: new Set(),
  away: new Set(),
  ...names,
})

test.each([
  ["all names are in memory", folder({})],
  ["none is", folder({ inMemory: new Map(), away: new Set(onDisk.keys()) })],
  ["one is, and the other one can come", folder({ inMemory: onlyFirst, away: second })],
  [
    "one is removed, and the disk still has it",
    folder({ count: 1, inMemory: onlyFirst, removed: second }),
  ],
  [
    "one is new, and the disk hasn't got it",
    folder({ count: 3, inMemory: new Map([...all, here(THIRD, "c", true)]) }),
  ],
  [
    "one is removed, and a new one has the same name",
    folder({ inMemory: new Map([first, here(THIRD, "b", true)]), removed: second }),
  ],
])("nothing is wrong when %s", (_, names) => {
  expect(namesAtOdds(names)).toEqual([])
})

test.each([
  ["is lost", folder({ count: 1, inMemory: onlyFirst })],
  ["is in memory and away", folder({ count: 3, away: second })],
  ["is c in memory", folder({ inMemory: new Map([first, here(SECOND, "c")]) })],
  ["is removed and can come back", folder({ inMemory: onlyFirst, removed: second, away: second })],
  [
    "counts as saved and is not",
    folder({ count: 3, inMemory: new Map([...all, here(THIRD, "c")]) }),
  ],
  [
    "is file 111 in memory, not 112",
    folder({
      inMemory: new Map([first, [SECOND, { ...here(SECOND, "b")[1], file: fileOf(FIRST) }]]),
    }),
  ],
  ["is there twice", folder({ count: 3, inMemory: new Map([...all, here(THIRD, "b", true)]) })],
  [
    "is there twice",
    folder({ count: 3, inMemory: new Map([first, here(THIRD, "b", true)]), away: second }),
  ],
  ["counts 1 names, and has 2", folder({ count: 1 })],
])("a name or a folder that %s", (what, names) => {
  const bad = namesAtOdds(names)
  expect(bad).toHaveLength(1)
  expect(bad[0]).toContain(what)
})

test("two names of the plans have the same hash", () => {
  const [one, other] = SAME_HASH.map((name) => {
    const words = new Int32Array(Math.ceil(name.length / Int32Array.BYTES_PER_ELEMENT))
    new TextEncoder().encodeInto(name, new Uint8Array(words.buffer))
    return hashOf(words, name.length)
  })
  expect(one).toBe(other!)
})
