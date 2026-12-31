/**
 * A call with paths begins anew inside the core once it has freed a deleted file. What it was given has to be there then: a path of up to
 * 64 bytes is in registers, and a longer one lies where walks write.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { Making } from "../../kernel/core/making.ts"
import type { AskedPath, Beside } from "../../kernel/core/page.ts"
import { ActsAs } from "../../kernel/core/shared-numbers.ts"
import { WalkInRust } from "../../kernel/page/own/rooted/walk-in-rust.ts"
import { End, Links, type Start } from "../../kernel/page/own/rooted/walk.ts"
import { OpenFlag, SOURCE_WORDS } from "../../kernel/tables/files.ts"
import { Head, PAGE } from "../../kernel/tables/store.ts"
import { Core } from "../kernel/core/builds.ts"
import { OwnPage } from "../kernel/core/own-page.ts"
import { queueClose } from "../kernel/core/queued-close.ts"
import { chooseForFile } from "../kernel/scene.ts"
import { broken, makeWorld } from "../kernel/world.ts"

const core = await chooseForFile(afterAll)
const inRust = describe.skipIf(core === Core.TYPESCRIPT)
const ROWS = 256
/** A volume in memory gets half of the rows for its files. */
const FILES = ROWS / 2
const TOP = "/open"
const GONE = TOP + "/gone"
const SHORT = "short"
/** With it a path needs more than the registers. */
const LONG = "d".repeat(70)
/** So long that a name takes rows beside its own. */
const LONG_NAME = 40
const CREATES = OpenFlag.WRITE | OpenFlag.CREAT

type Changes = (page: OwnPage, from: string, to: string) => number | undefined
type Calls = "rename" | "link"

/** How the page says where a path begins. The paths of the cases are inside `TOP`. */
const WAYS = {
  absolute:
    (call: Calls): Changes =>
    (page, from, to) =>
      page.rust[call](`${TOP}/${from}`, `${TOP}/${to}`, { acts: ActsAs.Name }),
  "from a directory":
    (call: Calls): Changes =>
    (page, from, to) => {
      const at: AskedPath = { from: page.world.rowOf(TOP) }
      return page.rust[call](from, to, { acts: ActsAs.Name, ...at, other: at })
    },
  /** It has looked before, and the call has to find the same. A name that nobody had then has to be free still. */
  "inside a folder":
    (call: Calls): Changes =>
    (page, from, to) => {
      const [old, next] = [seen(page, from), seen(page, to)]
      return old.again((path, asked) =>
        next.again((otherPath, other) =>
          page.rust[call](path, otherPath, { acts: ActsAs.Name, ...asked, other }),
        ),
      )
    },
} as const satisfies Readonly<Record<string, (call: Calls) => Changes>>

function seen(page: OwnPage, path: string): WalkInRust {
  const { world, files, rust } = page
  const start: Start = {
    row: world.rowOf(TOP),
    ino: world.root.look(TOP).ino,
    links: Links.FOLLOWED,
    user: 0,
    moved: files.w[Head.MOVED]!,
  }
  const walk = new WalkInRust(rust)
  expect(walk.to(start, path, End.NAME)).toBeGreaterThanOrEqual(0)
  return walk
}
function begin(): OwnPage {
  const world = makeWorld(true, 256, 32, ROWS)
  world.root.mount(TOP)
  for (const name of [SHORT, LONG]) world.root.mkdir(`${TOP}/${name}`)
  return new OwnPage(world)
}
/** Its last close has left a deleted file that has to be freed. */
function leaveOne(page: OwnPage): void {
  const handle = page.rust.open(GONE, CREATES, 0o644, { acts: ActsAs.Itself })!
  expect(handle).toBeGreaterThan(0)
  expect(page.world.root.unlink(GONE)).toBe(0)
  queueClose(page, handle)
}
/** The same when the last close is of a file that keeps its rows for names, and all others are taken. */
function leaveLastNames(page: OwnPage): void {
  const { world, rust } = page
  const { root, store: w } = world
  const source = new Int32Array(SOURCE_WORDS).fill(12)
  world.make([{ kind: Making.LATER, path: GONE, mode: 0o755, size: PAGE, source, isOfImage: true }])
  const handle = rust.hold(world.rowOf(GONE), source)!
  expect(handle).toBeGreaterThan(0)
  root.put(TOP + "/many", new Uint8Array(0))
  expect(root.unlink(GONE)).toBe(0)
  for (let i = 0; w[Head.MEMORY_SLOTS]! < ROWS; i++)
    expect(root.link(TOP + "/many", `${TOP}/${i}`)).toBe(0)
  queueClose(page, handle)
}
/** The same when that file has the last row for one. */
function leaveLastFile(page: OwnPage): void {
  const { world, rust } = page
  const handle = rust.open(GONE, CREATES, 0o644, { acts: ActsAs.Itself })!
  expect(handle).toBeGreaterThan(0)
  for (let i = 0; world.store[Head.MEMORY_INODES]! < FILES; i++) world.root.mkdir(`${TOP}/${i}`)
  expect(world.root.unlink(GONE)).toBe(0)
  queueClose(page, handle)
}
/** The files of a directory with what is in them. */
function filesIn({ world: { root } }: OwnPage, directory: string): Record<string, string> {
  const read = (name: string): string =>
    new TextDecoder().decode(root.read(`${TOP}/${directory}/${name}`))
  return Object.fromEntries(root.names(`${TOP}/${directory}`).map(({ name }) => [name, read(name)]))
}
/** The call has freed what waited, and the tables are right. */
function expectFreed({ world }: OwnPage): void {
  expect(world.store[Head.DYING]).toBe(0)
  expect(broken(world)).toEqual([])
}

