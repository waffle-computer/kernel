/**
 * Paths that must not leave a folder: the core in Rust has to lead them where `own/rooted/walk.ts` does, for paths by chance in
 * trees by chance, and it has to notice when the page has seen something else. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/rooted.ts [CASE...]`, with `SEED` for other trees.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { AREA, ASKED } from "../../../kernel/core/area.ts"
import {
  type AskedPath,
  FROM_ROOT,
  PAGE_ITSELF,
  type PageCalls,
} from "../../../kernel/core/page.ts"
import { ActsAs, PageErrno, PathHow } from "../../../kernel/core/shared-numbers.ts"
import { areaOf } from "../../../kernel/core/tables.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { Folder } from "../../../kernel/page/own/rooted/folder.ts"
import { Removal } from "../../../kernel/page/own/rooted/removal.ts"
import { entryVersion } from "../../../kernel/page/own/rooted/versions.ts"
import { End, Links, type Start, Walk } from "../../../kernel/page/own/rooted/walk.ts"
import { WalkInRust } from "../../../kernel/page/own/rooted/walk-in-rust.ts"
import type { EntryVersion } from "../../../kernel/page/types/rooted.ts"
import { Errno as PageError, isVfsErrnoError } from "../../../vfs/errno.ts"
import {
  Errno,
  FileType,
  type Files,
  Head,
  InodeField,
  newStat,
  OpenFlag,
  PAGE_OWNER,
  ROOT_INO,
  StoreErrno,
  type StoreStat,
  USER,
} from "../core.ts"
import { answering, newWorker, OTHER } from "../world.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { grow, type Growth, pathBy, TOP } from "./grown-tree.ts"
import { howOf, mountIn, startAt } from "./rooted-starts.ts"
import { OwnPage } from "./own-page.ts"
import { Dice } from "./dice.ts"
import { chooseCore } from "./version.ts"

const IS_THERE = 0
/**
 * Only Rust asks at `.` and `..` whether the directory may be searched, as Linux does. So no path comes to a closed directory that way.
 * "to search a directory…" has a case for it.
 */
const GROWTHS: readonly Growth[] = [
  { hasClosed: true, hasDots: false },
  { hasClosed: false, hasDots: true },
]
const [TREES, PATHS] = [40, 400] as const
const [MODE, SECRET, PERMISSIONS] = [0o755, 0o700, 0o777] as const
/** That many a path may lead through. */
const MOST_LINKS = 40
const TEXT = Uint8Array.of(1, 2, 3)

/** Somebody comes between two steps of a call, which only the build for tests lets happen. */
const NEEDS_STEPS = new Set([
  "whatever a program puts in the place of a directory or file, the system stays as it is",
  "a file that somebody writes to just now is no longer the version that a caller has seen",
])

/** `access` changes nothing, so it only says where a path leads and for whom. */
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
type Acts = (typeof ActsAs)[keyof typeof ActsAs]
type SeenEnd = NonNullable<NonNullable<AskedPath["rooted"]>["end"]>

/** For whom the page acts where a path leads, and to what, as each version says it. */
class Both extends OwnPage {
  readonly walk = new Walk(this.files)
  /** What the page looks with when it has Rust make its changes. */
  readonly walkInRust = new WalkInRust(this.rust)
  private readonly words: Int32Array

