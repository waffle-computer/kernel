/** What the command says about the files that it writes. No core runs here: what a run has found out is made up. */
import { describe, expect, test } from "bun:test"
import { BEGINNING } from "./answers.ts"
import { type Moment, Name } from "./digests.ts"
import { type Files, inOneWorld, renew, type Tried } from "./renew.ts"

const [ONE, OTHER] = ["make a pipe", "write a little"] as const
const GONE = "a case that somebody has taken out"
const NEW = "new"
const moment = (name: string, digest: string): Moment => ({
  name,
  unlike: [{ part: "files", digest, words: [`word ${digest}`] }],
})
interface Found {
  readonly line?: string
  readonly digest?: string
  readonly world?: string
}
const tried = (
  name: string,
  { line = "old", digest = "old", world = "old" }: Found = {},
): Tried => ({
  name,
  lines: [line],
  linux: [],
  ways: [{ way: "", moments: [moment(Name.AFTER, digest)] }],
  beginnings: [moment("as it is", world)],
  bad: [],
})
const empty: Files = { answers: new Map(), digests: new Map() }
const before = renew(empty, [tried(ONE), tried(OTHER)], true).files!
const withGone: Files = {
  answers: new Map(before.answers).set(GONE, { lines: [], linux: [] }),
  digests: new Map(before.digests).set(GONE, []),
}

/** The names under which something else is written than before. */
function changed(from: Files, to: Files): string[] {
  const names = [from.answers, from.digests, to.answers, to.digests].flatMap((all) =>
    Array.from<string>(all.keys()),
  )
  return Array.from(new Set(names)).filter(
    (name) =>
      !Bun.deepEquals(from.answers.get(name), to.answers.get(name)) ||
      !Bun.deepEquals(from.digests.get(name), to.digests.get(name)),
  )
}
/** The names of which the command says something. */
function told({ world, shown, silent, gone }: ReturnType<typeof renew>): string[] {
  const names = shown.concat(silent).map(({ name }) => name)
  return (world.length > 0 ? [BEGINNING] : []).concat(names, gone)
}

describe("the command", () => {
  test("says nothing when a run finds what is written", () => {
    const renewed = renew(before, [tried(ONE)], false)
    expect(told(renewed)).toEqual([])
    expect(renewed.files).toEqual(before)
  })
  const RUNS: Readonly<Record<string, readonly [Files, readonly Tried[], readonly string[]]>> = {
    "another line": [before, [tried(ONE, { line: NEW }), tried(OTHER)], [ONE]],
    "another digest with the same line": [
      before,
      [tried(ONE), tried(OTHER, { digest: NEW })],
      [OTHER],
    ],
    "another world for every case": [
      before,
      [tried(ONE, { world: NEW }), tried(OTHER, { world: NEW })],
      [BEGINNING],
    ],
    "a case that is gone": [withGone, [tried(ONE), tried(OTHER)], [GONE]],
    "the first answers of all": [empty, [tried(ONE), tried(OTHER)], [BEGINNING, ONE, OTHER]],
  }
  for (const [what, [from, run, names]] of Object.entries(RUNS))
    test(`names ${what}`, () => {
      const renewed = renew(from, run, true)
      expect(told(renewed)).toEqual(Array.from(names))
      expect(changed(from, renewed.files!).toSorted()).toEqual(names.toSorted())
    })
  test("writes nothing when only some cases ran and all begin with another world", () => {
    const { files, world } = renew(before, [tried(ONE, { world: NEW })], false)
    expect(files).toBeUndefined()
    expect(world).toEqual(["the world as it is, files: new, and written is old", "  word new"])
  })
  test("doesn't believe a case that begins with another world than the rest", () => {
    const run = [tried(ONE), tried(OTHER, { world: NEW })]
    expect(inOneWorld(run).map(({ bad }) => bad.length > 0)).toEqual([false, true])
    expect(told(renew(before, inOneWorld(run), true))).toEqual([])
  })
})
