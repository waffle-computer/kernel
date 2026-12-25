/**
 * What the page asks the core in Rust, for a process of its own: the same answers as from TypeScript, the page stopped at every
 * step and somebody else goes on, the same with the page itself going on, and calls that would have to wait. In a process of its
 * own: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/page.ts [CASE...]`.
 */
import { still } from "./still-clock.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { isWake, type Stop, tryAll } from "../../../../../lab/combined/core/stops.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import {
  BYTES_AT_ONCE,
  FROM_ROOT,
  PAGE_ITSELF,
  type PageCalls,
  PageCore,
} from "../../../kernel/core/page.ts"
import { FilesInRust } from "../../../kernel/core/files-in-rust.ts"
import { LocksInRust } from "../../../kernel/core/locks-in-rust.ts"
import { QuestionsInRust } from "../../../kernel/core/questions-in-rust.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { FOLLOW } from "../../../kernel/core-ts/combined/core/five.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import { COLD_MAP } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Volumes } from "../../../kernel/core-ts/late/volumes.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import {
  Access,
  Errno,
  F,
  FileType,
  G,
  Head,
  I as Pipe,
  InodeField,
  LoadField,
  LoadState,
  LOCK_WAITERS,
  LockErrno,
  LockKind,
  LockMode,
  newStat,
  NO_END,
  OpenFlag,
  P,
  PAGE_OWNER,
  PIPE_BASE,
  PIPE_BUF,
  Proc,
  ProcState,
  type Question,
  ROOT_INO,
  type StoreStat,
  Task,
} from "../core.ts"
import {
  answering,
  AT_CWD,
  broken,
  copyOf,
  differences,
  LONG,
  newWorker,
  OTHER,
  restore,
  stopClock,
  tablesOf,
  USERS,
  type User,
  type World,
} from "../world.ts"
import { coreFile } from "./files.ts"
import { type Case, runCases } from "./findings.ts"
import { asText } from "./proc-scene.ts"
import { chooseCore } from "./version.ts"

/** More calls of a program that the page can make. */
interface Calls extends PageCalls {
  readonly runtime_fs: PageCalls["runtime_fs"] & {
    path_open_mode(
      directory: number,
      follow: number,
      path: number,
      pathBytes: number,
      flags: number,
      rights: bigint,
      inheriting: bigint,
      fdFlags: number,
      mode: number,
      out: number,
    ): number
  }
  readonly runtime_proc: { pipe2(out: number, flags: number): number }
  readonly wasi_snapshot_preview1: {
    fd_read(fd: number, pieces: number, count: number, out: number): number
    fd_write(fd: number, pieces: number, count: number, out: number): number
    fd_close(fd: number): number
    path_rename(
      from: number,
      path: number,
      pathBytes: number,
      to: number,
      otherPath: number,
      otherBytes: number,
    ): number
  }
}
const [RIGHT_READ, RIGHT_WRITE] = [0x2n, 0x40n]
const MODE = 0o644
/** Where the list of a `read` or `write` is, behind the count or descriptor that a call answers. */
const LIST = 16

const fail = (error: unknown): never => {
  throw error
}
/** With the instance that this world has already, which can be stopped at every step. */
const coreOf = ({ kernel }: World): PageCore => {
  const core = kernel.core as RustCore
  return new PageCore(kernel, core.modules, fail, () => core)
}

