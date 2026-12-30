/**
 * For whom the page acts when it changes something: the core in Rust has to say the same as `own/files/rights.ts`, for paths by
 * chance in trees by chance. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/rights.ts [CASE...]`, with `SEED` for other trees.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { AREA, ASKED } from "../../../kernel/core/area.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import type { FileFacts } from "../../../kernel/core/files-in-rust.ts"
import {
  type AskedPath,
  type Beside,
  FROM_ROOT,
  PAGE_ITSELF,
  type PageCalls,
} from "../../../kernel/core/page.ts"
import { ActsAs, PageErrno, PathHow } from "../../../kernel/core/shared-numbers.ts"
import { ModeFlag, Head } from "../../../kernel/tables/store.ts"
import { areaOf } from "../../../kernel/core/tables.ts"
import { bare } from "../../../kernel/page/own/files/paths.ts"
import { Rights } from "../../../kernel/page/own/files/rights.ts"
import { Errno, MAX_FDS, USER } from "../../../kernel/tables/layout.ts"
import {
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  type Stat as StoreStat,
} from "../../../kernel/tables/files.ts"
import { answering, makeWorld, newWorker, OTHER, WORKER } from "../world.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { PathRows } from "./path-rows.ts"
import { OwnPage } from "./own-page.ts"
import { mkdir } from "./programs.ts"
import { grow, pathBy, TOP } from "./grown-tree.ts"
import { Dice } from "./dice.ts"
import { chooseCore } from "./version.ts"

/** `access` changes nothing, so it only says whether the page is root. */
interface Calls extends PageCalls {
  readonly runtime_fs: PageCalls["runtime_fs"] & {
    path_access(
      directory: number,
      path: number,
      pathBytes: number,
      mode: number,
      flags: number,
    ): number
  }
}
const IS_THERE = 0
/** Its place among `USERS`. */
const ROOT = 0
const [TREES, PATHS] = [40, 400] as const
/** That many a path may lead through. */
const MOST_LINKS = 40

/** Freeing it takes several steps, and so many pages have room for it. */
const [LONG_BYTES, PAGES] = [3 << 20, 2048] as const
/** Somebody comes between two steps of a call, which only the build for tests lets happen. */
const NEEDS_STEPS = new Set([
  "a removal is over, also when somebody takes the lock before its file is freed",
])

/** The page call and the policy applied to a program's observations. */
class Both extends OwnPage {
  readonly rows = new PathRows(this.world)
  private readonly rights = new Rights(this.rows.asRoot)

  /** For whom the page acts there, or which errno it gets. */
  expected(name: string, { acts, expected }: Beside): string {
    const { rights } = this
    if (expected) return userOf(rights.toTake(name, expected as FileFacts))
    if (acts === ActsAs.Name) return userOf(rights.at([name]))
    return userOf(acts === ActsAs.File ? rights.toChange(name) : rights.asOwner(name))
  }
  modeOf(path: string): number {
    const seen = this.world.root.stat(path, false)
    return typeof seen === "number" ? seen : seen.mode & 0o7777
  }
  inRust(name: string, beside: Beside): string {
    const { core } = this
    const bytes = core.putPath(name)
    const look = (calls: PageCalls): number =>
      (calls as Calls).runtime_fs.path_access(FROM_ROOT, core.path, bytes, IS_THERE, 0)
    const errno = core.make(PAGE_ITSELF, look, beside)
    if (errno === undefined) return "for TypeScript"
    // Without a file that the page expects, whoever is root there finds the same errno in the call itself.
    if (errno !== PageErrno.NOTCAPABLE) return userOf(beside.expected ? -errno : 0)
    if (!beside.expected) return userOf(USER)
    // The page asks again as the user, and then hears whether it is still that file.
    const again = core.make(PAGE_ITSELF, look, { ...beside, acts: ActsAs.User })
    const isGone = again === Errno.NOENT || again === Errno.AGAIN
    return isGone ? userOf(-again) : userOf(USER)
  }
}
/** The path ends in a directory itself. */
const DOTS = /(^|\/)\.\.?\/*$/
const userOf = (answer: number): string => {
  if (answer < 0) return `errno ${-answer}`
  return answer === 0 ? "root" : "the user"
}

/** Some of them, and how often each version said what. */
function compare(f: Findings, both: Both, dice: Dice, said: Map<string, number>): void {
  const kinds = [ActsAs.Name, ActsAs.File, ActsAs.Owned] as const
  const other = newStat()
  for (let i = 0; i < PATHS; i++) {
    const name = `${TOP}/${pathBy(dice, 7)}`
    for (const acts of kinds) {
      const want = both.expected(name, { acts })
      f.equal(`${name}, ${acts}`, both.inRust(name, { acts }), want)
      said.set(`${acts}: ${want}`, (said.get(`${acts}: ${want}`) ?? 0) + 1)
    }
    const from = dice.below(2) === 0 ? name : `${TOP}/${pathBy(dice, 3)}`
    // Nobody takes `.` or `..` away.
    if (DOTS.test(name) || both.rows.asRoot.stat(ROOT_INO, bare(from), false, other) < 0) continue
    const beside = { acts: ActsAs.Name, expected: { ...other } }
    // The page takes away what a path means without its last slashes.
    const taken = bare(name)
    const want = both.expected(taken, beside)
    const got = both.inRust(taken, beside)
    // The two may differ in which errno it is.
    const isSame = want.startsWith("errno") ? got.startsWith("errno") : got === want
    f.isTrue(`${name}, still ${from}: ${got} instead of ${want}`, isSame)
    said.set(`still: ${want}`, (said.get(`still: ${want}`) ?? 0) + 1)
  }
}

