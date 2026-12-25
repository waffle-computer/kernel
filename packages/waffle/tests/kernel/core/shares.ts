/**
 * How many files and names there can be in memory beside a saved volume. Nobody can take their rows from them, so half of each
 * table stays free for what is saved. In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/shares.ts`.
 */
import { Open } from "../../../kernel/abi/wire.ts"
import {
  FIRST_VOLUME,
  INLINE_NAME_WORDS,
  OVERFLOW_WORDS,
} from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { SharedStore } from "../../../kernel/core-ts/files/src/shared/shared-store.ts"
import { Volumes } from "../../../kernel/core-ts/late/volumes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Errno, Head } from "../core.ts"
import { LONG, stopClock, worldOn } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { link, mkdir, mkfifo, open, rename, rmdir, symlink, unlink } from "./programs.ts"
import { chooseCore } from "./version.ts"

/** The table of inodes has so many rows, and that of names twice as many. */
const INODES = 1024
const [MOST_FILES, MOST_ROWS] = [INODES / 2, INODES] as const
const { NOSPC } = Errno
/** A long name takes a row of its own, and more for its bytes. */
const [NAME_BYTES, PIECE_BYTES] = [INLINE_NAME_WORDS * 4, OVERFLOW_WORDS * 4] as const
const rowsOf = (name: string): number =>
  1 + (name.length > NAME_BYTES ? Math.ceil(name.length / PIECE_BYTES) : 0)
const MEMORY = "/open/d"

/** The tables with a volume in memory, whose directory has the first of its inodes. */
class Small {
  readonly h: Hand
  constructor(
    private readonly f: Findings,
    durable: boolean,
  ) {
    this.h = new Hand(durable).with(
      worldOn((memory, at) => SharedStore.format(memory, at, durable), { rows: INODES }),
    )
    const volume = new Volumes(this.h.world.files).mount(MEMORY)
    f.isTrue("a volume in memory", volume > FIRST_VOLUME)
    this.has("at the start", 1, 0)
  }
  /** What is counted. That it is also there, `isWhole` looks. */
  has(what: string, inodes: number, rows: number): void {
    const { store: w } = this.h.world
    this.f.equal(`inodes in memory, ${what}`, w[Head.MEMORY_INODES], inodes)
    this.f.equal(`rows of names in memory, ${what}`, w[Head.MEMORY_SLOTS], rows)
  }
  does(what: string, errno: number, want = 0): void {
    this.f.equal(what, errno, want)
  }
  make(path: string): number {
    const { h } = this
    const fd = open(h, path, Open.CREAT)
    return fd < 0 ? -fd : h.world.five.close(fd)
  }
  /** Calls it with 0, 1, 2 and so on until it fails, and answers with which. */
  until(want: number, call: (index: number) => number): number {
    for (let index = 0; index < 2 * MOST_ROWS; index++) {
      const errno = call(index)
      if (errno === 0) continue
      this.f.equal("why no more of them", errno, want)
      return index
    }
    throw new Error("there is always room for one more")
  }
}