  constructor(h: Hand, step?: () => void) {
    super(h.world, step)
    const { modules } = h.world.kernel.core as RustCore
    const area = areaOf(modules, h.world.at, PAGE_OWNER)
    this.words = new Int32Array(area.buffer, area.byteOffset, area.length / 4)
  }
  /** Follows the path in TypeScript, and then does something in the same hold. */
  follow<T>(start: Start, path: string, end: End, then: (user: number) => T): T {
    const { files, walk } = this
    files.begin()
    try {
      files.actFor(0, 0)
      return then(walk.to(start, path, end))
    } finally {
      files.abort(0)
    }
  }
  /** The page's look in Rust, which `again` goes by. */
  look(start: Start, path: string, end: End): number {
    return this.walkInRust.to({ ...start, moved: this.files.w[Head.MOVED]! }, path, end)
  }
  /** What the walk has found. */
  seen(user: number): string {
    // The page says that of a name which cannot be taken away. For Rust it is only somewhere else.
    if (user === -Errno.BUSY) return errno(StoreErrno.XDEV)
    if (user < 0) return errno(-user)
    const { directory, isThere } = this.walk
    return place(user, directory, isThere)
  }
  /** Whether the programs' user may search the directory where the walk has ended. */
  isOpen(): boolean {
    const { files, walk } = this
    const [OWNERS, GROUPS, OTHERS] = [0o100, 0o010, 0o001]
    const directory = newStat()
    files.stat(walk.directory, ".", false, directory)
    const { uid, gid, mode } = directory
    if (uid === USER) return (mode & OWNERS) !== 0
    return (mode & (gid === USER ? GROUPS : OTHERS)) !== 0
  }
  /** What `access` answers when nobody has seen anything there before. */
  inRust(start: Start, path: string, end: End): string {
    const rooted = { how: howOf(start, end), moved: 0 }
    const asked = { from: start.row, rooted }
    this.words[AREA.ASKED / 4 + ASKED.LED] = 0
    const first = this.access(path || ".", ActsAs.Name, asked)
    const isRefused = first === PageErrno.NOTCAPABLE
    const answer = isRefused ? this.access(path || ".", ActsAs.User, asked) : first
    const led = this.words[AREA.ASKED / 4 + ASKED.LED]!
    return led === 0 ? errno(answer ?? 0) : place(isRefused ? USER : 0, led, answer !== Errno.NOENT)
  }
  access(path: string, acts: Acts, asked: AskedPath): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    return core.make(
      PAGE_ITSELF,
      (calls) => (calls as Calls).runtime_fs.path_access(FROM_ROOT, core.path, bytes, IS_THERE, 0),
      { acts, ...asked },
    )
  }
  /** The walk's path once more, when that found something. */
  again(acts: Acts, isUnchanged = false, change = (asked: AskedPath) => asked): number | undefined {
    const { walkInRust } = this
    return walkInRust.again((path, asked) => this.access(path, acts, change(asked)), isUnchanged)
  }
  /** `chown` would follow a link. */
  giveLink(path: string): void {
    const { files } = this
    files.w[files.at.inode + this.stat(path).row * InodeField.WORDS + InodeField.UID] = USER
  }
  stat(path: string): StoreStat {
    const stat = newStat()
    this.files.actFor(0, 0)
    if (this.files.stat(ROOT_INO, path, false, stat) !== 0) throw new Error(`${path} isn't there`)
    return stat
  }
}
const errno = (number: number): string => `errno ${number}`
const place = (user: number, directory: number, isThere: boolean): string =>
  `${user === 0 ? "root" : "the user"} in ${directory}, ${isThere ? "a file" : "nothing"}`

