import { expect, test } from "bun:test"
import { hashOf } from "../../../../kernel/tables/name-hash.ts"
import { SAME_HASH } from "./many-names-input.ts"
import { type Away, AwayKind, type FolderNames, namesAtOdds } from "./names-at-odds.ts"

const FOLDER = 7
const [FIRST, SECOND, THIRD] = [11, 12, 13] as const
const onDisk = new Map([
  [FIRST, { name: "a", hash: 1 }],
  [SECOND, { name: "b", hash: 2 }],
])
const saved = (name: string) => ({ name, isUnsaved: false })
const table = (...entries: readonly (readonly [number, number])[]): Away => ({
  kind: AwayKind.TABLE,
  entries: new Map(entries),
})
const folder = (names: Partial<FolderNames>): FolderNames => ({
  folder: FOLDER,
  onDisk,
  inMemory: new Map(),
  removed: new Set(),
  away: { kind: AwayKind.NONE },
  ...names,
})
const all = new Map([
  [FIRST, saved("a")],
  [SECOND, saved("b")],
])
const onlyFirst = new Map([[FIRST, saved("a")]])

test.each([
  ["all names are in memory", folder({ inMemory: all })],
  ["none is", folder({ away: { kind: AwayKind.ALL, count: 2 } })],
  [
    "one is, and a table has the other one",
    folder({ inMemory: onlyFirst, away: table([SECOND, 2]) }),
  ],
  [
    "one is removed, and the disk still has it",
    folder({ inMemory: onlyFirst, removed: new Set([SECOND]) }),
  ],
  [
    "one is new, and the disk hasn't got it",
    folder({ inMemory: new Map([...all, [THIRD, { name: "c", isUnsaved: true }]]) }),
  ],
])("nothing is wrong when %s", (_, names) => {
  expect(namesAtOdds(names)).toEqual([])
})

test.each([
  ["is lost", folder({ inMemory: onlyFirst })],
  ["is lost", folder({ inMemory: onlyFirst, away: table() })],
  ["is in memory and away", folder({ inMemory: all, away: table([SECOND, 2]) })],
  [
    "is away with the hash of another name",
    folder({ inMemory: onlyFirst, away: table([SECOND, 1]) }),
  ],
  [
    "is removed and can come back",
    folder({ inMemory: onlyFirst, removed: new Set([SECOND]), away: table([SECOND, 2]) }),
  ],
  ["is away, and the disk does not have it", folder({ inMemory: all, away: table([THIRD, 3]) })],
  ["counts as saved and is not", folder({ inMemory: new Map([...all, [THIRD, saved("c")]]) })],
  ["counts 1 names that are away", folder({ away: { kind: AwayKind.ALL, count: 1 } })],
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
