/**
 * Changes in a folder in which another process swaps directories, links and files all the time. Whatever happens in between, a
 * change may fail, but nothing around the folder ever changes.
 */
import { afterAll, expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { Open, SetTime } from "../../../../../../kernel/abi/wire.ts"
import { TOP } from "../../../../../../kernel/node/folder/table.ts"
import { FOLDER, saysWhenClosed } from "../../../../core/outside.ts"
import { Access, FOLLOW } from "../../../../core.ts"
import { chooseForFile } from "../../../../scene.ts"
import { AT_CWD, makeWorld, type World } from "../../../../world.ts"
import { mountIn } from "./in-world.ts"
import { randomFrom } from "./random.ts"
import { Swapper } from "./swapper.ts"
import { inTree, SECRET, type Tree } from "./tree.ts"

const core = await chooseForFile(afterAll)
const CHANGES = 60_000
/** The other process needs some turns too. */
const TURN = 250
/** So often each kind of change has to be made, and to fail, or the test has shown nothing. */
const ENOUGH = 20
const MOST_NAMES = 3
const PLACES = ["a", "b", "c", "a", "b", "c", "..", "aside", "moved"]
/** The other process never touches these. They are around the folder too, for whoever gets out. */
const OWN = ["w0", "w1", "w2"]
/** These it does. Their contents and modes may change. */
const THEIRS = ["file", "a", "b"]
/** What the program's links say. A file can be made through them, so none says a name that the other process needs for itself. */
const TEXTS = OWN.concat("../w0", "../../outside/w1", "../../../outside/a/w2")
/** Whoever has a directory needs all rights in it himself. */
const MODES = [0o700, 0o711, 0o755, 0o777]
const HANG_MS = 120_000

type Random = () => number
const oneOf = <Item>(some: readonly Item[], random: Random): Item =>
  some[Math.floor(random() * some.length)]!
type Change = (own: string, theirs: string, other: string) => number

/** Everything beside the folder: what it is, what it contains and what is known of it. */
function around({ outside, scratch }: Tree): Readonly<Record<string, string>> {
  const within = [outside, join(scratch, "crate/nest")].flatMap((top) =>
    fs
      .readdirSync(top, { recursive: true, encoding: "utf8" })
      .map((name) => join(top, name))
      .concat(top),
  )
  const said = within.concat(join(scratch, "file")).map((path) => {
    const { mode, ino, size, mtimeNs, nlink } = fs.lstatSync(path, { bigint: true })
    const isFile = (Number(mode) & fs.constants.S_IFMT) === fs.constants.S_IFREG
    // The other process puts a directory in there now and then.
    const more = isFile ? [size, mtimeNs, nlink, fs.readFileSync(path, "utf8")] : []
    return [path, [mode, ino].concat(more as bigint[]).join(" ")] as const
  })
  return Object.fromEntries(said)
}
/** Each kind of change that a program can make. */
function changesIn(world: World, random: Random): Readonly<Record<string, Change>> {
  const { by } = world
  const p = world.seat.proc
  const now = [0n, 0n, SetTime.ATIME_NOW | SetTime.MTIME_NOW] as const
  const mode = (): number => oneOf(MODES, random)
  const write = (path: string, oflags: number): number => {
    const access = Access.Read | Access.Write
    const fd = by.open(p, AT_CWD, path, true, oflags, access, 0, mode())
    if (fd < 0) return fd
    by.write(p, fd, Buffer.from("own"))
    return by.close(p, fd)
  }
  return {
    make: (own) => write(own, Open.CREAT),
    empty: (_, theirs) => write(theirs, Open.TRUNC),
    mkdir: (own) => by.mkdir(p, AT_CWD, own, mode()),
    symlink: (own) => by.symlink(p, oneOf(TEXTS, random), AT_CWD, own),
    link: (own, theirs) => by.link(p, AT_CWD, theirs, false, AT_CWD, own),
    unlink: (own) => by.unlink(p, AT_CWD, own),
    rmdir: (own) => by.rmdir(p, AT_CWD, own),
    rename: (own, _, other) => by.rename(p, AT_CWD, own, AT_CWD, other),
    chmod: (_, theirs) => by.chmod(p, AT_CWD, theirs, mode()),
    times: (_, theirs) => by.call(p, "path_filestat_set_times", AT_CWD, FOLLOW, theirs, ...now),
    truncate: (_, theirs) => by.call(p, "path_truncate", AT_CWD, theirs, 1),
  }
}
class Counts {
  readonly made: Record<string, number> = {}
  readonly failed: Record<string, number> = {}
  note(what: string, answer: number): void {
    const counts = answer < 0 ? this.failed : this.made
    counts[what] = (counts[what] ?? 0) + 1
  }
}
async function change(world: World, random: Random): Promise<Counts> {
  const pathOf = (names: readonly string[]): string => {
    const places = Array.from({ length: Math.floor(random() * (MOST_NAMES + 1)) }, () =>
      oneOf(PLACES, random),
    )
    return [FOLDER].concat(places, oneOf(names, random)).join("/")
  }
  const changes = Object.entries(changesIn(world, random))
  const counts = new Counts()
  for (let i = 0; i < CHANGES; i++) {
    const [what, make] = changes[i % changes.length]!
    counts.note(what, make(pathOf(OWN), pathOf(THEIRS), pathOf(OWN)))
    if (i % TURN === 0) await new Promise((resolve) => setImmediate(resolve))
  }
  return counts
}

test(
  "nobody changes anything around a folder in which another process swaps directories, links and files",
  async () => {
    const seed = 1 + Math.floor(Math.random() * 1_000_000)
    const got = await inTree(async (tree) => {
      fs.mkdirSync(join(tree.scratch, "crate/nest"), { recursive: true })
      for (const place of ["", "a", "a/b", "a/b/c"])
        for (const name of OWN) fs.writeFileSync(join(tree.outside, place, name), SECRET)
      const before = around(tree)
      const world = makeWorld()
      const table = mountIn([world], tree, {})
      const swapper = new Swapper(tree.scratch, seed)
      try {
        await swapper.said()
        const counts = await change(world, randomFrom(seed))
        return { counts, swaps: await swapper.made(), before }
      } finally {
        await swapper.end()
        const left = saysWhenClosed(core) ? [] : table.left()
        for (const file of left.concat(table.fileOf(TOP))) fs.closeSync(file)
        expect({ seed, around: around(tree) }).toEqual({ seed, around: before })
      }
    })
    if (typeof got === "string") throw new Error(got)
    expect(got.swaps).toBeGreaterThan(ENOUGH)
    const { made, failed } = got.counts
    const kinds = Object.keys({ ...made, ...failed })
    const few = [made, failed].map((counts) => kinds.filter((what) => !(counts[what]! > ENOUGH)))
    expect(few).toEqual([[], []])
  },
  HANG_MS,
)
