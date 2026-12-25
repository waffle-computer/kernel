/**
 * For whom the page acts when it changes something: the core in Rust has to say the same as `own/files/rights.ts`, for paths by
 * chance in trees by chance. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/rights.ts [CASE...]`, with `SEED` for other trees.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { AREA } from "../../../kernel/core/area.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { type FileFacts, FilesInRust } from "../../../kernel/core/files-in-rust.ts"
import {
  type Beside,
  FROM_ROOT,
  PAGE_ITSELF,
  type PageCalls,
  PageCore,
} from "../../../kernel/core/page.ts"
import { ActsAs, PageErrno } from "../../../kernel/core/shared-numbers.ts"
import { areaOf } from "../../../kernel/core/tables.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { bare } from "../../../kernel/page/own/files/paths.ts"
import { Rights } from "../../../kernel/page/own/files/rights.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import {
  Errno,
  FileType,
  Head,
  MAX_FDS,
  newStat,
  OpenFlag,
  PAGE_OWNER,
  ROOT_INO,
  type StoreStat,
  USER,
} from "../core.ts"
import { answering, newWorker, WORKER, type World } from "../world.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { mkdir } from "./programs.ts"
import { Dice } from "./together.ts"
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
const [TREES, NAMES, PATHS] = [40, 40, 400] as const
/** Few names, so that a path by chance often leads somewhere. */
const STEPS = ["a", "a", "b", "b", "c", "..", ".", ""] as const
const OWN_NAMES = ["a", "b", "c"] as const
const MODES = [0o755, 0o755, 0o777, 0o775, 0o1777, 0o700] as const
const OWNERS = [0, 0, 0, USER] as const
const TOP = "/tree"
/** That many a path may lead through. */
const MOST_LINKS = 40

/** Freeing it takes several steps. */
const LONG_BYTES = 3 << 20
/** Somebody comes between two steps of a call, which only the build for tests lets happen. */
const NEEDS_STEPS = new Set([
  "a removal is over, also when somebody takes the lock before its file is freed",
])

const fail = (error: unknown): never => {
  throw error
}

/** The page's own look at the files, in both versions. */
class Both {
  readonly files: PageFiles
  readonly core: PageCore
  readonly rust: FilesInRust
  private readonly rights: Rights
  /** `step` runs at every step of what the page does. */
  constructor(world: World, step?: () => void) {
    const own = newWorker(world.kernel.memory, world.at, PAGE_OWNER, world.tasks, step)
    const { kernel } = own
    kernel.mutex.mayPark = own.files.lock.mayPark = false
    const core = kernel.core as RustCore
    this.core = new PageCore(kernel, core.modules, fail, () => core)
    this.rust = new FilesInRust(this.core)
    this.files = new PageFiles(kernel.memory, world.at, new LastCalls(0), this.rust)
    this.rights = new Rights(this.files)
  }
  /** For whom the page acts there, or which errno it gets. */
  inTypeScript(name: string, { acts, expected }: Beside): string {
    const { files, rights } = this
    files.begin()
    try {
      files.actFor(0, 0)
      if (expected) return userOf(rights.toTake(name, expected as FileFacts))
      if (acts === ActsAs.Name) return userOf(rights.at([name]))
      return userOf(acts === ActsAs.File ? rights.toChange(name) : rights.asOwner(name))
    } finally {
      files.abort(0)
    }
  }
  inRust(name: string, beside: Beside): string {
    const { core } = this
    const bytes = core.putPath(name)
    const look = (calls: PageCalls): number =>
      (calls as Calls).runtime_fs.path_access(FROM_ROOT, core.path, bytes, IS_THERE, 0)
    const errno = core.make(PAGE_ITSELF, look, beside)
    if (errno === undefined) return "for TypeScript"
    if (errno !== PageErrno.NOTCAPABLE) {
      const isOther = beside.expected && errno === Errno.NOENT
      return isOther ? userOf(-errno) : userOf(0)
    }
    if (!beside.expected) return userOf(USER)
    // The page asks again as the user, and then hears whether it is still that file.
    const again = core.make(PAGE_ITSELF, look, { ...beside, acts: ActsAs.User })
    return again === Errno.NOENT ? userOf(-again) : userOf(USER)
  }
}
const userOf = (answer: number): string => {
  if (answer < 0) return `errno ${-answer}`
  return answer === 0 ? "root" : "the user"
}

const pathBy = (dice: Dice, most: number): string =>
  Array.from({ length: 1 + dice.below(most) }, () => dice.of(STEPS)).join("/")