/** The page of a world, with one process. */
class Page {
  readonly core: PageCore
  readonly files: FilesInRust
  readonly locks: LocksInRust
  constructor(
    readonly world: World,
    readonly slot: number,
  ) {
    const { kernel, files } = world
    kernel.mutex.mayPark = files.lock.mayPark = false
    this.core = coreOf(world)
    this.files = new FilesInRust(this.core, slot)
    this.locks = new LocksInRust(this.core)
  }
  /** What a call has put out, or an errno below zero. `undefined` when it is for TypeScript. */
  private ask(call: (calls: Calls) => number): number | undefined {
    const errno = this.core.make(this.slot, call as (calls: PageCalls) => number)
    if (errno === undefined || errno === BLOCK) return errno
    return errno === 0 ? this.core.view.getInt32(this.core.answer, true) : -errno
  }
  private make(call: (calls: Calls) => number): number {
    const answer = this.ask(call)
    if (answer === undefined) throw new Error("not in Rust")
    return answer
  }
  open(path: string, flags = 0, writes = false): number {
    const fd = this.openIfItMay(path, flags, writes)
    if (fd === undefined) throw new Error("not in Rust")
    return fd
  }
  openIfItMay(path: string, flags: number, writes: boolean): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const rights = writes ? RIGHT_READ | RIGHT_WRITE : RIGHT_READ
    return this.ask(({ runtime_fs }) =>
      runtime_fs.path_open_mode(
        FROM_ROOT,
        FOLLOW,
        core.path,
        bytes,
        flags,
        rights,
        0n,
        0,
        MODE,
        core.answer,
      ),
    )
  }
  rename(path: string, other: string): number | undefined {
    const { core, slot } = this
    const [bytes, otherBytes] = [core.putPath(path), core.putPath(other, core.otherPath)]
    return core.make(slot, (calls) =>
      (calls as Calls).wasi_snapshot_preview1.path_rename(
        FROM_ROOT,
        core.path,
        bytes,
        FROM_ROOT,
        core.otherPath,
        otherBytes,
      ),
    )
  }
  /** The last end of a pipe is for TypeScript. */
  close(fd: number): number {
    const { core, slot } = this
    const errno = core.make(slot, (calls) => (calls as Calls).wasi_snapshot_preview1.fd_close(fd))
    return errno === undefined ? this.world.kernel.close(slot, fd) : -errno
  }
  pipe(flags = 0): number {
    return this.make(({ runtime_proc }) => runtime_proc.pipe2(this.core.answer, flags))
  }
  /** Makes a list of one piece, and answers where it is. */
  private list(bytes: number): number {
    const { view, answer, data } = this.core
    view.setUint32(answer + LIST, data, true)
    view.setUint32(answer + LIST + 4, bytes, true)
    return answer + LIST
  }
  read(fd: number, bytes: number = BYTES_AT_ONCE): number {
    const { answer } = this.core
    const list = this.list(bytes)
    return this.make(({ wasi_snapshot_preview1: wasi }) => wasi.fd_read(fd, list, 1, answer))
  }
  write(fd: number, bytes: number, value = 7): number {
    const { answer, data } = this.core
    this.core.bytes.fill(value, data, data + bytes)
    const list = this.list(bytes)
    return this.make(({ wasi_snapshot_preview1: wasi }) => wasi.fd_write(fd, list, 1, answer))
  }
  flock(mode: LockMode, mayWait = false): number | undefined {
    const request = { kind: LockKind.FLOCK, mode, start: 0, end: NO_END }
    return this.locks.change(this.slot, 0, request, mayWait)
  }
  lock(mode: LockMode, [start, end]: Range, mayWait = false): number | undefined {
    const request = { kind: LockKind.PROCESS, mode, start, end }
    return this.locks.change(this.slot, 0, request, mayWait)
  }
  /** The bytes of the last `read`. */
  got(bytes: number): Uint8Array {
    const { data } = this.core
    return this.core.bytes.slice(data, data + bytes)
  }
}
/** A process of the page, as the page makes one for each user that it acts for. */
function pageProcess({ kernel }: World, { uid, gid }: User = USERS[0]!): number {
  const slot = kernel.createHost(PAGE_OWNER)
  if (slot < 0) throw new Error(`no row: ${slot}`)
  kernel.setProc(slot, P.Uid, uid)
  kernel.setProc(slot, P.Gid, gid)
  return slot
}
/** The page's objects on the tables of `world`. `step` runs at every step of what they do. */
const pageOf = (world: World, slot: number, step?: () => void): Page =>
  new Page(newWorker(world.kernel.memory, world.at, PAGE_OWNER, world.tasks, step), slot)

type Range = readonly [start: number, end: number]
const [LOCKED, ALL_BYTES] = ["/open/a", [0, NO_END] as const]
/** The first descriptor of a process is this file, so that it can have locks there. */
const openLocked = (page: Page): number => page.open(LOCKED, 0, true)
/** A process of another Worker, which has that file open and wants locks there too. */
class Rival {
  private readonly slot: number
  private readonly file: number
  constructor(private readonly h: Hand) {
    const { kernel } = h.other
    this.slot = kernel.createHost(OTHER)
    h.other.actFor(this.slot)
    const task = new Task(this.slot, kernel.proc(this.slot, P.Pid), this.slot)
    const fd = h.other.open(task, AT_CWD, LOCKED, true, 0, Access.Read | Access.Write, 0, 0)
    if (fd !== 0) throw new Error(`the rival can't open the file: ${fd}`)
    this.file = kernel.file(this.slot, fd)
  }
  lock(kind: LockKind, mode: LockMode, [start, end]: Range, mayWait = false): number {
    const request = { kind, inode: this.h.look(LOCKED).ino, mode, start, end }
    const { locks } = addedTo(this.h.other.kernel)
    return locks.change(this.slot, this.file, request, mayWait)
  }
  waitsForAll(): number {
    return this.lock(LockKind.PROCESS, LockMode.WRITE, ALL_BYTES, true)
  }
}

const NAMED_PIPE = "/open/fifo"
const LONGEST = `/${"d/".repeat(2047)}`
const TOO_LONG = `${LONGEST.slice(0, 4095)}d`
/** What Rust leaves to TypeScript. */
const FOR_TYPESCRIPT: readonly string[] = [TOO_LONG]
const PATHS: readonly string[] = [
  "/",
  "//etc/./passwd",
  "/etc/../etc/passwd/",
  "/etc/passwd",
  "/etc/shadow",
  "/etc/none",
  "/etc/none/x",
  "/etc/passwd/x",
  "/home/u",
  "/home/u/",
  "/home/u/file",
  "/home/u/ro",
  "/home/u/group",
  "/home/u/pub/deep/er",
  "/home/v",
  "/home/v/secret",
  "/homel/file",
  "/homel",
  "/homel/",
  "/up/secret",
  "/l1",
  "/l2",
  "/loop1",
  "/loop1/x",
  "/nowhere",
  "/chain10",
  "/chain44",
  "/search/known",
  "/search/none",
  "/list/seen",
  `/open/${LONG}`,
  `/open/${LONG}2`,
  "/open/new",
  "/open/slash",
  "/open/self",
  NAMED_PIPE,
  "/bin/tool",
  "/dev/null",
  "/dev/tty",
  `/${"x".repeat(255)}`,
  `/${"x".repeat(256)}`,
  "/open/ä",
  "/open/🙂",
  LONGEST.slice(0, 63),
  LONGEST.slice(0, 64),
  LONGEST.slice(0, 65),
  LONGEST.slice(0, 4095),
  TOO_LONG,
  `/home/u/${"./".repeat(100)}file`,
]
const FACTS = ["ino", "volume", "type", "mode", "uid", "gid", "nlink", "size"] as const
const TIME_WORDS = 6
const factsOf = (stat: StoreStat): string =>
  FACTS.map((name) => `${name} ${stat[name]}`)
    .concat(stat.times.slice(0, TIME_WORDS).join(" "))
    .join(", ")