/** Paths from the top of the tree or from a directory in it. Counts what came of them. */
function compare(
  f: Findings,
  both: Both,
  dice: Dice,
  growth: Growth,
  said: Map<string, number>,
): void {
  const count = (what: string): void => void said.set(what, (said.get(what) ?? 0) + 1)
  for (let i = 0; i < PATHS; i++) {
    const top = newStat()
    both.files.actFor(0, 0)
    both.files.stat(ROOT_INO, dice.below(3) === 0 ? `${TOP}/${pathBy(dice, 2)}` : TOP, true, top)
    if (top.type !== FileType.DIR || both.files.paths.isComputed(top.row)) continue
    const links = dice.of([Links.FOLLOWED, Links.FOLLOWED, Links.RELATIVE, Links.NONE])
    const start = { ...startAt(top, links), user: dice.of([0, 0, 0, USER]) }
    const end = dice.of([End.FILE, End.ITSELF, End.NAME])
    const path = `${dice.of(["", "", "/"])}${pathBy(dice, 7, growth)}`
    const what = `${path} from ${both.files.pathOf(top.row)}, ${links}, ${end}, ${start.user}`
    const { user, seen, owner, mayChange, isOpen } = both.follow(start, path, end, (to) => ({
      user: to,
      seen: both.seen(to),
      owner: to < 0 || !both.walk.isThere ? to : both.walk.owner(),
      mayChange: to < 0 ? to : both.walk.mayChangeNames(),
      isOpen: to < 0 || both.isOpen(),
    }))
    // As on Linux, only who may search a directory comes to what `.` is there. The page finds that out in its next call.
    const isShut = user === USER && both.walk.name === "" && !isOpen
    const want = isShut ? errno(Errno.ACCES) : seen
    f.equal(what, both.inRust(start, path, end), want)
    count(want.startsWith("errno") ? want : want.replace(/ in \d+/, ""))
    if (user < 0 || isShut) continue
    f.equal(`${what}: the page's look`, both.look(start, path, end), user)
    again(f, both, what, { user, owner, mayChange, isOpen })
  }
}
interface Allowed {
  readonly user: number
  /** For whom the page changes the file. */
  readonly owner: number
  /** 0 when that user may change names in the directory. */
  readonly mayChange: number
  /** Whether the programs' user may search the directory. */
  readonly isOpen: boolean
}
/** With what the page has seen, and with something else. */
function again(f: Findings, both: Both, what: string, allowed: Allowed): void {
  const { user, owner, mayChange, isOpen } = allowed
  const { isThere } = both.walk
  const found = isThere ? 0 : Errno.NOENT
  const { NOTCAPABLE } = PageErrno
  f.equal(`${what}: a name`, both.again(ActsAs.Name), user === 0 ? found : NOTCAPABLE)
  f.equal(`${what}: a file`, both.again(ActsAs.File, true), owner === 0 ? found : NOTCAPABLE)
  f.equal(`${what}: as the user`, both.again(ActsAs.User), isOpen ? found : Errno.ACCES)
  const forUser = mayChange === 0 ? found : -mayChange
  f.equal(`${what}: for the user`, both.again(ActsAs.ForUser), user === 0 ? Errno.AGAIN : forUser)
  const endsAt = (change: (end: SeenEnd) => SeenEnd) => (asked: AskedPath) => ({
    ...asked,
    rooted: { ...asked.rooted!, end: change(asked.rooted!.end!) },
  })
  const elsewhere = endsAt(({ directory, name }) => ({ directory: directory + 1, name }))
  f.equal(`${what}: elsewhere`, both.again(ActsAs.User, false, elsewhere), Errno.AGAIN)
  const renamed = [
    endsAt(({ directory, name }) => ({ directory, name: `${name}x` })),
    endsAt(({ directory, name }) => ({
      directory,
      name: name === "" ? "." : `x${name.slice(1)}y`,
    })),
  ]
  for (const change of renamed)
    f.equal(`${what}: another name`, both.again(ActsAs.User, false, change), Errno.AGAIN)
  const other = (asked: AskedPath): AskedPath => ({
    ...asked,
    expected: { volume: both.walk.found.volume, ino: both.walk.found.ino + 1 },
  })
  f.equal(`${what}: another file`, both.again(ActsAs.User, false, other), Errno.AGAIN)
  if (!isThere) return
  const isNew = (asked: AskedPath): AskedPath => ({
    ...asked,
    expected: undefined,
    rooted: { ...asked.rooted!, how: asked.rooted!.how | PathHow.IS_NEW },
  })
  f.equal(`${what}: a new name`, both.again(ActsAs.User, false, isNew), Errno.AGAIN)
}

/** What a program has, what the system has, and a folder around both. */
const [OWN, SYSTEM] = ["/work/dir", "/sys"] as const
/** What has the name `OWN` or something in it. */
const Place = {
  DIRECTORY: "a directory",
  /** Which leads into the system. */
  LINK: "a link",
  /** The directory has a file of the system by a second name. */
  SECOND_NAME: "a second name",
} as const
type Place = (typeof Place)[keyof typeof Place]
const SWAPS = [
  [Place.DIRECTORY, Place.LINK],
  [Place.LINK, Place.DIRECTORY],
  [Place.DIRECTORY, Place.SECOND_NAME],
  [Place.SECOND_NAME, Place.LINK],
  [Place.LINK, Place.SECOND_NAME],
] as const

