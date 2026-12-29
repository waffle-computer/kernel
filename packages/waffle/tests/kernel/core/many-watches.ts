/**
 * What `inotify` does when very many watch, and when a reader loses what it was told.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/many-watches.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { G } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { Change } from "../../../kernel/core-ts/files/src/shared/witness.ts"
import { Head } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { Flag } from "../../../kernel/core-ts/terminals/event-calls.ts"
import { MAX_INOTIFY, WATCH_LISTS } from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import { Bit } from "../../../kernel/core-ts/terminals/kernel/watches.ts"
import { Core, coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, onWaits, runCases } from "./findings.ts"
import { BUFFER } from "./program.ts"
import { mkdir } from "./programs.ts"
import { chooseCore } from "./version.ts"
import { WatchProgram } from "./watching-program.ts"
import { auditWatches } from "../audit/watches.ts"

const OVERFLOW = `-1:${Bit.OVERFLOW.toString(16)}`
const LONGEST_READ = 8192

function programOf(): readonly [h: Hand, program: WatchProgram] {
  const h = new Hand(false)
  eventsOf(h.world)
  return [h, new WatchProgram(h)]
}
function isGood(f: Findings, h: Hand): void {
  f.isWhole(h)
  f.equal("the rows of inotify", auditWatches(h.world.kernel).join("; "), "")
  isInRust(f, h, "inotify_init1", "inotify_add_watch", "fd_read", "fd_close")
}
/** How many files have to stay in memory, although nobody may have them open. */
function staying(h: Hand): number {
  const { words, at } = h.world
  let count = 0
  for (const word of words.subarray(at.base + at.stays, at.base + at.pageTable))
    for (let left = word; left !== 0; left &= left - 1) count++
  return count
}
/** All that a reader has not read yet. */
function allNews(program: WatchProgram, fd: number): readonly string[] {
  const all: string[] = []
  for (let news = program.news(fd, LONGEST_READ); typeof news === "string";) {
    all.push(...news.split(", "))
    news = program.news(fd, LONGEST_READ)
  }
  return all
}
/** Somebody reads this file from its start on. */
function readsFile(f: Findings, program: WatchProgram, file: number): void {
  program.seekTo(file, 0)
  program.list([BUFFER, 1])
  f.equal(`read of the file ${file}`, program.read(file), 0)
}
/**
 * So many readers watch a directory that there is no block left for the first of them. It has descriptor 0, is told last, and
 * waits when nothing is there.
 */
function crowd(f: Findings): readonly [h: Hand, program: WatchProgram, readers: readonly number[]] {
  const [h, program] = programOf()
  const readers = Array.from({ length: MAX_INOTIFY }, (_, index) =>
    program.inotify(index === 0 ? 0 : Flag.NONBLOCK)!,
  )
  for (const fd of readers) f.equal("watch", program.observe(fd, "/open", Change.READ), 1)
  return [h, program, readers]
}