const cases: Cases = {
  "files in memory leave half of the inodes to the disk"(f) {
    const small = new Small(f, true)
    const { h } = small
    const made = small.until(NOSPC, (index) => small.make(`${MEMORY}/${index}`))
    f.equal("how many files", made, MOST_FILES - 1)
    small.has("when there are no more", MOST_FILES, made)
    small.does("mkdir", mkdir(h, `${MEMORY}/more`), NOSPC)
    small.does("symlink", symlink(h, "0", `${MEMORY}/more`), NOSPC)
    small.does("a file that is saved", small.make("/open/more"))
    small.does("a directory that is saved", mkdir(h, "/open/most"))
    small.does("link", link(h, `${MEMORY}/0`, `${MEMORY}/other`))
    small.does("unlink of one name", unlink(h, `${MEMORY}/other`))
    small.does("a file, with no other gone", small.make(`${MEMORY}/more`), NOSPC)
    small.does("unlink", unlink(h, `${MEMORY}/0`))
    small.does("a file, with another gone", small.make(`${MEMORY}/more`))
    small.does("rename onto another", rename(h, `${MEMORY}/1`, `${MEMORY}/2`))
    small.does("a directory, with another file gone", mkdir(h, `${MEMORY}/most`))
    small.has("at the end", MOST_FILES, MOST_FILES - 1)
    f.isWhole(h)
  },
  "names in memory leave half of their rows to the disk"(f) {
    const small = new Small(f, true)
    const { h } = small
    const each = rowsOf(`${LONG}1000`)
    for (const name of ["a", "b"]) small.does(name, small.make(`${MEMORY}/${name}`))
    const nameOf = (index: number): string => `${MEMORY}/${LONG}${1000 + index}`
    const made = small.until(NOSPC, (index) => link(h, `${MEMORY}/a`, nameOf(index)))
    f.equal("how many names", made, Math.floor((MOST_ROWS - 2) / each))
    // Short names take what is left.
    const short = small.until(NOSPC, (index) => link(h, `${MEMORY}/a`, `${MEMORY}/${index}`))
    small.has("when there are no more", 3, MOST_ROWS)
    f.equal("how many short names", short, MOST_ROWS - 2 - made * each)
    small.does("a file", small.make(`${MEMORY}/c`), NOSPC)
    small.does("a name that is saved", small.make(`/open/${LONG}${LONG}`))
    // The old name goes in the same change.
    small.does("rename", rename(h, nameOf(0), `${MEMORY}/${LONG}0000`))
    small.does("rename to a longer one", rename(h, nameOf(2), `${MEMORY}/${LONG}${LONG}`), NOSPC)
    small.has("when no name has changed its length", 3, MOST_ROWS)
    // And so does the name that it replaces.
    small.does("rename a short one onto a long one", rename(h, `${MEMORY}/b`, nameOf(1)))
    small.does("a short name", link(h, `${MEMORY}/a`, `${MEMORY}/b`))
    small.does("unlink of a long one", unlink(h, nameOf(3)))
    small.has("with one less", 3, MOST_ROWS - each)
    const fits = "t".repeat((each - 1) * PIECE_BYTES)
    small.does("a link with a longer text", symlink(h, `${fits}t`, `${MEMORY}/c`), NOSPC)
    small.does("a link with a text", symlink(h, fits, `${MEMORY}/c`))
    small.has("with the link", 4, MOST_ROWS)
    f.isWhole(h)
  },
  "a file takes a longer name where its old one and what is free have the rows"(f) {
    const small = new Small(f, true)
    const { h } = small
    for (const name of ["a", "b"]) small.does(name, small.make(`${MEMORY}/${name}`))
    small.until(NOSPC, (index) => link(h, `${MEMORY}/a`, `${MEMORY}/${index}`))
    small.has("when there are no more", 3, MOST_ROWS)
    const [two, three] = [NAME_BYTES + 1, PIECE_BYTES + 1].map((bytes) => "l".repeat(bytes))
    const renames = (name: string): number => rename(h, `${MEMORY}/b`, `${MEMORY}/${name}`)
    small.does("rename to one with two rows", renames(two!), NOSPC)
    small.does("one less", unlink(h, `${MEMORY}/0`))
    small.does("rename to one with three rows, with one less", renames(three!), NOSPC)
    small.does("rename to one with two rows, with one less", renames(two!))
    small.has("at the end", 3, MOST_ROWS)
    f.isWhole(h)
  },
  "files in memory have no limit of their own where nothing is saved"(f) {
    const small = new Small(f, false)
    for (let index = 0; index < MOST_FILES + 50; index++)
      small.does(`file ${index}`, small.make(`${MEMORY}/${index}`))
    small.has("more than half", MOST_FILES + 51, MOST_FILES + 50)
    f.isWhole(small.h)
  },
  "what a file in memory has is counted until it is gone"(f) {
    const small = new Small(f, true)
    const { h } = small
    const [long, longer] = [LONG, `${LONG}${LONG}`]
    const PIECES = 4
    const text = "u".repeat((PIECES - 1) * PIECE_BYTES + 1)
    const steps: readonly (readonly [
      what: string,
      call: () => number,
      more: number,
      rows: number,
    ])[] = [
      ["a file", () => small.make(`${MEMORY}/a`), 1, 1],
      ["one with a long name", () => small.make(`${MEMORY}/${long}`), 1, rowsOf(long)],
      ["a directory", () => mkdir(h, `${MEMORY}/d`), 1, 1],
      ["a file in it", () => small.make(`${MEMORY}/d/${longer}`), 1, rowsOf(longer)],
      ["a link", () => symlink(h, text, `${MEMORY}/l`), 1, 1 + PIECES],
      ["a FIFO", () => mkfifo(h, `${MEMORY}/f`), 1, 1],
      ["another name", () => link(h, `${MEMORY}/a`, `${MEMORY}/d/${long}`), 0, rowsOf(long)],
      // The disk counts nothing here.
      ["a file that is saved", () => small.make(`/open/${long}2`), 0, 0],
      [
        "a longer name",
        () => rename(h, `${MEMORY}/a`, `${MEMORY}/${longer}`),
        0,
        rowsOf(longer) - 1,
      ],
      [
        "a file onto another",
        () => rename(h, `${MEMORY}/${longer}`, `${MEMORY}/${long}`),
        -1,
        -rowsOf(longer),
      ],
      ["one name gone", () => unlink(h, `${MEMORY}/${long}`), 0, -rowsOf(long)],
      ["the other too", () => unlink(h, `${MEMORY}/d/${long}`), -1, -rowsOf(long)],
      ["the FIFO gone", () => unlink(h, `${MEMORY}/f`), -1, -1],
      ["the link gone", () => unlink(h, `${MEMORY}/l`), -1, -(1 + PIECES)],
      ["the file in the directory", () => unlink(h, `${MEMORY}/d/${longer}`), -1, -rowsOf(longer)],
      ["the directory", () => rmdir(h, `${MEMORY}/d`), -1, -1],
    ]
    let [inodes, rows] = [1, 0]
    for (const [what, call, more, moreRows] of steps) {
      small.does(what, call())
      small.has(what, (inodes += more), (rows += moreRows))
      f.isWhole(h)
    }
    f.equal("rows at the end", rows, 0)
    f.equal("inodes at the end", inodes, 1)
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