/** Everything that the page calls here, with the process in the last row that was made for it. */
let slot = 0
const makeSlot = (h: Hand): void => void (slot = pageProcess(h.world))
const onPage =
  (act: (page: Page) => unknown) =>
  (h: Hand): unknown =>
    act(new Page(h.world, slot))
/** What `prepare` does goes over another set of the page's objects, which is not stopped. */
const before =
  (act: (page: Page) => unknown) =>
  (h: Hand): void => {
    makeSlot(h)
    act(pageOf(h.world, slot))
  }
/** Where volumes are mounted, and what the page has read or been asked last. */
const PLACE = "/open/d"
let handle = 0
/** The first process has the file too, because each open file belongs to somebody in the tables. */
const openIn = (h: Hand, path: string): number => h.row(h.open(path), F.Target)
let question: Question | undefined
const mounted = (h: Hand): void => {
  makeSlot(h)
  if (new Volumes(h.world.files).mount(PLACE) < 0) throw new Error("no volume")
}
/** The first process wants to know this name in the root. */
function asks({ world: { files }, task }: Hand): Question {
  files.questions.tell = (asked) => void (question = asked)
  files.questions.ask(task.slot, ROOT_INO, ROOT_INO, 77, { name: "wanted" })
  files.questions.tell = undefined
  if (!question) throw new Error("nobody asked")
  return question
}
const stops: Readonly<Record<string, Stop>> = {
  stat: {
    prepare: makeSlot,
    call: onPage((page) => page.files.stat("/homel/file", true, newStat())),
    quiet: true,
  },
  open: { prepare: makeSlot, call: onPage((page) => page.open("/etc/passwd")) },
  "make a file": {
    prepare: makeSlot,
    call: onPage((page) => page.open("/open/fresh", Open.CREAT, true)),
  },
  read: {
    prepare: before((page) => page.open("/etc/passwd")),
    call: onPage((page) => page.read(0)),
  },
  close: {
    prepare: before((page) => page.open("/etc/passwd")),
    call: onPage((page) => page.close(0)),
  },
  rename: { prepare: makeSlot, call: onPage((page) => page.rename("/open/a", "/open/c")) },
  pipe: { prepare: makeSlot, call: onPage((page) => page.pipe()) },
  "write into a pipe": {
    prepare: before((page) => page.pipe()),
    call: onPage((page) => page.write(1, 100)),
  },
  "read from a pipe": {
    prepare: before((page) => {
      page.pipe()
      page.write(1, 100)
    }),
    call: onPage((page) => page.read(0)),
  },
  mount: {
    prepare: makeSlot,
    call: onPage((page) => page.files.volumes.mount(PLACE, 0o755, 10)),
  },
  unmount: { prepare: mounted, call: onPage((page) => page.files.volumes.unmount(PLACE)) },
  "free what was in a volume": {
    prepare: (h) => {
      mounted(h)
      h.world.files.makeDirs(`${PLACE}/one/two`)
      new Page(h.world, slot).files.volumes.unmount(PLACE)
    },
    call: onPage((page) => page.files.volumes.sweep()),
    several: true,
  },
  // It counts how many are busy now and then.
  "read a file of /proc": {
    prepare: (h) => {
      makeSlot(h)
      h.addProc()
      handle = openIn(h, "/proc/loadavg")
    },
    call: onPage((page) => page.files.textOf(handle)),
    several: true,
  },
  // First the answer, then a wake.
  "answer a question": {
    prepare: (h) => {
      makeSlot(h)
      asks(h)
    },
    call: onPage((page) => new QuestionsInRust(page.core).answer(question!, -Errno.NOENT)),
    several: true,
  },
  flock: { prepare: before(openLocked), call: onPage((page) => page.flock(LockMode.WRITE)) },
  "flock that has to wait": {
    prepare: (h) => {
      new Rival(h).lock(LockKind.FLOCK, LockMode.WRITE, ALL_BYTES)
      before(openLocked)(h)
    },
    call: onPage((page) => page.flock(LockMode.WRITE, true)),
  },
  "give up a wait for a lock": {
    prepare: (h) => {
      new Rival(h).lock(LockKind.PROCESS, LockMode.WRITE, ALL_BYTES)
      before((page) => {
        openLocked(page)
        page.lock(LockMode.WRITE, [5, 9], true)
      })(h)
    },
    call: onPage((page) => page.locks.giveUp(slot)),
  },
  "lock bytes in the middle of others": {
    prepare: before((page) => {
      openLocked(page)
      page.lock(LockMode.READ, [0, 99])
    }),
    call: onPage((page) => page.lock(LockMode.WRITE, [30, 39])),
  },
  "drop the ranges of a file": {
    prepare: (h) => {
      before((page) => {
        openLocked(page)
        for (const start of [0, 20]) page.lock(LockMode.READ, [start, start + 9])
      })(h)
      new Rival(h).waitsForAll()
    },
    call: (h) => onPage((page) => page.locks.unlockRanges(slot, h.look(LOCKED).ino))(h),
    wakes: true,
  },
  "close a file with locks": {
    prepare: (h) => {
      before((page) => {
        openLocked(page)
        page.flock(LockMode.WRITE)
        page.lock(LockMode.READ, [0, 9])
      })(h)
      new Rival(h).waitsForAll()
    },
    call: onPage((page) => page.locks.close(slot, 0)),
    wakes: true,
    several: true,
  },
}