/** Two trees with the same names, one of them the system's, and somebody who changes what a name of the other one is. */
class Rival {
  now: Place = Place.DIRECTORY
  constructor(
    private readonly f: Findings,
    readonly files: Files,
  ) {
    files.actFor(0, 0)
    for (const at of ["/work", SYSTEM, `${SYSTEM}/empty`, `${SYSTEM}/tree`]) this.make(at, 0)
    for (const name of ["git", "tree/file"]) this.put(`${SYSTEM}/${name}`, SECRET, 0)
    for (const at of [OWN, `${OWN}/empty`, `${OWN}/tree`]) this.make(at, USER)
    for (const name of ["git", "tree/file"]) this.put(`${OWN}/${name}`, MODE, USER)
    f.equal("the user's folder", files.chown(ROOT_INO, "/work", USER, USER), 0)
    f.equal("the system's folder", files.chmod(ROOT_INO, SYSTEM, SECRET), 0)
  }
  private make(path: string, user: number): void {
    this.f.equal(`making ${path}`, this.files.mkdir(ROOT_INO, path, MODE), 0)
    this.give(path, user)
  }
  private give(path: string, user: number): void {
    this.f.equal(`giving ${path}`, this.files.chown(ROOT_INO, path, user, user), 0)
  }
  private put(path: string, mode: number, user: number): void {
    this.files.putNow(path, TEXT, mode)
    // That has acted for the owner of the directory.
    this.files.actFor(0, 0)
    this.give(path, user)
  }
  become(next: Place): void {
    const { files, now } = this
    files.actFor(0, 0)
    if (now === Place.LINK) {
      files.unlink(ROOT_INO, OWN)
      files.rename(ROOT_INO, `${OWN}.aside`, ROOT_INO, OWN)
    }
    if (now === Place.SECOND_NAME) files.unlink(ROOT_INO, `${OWN}/git`)
    if (next === Place.LINK) {
      files.rename(ROOT_INO, OWN, ROOT_INO, `${OWN}.aside`)
      files.symlink(SYSTEM, ROOT_INO, OWN)
    }
    if (next === Place.SECOND_NAME) {
      files.unlink(ROOT_INO, `${OWN}/git`)
      files.link(ROOT_INO, `${SYSTEM}/git`, ROOT_INO, `${OWN}/git`)
    }
    this.now = next
  }
  /** Whether that was so since somebody has set this, and the file still had its first mode. */
  hasWritten = false
  write(path: string): void {
    const { files } = this
    files.actFor(0, 0)
    const stat = newStat()
    const handle = files.open(ROOT_INO, path, OpenFlag.WRITE, 0)
    if (handle < 0) return
    files.fstat(handle, stat)
    const isWritten = files.write(handle, Uint8Array.of(9), 0) === 1
    this.hasWritten = isWritten && (stat.mode & PERMISSIONS) === MODE
    files.close(handle)
  }
  /** Everything in the system, but not how many names it has. */
  system(): string {
    const { files } = this
    files.actFor(0, 0)
    const all: string[] = []
    const visit = (path: string): void => {
      const stat = newStat()
      if (files.stat(ROOT_INO, path, false, stat) !== 0) return
      const { type, uid, gid, mode, size } = stat
      all.push([path, type, uid, gid, mode, size].join(" "))
      if (type !== FileType.DIR) return
      const handle = files.open(ROOT_INO, path, OpenFlag.DIRECTORY | OpenFlag.READ, 0)
      const names: string[] = []
      files.readdir(handle, 0, (name) => names.push(name) > 0)
      files.close(handle)
      for (const name of names.filter((each) => !each.startsWith("."))) visit(`${path}/${name}`)
    }
    visit(SYSTEM)
    return all.toSorted().join("\n")
  }
}
type Work = (folder: Folder, rival: Rival) => Promise<unknown>
const WORKS: Readonly<Record<string, Work>> = {
  "make a directory": (folder) => folder.makeDir(`${OWN}/new`, 0o777),
  "make directories": (folder) => folder.makeDirs(`${OWN}/new/deep`, 0o777),
  "make a link": (folder) => folder.makeLink("text", `${OWN}/new`),
  "remove a file": (folder) => folder.unlink(`${OWN}/git`),
  "remove a directory": (folder) => folder.removeDir(`${OWN}/empty`),
  "remove a tree": (folder) => new Removal(folder, `${OWN}/tree`).run(),
  "remove all": (folder) => new Removal(folder, OWN).run(),
  "change a mode": (folder) => folder.chmod(`${OWN}/git`, 0o777),
  "move a file away": (folder) => folder.rename(`${OWN}/git`, "/work/git", false),
  "move a file to it": (folder) => folder.rename(`${OWN}/tree/file`, `${OWN}/git`, false),
  "name a file twice": (folder) => folder.link(folder, `${OWN}/tree/file`, `${OWN}/new`),
}
/** What a program can bring about anyway. */
const EXPECTED: ReadonlySet<string> = new Set(
  [
    PageError.EACCES,
    PageError.EEXIST,
    PageError.EISDIR,
    // Whoever removes a tree follows no link, not even on the way to it.
    PageError.ELOOP,
    PageError.ENOENT,
    PageError.ENOTDIR,
    PageError.ENOTEMPTY,
    PageError.EPERM,
    // It is told that the directory is another one by now.
    PageError.ESTALE,
  ].map(errno),
)