/** Directories, files, links and second names, some of them by a program. */
function grow({ files }: Both, dice: Dice): void {
  files.actFor(0, 0)
  files.mkdir(ROOT_INO, TOP, 0o755)
  const directories = [TOP]
  for (let i = 0; i < NAMES; i++) {
    const name = `${dice.of(directories)}/${dice.of(OWN_NAMES)}`
    const kind = dice.below(8)
    const isDirectory = kind < 4
    const errno = isDirectory
      ? files.mkdir(ROOT_INO, name, 0o755)
      : growLeaf(files, dice, name, kind)
    if (errno < 0) continue
    if (isDirectory) directories.push(name)
    const isOther = kind === 7
    if (!isOther) files.chown(ROOT_INO, name, dice.of(OWNERS), USER)
    if (isDirectory) files.chmod(ROOT_INO, name, dice.of(MODES))
  }
}
function growLeaf(files: PageFiles, dice: Dice, name: string, kind: number): number {
  const start = dice.of([`${TOP}/`, "", ""])
  if (kind === 4) return files.symlink(`${start}${pathBy(dice, 3)}`, ROOT_INO, name)
  if (kind === 7) return files.link(ROOT_INO, `${TOP}/${pathBy(dice, 4)}`, ROOT_INO, name)
  try {
    files.putNow(name, Uint8Array.of(1))
    return 0
  } catch {
    return -Errno.EXIST
  }
}

/** Some of them, and how often each version said what. */
function compare(f: Findings, both: Both, dice: Dice, said: Map<string, number>): void {
  const kinds = [ActsAs.Name, ActsAs.File, ActsAs.Owned] as const
  const other = newStat()
  for (let i = 0; i < PATHS; i++) {
    const name = `${TOP}/${pathBy(dice, 7)}`
    for (const acts of kinds) {
      const want = both.inTypeScript(name, { acts })
      f.equal(`${name}, ${acts}`, both.inRust(name, { acts }), want)
      said.set(`${acts}: ${want}`, (said.get(`${acts}: ${want}`) ?? 0) + 1)
    }
    const from = dice.below(2) === 0 ? name : `${TOP}/${pathBy(dice, 3)}`
    if (both.files.stat(ROOT_INO, bare(from), false, other) < 0) continue
    const beside = { acts: ActsAs.Name, expected: { ...other } }
    const want = both.inTypeScript(name, beside)
    // Without a last name the two differ in which errno it is, and nobody takes `.` away.
    const isErrno = want.startsWith("errno")
    const got = both.inRust(name, beside)
    f.equal(`${name}, still ${from}`, isErrno ? got.startsWith("errno") : got, isErrno || want)
    said.set(`still: ${want}`, (said.get(`still: ${want}`) ?? 0) + 1)
  }
}