/** These stop a call in the middle, which only the build for tests can. */
const NEEDS_STEPS = new Set([
  "another one goes on where the page stopped",
  "the page goes on where its call was cut off",
  "a write that finds the lock taken after a part says how much went in",
  "a write whose descriptor goes after a part says how much went in",
])

/** The exception of a full stack, or whatever else ends a call of the page and leaves the page alive. */
class Cut extends Error {}
/** Cuts a call at every step. Then the same page makes its next one, and that puts everything right. */
function goOnAfterEach(
  equal: (what: string, got: unknown, want: unknown) => void,
  { prepare, call, several = false, wakes = false }: Stop,
): number {
  const h = new Hand(false)
  prepare?.(h)
  const live = tablesOf(h.world)
  const old = copyOf(live)
  let left = Infinity
  const page = pageOf(h.world, slot, () => {
    if (left-- <= 0) {
      left = Infinity
      throw new Cut("cut")
    }
  })
  const hand = h.with(page.world)
  call(hand)
  const done = copyOf(live)
  for (let steps = 0; ; steps++) {
    restore(live, old)
    left = steps
    try {
      call(hand)
      return steps
    } catch (error) {
      if (!(error instanceof Cut)) throw error
    }
    left = Infinity
    // Of a process that has no such descriptor, so it only needs the lock.
    equal(`the next call after step ${steps}`, page.close(50), -Errno.BADF)
    equal(`the lock after step ${steps}`, h.world.words[h.world.at.base + Head.LOCK], 0)
    equal(`the tables after step ${steps}`, broken(h.world).slice(0, 3).join("; "), "")
    // How much was ever taken back is counted, and stays.
    live.kernel[G.WordsUndone] = old.kernel[G.WordsUndone]!
    const [notOld, notDone] = [old, done].map((tables) =>
      differences(live, tables, true).filter((text) => !wakes || !isWake(text)),
    )
    if (several || notOld!.length === 0 || notDone!.length === 0) continue
    equal(`the change after step ${steps}`, notOld!.concat("or", notDone!).join("; "), "")
  }
}

/** The name of the error with which this ends, if it does. */
function thrownBy(call: () => unknown): string | undefined {
  try {
    call()
    return undefined
  } catch (error) {
    return (error as Error).constructor.name
  }
}
/** How many processes there are. */
const processesOf = ({ kernel, at }: World): number =>
  Array.from({ length: at.processes }, (_, slot) => kernel.proc(slot, P.State)).filter(
    (state) => state !== 0,
  ).length

const [NAME, OF_SYSTEM] = ["/open/a", "/etc/shadow"]
/** One of `USERS`, who may change what is in `/open`. */
const STRANGER = 3

/**
 * The page empties a file in one hold of the lock, as root. As soon as the lock is free after the page's look at the name, a program
 * puts a link to a file of the system there. Answers how many bytes that one has in the end, and how often this happened.
 */
async function emptyWhileSomebodySwaps(
  h: Hand,
  empty: (page: Page, files: PageFiles) => number,
): Promise<{ bytes: number; swaps: number }> {
  const { memory } = h.world.kernel
  const page = pageOf(h.world, PAGE_ITSELF)
  const { kernel } = page.world
  const files = new PageFiles(memory, h.world.at, new LastCalls(0), page.files)
  const steps = new Steps(files)
  let hasLooked = false
  let swaps = 0
  const swap = (): void => {
    if (!hasLooked) return
    hasLooked = false
    swaps++
    h.as(STRANGER)
    h.other.actFor(h.task.slot)
    h.other.unlink(h.task, AT_CWD, NAME)
    h.other.symlink(h.task, OF_SYSTEM, AT_CWD, NAME)
  }
  kernel.mutex.onDropped = files.lock.onDropped = swap
  const look = (): number => {
    const user = steps.rights.toChange(NAME)
    hasLooked = true
    return user
  }
  files.close(await steps.inOneHold(look, () => empty(page, files)))
  const stat = newStat()
  h.world.files.actFor(0, 0)
  h.world.files.stat(ROOT_INO, OF_SYSTEM, true, stat)
  return { bytes: stat.size, swaps }
}