const cases: Cases = {
  "the page acts for the expected user on paths by chance"(f) {
    const dice = new Dice(Number(process.env.SEED ?? 1))
    const said = new Map<string, number>()
    for (let i = 0; i < TREES; i++) {
      const h = new Hand(false)
      const both = new Both(h.world)
      grow(h.world, dice)
      compare(f, both, dice, said)
      f.isWhole(h)
    }
    console.log(
      `   ${Array.from(said, ([what, count]) => `${what} ${count}`)
        .toSorted()
        .join(", ")}`,
    )
    for (const acts of [ActsAs.Name, ActsAs.File, ActsAs.Owned])
      for (const who of ["root", "the user"])
        f.isTrue(`${acts} is hardly ever for ${who}`, (said.get(`${acts}: ${who}`) ?? 0) > 100)
  },
  "a second name for a file of the system counts only where nobody but root can have made it"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { rust } = both
    const { root } = h.world
    for (const path of ["/keep", "/drop"]) root.mkdir(path)
    root.put("/keep/file", Uint8Array.of(1))
    for (const path of ["/keep/second", "/drop/planted"])
      f.equal(path, root.link("/keep/file", path), 0)
    root.chmod("/drop", 0o777)
    const beside = { acts: ActsAs.File }
    f.equal("root's second name", rust.chmod("/keep/second", 0o644, beside), 0)
    f.equal("a planted one", rust.chmod("/drop/planted", 0o666, beside), -Errno.PERM)
    f.equal("its mode", both.modeOf("/keep/file"), 0o644)
    f.isWhole(h)
  },
  "a change where the page isn't root is made as the programs' user"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { rust } = both
    const { root } = h.world
    root.mkdir("/keep")
    root.symlink("/keep", "/tmp-way")
    const acts = ActsAs.Name
    f.equal(
      "a directory behind the link",
      rust.mkdir("/tmp-way/new", 0o755, { acts }),
      -Errno.ACCES,
    )
    f.equal("a directory of the system", rust.mkdir("/keep/new", 0o755, { acts }), 0)
    const made = newStat()
    f.equal("a look at it", rust.stat("/keep/new", false, made), 0)
    f.equal("its owner", made.uid, 0)
    f.equal("removal behind the link", rust.rmdir("/tmp-way/new", { acts }), -Errno.ACCES)
    f.equal(
      "a move from behind the link",
      rust.rename("/tmp-way/new", "/keep/old", { acts }),
      -Errno.ACCES,
    )
    f.equal(
      "a move to behind the link",
      rust.rename("/keep/new", "/tmp-way/old", { acts }),
      -Errno.ACCES,
    )
    f.equal(
      "a mode behind the link",
      rust.chmod("/tmp-way/new", 0o777, { acts: ActsAs.File }),
      -Errno.PERM,
    )
    f.equal("a move", rust.rename("/keep/new", "/keep/old", { acts }), 0)
    f.equal("a mode", rust.chmod("/keep/old", 0o777, { acts: ActsAs.File }), 0)
    f.equal("a look after that", rust.stat("/keep/old", false, made), 0)
    f.equal("its mode", made.mode & 0o777, 0o777)
    f.equal(
      "removal of another one",
      rust.rmdir("/keep/old", { acts, expected: { volume: made.volume, ino: made.ino + 1 } }),
      -Errno.AGAIN,
    )
    f.equal(
      "removal of one with that number in another volume",
      rust.rmdir("/keep/old", { acts, expected: { volume: made.volume + 1, ino: made.ino } }),
      -Errno.AGAIN,
    )
    f.equal("removal", rust.rmdir("/keep/old", { acts, expected: made }), 0)
    f.isWhole(h)
  },
  "changing the owner of a missing name leaves the directory alone"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const before = both.factsOf("/etc")
    const beside = { acts: ActsAs.Itself, from: before.row }
    f.equal("no file to change", both.rust.chown("gone", USER, beside), -Errno.NOENT)
    f.equal("the directory still has its owner", both.factsOf("/etc").uid, before.uid)
    f.isWhole(h)
  },
  "what the page makes for its programs in a directory of the system is theirs"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { rust } = both
    const { root } = h.world
    root.mkdir("/keep")
    root.symlink("/keep", "/way")
    const made = newStat()
    const owners = (name: string): string => {
      f.equal(`a look at ${name}`, rust.stat(name, false, made), 0)
      return `${made.uid} ${made.gid}`
    }
    f.equal("as the user", rust.mkdir("/keep/new", 0o755, { acts: ActsAs.User }), -Errno.ACCES)
    f.equal("as its owner", rust.mkdir("/keep/new", 0o777, { acts: ActsAs.Owned }), 0)
    f.equal("whose it is", owners("/keep/new"), `${USER} ${USER}`)
    f.equal("its whole mode", made.mode & 0o7777, 0o777)
    f.equal("one behind a link", rust.mkdir("/way/b", 0o755, { acts: ActsAs.Owned }), -Errno.ACCES)
    f.equal("as root", rust.mkdir("/keep/own", 0o755, { acts: ActsAs.Itself }), 0)
    f.equal("whose that is", owners("/keep/own"), "0 0")
    f.isWhole(h)
  },
  "the page opens a file for whom it acts, and hears whether it is new"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { rust } = both
    const { root } = h.world
    root.mkdir("/keep")
    root.symlink("/keep", "/way")
    const { CREAT, DIRECTORY, EXCL, NOFOLLOW, READ, WRITE } = OpenFlag
    const opens = (name: string, flags: number, acts: ActsAs, from?: number): number | undefined =>
      rust.open(name, flags, 0o666, { acts, from })
    const closes = (handle: number | undefined): void => {
      f.isTrue(`it is open: ${handle}`, handle !== undefined && handle > 0)
      f.equal("close", rust.close(handle!), 0)
      f.equal("once more", rust.close(handle!), undefined)
    }
    f.equal("as the user", opens("/keep/a", CREAT | WRITE, ActsAs.User), -Errno.ACCES)
    f.isTrue("nothing is new", !rust.hasMade)
    f.equal("behind a link", opens("/way/a", CREAT | WRITE, ActsAs.Owned), -Errno.ACCES)
    const handle = opens("/keep/a", CREAT | WRITE | EXCL, ActsAs.Owned)!
    f.isTrue("it is new", rust.hasMade)
    f.equal("a write", rust.write(handle, Uint8Array.of(1, 2), 0), 2)
    closes(handle)
    const made = newStat()
    f.equal("a look", rust.stat("/keep/a", false, made), 0)
    f.equal("its owner", made.uid, USER)
    f.equal("its mode", made.mode & 0o7777, 0o666)
    f.equal("its size", made.size, 2)
    f.equal("the same again", opens("/keep/a", CREAT | WRITE | EXCL, ActsAs.Owned), -Errno.EXIST)
    closes(opens("/keep/a", CREAT | WRITE, ActsAs.User))
    f.isTrue("it was there", !rust.hasMade)
    f.equal("whom it was opened for", rust.uid, USER)
    closes(opens("/keep/a", READ | NOFOLLOW, ActsAs.File))
    f.equal("whom that was opened for", rust.uid, 0)
    f.equal("the link", opens("/way", READ | NOFOLLOW, ActsAs.Itself), -Errno.LOOP)
    closes(opens("a", READ, ActsAs.Itself, h.world.rowOf("/keep")))
    closes(opens("/way", DIRECTORY, ActsAs.Itself))
    f.isWhole(h)
  },
  "the page has as many files open as a process can have, and no more"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { rust } = both
    const { root } = h.world
    root.put("/one", Uint8Array.of(1))
    const handles: number[] = []
    const open = (): number | undefined =>
      rust.open("/one", OpenFlag.READ, 0, { acts: ActsAs.Itself })
    let handle = open()
    for (; handle !== undefined && handle > 0; handle = open()) handles.push(handle)
    f.equal("one more", handle, -Errno.MFILE)
    f.equal("so many", handles.length, MAX_FDS)
    f.equal("each has a handle of its own", new Set(handles).size, handles.length)
    for (const handle of handles) f.equal("close", rust.close(handle), 0)
    const again = open()
    f.isTrue("then there is room again", again !== undefined && again > 0)
    rust.close(again!)
    f.isWhole(h)
  },
  "a name goes only while its file has the contents that the page has seen"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { rust } = both
    const { root } = h.world
    const NAME = "/seen"
    const look = (): StoreStat => both.factsOf(NAME)
    const take = (seen: StoreStat): number | undefined =>
      rust.unlink(NAME, { acts: ActsAs.Name, expected: seen, unchanged: seen })
    root.put(NAME, Uint8Array.of(1, 2, 3))
    const first = look()
    const fd = h.as(ROOT).open(NAME, { write: true })
    f.equal("other bytes", h.world.by.write(h.task, fd, Uint8Array.of(4)), 1)
    const second = look()
    f.equal("as it was before that", take(first), -Errno.AGAIN)
    f.equal("with another size", take({ ...second, size: 4 }), -Errno.AGAIN)
    f.equal("another mode", root.chmod(NAME, 0o600), 0)
    f.equal("as it is", take(second), 0)
    f.equal("once more", take(second), -Errno.NOENT)
    h.world.by.close(h.task, fd)
    f.isWhole(h)
  },
  "a volume comes and goes only at the directory that the page has seen"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { core } = both
    const { root } = h.world
    const [PLACE, NEW_PLACE, OTHER_PLACE] = ["/above/place", "/new/place", "/other"] as const
    root.mkdir("/above")
    root.mkdir(PLACE)
    root.mkdir(OTHER_PLACE)
    const [below, other] = [both.factsOf(PLACE), both.factsOf(OTHER_PLACE)]
    const mount = (path: string, beside: AskedPath): number =>
      core.needing({ acts: ActsAs.Itself, ...beside }, (rust) => rust.tryMount(path, 0o755, 10))
    const unmount = (path: string, expected: StoreStat): number =>
      core.needing({ acts: ActsAs.Itself, expected }, (rust) => rust.tryUnmount(path))
    f.equal("over another one", mount(PLACE, { expected: other }), -Errno.AGAIN)
    f.equal("the directory", both.factsOf(PLACE).ino, below.ino)
    f.isTrue("over this one", mount(PLACE, { expected: below }) > 0)
    const top = both.factsOf(PLACE)
    f.isTrue("it is hidden", top.volume !== below.volume)
    f.equal("from another directory", unmount(OTHER_PLACE, top), -Errno.AGAIN)
    f.equal("where no volume is", unmount(OTHER_PLACE, other), -Errno.INVAL)
    f.equal("another name above it", root.rename("/above", "/new"), 0)
    f.equal("where it was", unmount(PLACE, top), -Errno.NOENT)
    f.equal("where it is", unmount(NEW_PLACE, top), 0)
    f.equal("the directory again", both.factsOf(NEW_PLACE).ino, below.ino)
    f.isTrue("without a word about it", mount(OTHER_PLACE, {}) > 0)
    f.isWhole(h)
  },
  "a volume comes and goes at a directory to which no path leads"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { core } = both
    const { root } = h.world
    const [ABOVE, PLACE, OTHER_PLACE] = ["/above", "/above/place", "/other"] as const
    for (const path of [ABOVE, PLACE, OTHER_PLACE]) root.mkdir(path)
    const NO_PATH = ""
    const now = (): number => both.world.store[Head.MOVED]!
    const mount = (expected: StoreStat, moved = now(), mode = 0o755): number => {
      const rooted = { how: PathHow.KEEPS_NAME, moved }
      const beside = { acts: ActsAs.Itself, from: expected.row, expected, rooted }
      return core.needing(beside, (rust) => rust.tryMount(NO_PATH, mode, 10))
    }
    const unmount = (expected: StoreStat): number =>
      core.needing({ acts: ActsAs.Itself, from: expected.row, expected }, (rust) =>
        rust.tryUnmount(NO_PATH),
      )
    const below = both.factsOf(PLACE)
    const before = now()
    f.equal("another name above it", root.rename(ABOVE, "/new"), 0)
    f.equal("where it was", mount(below, before), -Errno.AGAIN)
    f.equal("back again", root.rename("/new", ABOVE), 0)
    f.isTrue("where it is", mount(below) > 0)
    const top = both.factsOf(PLACE)
    f.equal("on top of another one", mount(top), -Errno.BUSY)
    f.isTrue("above it", mount(both.factsOf(ABOVE)) > 0)
    f.equal("no volume", unmount(below), -Errno.INVAL)
    f.equal("a hidden one", unmount(top), 0)
    f.equal("once more", unmount(top), -Errno.INVAL)
    f.equal("the one above it", unmount(both.factsOf(ABOVE)), 0)
    f.equal("the directory again", both.factsOf(PLACE).ino, below.ino)
    const other = both.factsOf(OTHER_PLACE)
    const beforeRemoval = now()
    f.equal("a directory that goes", root.rmdir(OTHER_PLACE), 0)
    f.equal("nothing there", mount(other, beforeRemoval), -Errno.AGAIN)
    root.put(OTHER_PLACE, Uint8Array.of(1))
    const file = both.factsOf(OTHER_PLACE)
    f.equal("a file", mount(file), -Errno.NOTDIR)
    f.equal(
      "the file in the place of the directory",
      mount({ ...other, row: file.row }),
      -Errno.AGAIN,
    )
    f.isTrue("a folder of the computer", mount(below, now(), 0o755 | ModeFlag.OUTSIDE) > 0)
    const folder = both.factsOf(PLACE)
    f.equal("on top of that", mount(folder), -Errno.BUSY)
    f.equal("and away", unmount(folder), 0)
    f.isWhole(h)
  },
  "both paths of a move count, however long they are"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { rust } = both
    const { root } = h.world
    const long = (name: string): string => `/keep/${"./".repeat(100)}${name}`
    root.mkdir("/keep")
    root.mkdir("/keep/one")
    root.mkdir("/keep/two")
    root.symlink("/keep", "/way")
    const behind = `/way/${"./".repeat(100)}two`
    const acts = ActsAs.Name
    f.equal("to behind a link", rust.rename(long("one"), behind, { acts }), -Errno.ACCES)
    f.equal("from behind a link", rust.rename(behind, long("one"), { acts }), -Errno.ACCES)
    f.equal("without a link", rust.rename(long("one"), long("three"), { acts }), 0)
    f.equal("the new name", rust.stat("/keep/three", false, newStat()), 0)
    f.isWhole(h)
  },
  "the look at rights leaves a path as many links as the call may follow"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { rust } = both
    const { root } = h.world
    root.mkdir("/keep")
    root.chmod("/keep", 0o777)
    root.symlink("/keep", "/way1")
    for (let i = 2; i <= MOST_LINKS + 1; i++) root.symlink(`/way${i - 1}`, `/way${i}`)
    for (const acts of [ActsAs.User, ActsAs.Name]) {
      const most = `/way${MOST_LINKS}/new`
      f.equal(`a new directory, ${acts}`, rust.mkdir(most, 0o755, { acts }), 0)
      f.equal(
        `one link more, ${acts}`,
        rust.rmdir(`/way${MOST_LINKS + 1}/new`, { acts }),
        -Errno.LOOP,
      )
      f.equal(`its removal, ${acts}`, rust.rmdir(most, { acts }), 0)
    }
    f.isWhole(h)
  },
  "a path without a slash begins in the directory that the page names"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { rust } = both
    const { root } = h.world
    root.mkdir("/keep")
    const from = h.world.rowOf("/keep")
    f.equal("a new directory", rust.mkdir("new", 0o755, { acts: ActsAs.Itself, from }), 0)
    f.equal("a look at it", rust.stat("/keep/new", false, newStat()), 0)
    f.equal("a look at it from there", rust.stat("new", false, newStat(), from), 0)
    f.equal("a look from the root", rust.stat("/new", false, newStat()), -Errno.NOENT)
    f.equal("removal as the user", rust.rmdir("new", { acts: ActsAs.User, from }), -Errno.ACCES)
    f.equal("removal", rust.rmdir("new", { acts: ActsAs.Itself, from }), 0)
    f.equal("the next call without it", rust.rmdir("new", { acts: ActsAs.Itself }), -Errno.BADF)
    f.isWhole(h)
  },
  "a program acts for itself, whatever stands beside its calls"(f) {
    const h = new Hand(false)
    const core = h.world.kernel.core as RustCore
    const area = areaOf(core.modules, h.world.at, WORKER)
    const words = new Int32Array(area.buffer, area.byteOffset, area.length / 4)
    const { root } = h.world
    root.mkdir("/elsewhere")
    words[AREA.ASKED / 4 + ASKED.INO] = 12345
    words[AREA.ASKED / 4 + ASKED.FROM] = h.world.rowOf("/elsewhere")
    for (const acts of [ActsAs.User, ActsAs.Owned]) {
      words[AREA.ACTS_AS / 4] = acts
      const name = `/etc/of-root-${acts}`
      f.equal("a directory of root", mkdir(h, name), 0)
      f.equal("its owner", h.look(name).uid, 0)
    }
    f.equal("a directory from where it is", mkdir(h, "here"), 0)
    f.equal("its type", h.look("here").type, FileType.DIR)
    f.isTrue("nothing is made elsewhere", !root.isThere("/elsewhere/here"))
  },
  "a removal is over, also when somebody takes the lock before its file is freed"(f) {
    const h = new Hand(false).with(makeWorld(false, PAGES))
    const { kernel, at, tasks } = h.world
    const { mutex } = newWorker(kernel.memory, at, OTHER, tasks).kernel
    const { world } = h
    const { store: w } = world
    let isTaken = false
    const both = new Both(h.world, () => {
      if (isTaken || w[Head.DYING] === 0 || world.lockHolder !== 0) return
      isTaken = true
      mutex.take()
    })
    const { rust } = both
    const { root } = h.world
    root.put("/long", new Uint8Array(LONG_BYTES))
    f.equal("removal", rust.unlink("/long", { acts: ActsAs.Name }), 0)
    f.isTrue("nobody came between", isTaken)
    mutex.drop()
    f.equal("a look", rust.stat("/long", false, newStat()), -Errno.NOENT)
    f.isTrue("the file is freed already", w[Head.DYING] !== 0)
    // Whoever removes the next one frees both.
    root.put("/short", new Uint8Array(1))
    f.equal("the next removal", rust.unlink("/short", { acts: ActsAs.Name }), 0)
    f.isWhole(h)
  },
}

await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, (name) => NEEDS_STEPS.has(name) && !answering.isStepped)