const cases: Cases = {
  "Rust and TypeScript say the same for paths by chance"(f) {
    const dice = new Dice(Number(process.env.SEED ?? 1))
    const said = new Map<string, number>()
    for (let i = 0; i < TREES; i++) {
      const h = new Hand(false)
      const both = new Both(h.world)
      grow(both, dice)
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
  "a change where the page isn't root is made as the programs' user"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { files, rust } = both
    files.mkdir(ROOT_INO, "/keep", 0o755)
    files.symlink("/keep", ROOT_INO, "/tmp-way")
    const acts = ActsAs.Name
    f.equal(
      "a directory behind the link",
      rust.mkdir("/tmp-way/new", 0o755, { acts }),
      -Errno.ACCES,
    )
    f.equal("a directory of the system", rust.mkdir("/keep/new", 0o755, { acts }), 0)
    const made = newStat()
    f.equal("a look at it", files.stat(ROOT_INO, "/keep/new", false, made), 0)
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
    f.equal("a look after that", files.stat(ROOT_INO, "/keep/old", false, made), 0)
    f.equal("its mode", made.mode & 0o777, 0o777)
    f.equal(
      "removal of another one",
      rust.rmdir("/keep/old", { acts, expected: { volume: made.volume, ino: made.ino + 1 } }),
      -Errno.NOENT,
    )
    f.equal("removal", rust.rmdir("/keep/old", { acts, expected: made }), 0)
    f.isWhole(h)
  },
  "what the page makes for its programs in a directory of the system is theirs"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { files, rust } = both
    files.mkdir(ROOT_INO, "/keep", 0o755)
    files.symlink("/keep", ROOT_INO, "/way")
    const made = newStat()
    const owners = (name: string): string => {
      f.equal(`a look at ${name}`, files.stat(ROOT_INO, name, false, made), 0)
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
    const { files, rust } = both
    files.mkdir(ROOT_INO, "/keep", 0o755)
    files.symlink("/keep", ROOT_INO, "/way")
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
    f.equal("a write in TypeScript", files.write(handle, Uint8Array.of(1, 2), 0), 2)
    closes(handle)
    const made = newStat()
    f.equal("a look", files.stat(ROOT_INO, "/keep/a", false, made), 0)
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
    files.stat(ROOT_INO, "/keep", false, made)
    closes(opens("a", READ, ActsAs.Itself, made.row))
    closes(opens("/way", DIRECTORY, ActsAs.Itself))
    f.isWhole(h)
  },
  "with as many open files as a process can have, TypeScript opens more"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { files, rust } = both
    files.putNow("/one", Uint8Array.of(1))
    const handles: number[] = []
    const open = (): number | undefined =>
      rust.open("/one", OpenFlag.READ, 0, { acts: ActsAs.Itself })
    for (let handle = open(); handle !== undefined; handle = open()) handles.push(handle)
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
    const { files, rust } = both
    const NAME = "/seen"
    const look = (): StoreStat => {
      const seen = newStat()
      f.equal("a look", files.stat(ROOT_INO, NAME, false, seen), 0)
      return seen
    }
    const take = (seen: StoreStat): number | undefined =>
      rust.unlink(NAME, { acts: ActsAs.Name, expected: seen, unchanged: seen })
    files.putNow(NAME, Uint8Array.of(1, 2, 3))
    const first = look()
    const handle = files.open(ROOT_INO, NAME, OpenFlag.WRITE, 0)
    f.equal("other bytes", files.write(handle, Uint8Array.of(4), 0), 1)
    const second = look()
    f.equal("as it was before that", take(first), -Errno.AGAIN)
    f.equal("with another size", take({ ...second, size: 4 }), -Errno.AGAIN)
    f.equal("another mode", files.chmod(ROOT_INO, NAME, 0o600), 0)
    f.equal("as it is", take(second), 0)
    f.equal("once more", take(second), -Errno.NOENT)
    files.close(handle)
    f.isWhole(h)
  },
  "both paths of a move count, however long they are"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { files, rust } = both
    const long = (name: string): string => `/keep/${"./".repeat(100)}${name}`
    files.mkdir(ROOT_INO, "/keep", 0o755)
    files.mkdir(ROOT_INO, "/keep/one", 0o755)
    files.symlink("/keep", ROOT_INO, "/way")
    const behind = `/way/${"./".repeat(100)}two`
    const acts = ActsAs.Name
    f.equal("to behind a link", rust.rename(long("one"), behind, { acts }), -Errno.ACCES)
    f.equal("from behind a link", rust.rename(behind, long("one"), { acts }), -Errno.ACCES)
    f.equal("without a link", rust.rename(long("one"), long("two"), { acts }), 0)
    f.equal("the new name", files.stat(ROOT_INO, "/keep/two", false, newStat()), 0)
    f.isWhole(h)
  },
  "the look at rights leaves a path as many links as the call may follow"(f) {
    const h = new Hand(false)
    const both = new Both(h.world)
    const { files, rust } = both
    files.mkdir(ROOT_INO, "/keep", 0o755)
    files.chmod(ROOT_INO, "/keep", 0o777)
    files.symlink("/keep", ROOT_INO, "/way1")
    for (let i = 2; i <= MOST_LINKS + 1; i++) files.symlink(`/way${i - 1}`, ROOT_INO, `/way${i}`)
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
    const { files, rust } = both
    files.mkdir(ROOT_INO, "/keep", 0o755)
    const keep = newStat()
    files.stat(ROOT_INO, "/keep", false, keep)
    const from = keep.row
    f.equal("a new directory", rust.mkdir("new", 0o755, { acts: ActsAs.Itself, from }), 0)
    f.equal("a look at it", files.stat(ROOT_INO, "/keep/new", false, newStat()), 0)
    f.equal("removal as the user", rust.rmdir("new", { acts: ActsAs.User, from }), -Errno.ACCES)
    f.equal("removal", rust.rmdir("new", { acts: ActsAs.Itself, from }), 0)
    f.equal("the next call without it", rust.rmdir("new", { acts: ActsAs.Itself }), -Errno.BADF)
    f.isWhole(h)
  },
  "a program acts for itself, whatever stands beside its calls"(f) {
    const h = new Hand(false)
    const core = h.world.kernel.core as RustCore
    const area = areaOf(core.modules.tables, h.world.at, WORKER)
    const words = new Int32Array(area.buffer, area.byteOffset, area.length / 4)
    words[AREA.EXPECTED_FILE / 4] = 12345
    words[AREA.PATH_FROM / 4] = ROOT_INO
    for (const acts of [ActsAs.User, ActsAs.Owned]) {
      words[AREA.ACTS_AS / 4] = acts
      const name = `/etc/of-root-${acts}`
      f.equal("a directory of root", mkdir(h, name), 0)
      f.equal("its owner", h.look(name).uid, 0)
    }
    f.equal("a directory from where it is", mkdir(h, "here"), 0)
    f.equal("its type", h.look("here").type, FileType.DIR)
  },
  "a removal is over, also when somebody takes the lock before its file is freed"(f) {
    const h = new Hand(false)
    const { mutex } = h.other.kernel
    const { w, lock } = h.world.files
    let isTaken = false
    const both = new Both(h.world, () => {
      if (isTaken || w[Head.DYING] === 0 || lock.holder !== 0) return
      isTaken = true
      mutex.take()
    })
    const { files, rust } = both
    files.actFor(0, 0)
    files.putNow("/long", new Uint8Array(LONG_BYTES))
    f.equal("removal", rust.unlink("/long", { acts: ActsAs.Name }), 0)
    f.isTrue("nobody came between", isTaken)
    mutex.drop()
    f.equal("a look", files.stat(ROOT_INO, "/long", false, newStat()), -Errno.NOENT)
    f.isTrue("the file is freed already", w[Head.DYING] !== 0)
    f.isWhole(h)
  },
}

await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, (name) => NEEDS_STEPS.has(name) && !answering.isStepped)