const cases: Readonly<Record<string, Case>> = {
  "stat says the same as TypeScript"(f) {
    const { world } = new Hand(false)
    world.files.actFor(0, 0)
    world.files.node(ROOT_INO, NAMED_PIPE, FileType.FIFO, 0o644, () => 0)
    const pages = USERS.map((user) => ({ user, page: pageOf(world, pageProcess(world, user)) }))
    // Without a process of its own a call is root's.
    pages.push({ user: { uid: 0, gid: 0 }, page: pageOf(world, PAGE_ITSELF) })
    const asked = pages.flatMap((asks) =>
      PATHS.flatMap((path) => [true, false].map((follow) => ({ ...asks, path, follow }))),
    )
    const elsewhere = new Set<string>()
    for (const { user, page, path, follow } of asked) {
      const [mine, theirs] = [newStat(), newStat()]
      world.files.actFor(user.uid, user.gid)
      const want = world.files.stat(ROOT_INO, path, follow, theirs)
      const got = page.files.stat(path, follow, mine)
      if (got === undefined) {
        elsewhere.add(path)
        continue
      }
      const what = `${path.slice(0, 40)} for ${user.uid}${follow ? "" : ", without links"}`
      f.equal(what, got, want)
      if (want === 0) f.equal(what, factsOf(mine), factsOf(theirs))
    }
    f.equal("paths for TypeScript", Array.from(elsewhere).join(), FOR_TYPESCRIPT.join())
  },
  async "while the page has the lock, nobody comes between its look and its change"(f) {
    const inTypeScript = (_: Page, files: PageFiles): number =>
      files.open(ROOT_INO, NAME, OpenFlag.WRITE | OpenFlag.TRUNC, 0)
    // As every call of the page is written that is in both languages.
    const inBoth = (page: Page, files: PageFiles): number =>
      page.openIfItMay(NAME, Open.TRUNC, true) ?? inTypeScript(page, files)
    for (const empty of [inTypeScript, inBoth]) {
      const h = new Hand(false)
      const { bytes, swaps } = await emptyWhileSomebodySwaps(h, empty)
      f.equal(`bytes in ${OF_SYSTEM}`, bytes, 10)
      f.equal("links that were put there", swaps, 1)
      f.isWhole(h)
    }
  },
  "a core that can't start costs no process, and is tried again after a while"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const { modules } = kernel.core as RustCore
    const told: unknown[] = []
    let [tries, now, works] = [0, 0, false]
    const start = (): RustCore => {
      tries++
      if (!works) throw new Error("no memory")
      return kernel.core as RustCore
    }
    const core = new PageCore(
      kernel,
      modules,
      (e) => told.push(e),
      start,
      () => now,
    )
    const files = new FilesInRust(core)
    const look = (): number | undefined => files.stat("/etc/passwd", true, newStat())
    const before = processesOf(h.world)
    // How long nothing is tried after each start that fails, in seconds.
    const pauses: number[] = []
    for (let since = 0; pauses.length < 9; since = now) {
      f.equal("a look without the core", look(), undefined)
      const sofar = tries
      while (tries === sofar) {
        now += 500
        f.equal("a look in the pause", look(), undefined)
      }
      pauses.push((now - since) / 1000)
    }
    f.equal("pauses", pauses.join(), "1,2,4,8,16,32,60,60,60")
    f.equal("tries", tries, pauses.length + 1)
    f.equal("times it was told", told.length, tries)
    f.equal("what was told", String(told[0]), "Error: no memory")
    f.equal("processes", processesOf(h.world), before)
    works = true
    now += 60_000
    f.equal("a look with the core", look(), 0)
    f.equal("processes with the page's", processesOf(h.world), before + 1)
    f.isWhole(h)
  },
  "without room for the page's process it is TypeScript that answers"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    while (kernel.createHost(PAGE_OWNER) >= 0);
    const files = new FilesInRust(coreOf(h.world))
    f.equal("a look", files.stat("/etc/passwd", true, newStat()), undefined)
    f.isWhole(h)
  },
  "a look that has to wait says nothing about the file"(f) {
    class Waiting extends PageCore {
      override make(): number {
        return BLOCK
      }
    }
    const { kernel } = new Hand(false).world
    const { modules } = kernel.core as RustCore
    const files = new FilesInRust(new Waiting(kernel, modules, fail))
    const stat = newStat()
    f.equal("the look", files.stat("/etc/passwd", true, stat), BLOCK)
    f.equal("what it knows", factsOf(stat), factsOf(newStat()))
  },
  "a call with two paths has room for the longest ones"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const long = (name: string): string => `/open/${"./".repeat(2044)}${name}`
    const { ino } = h.look("/open/a")
    f.equal("the rename", page.rename(long("a"), long("c")), 0)
    f.equal("the old name", page.files.stat("/open/a", true, newStat()), -Errno.NOENT)
    f.equal("the file with the new name", h.look("/open/c").ino, ino)
    f.isWhole(h)
  },
  "a file of /proc says the same to the page as to a program"(f) {
    const h = new Hand(false)
    h.addProc()
    const page = pageOf(h.world, pageProcess(h.world))
    const own = ["stat", "status", "statm", "comm", "cmdline"].map(
      (name) => `${h.task.pid}/${name}`,
    )
    const ofMachine = ["cpuinfo", "loadavg", "meminfo", "stat", "uptime", "sys/kernel/pid_max"]
    // Both read at the same moment.
    const { now } = still
    const moment = now()
    still.now = () => moment
    for (const name of ofMachine.concat(own)) {
      const text = page.files.textOf(openIn(h, `/proc/${name}`))
      const fd = page.open(`/proc/${name}`)
      const bytes = page.read(fd)
      f.equal(name, text instanceof Uint8Array ? asText(text) : text, asText(page.got(bytes)))
      f.isTrue(`${name} is empty`, bytes > 0 || name.endsWith("cmdline"))
      f.equal("the end", page.close(fd), 0)
    }
    still.now = now
    f.isWhole(h)
  },
  "a file about a process that is gone says so to the page, and any other one is for TypeScript"(
    f,
  ) {
    const h = new Hand(false)
    h.addProc()
    const { files, kernel } = h.world
    const gone = pageProcess(h.world)
    const page = pageOf(h.world, pageProcess(h.world))
    const open = openIn(h, `/proc/${kernel.proc(gone, P.Pid)}/status`)
    kernel.end(gone, 0)
    f.equal("the file", page.files.textOf(open), -Errno.SRCH)
    f.equal(
      "the same in TypeScript",
      new Proc(kernel, files).readAt(open, new Uint8Array(100), 0),
      -Errno.SRCH,
    )
    f.equal("another file", page.files.textOf(openIn(h, "/etc/passwd")), undefined)
    f.equal("no file", page.files.textOf(0), undefined)
    f.isWhole(h)
  },
  "programs see what the page mounts, and no more when it takes that away"(f) {
    const h = new Hand(false)
    const volumes = new Volumes(h.world.files, pageOf(h.world, pageProcess(h.world)).files.volumes)
    const before = h.look(PLACE).ino
    f.isTrue("it is mounted", volumes.mount(PLACE, { pages: 10 }) > 0)
    f.isTrue("a program sees the old directory", h.look(PLACE).ino !== before)
    f.equal("the same again", volumes.mount(PLACE), -Errno.BUSY)
    f.equal("the end", volumes.unmount(PLACE), 0)
    f.equal("the directory afterwards", h.look(PLACE).ino, before)
    f.equal("another end", volumes.unmount(PLACE), -Errno.INVAL)
    f.isWhole(h)
  },
  "an answer wakes whoever has asked, and only once"(f) {
    const h = new Hand(false)
    const { kernel, files } = h.world
    const page = pageOf(h.world, pageProcess(h.world))
    const questions = new QuestionsInRust(page.core)
    const { slot: asker } = h.task
    const wakes = (): number => kernel.proc(asker, P.Wake)
    const asked = asks(h)
    const before = wakes()
    f.equal(
      "an answer to another question",
      questions.answer({ ...asked, number: asked.number + 1 }, 0),
      false,
    )
    f.equal("wakes", wakes(), before)
    f.equal("the answer", questions.answer(asked, -Errno.IO), true)
    f.isTrue("nobody was woken", wakes() !== before)
    const after = wakes()
    f.equal("the same again", questions.answer(asked, 0), false)
    f.equal("wakes afterwards", wakes(), after)
    f.equal("what the asker hears", files.questions.answerFor(asker, ROOT_INO, 77), -Errno.IO)
    f.isWhole(h)
  },
  "a question is open as long as its thread is there and waits"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const page = pageOf(h.world, pageProcess(h.world))
    const questions = new QuestionsInRust(page.core)
    const { slot: asker, pid } = h.task
    const asked = asks(h)
    const isOpen = (): boolean | undefined => questions.isOpen(asked, pid)
    f.equal("at first", isOpen(), true)
    f.equal("of another thread", questions.isOpen(asked, pid + 1), false)
    f.equal("another one", questions.isOpen({ ...asked, number: asked.number + 1 }, pid), false)
    const during = (field: P, value: number, want: boolean): void => {
      const old = kernel.proc(asker, field)
      kernel.setProc(asker, field, value)
      f.equal(`with ${value} as ${P[field]}`, isOpen(), want)
      kernel.setProc(asker, field, old)
    }
    during(P.Kill, 9, false)
    during(P.State, ProcState.Ready, true)
    during(P.State, ProcState.Zombie, false)
    during(P.State, ProcState.Free, false)
    questions.answer(asked, 0)
    f.equal("after the answer", isOpen(), false)
  },
  "while the page has the lock, all of that is for TypeScript, and while another has it, nothing happens"(
    f,
  ) {
    const h = new Hand(false)
    h.addProc()
    const page = pageOf(h.world, pageProcess(h.world))
    const { mutex } = page.world.kernel
    const open = openIn(h, "/proc/uptime")
    const before = h.look(PLACE).ino
    const calls = [
      () => page.files.volumes.mount(PLACE, 0o755, 10),
      () => page.files.volumes.unmount("/proc"),
      () => page.files.textOf(open),
    ]
    mutex.take()
    for (const call of calls) f.equal("with the page's lock", call(), undefined)
    mutex.drop()
    h.other.kernel.mutex.take()
    for (const call of calls) f.equal("with another one's", thrownBy(call), "LockTaken")
    h.other.kernel.mutex.drop()
    f.equal("the directory", h.look(PLACE).ino, before)
    f.isWhole(h)
  },
  "another one goes on where the page stopped"(f) {
    const all = Object.entries(stops).flatMap(([name, stop]) =>
      [false, true].map((durable) => ({ name, stop, durable })),
    )
    for (const { name, stop, durable } of all) {
      const { steps, bad } = tryAll(name, { ...stop, worker: PAGE_OWNER }, durable)
      f.wrong.push(...bad)
      f.isTrue(`${name}: nothing to stop at`, steps > 0)
      console.log(`   ${name}${durable ? " (on disk)" : ""}: ${steps} steps`)
    }
  },
  "the page goes on where its call was cut off"(f) {
    for (const [name, stop] of Object.entries(stops)) {
      const steps = goOnAfterEach((what, ...both) => f.equal(`${name}: ${what}`, ...both), stop)
      f.isTrue(`${name}: nothing to cut`, steps > 0)
    }
  },
  "a call that finds the lock taken has done nothing, and is made again"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const { mutex } = h.other.kernel
    mutex.take()
    const before = copyOf(tablesOf(h.world))
    const thrown = thrownBy(() => page.open("/open/fresh", Open.CREAT, true))
    f.equal("what it throws", thrown, "LockTaken")
    // It says that somebody wants the lock.
    const tables = copyOf(tablesOf(h.world))
    tables.store[Head.LOCK]! &= ~LOCK_WAITERS
    f.equal("changes", differences(tables, before).join("; "), "")
    mutex.drop()
    f.equal("the descriptor", page.open("/open/fresh", Open.CREAT, true), 0)
    f.isWhole(h)
  },
  "a read of an empty pipe is made again when there is something"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const page = pageOf(h.world, pageProcess(h.world))
    page.pipe()
    f.equal("the first read", page.read(0), BLOCK)
    const wakes = kernel.proc(page.slot, P.Wake)
    f.equal("the write", page.write(1, 100, 9), 100)
    f.isTrue("nobody woke the page", kernel.proc(page.slot, P.Wake) !== wakes)
    f.equal("the second read", page.read(0), 100)
    f.equal("its bytes", page.got(100).join(), new Uint8Array(100).fill(9).join())
    f.equal("the third read", page.read(0), BLOCK)
    f.equal("the write's end", page.close(1), 0)
    f.equal("the last read", page.read(0), 0)
    f.isWhole(h)
  },
  "a write that nobody can read says so, and no signal comes"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    page.pipe()
    page.close(0)
    f.equal("the write", page.write(1, 100), -Errno.PIPE)
    f.equal("signals", h.world.kernel.waitingSignals(page.slot), 0)
    f.isWhole(h)
  },
  "a write into a pipe that gets full says how much went in"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    page.pipe()
    const sent = [page.write(1, 100, 1)]
    for (let value = 2; sent.at(-1) !== BLOCK; value++)
      sent.push(page.write(1, BYTES_AT_ONCE, value))
    sent.pop()
    f.isTrue(`no write was cut: ${sent.join()}`, sent.at(-1)! < BYTES_AT_ONCE)
    const came: number[] = sent.map(() => 0)
    for (let count = page.read(0); count !== BLOCK; count = page.read(0))
      for (const value of page.got(count)) came[value - 1]!++
    f.equal("bytes of each write", came.join(), sent.join())
    f.isWhole(h)
  },
  "a write that finds the lock taken after a part says how much went in"(f) {
    const h = new Hand(false)
    const { words, at } = h.world
    const { mutex } = h.other.kernel
    // Between the two steps of the write below somebody else takes the lock.
    let before = -1
    const takeBetween = (): void => {
      if (before < 0 || words[PIPE_BASE + Pipe.Head] === before) return
      if (words[at.base + Head.LOCK] !== 0) return
      before = -1
      mutex.take()
    }
    const page = pageOf(h.world, pageProcess(h.world), takeBetween)
    page.pipe()
    let full = 0
    for (let count = 0; count !== BLOCK; count = page.write(1, PIPE_BUF)) full += count
    f.equal("a read", page.read(0, PIPE_BUF), PIPE_BUF)
    before = words[PIPE_BASE + Pipe.Head]!
    f.equal("the write", page.write(1, 2 * PIPE_BUF), PIPE_BUF)
    f.equal("who had the lock", mutex.holder, OTHER + 1)
    mutex.drop()
    let left = 0
    for (let count = 0; count !== BLOCK; count = page.read(0)) left += count
    f.equal("bytes in the pipe", left, full)
    f.isWhole(h)
  },
  "a write whose descriptor goes after a part says how much went in"(f) {
    const h = new Hand(false)
    const { words, at } = h.world
    // Between the two steps of the write below somebody closes the pipe. The rest is for TypeScript then.
    let before = -1
    const closeBetween = (): void => {
      if (before < 0 || words[PIPE_BASE + Pipe.Head] === before) return
      if (words[at.base + Head.LOCK] !== 0) return
      before = -1
      h.other.kernel.close(page.slot, 1)
    }
    const page = pageOf(h.world, pageProcess(h.world), closeBetween)
    page.pipe()
    while (page.write(1, PIPE_BUF) !== BLOCK);
    f.equal("a read", page.read(0, PIPE_BUF), PIPE_BUF)
    before = words[PIPE_BASE + Pipe.Head]!
    f.equal("the write", page.write(1, 2 * PIPE_BUF), PIPE_BUF)
    f.equal("the next one", page.close(1), -Errno.BADF)
    f.isWhole(h)
  },
  "a file that is on the disk is asked for once, and read when it is there"(f) {
    const h = new Hand(true)
    const page = pageOf(h.world, pageProcess(h.world))
    const { words, at } = h.world
    const w = words.subarray(at.base)
    const fd = page.open("/etc/passwd")
    const { ino } = h.look("/etc/passwd")
    const map = at.inode + ino * InodeField.WORDS + InodeField.DIRECT
    const question = Head.LOADS + (FIRST_PROCESS_LOAD + page.slot) * LoadField.WORDS
    const kept = w[map]!
    w[map] = COLD_MAP
    f.equal("the read", page.read(fd), BLOCK)
    f.equal("the question", w[question + LoadField.STATE], LoadState.ASKED)
    f.equal("the same read", page.read(fd), BLOCK)
    f.equal("the same question", w[question + LoadField.STATE], LoadState.ASKED)
    w[map] = kept
    w[question + LoadField.STATE] = LoadState.DONE
    f.equal("the read afterwards", page.read(fd), 100)
    f.equal("the question afterwards", w[question + LoadField.STATE], LoadState.NONE)
    f.isWhole(h)
  },
  "a lock that somebody has is there for the page when they give it back"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const page = pageOf(h.world, pageProcess(h.world))
    const rival = new Rival(h)
    const wakes = (): number => kernel.proc(page.slot, P.Wake)
    openLocked(page)
    const all = [
      { kind: LockKind.FLOCK, ask: (mayWait: boolean) => page.flock(LockMode.WRITE, mayWait) },
      {
        kind: LockKind.PROCESS,
        ask: (mayWait: boolean) => page.lock(LockMode.WRITE, [5, 9], mayWait),
      },
    ]
    for (const { kind, ask } of all) {
      f.equal(`${kind}: the other one's lock`, rival.lock(kind, LockMode.WRITE, [0, 5]), 0)
      f.equal(`${kind}: without waiting`, ask(false), -LockErrno.AGAIN)
      f.equal(`${kind}: the first try`, ask(true), BLOCK)
      const before = wakes()
      rival.lock(kind, LockMode.NONE, ALL_BYTES)
      f.isTrue(`${kind}: nobody woke the page`, wakes() !== before)
      f.equal(`${kind}: the second try`, ask(true), 0)
      f.equal(`${kind}: the other one`, rival.lock(kind, LockMode.READ, [9, 9]), -LockErrno.AGAIN)
    }
    f.isWhole(h)
  },
  "the page's locks wait until the tables are free, and are for TypeScript under its own lock"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const { ino } = h.look(LOCKED)
    openLocked(page)
    page.lock(LockMode.WRITE, [0, 9])
    new Rival(h).lock(LockKind.PROCESS, LockMode.WRITE, [50, 59])
    f.equal("the wait", page.lock(LockMode.WRITE, [40, 50], true), BLOCK)
    const calls: Readonly<Record<string, () => unknown>> = {
      "give up": () => page.locks.giveUp(page.slot),
      flock: () => page.flock(LockMode.READ, true),
      "lock bytes": () => page.lock(LockMode.WRITE, [20, 29]),
      "drop the ranges": () => page.locks.unlockRanges(page.slot, ino),
      close: () => page.locks.close(page.slot, 0),
    }
    const { mutex } = h.other.kernel
    const before = copyOf(tablesOf(h.world))
    const same = (what: string): void => {
      const tables = copyOf(tablesOf(h.world))
      // It says that somebody wants the lock.
      tables.store[Head.LOCK]! &= ~LOCK_WAITERS
      f.equal(what, differences(tables, before).join("; "), "")
    }
    for (const [name, call] of Object.entries(calls)) {
      mutex.take()
      let error: unknown
      try {
        call()
      } catch (thrown) {
        error = thrown
      }
      f.equal(
        `${name}: what it throws`,
        (error as Error | undefined)?.constructor.name,
        "LockTaken",
      )
      mutex.drop()
      same(`${name}: changes while the lock was taken`)
      const { kernel } = page.world
      f.equal(`${name}: under the page's lock`, kernel.update(call), undefined)
      same(`${name}: changes under the page's lock`)
    }
    f.isWhole(h)
  },
  "two processes of the page have files of their own"(f) {
    const h = new Hand(false)
    const slots = USERS.slice(0, 2).map((user) => pageProcess(h.world, user))
    const world = newWorker(h.world.kernel.memory, h.world.at, PAGE_OWNER, h.world.tasks)
    const [root, user] = slots.map((slot) => new Page(world, slot))
    f.equal("root opens", root!.open("/etc/shadow"), 0)
    f.equal("the user opens", user!.open("/etc/shadow"), -Errno.ACCES)
    f.equal("the user's descriptor", user!.open("/etc/passwd"), 0)
    f.equal("root reads", root!.read(0), 10)
    f.equal("the user reads", user!.read(0), 100)
    f.isWhole(h)
  },
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, (name) => NEEDS_STEPS.has(name) && !answering.isStepped)