const VERY_MANY = "a change that very many hear of only once"
const cases: Readonly<Record<string, Case>> = {
  [VERY_MANY](f) {
    const [READERS, DEPTH] = [32, 110]
    const [h, program] = programOf()
    const paths = Array.from({ length: DEPTH }, (_, index) => "/d".repeat(index + 1))
    for (const path of paths) f.equal("mkdir", mkdir(h, path), 0)
    const readers = Array.from({ length: READERS }, () => program.inotify(Flag.NONBLOCK)!)
    for (const fd of readers)
      for (const path of paths)
        f.isTrue(
          "a watch",
          program.observe(fd, path, Change.CREATED | Bit.RECURSIVE | Bit.ONESHOT)! > 0,
        )
    /** What each reader has heard, by the number of the watch. */
    const heard = readers.map(() => new Set<string>())
    let [rounds, losses] = [0, 0]
    while (heard.some((watches) => watches.size < DEPTH) && rounds < DEPTH) {
      f.equal("a new directory", mkdir(h, `${paths.at(-1)}/${rounds++}`), 0)
      for (const [index, fd] of readers.entries()) {
        const before = heard[index]!.size
        const news = allNews(program, fd)
        const created = news.filter((text) => text.includes(" ")).map((text) => text.split(":")[0]!)
        for (const watch of created) {
          f.isTrue(`watch ${watch} of ${fd} hears twice`, !heard[index]!.has(watch))
          heard[index]!.add(watch)
        }
        const isAll = before + created.length === DEPTH
        if (!isAll) losses++
        // Each watch is gone with what it has told, and says so.
        f.equal(`the records of ${fd}`, news.length, 2 * created.length + Number(!isAll))
        if (!isAll) f.equal(`the last record of ${fd}`, news.at(-1), OVERFLOW)
      }
      f.isWhole(h)
    }
    f.isTrue(`${rounds} changes until everybody has heard of one`, rounds > 1 && losses > 0)
    f.equal("all watches are gone", staying(h), 0)
    isGood(f, h)
  },
  "a reader that waits hears that it has lost the first that it would be told"(f) {
    const [h, program, readers] = crowd(f)
    const other = new WatchProgram(h)
    const file = h.open("/open/a")
    const waits = onWaits(program, () => readsFile(f, other, file))
    f.equal("the news", program.news(0), OVERFLOW)
    f.equal("times that it slept", waits(), 1)
    f.equal("somebody has heard it", program.news(readers.at(-1)!), "1:1 a")
    isGood(f, h)
  },
  "a reader hears nothing after a loss before it was told of it"(f) {
    const [h, program, readers] = crowd(f)
    const [first, second] = [h.open("/open/a"), h.open("/open/b")]
    const last = readers.at(-1)!
    readsFile(f, program, first)
    // From now on there is room for the news of both that are left.
    for (const fd of readers.slice(1, -1)) program.close(fd)
    allNews(program, last)
    readsFile(f, program, second)
    f.equal("one that has lost nothing", program.news(last), "1:1 b")
    f.equal("one that has", program.news(0), OVERFLOW)
    readsFile(f, program, second)
    f.equal("from then on it is told again", program.news(0), "1:1 b")
    isGood(f, h)
  },
  "a reader ends that has very many watches, some of them beside those of others"(f) {
    const [h, program] = programOf()
    const { words } = h.world
    const blocks = words[G.Blocks]!
    const paths = Array.from({ length: 2 * WATCH_LISTS }, (_, index) => `/open/n${index}`)
    for (const path of paths) program.close(h.open(path, { flags: Open.CREAT, write: true }))
    const list = (path: string): number => h.look(path).ino % WATCH_LISTS
    const near = paths.filter((path) => list(path) === list(paths[0]!))
    f.isTrue(`${near.length} files on one list`, near.length > 1)
    const [one, two] = [program.inotify(Flag.NONBLOCK)!, program.inotify(Flag.NONBLOCK)!]
    const shared = paths.filter((_, index) => index % 3 === 0).concat(near.slice(1))
    const both = new Set(shared)
    for (const path of paths) {
      if (both.has(path)) f.isTrue("one more watch", program.observe(two, path, Change.OPENED)! > 0)
      f.isTrue("a watch", program.observe(one, path, Change.OPENED)! > 0)
    }
    f.equal("all files stay", staying(h), paths.length)
    f.equal("the first ends", program.close(one), 0)
    f.equal("those of the second stay", staying(h), both.size)
    isGood(f, h)
    for (const [index, path] of paths.filter((one) => both.has(one)).entries()) {
      program.close(h.open(path))
      f.equal(
        `it hears of ${path}`,
        program.news(two),
        `${index + 1}:${Change.OPENED.toString(16)}`,
      )
    }
    f.equal("the second ends", program.close(two), 0)
    f.equal("no file stays", staying(h), 0)
    f.equal("nobody wants to hear", words[h.world.at.base + Head.WATCHED], 0)
    f.equal("all blocks are free", words[G.Blocks], blocks)
    isGood(f, h)
  },
}

const core = coreNamed(process.env.LAB_CORE)
await chooseCore(core, coreFile)
await runCases(cases, (name) => core === Core.TYPESCRIPT && name === VERY_MANY)