const MINE = "mine"
interface Case {
  readonly what: string
  readonly call: Calls
  readonly old: string
  readonly next: string
  /** What is there before, beside the new name. */
  readonly beside: Readonly<Record<string, string>>
}
const RENAMES = { call: "rename", old: "one", next: "two" } as const
/** Cut to the length of the first path, the second one names the neighbour. */
const NEIGHBOUR = { old: "x1", next: "y12", beside: { y1: "neighbour" } } as const
const CASES: readonly Case[] = [
  { ...RENAMES, what: "rename over another file", beside: { two: "old" } },
  { ...RENAMES, what: "rename to a free name", beside: {} },
  { ...NEIGHBOUR, call: "rename", what: "rename beside a neighbour" },
  { ...NEIGHBOUR, call: "link", what: "link beside a neighbour" },
]
const LENGTHS = [SHORT, LONG].flatMap((from) => [SHORT, LONG].map((to) => ({ from, to })))
const lengthsOf = ({ from, to }: { from: string; to: string }): string =>
  `${from.length} and ${to.length} bytes`

/** Makes the files of a case, and `leave` what waits. Then the first call has to do what it was asked for. */
function tryCase(
  { call, old, next, beside }: Case,
  changes: Changes,
  { from, to }: { from: string; to: string },
  leave: (page: OwnPage) => void,
): OwnPage {
  const page = begin()
  const { root } = page.world
  const put = (directory: string, name: string, text: string): void =>
    root.put(`${TOP}/${directory}/${name}`, new TextEncoder().encode(text))
  put(from, old, MINE)
  for (const [name, text] of Object.entries(beside)) put(to, name, text)
  leave(page)
  expect(changes(page, `${from}/${old}`, `${to}/${next}`)! + 0).toBe(0)
  const kept = call === "link" ? { [old]: MINE } : {}
  const made = { ...beside, [next]: MINE }
  expect(filesIn(page, to)).toEqual(from === to ? { ...kept, ...made } : made)
  if (from !== to) expect(filesIn(page, from)).toEqual(kept)
  expect(broken(page.world)).toEqual([])
  return page
}

inRust.each(Object.entries(WAYS))("two paths %s, while a deleted file waits", (_, changing) => {
  for (const one of CASES)
    for (const lengths of LENGTHS)
      test(`${one.what}, ${lengthsOf(lengths)}`, () => {
        tryCase(one, changing(one.call), lengths, leaveOne)
      })
})
inRust.each(Object.entries(WAYS))(
  "two paths %s, while a deleted file has the last rows for names",
  (_, changing) => {
    const cases: readonly Case[] = [
      { ...NEIGHBOUR, call: "link", what: "link" },
      {
        ...NEIGHBOUR,
        call: "rename",
        what: "rename to a longer name",
        next: "y1" + "2".repeat(LONG_NAME),
      },
    ]
    for (const one of cases)
      for (const lengths of LENGTHS)
        test(`${one.what}, ${lengthsOf(lengths)}`, () =>
          expectFreed(tryCase(one, changing(one.call), lengths, leaveLastNames)))
  },
)

/** One path, as the page says it for `path` in `TOP`. */
type Asks = (
  page: OwnPage,
  path: string,
  make: (path: string, beside: Beside) => number | undefined,
) => number | undefined
const ASKS: Readonly<Record<string, Asks>> = {
  absolute: (_, path, make) => make(`${TOP}/${path}`, { acts: ActsAs.Name }),
  "from a directory": ({ world }, path, make) =>
    make(path, { acts: ActsAs.Name, from: world.rowOf(TOP) }),
  "inside a folder": (page, path, make) =>
    seen(page, path).again((name, asked) => make(name, { acts: ActsAs.Name, ...asked })),
}
inRust.each(Object.entries(ASKS))(
  "one path %s, while a deleted file has the last row of all",
  (_, asks) => {
    for (const directory of [SHORT, LONG]) {
      const path = directory + "/new"
      const at = `${TOP}/${path}`
      test(`mkdir, ${directory.length} bytes`, () => {
        const page = begin()
        leaveLastFile(page)
        const make = (name: string, beside: Beside) => page.rust.mkdir(name, 0o755, beside)
        expect(asks(page, path, make)! + 0).toBe(0)
        expect(page.world.root.names(at)).toEqual([])
        expectFreed(page)
      })
      test(`symlink, ${directory.length} bytes`, () => {
        const page = begin()
        leaveLastFile(page)
        const target = "t".repeat(200)
        const make = (name: string, beside: Beside) => page.rust.symlink(target, name, beside)
        expect(asks(page, path, make)! + 0).toBe(0)
        expect(page.world.root.readlink(at)).toBe(target)
        expectFreed(page)
      })
      test(`open a new file, ${directory.length} bytes`, () => {
        const page = begin()
        leaveLastFile(page)
        const make = (name: string, beside: Beside) => page.rust.open(name, CREATES, 0o644, beside)
        const handle = asks(page, path, make)!
        expect(handle).toBeGreaterThan(0)
        expect(page.rust.close(handle)).toBe(0)
        expect(page.world.root.look(at).size).toBe(0)
        expectFreed(page)
      })
    }
  },
)