/**
 * Does the work while the rival does `act` at the free moment `at`. Answers whether there was such a moment, and what came of the
 * work.
 */
async function disturbed(
  f: Findings,
  work: Work,
  before: Place,
  act: (rival: Rival) => void,
  at: number,
): Promise<{ readonly isDisturbed: boolean; readonly result: string }> {
  const h = new Hand(false)
  let left = Infinity
  const come = (): void => {
    if (left === Infinity || left < 0 || rival.files.lock.holder !== 0 || left-- > 0) return
    act(rival)
  }
  const both = new Both(h, come)
  const { files } = both
  const others = newWorker(h.world.kernel.memory, h.world.at, OTHER, h.world.tasks).files
  const rival = new Rival(f, others)
  rival.become(before)
  const begin = files.begin.bind(files)
  Object.assign(files, {
    begin: () => {
      come()
      begin()
    },
  })
  const steps = new Steps(files)
  const folder = await Folder.open(steps, "/", { links: Links.FOLLOWED, keepsName: false })
  const system = rival.system()
  left = at
  let result = "done"
  try {
    await work(folder, rival)
  } catch (error) {
    if (!isVfsErrnoError(error)) throw error
    result = errno(error.errno)
  }
  const isDisturbed = left < 0
  left = Infinity
  f.equal("the system", rival.system(), system)
  await folder.close()
  f.isWhole(h)
  return { isDisturbed, result }
}

const cases: Cases = {
  "Rust and TypeScript lead the same path to the same place"(f) {
    const dice = new Dice(Number(process.env.SEED ?? 1))
    const said = new Map<string, number>()
    for (let i = 0; i < TREES; i++) {
      const h = new Hand(false)
      const both = new Both(h)
      const growth = GROWTHS[i % GROWTHS.length]!
      grow(h.world, dice, growth)
      mountIn(h.world, dice)
      compare(f, both, dice, growth, said)
      f.isWhole(h)
    }
    console.log(
      `   ${Array.from(said, ([what, count]) => `${what} ${count}`)
        .toSorted()
        .join(", ")}`,
    )
    const often = ["root, a file", "root, nothing", "the user, a file", "the user, nothing"]
    for (const number of [Errno.NOENT, Errno.LOOP, Errno.ACCES, StoreErrno.XDEV, Errno.NOTDIR])
      often.push(errno(number))
    for (const what of often) f.isTrue(`hardly ever: ${what}`, (said.get(what) ?? 0) > 50)
  },
  "to search a directory is a right, also for `.` and `..`"(f) {
    const h = new Hand(false)
    const both = new Both(h)
    const { files } = both
    for (const path of [TOP, `${TOP}/closed`, `${TOP}/open`]) files.mkdir(ROOT_INO, path, MODE)
    files.chmod(ROOT_INO, `${TOP}/closed`, SECRET)
    const start = { ...startAt(both.stat(TOP)), user: USER }
    const inside = both.stat(`${TOP}/open`).row
    for (const path of ["closed/.", "closed/..", "closed/../open", "closed/./x"])
      f.equal(path, both.inRust(start, path, End.FILE), errno(Errno.ACCES))
    f.equal("closed/", both.inRust(start, "closed/", End.FILE), place(USER, start.row, true))
    f.equal("open/.", both.inRust(start, "open/.", End.FILE), place(USER, inside, true))
    f.isWhole(h)
  },
  "a path may lead through forty links and not one more"(f) {
    const h = new Hand(false)
    const both = new Both(h)
    const { files } = both
    files.mkdir(ROOT_INO, TOP, MODE)
    files.mkdir(ROOT_INO, `${TOP}/0`, MODE)
    for (let i = 1; i <= MOST_LINKS + 1; i++) files.symlink(`/${i - 1}`, ROOT_INO, `${TOP}/${i}`)
    const start = startAt(both.stat(TOP))
    const inside = both.stat(`${TOP}/0`).row
    for (const end of [End.FILE, End.NAME]) {
      const [most, more] = [`${MOST_LINKS}/x`, `${MOST_LINKS + 1}/x`]
      f.equal(`${end}, forty`, both.inRust(start, most, end), place(0, inside, false))
      f.equal(`${end}, one more`, both.inRust(start, more, end), errno(Errno.LOOP))
    }
  },
  "a change is made only while the path leads to what the page has seen"(f) {
    const moves: Readonly<Record<string, (files: Files) => number>> = {
      nothing: () => 0,
      "another directory has the name": (files) => {
        files.rename(ROOT_INO, `${TOP}/a`, ROOT_INO, `${TOP}/b`)
        files.mkdir(ROOT_INO, `${TOP}/a`, MODE)
        return files.link(ROOT_INO, `${TOP}/b/file`, ROOT_INO, `${TOP}/a/file`)
      },
      "another file has the name": (files) => {
        files.unlink(ROOT_INO, `${TOP}/a/file`)
        files.putNow(`${TOP}/a/file`, TEXT, MODE)
        return 0
      },
      "nobody has the name": (files) => files.unlink(ROOT_INO, `${TOP}/a/file`),
      "other contents": (files) => {
        const handle = files.open(ROOT_INO, `${TOP}/a/file`, OpenFlag.WRITE, 0)
        files.write(handle, Uint8Array.of(9), 0)
        return files.close(handle)
      },
      "another mode": (files) => files.chmod(ROOT_INO, `${TOP}/a/file`, 0o600),
      "a second name": (files) =>
        files.link(ROOT_INO, `${TOP}/a/file`, ROOT_INO, `${TOP}/a/second`),
      "the new name is there": (files) => files.mkdir(ROOT_INO, `${TOP}/a/new`, MODE),
      "something else has moved": (files) =>
        files.rename(ROOT_INO, "/elsewhere", ROOT_INO, "/there"),
      "the directory has gone": (files) => files.rename(ROOT_INO, `${TOP}/a`, ROOT_INO, `${TOP}/b`),
      "a file has the directory's name": (files) => {
        files.rename(ROOT_INO, `${TOP}/a`, ROOT_INO, `${TOP}/b`)
        files.putNow(`${TOP}/a`, TEXT, MODE)
        return 0
      },
    }
    const all = ["file", "file unchanged", "new", "file in its folder"]
    const wrongFor: Readonly<Record<string, readonly string[]>> = {
      "another directory has the name": all,
      "another file has the name": ["file", "file unchanged", "file in its folder"],
      "nobody has the name": ["file", "file unchanged", "file in its folder"],
      "other contents": ["file unchanged"],
      "another mode": ["file unchanged"],
      "a second name": ["file unchanged"],
      "the new name is there": ["new"],
      "something else has moved": ["file in its folder"],
      "the directory has gone": all,
      "a file has the directory's name": all,
    }
    for (const [what, move] of Object.entries(moves)) {
      for (const how of all) {
        const h = new Hand(false)
        const both = new Both(h)
        const { files } = both
        files.actFor(0, 0)
        for (const path of [TOP, `${TOP}/a`, "/elsewhere"]) files.mkdir(ROOT_INO, path, MODE)
        files.putNow(`${TOP}/a/file`, TEXT, MODE)
        const isNew = how === "new"
        const start = { ...startAt(both.stat(TOP)), keepsName: how === "file in its folder" }
        const user = both.follow(start, isNew ? "a/new" : "a/file", End.NAME, (to) => to)
        f.equal(`${what}, ${how}: whom the page acts for`, user, 0)
        const seen = both.look(start, isNew ? "a/new" : "a/file", End.NAME)
        f.equal(`${what}, ${how}: the same in Rust`, seen, 0)
        files.actFor(0, 0)
        f.equal(`${what}, ${how}: that itself`, move(files), 0)
        const isWrong = wrongFor[what]?.includes(how) ?? false
        const found = isNew ? Errno.NOENT : 0
        const got = both.again(ActsAs.Name, how === "file unchanged")
        f.equal(`${what}, ${how}`, got, isWrong ? Errno.AGAIN : found)
        f.isWhole(h)
      }
    }
  },
  "a link that leads to another name is news, also for the same file or for none"(f) {
    /** Where the link leads for the look, and where it leads then. */
    const turns = [
      ["one", "second"],
      ["second", "one"],
      ["missing", "gone"],
      ["one", "longer than one"],
      [".", "../a/."],
    ] as const
    for (const [before, after] of turns) {
      const h = new Hand(false)
      const both = new Both(h)
      const { files } = both
      files.actFor(0, 0)
      for (const path of [TOP, `${TOP}/a`]) files.mkdir(ROOT_INO, path, MODE)
      files.putNow(`${TOP}/a/one`, TEXT, MODE)
      files.actFor(0, 0)
      for (const name of ["second", "longer than one"])
        files.link(ROOT_INO, `${TOP}/a/one`, ROOT_INO, `${TOP}/a/${name}`)
      files.symlink(before, ROOT_INO, `${TOP}/a/link`)
      const start = startAt(both.stat(TOP))
      both.look(start, "a/link", End.FILE)
      const found = before === "missing" ? Errno.NOENT : 0
      f.equal(`${before}, as seen`, both.again(ActsAs.Name), found)
      files.actFor(0, 0)
      files.unlink(ROOT_INO, `${TOP}/a/link`)
      f.equal(`a link to ${after}`, files.symlink(after, ROOT_INO, `${TOP}/a/link`), 0)
      // A directory without a name is only itself, however the path comes there.
      const isSame = before === "."
      f.equal(`${before} to ${after}`, both.again(ActsAs.Name), isSame ? 0 : Errno.AGAIN)
      f.isWhole(h)
    }
  },
  "a path that is too long for a call is too long for the page"(f) {
    const h = new Hand(false)
    const both = new Both(h)
    both.files.mkdir(ROOT_INO, TOP, MODE)
    const start = startAt(both.stat(TOP))
    for (const [bytes, want, again] of [
      [AREA.PATH_BYTES - 1, 0, Errno.NOENT],
      // The look has found nothing, so nothing is asked again.
      [AREA.PATH_BYTES, -StoreErrno.NAMETOOLONG, -Errno.NOENT],
    ] as const) {
      const path = "./".repeat(bytes).slice(-bytes + 1) + "a"
      f.equal(`${bytes} bytes`, path.length, bytes)
      f.equal(`a look with ${bytes} bytes`, both.look(start, path, End.NAME), want)
      f.equal(`${bytes} bytes again`, both.again(ActsAs.Name), again)
    }
  },
  async "whatever a program puts in the place of a directory or file, the system stays as it is"(
    f,
  ) {
    const results = new Map<string, number>()
    const surprises = new Set<string>()
    const pairs = Object.entries(WORKS).flatMap(([name, work]) =>
      SWAPS.map(([before, after]) => ({ name, work, before, after })),
    )
    for (const { name, work, before, after } of pairs) {
      const swap = (rival: Rival): void => rival.become(after)
      for (let at = 0, goesOn = true; goesOn; at++) {
        const own = f.wrong.length
        const { isDisturbed, result } = await disturbed(f, work, before, swap, at)
        if (f.wrong.length > own) f.wrong.push(`(${name}, ${before} to ${after}, moment ${at})`)
        if (result !== "done" && !EXPECTED.has(result)) surprises.add(`${name}: ${result}`)
        results.set(result, (results.get(result) ?? 0) + 1)
        goesOn = isDisturbed && f.wrong.length < 20
      }
    }
    console.log(`   ${Array.from(results, ([what, count]) => `${what} ${count}`).join(", ")}`)
    f.equal("what nobody expects", Array.from(surprises).join("; "), "")
    f.isTrue("the work is hardly ever done", (results.get("done") ?? 0) > 100)
    f.isTrue("a program is hardly ever refused", (results.get(errno(PageError.EACCES)) ?? 0) > 20)
  },
  async "a file that somebody writes to just now is no longer the version that a caller has seen"(
    f,
  ) {
    const path = `${OWN}/git`
    const change = (rival: Rival): void => rival.write(path)
    const works: Readonly<
      Record<string, (folder: Folder, seen: EntryVersion) => Promise<unknown>>
    > = {
      "remove it": (folder, seen) => folder.unlink(path, seen),
      "change its mode": (folder, seen) => folder.chmod(path, 0o600, seen),
    }
    for (const [name, work] of Object.entries(works)) {
      const results = new Set<string>()
      for (let at = 0, goesOn = true; goesOn; at++) {
        let isLate = false
        const looksFirst: Work = async (folder, rival) => {
          const found = await folder.find(path, false)
          rival.hasWritten = false
          await work(folder, entryVersion(found.stat, found))
          isLate = rival.hasWritten
        }
        const place = Place.DIRECTORY
        const { isDisturbed, result } = await disturbed(f, looksFirst, place, change, at)
        results.add(result)
        f.isTrue(`${name}: after another write, moment ${at}`, !isLate)
        goesOn = isDisturbed && f.wrong.length < 20
      }
      f.isTrue(`${name}: never done`, results.has("done"))
      f.isTrue(`${name}: never refused`, results.has(errno(PageError.ESTALE)))
    }
  },
  "what the page made for a user gets a name only where that user could make one"(f) {
    const h = new Hand(false)
    const both = new Both(h)
    const { files, rust, walkInRust } = both
    const own = "/own"
    files.actFor(0, 0)
    for (const path of [own, TOP, `${TOP}/theirs`, `${TOP}/system`])
      files.mkdir(ROOT_INO, path, MODE)
    files.chown(ROOT_INO, `${TOP}/theirs`, USER, USER)
    for (const name of ["theirs", "system"]) {
      files.symlink(name, ROOT_INO, `${TOP}/to-${name}`)
      both.giveLink(`${TOP}/to-${name}`)
    }
    const from = both.stat(own).row
    const top = startAt(both.stat(TOP))
    const move = (name: string, to: string, acts: Acts): number | undefined => {
      files.actFor(0, 0)
      files.putNow(`${own}/${name}`, TEXT, MODE)
      const seen = both.stat(`${own}/${name}`)
      const beside = { acts, from, expected: seen, unchanged: seen, changed: seen }
      both.look(top, to, End.NAME)
      return walkInRust.again((path, other) => rust.rename(name, path, { ...beside, other }))
    }
    const { Itself, ForUser } = ActsAs
    f.equal("where the user may", move("a", "to-theirs/a", ForUser), 0)
    f.equal("where the user may not", move("b", "to-system/b", ForUser), -Errno.ACCES)
    f.equal("where the page is root after all", move("c", "system/c", ForUser), -Errno.AGAIN)
    f.equal("as root", move("d", "system/d", Itself), 0)
    f.equal("as root behind a link of the user", move("e", "to-theirs/e", Itself), -Errno.AGAIN)
    f.equal("what has moved", both.stat(`${TOP}/theirs/a`).size, TEXT.length)
    // As in `/tmp`: everybody can make names there, and only the owner of a file takes one away.
    files.actFor(0, 0)
    f.equal("mkdir", files.mkdir(ROOT_INO, `${TOP}/shared`, MODE), 0)
    f.equal("chmod", files.chmod(ROOT_INO, `${TOP}/shared`, 0o1777), 0)
    files.symlink("shared", ROOT_INO, `${TOP}/to-shared`)
    both.giveLink(`${TOP}/to-shared`)
    f.equal("a new name", move("f", "to-shared/f", ForUser), 0)
    f.equal("in the place of root's file", move("g", "to-shared/f", ForUser), -Errno.PERM)
    files.actFor(0, 0)
    f.equal("chown", files.chown(ROOT_INO, `${TOP}/shared/f`, USER, USER), 0)
    f.equal("in the place of their own", move("h", "to-shared/f", ForUser), 0)
    f.equal("of root's again, as root", move("i", "shared/f", Itself), 0)
    files.actFor(0, 0)
    f.equal("chown of the directory", files.chown(ROOT_INO, `${TOP}/shared`, USER, USER), 0)
    f.equal("in a directory of their own", move("j", "to-shared/f", ForUser), 0)
    f.isWhole(h)
  },
}

await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, (name) => NEEDS_STEPS.has(name) && !answering.isStepped)
