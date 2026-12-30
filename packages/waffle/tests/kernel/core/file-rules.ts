/**
 * What calls with files do in Rust as Linux does it, and not in TypeScript, so that the comparison of both leaves it out. In a
 * process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/file-rules.ts [CASE...]`.
 */
import { ENOTSUP, ModeBit, Open } from "../../../kernel/abi/wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { InodeField, Head } from "../../../kernel/tables/store.ts"
import { Flag } from "../../../kernel/tables/events.ts"
import { ALL_CHANGES, Bit, Change } from "../../../kernel/tables/watches.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Errno, F, FILE_BASE, P, PROC_BASE } from "../../../kernel/tables/layout.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { HandleField } from "../core.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { copyOf, differences, tablesOf } from "../compared-tables.ts"
import { clock, stopClock, WORKER } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { eventsOf } from "./eventful.ts"
import { coreFile } from "./files.ts"
import { ColdFile } from "./cold-file.ts"
import { type Cases, type Findings, hearOf, isInRust, runCases, setFileWord } from "./findings.ts"
import { Image, programOf } from "./image.ts"
import { BUFFER, Program } from "./program.ts"
import {
  access,
  atTheEnd,
  blocksOf,
  bytesOf,
  chdir,
  chmod,
  fchmod,
  fill,
  fillAt,
  fstat,
  identityOf,
  link,
  list,
  mkdir,
  mkfifo,
  modeOf,
  moved,
  open,
  openAs,
  pipe,
  placeless,
  read,
  readAt,
  readlink,
  rename,
  resize,
  Rights,
  rmdir,
  save,
  seek,
  setTimes,
  setTimesOpen,
  stat,
  symlink,
  truncate,
  umask,
  unlink,
  write,
  writeAt,
} from "./programs.ts"
import { childOf, secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"
import { WatchProgram } from "./watching-program.ts"

/** The third has the group of the second. */
const [ROOT, OWNER, MEMBER, STRANGER] = [0, 1, 2, 3] as const
const five = ({ world }: Hand): Hand["world"]["five"] => world.five
/** What `access` can ask for. */
const [READS, WRITES, RUNS] = [4, 2, 1] as const
const NOTHING_OPEN = 40

/** A program and its child have a file open whose words are 0, 1, 2 and so on, at its start. */
function longFile(): { h: Hand; reader: Program; child: Program; fd: number } {
  const BYTES = 40_000
  const h = new Hand(true)
  const [reader, child] = [new Program(h), new Program(h)]
  const fd = h.open("/open/long", { flags: Open.CREAT, write: true })
  new Uint32Array(reader.view.buffer, BUFFER, BYTES / 4).forEach((_, i, all) => void (all[i] = i))
  reader.list([BUFFER, BYTES])
  reader.write(fd)
  reader.seekTo(fd, 0)
  child.by = childOf(h, h.task, WORKER)
  return { h, reader, child, fd }
}
/** What `child` hears while the other program is in the middle of a call. */
function sizeOf({ world }: Hand, { by }: Program, fd: number): number {
  const seen = world.by.fstat(by!, fd)
  return typeof seen === "number" ? seen : seen.size
}
/** The three times of a file that a change of its bytes sets. */
function timesOf(h: Hand, path: string): { modified: bigint; changed: bigint; contents: bigint } {
  const { words, at } = h.world
  const row = at.base + at.inode + h.look(path).ino * InodeField.WORDS
  const long = new BigInt64Array(words.buffer)
  const time = (field: InodeField): bigint => long[(row + field) / 2]!
  return {
    modified: time(InodeField.MTIME),
    changed: time(InodeField.CTIME),
    contents: time(InodeField.CONTENTS),
  }
}
/** A program watches everything in this directory, as an editor does. */
function watchAll(h: Hand, path: string): void {
  eventsOf(h.world)
  const watcher = new WatchProgram(h)
  watcher.observe(watcher.inotify(Flag.NONBLOCK)!, path, ALL_CHANGES | Bit.RECURSIVE)
}
/** What the last read has brought. */
const numbersOf = ({ moved = 0, view }: Program): Uint32Array =>
  new Uint32Array(view.buffer, BUFFER, moved / Uint32Array.BYTES_PER_ELEMENT)
/** The build for tests counts the calls that Rust hands on. */
function staysInRust(f: Findings, { world }: Hand): void {
  const { core } = world.kernel
  if (!(core instanceof CheckedCore)) return
  for (const [name, { missed }] of Object.entries(core.tally.calls))
    f.equal(`${name}: goes on to TypeScript`, missed, 0)
}

/** What an open file needs and lacks. */
const Lost = { HANDLE: "a handle", NODE: "a node", KIND: "a kind" } as const
type Lost = (typeof Lost)[keyof typeof Lost]
/** Takes it from the open file. Answers what gives it back. */
function lose({ task, world: { files, kernel } }: Hand, fd: number, what: Lost): () => void {
  const { w, at } = files
  const file = kernel.file(task.slot, fd)
  const node = at.handle + kernel.fileWord(file, F.Target) * HandleField.WORDS + HandleField.INODE
  const places = {
    [Lost.HANDLE]: [kernel.words, FILE_BASE + file * F.WORDS + F.Target],
    [Lost.NODE]: [w, node],
    [Lost.KIND]: [w, at.inode + w[node]! * InodeField.WORDS + InodeField.MODE],
  } satisfies Record<Lost, readonly [Int32Array, number]>
  const [words, place] = places[what]
  const before = words[place]!
  words[place] = 0
  return () => void (words[place] = before)
}

function showsNamesToReaders(f: Findings, h: Hand): void {
  const PATH = "/open/closed"
  const { ACCES, BADF, NOTDIR } = Errno
  f.equal("mkdir", mkdir(h, PATH), 0)
  f.equal("mkdir in it", mkdir(h, `${PATH}/secret`), 0)
  const names = (fd: number): string => {
    const errno = list(h, fd)
    if (errno !== 0) return `errno ${errno}`
    return new TextDecoder().decode(bytesOf(h)).includes("secret") ? "all names" : "some names"
  }
  // Who may search it can use it as a place, but is not told what is in it.
  h.chmod(PATH, 0o711)
  h.as(STRANGER)
  const place = openAs(h, PATH, Rights.NONE)
  f.isTrue(`without a right it opens: ${place}`, place >= 0)
  f.equal("the names", names(place), `errno ${BADF}`)
  f.equal("fstat", fstat(h, place), 0)
  f.equal("to list it", openAs(h, PATH, Rights.LIST), -ACCES)
  f.equal("to read it", openAs(h, PATH, Rights.READ), -ACCES)
  h.as(ROOT).chmod(PATH, 0o755)
  h.as(STRANGER)
  f.equal("the names, when they may read it since", names(place), `errno ${BADF}`)
  f.equal("the names, opened to list it", names(openAs(h, PATH, Rights.LIST)), "all names")
  f.equal("the names, opened to read it", names(openAs(h, PATH, Rights.READ)), "all names")
  f.equal("those of a file", names(openAs(h, "/open/a", Rights.NONE)), `errno ${NOTDIR}`)
  f.isWhole(h)
}

const cases: Cases = {
  "an open that empties a file tells the time, also of one that was empty"(f) {
    const h = new Hand(true)
    for (const [path, size] of [
      ["/open/empty", 0],
      ["/open/a", 4096],
    ] as const) {
      h.world.five.close(h.open(path, { flags: Open.CREAT, write: true }))
      f.equal(`${path}: its size`, h.look(path).size, size)
      const before = timesOf(h, path)
      const changes = h.head(Head.CHANGES)
      clock.now += 60_000
      h.world.five.close(h.open(path, { flags: Open.TRUNC, write: true }))
      const after = timesOf(h, path)
      f.isTrue(`${path}: when it was changed`, after.modified > before.modified)
      f.isTrue(`${path}: when its inode was changed`, after.changed > before.changed)
      f.isTrue(`${path}: the disk hears of it`, h.head(Head.CHANGES) > changes)
      f.equal(`${path}: its size afterwards`, h.look(path).size, 0)
    }
    const before = timesOf(h, "/dev/null")
    clock.now += 60_000
    h.open("/dev/null", { flags: Open.TRUNC, write: true })
    const after = timesOf(h, "/dev/null")
    f.equal("a device keeps its time", after.modified, before.modified)
    f.equal("and the one of its inode", after.changed, before.changed)
    f.isWhole(h)
  },
  // A prepared program is remembered by the time of its bytes, so new bytes may not get an old one.
  "the time of a file's bytes goes on when somebody puts the clock back"(f) {
    const h = new Hand(false)
    const [HOUR, NS_PER_MS] = [3_600_000, 1_000_000n]
    const fd = h.open("/open/a", { write: true })
    f.equal("a write", fill(h, fd, 100), 0)
    let last = timesOf(h, "/open/a")
    clock.now -= HOUR
    for (const [what, change] of [
      ["a write", () => fill(h, fd, 100)],
      ["a cut", () => resize(h, fd, 10)],
      [
        "an open that empties it",
        () => h.world.five.close(h.open("/open/a", { flags: Open.TRUNC, write: true })),
      ],
    ] as const) {
      f.equal(what, change(), 0)
      const now = timesOf(h, "/open/a")
      f.isTrue(`${what}: its bytes`, now.contents > last.contents)
      f.isTrue(`${what}: its inode`, now.changed > last.changed)
      f.equal(`${what}: what programs see`, now.modified, BigInt(clock.now) * NS_PER_MS)
      last = now
    }
    h.open("/open/new", { flags: Open.CREAT, write: true })
    f.isTrue("a new file", timesOf(h, "/open/new").contents > last.contents)
    clock.now += HOUR
    f.isWhole(h)
  },
  "a new file has all bits of its mode that the mask leaves"(f) {
    const h = new Hand(false)
    const ALL = 0o7777
    for (const [mask, mode, want] of [
      [0o022, 0o1777, 0o1755],
      [0o022, 0o4755, 0o4755],
      [0o022, 0o2755, 0o2755],
      [0o077, 0o7777, 0o7700],
      [0o022, 0o170644, 0o644],
    ] as const) {
      h.world.by.umask(h.task, mask)
      const path = `/open/mode-${mode}-${mask}`
      h.open(path, { flags: Open.CREAT, write: true, mode })
      f.equal(path, h.look(path).mode & ALL, want)
    }
    f.isWhole(h)
  },
  // `unlink("file/")` removed the file, and `rename("link/", …)` moved the link.
  "only a directory has a name with a slash at its end"(f) {
    const h = new Hand(false)
    const { NOENT, NOTDIR, ISDIR, EXIST, PERM } = Errno
    symlink(h, "/open/d", "/open/way")
    const tables = copyOf(tablesOf(h.world))
    for (const [what, got, want] of [
      ["unlink of a file", unlink(h, "/open/a/"), NOTDIR],
      ["unlink of a link", unlink(h, "/open/way/"), NOTDIR],
      ["unlink of a directory", unlink(h, "/open/d//"), ISDIR],
      ["unlink of nothing", unlink(h, "/open/none/"), NOENT],
      ["rmdir of a file", rmdir(h, "/open/a/"), NOTDIR],
      ["rmdir of a link", rmdir(h, "/open/way/"), NOTDIR],
      ["rename of a file", rename(h, "/open/a/", "/open/c"), NOTDIR],
      ["rename of a file to such a name", rename(h, "/open/a", "/open/c/"), NOTDIR],
      ["rename of a file onto such a name", rename(h, "/open/a", "/open/b/"), NOTDIR],
      ["rename of a link", rename(h, "/open/way/", "/open/c"), NOTDIR],
      ["rename of nothing", rename(h, "/open/none/", "/open/c"), NOENT],
      ["symlink", symlink(h, "a", "/open/c/"), NOENT],
      ["symlink where a file is", symlink(h, "a", "/open/a/"), EXIST],
      ["link of a file", link(h, "/open/a/", "/open/c"), NOTDIR],
      ["link of a file to such a name", link(h, "/open/a", "/open/c/"), NOENT],
      ["link of what a link leads to", link(h, "/open/way/", "/open/c"), PERM],
      ["mkdir where a file is", mkdir(h, "/open/a/"), EXIST],
      ["mkfifo", mkfifo(h, "/open/c/"), NOENT],
      ["mkfifo where a file is", mkfifo(h, "/open/a/"), EXIST],
    ] as const)
      f.equal(what, got, want)
    const changes = differences(tables, tablesOf(h.world), true)
    f.equal("what is different afterwards", changes.join(), "")
    for (const [what, got] of [
      ["mkdir", mkdir(h, "/open/more/")],
      ["rename", rename(h, "/open/more/", "/open/less//")],
      ["rmdir", rmdir(h, "/open/less/")],
    ] as const)
      f.equal(what, got, 0)
    f.isWhole(h)
  },
  "what is wrong with the first of two paths is told before the second"(f) {
    const h = new Hand(false)
    const { LOOP, NOENT, NOTDIR } = Errno
    symlink(h, "/open/loop", "/open/loop")
    for (const [from, to, want] of [
      ["/open/loop/x", "", LOOP],
      ["/open/a/x", "", NOTDIR],
      ["", "/open/loop/x", NOENT],
      ["/open/a", "", NOENT],
      ["/open/a", "/open/loop/x", LOOP],
      ["/open/none", "/open/a/x", NOTDIR],
    ] as const)
      f.equal(`rename ${from} to ${to}`, rename(h, from, to), want)
    f.equal("link", link(h, "/open/loop/x", ""), LOOP)
    f.equal("link of nothing", link(h, "/open/none", "/open/a/x"), NOENT)
    f.isWhole(h)
  },
  // 64 bytes of a path go to Rust at once, and here so many don't follow. The names are shorter and longer than that.
  "a path may end where the memory of the program ends"(f) {
    const NAMES = ["a-name", "n".repeat(64 - "/open/".length), "a-long-name-".repeat(9)]
    const { EXIST, INVAL, NOENT } = Errno
    for (const ends of [0, 1] as const)
      for (const name of NAMES) {
        const h = new Hand(false)
        const [one, other] = [`/open/${name}`, `/open/${name.replace("name", "NAME")}`]
        const call = (what: string, answer: number, want = 0): void =>
          f.equal(`text ${ends} with ${name.length} bytes, ${what}`, answer, want)
        atTheEnd.text = ends
        call("mkdir", mkdir(h, one))
        call("mkdir again", mkdir(h, one), EXIST)
        call("stat", stat(h, one))
        call("access", access(h, one, READS))
        call("chmod", chmod(h, one, 0o500))
        call("its mode", modeOf(h) & 0o777, 0o700)
        call("stat again", stat(h, one))
        call("its new mode", modeOf(h) & 0o777, 0o500)
        call("utimensat", setTimes(h, one))
        call("chdir", chdir(h, one))
        call("chdir away", chdir(h, "/"))
        call("rmdir", rmdir(h, one))
        call("symlink", symlink(h, one, one))
        call("readlink", readlink(h, one))
        f.equal("what it says", new TextDecoder().decode(bytesOf(h)), one)
        call("unlink", unlink(h, one))
        h.world.five.close(h.open(one, { flags: Open.CREAT, write: true }))
        call("truncate", truncate(h, one, 5))
        call("readlink of a file", readlink(h, one), INVAL)
        call("link", link(h, one, "/open/second"))
        call("rename", rename(h, "/open/second", "/open/third"))
        call("rename back", rename(h, "/open/third", "/open/second"))
        call("unlink of the first", unlink(h, one))
        call("stat of what is gone", stat(h, one), NOENT)
        call("rename to a new name", rename(h, "/open/second", other))
        call("stat of the new name", stat(h, other))
        // One of the two begins at the root, and the other one where the program works.
        call("chdir below", chdir(h, "/open/d"))
        call("link to a name there", link(h, other, name))
        call("stat of that", stat(h, `/open/d/${name}`))
        call("link from there", link(h, name, "/open/fourth"))
        call("stat of the fourth", stat(h, "/open/fourth"))
        call("chdir back", chdir(h, "/"))
        atTheEnd.text = undefined
        staysInRust(f, h)
        f.isWhole(h)
      }
  },
  "in a directory with the sticky bit, only who owns a file or the directory takes its name away"(
    f,
  ) {
    const { PERM } = Errno
    const calls = {
      unlink: (h: Hand, name: string) => unlink(h, `/open/tmp/${name}`),
      "rename away": (h: Hand, name: string) => rename(h, `/open/tmp/${name}`, "/open/away"),
      "rename within": (h: Hand, name: string) => rename(h, `/open/tmp/${name}`, "/open/tmp/else"),
      "rename onto it": (h: Hand, name: string) => {
        symlink(h, "text", "/open/own")
        return rename(h, "/open/own", `/open/tmp/${name}`)
      },
    } as const
    for (const [what, call] of Object.entries(calls))
      for (const [user, directoryOf, want] of [
        [MEMBER, ROOT, PERM],
        [STRANGER, ROOT, PERM],
        [OWNER, ROOT, 0],
        [ROOT, STRANGER, 0],
        [STRANGER, STRANGER, 0],
      ] as const) {
        const h = new Hand(false)
        h.as(directoryOf)
        f.equal("mkdir", mkdir(h, "/open/tmp"), 0)
        h.chmod("/open/tmp", 0o1777)
        h.as(OWNER)
        f.equal("symlink", symlink(h, "text", "/open/tmp/theirs"), 0)
        f.equal("mkdir", mkdir(h, "/open/tmp/folder"), 0)
        const said = `${what} by ${user} in the directory of ${directoryOf}`
        f.equal(said, call(h.as(user), "theirs"), want)
        if (what === "unlink")
          f.equal(`rmdir by ${user}`, rmdir(h.as(user), "/open/tmp/folder"), want)
        f.isWhole(h)
      }
    const h = new Hand(false)
    h.chmod("/open/d", 0o1755)
    h.as(STRANGER)
    f.equal("no right to the directory", unlink(h, "/open/d/none"), Errno.NOENT)
    symlink(h.as(ROOT), "text", "/open/d/there")
    f.equal("that is told first", unlink(h.as(STRANGER), "/open/d/there"), Errno.ACCES)
  },
  "a directory with the set-group bit gives its group to what is made in it"(f) {
    const h = new Hand(false)
    const TEAM = 100
    const [ALL, SET_GROUP] = [0o777, 0o2000]
    f.equal("mkdir", mkdir(h.as(OWNER), "/open/team"), 0)
    h.chmod("/open/team", SET_GROUP | ALL)
    h.as(STRANGER)
    f.equal("mask", umask(h, 0), 0)
    f.equal("mkdir", mkdir(h, "/open/team/folder"), 0)
    f.equal("symlink", symlink(h, "text", "/open/team/link"), 0)
    five(h).close(h.open("/open/team/folder/file", { flags: Open.CREAT, write: true }))
    const runs = { flags: Open.CREAT, write: true, mode: SET_GROUP | ALL }
    five(h).close(h.open("/open/team/tool", runs))
    five(h).close(h.open("/open/team/lock", { ...runs, mode: SET_GROUP | 0o666 }))
    five(h).close(h.open("/open/tool", runs))
    const theirs = { gid: 200, uid: 1002 }
    for (const [path, gid, mode] of [
      // This call makes a directory for its owner alone.
      ["/open/team/folder", TEAM, SET_GROUP | 0o700],
      ["/open/team/link", TEAM, ALL],
      ["/open/team/folder/file", TEAM, 0o666],
      // Who isn't in the group makes no program that runs as it.
      ["/open/team/tool", TEAM, ALL],
      ["/open/team/lock", TEAM, SET_GROUP | 0o666],
      ["/open/tool", theirs.gid, SET_GROUP | ALL],
    ] as const) {
      const seen = h.look(path, { nofollow: true })
      f.equal(`the group of ${path}`, seen.gid, gid)
      f.equal(`the owner of ${path}`, seen.uid, theirs.uid)
      f.equal(`the mode of ${path}`, seen.mode & 0o7777, mode)
    }
    f.equal("chmod by who isn't in it", chmod(h, "/open/team/folder", SET_GROUP | ALL), 0)
    f.equal("takes the bit away", h.look("/open/team/folder").mode & 0o7777, ALL)
    f.equal("chmod by who is", chmod(h, "/open/tool", SET_GROUP | 0o755), 0)
    f.equal("keeps it", h.look("/open/tool").mode & 0o7777, SET_GROUP | 0o755)
    h.as(MEMBER)
    five(h).close(h.open("/open/team/ours", runs))
    f.equal("who is in it makes one", h.look("/open/team/ours").mode & 0o7777, SET_GROUP | 0o755)
    f.isWhole(h)
  },
  "whoever changes a file and isn't root takes the bits away that make it run as somebody else"(f) {
    const [PATH, SIZE] = ["/open/tool", 100]
    const { SET_USER, SET_GROUP, STICKY } = ModeBit
    const calls = {
      write: (h: Hand, fd: number) => fill(h, fd, 10),
      "a long write": (h: Hand, fd: number) => fill(h, fd, 2 * AREA.STAGE_BYTES),
      pwrite: (h: Hand, fd: number) => writeAt(h, fd, 50, 10),
      "ftruncate to the same size": (h: Hand, fd: number) => resize(h, fd, SIZE),
      truncate: (h: Hand) => truncate(h, PATH, 5),
      O_TRUNC: (h: Hand) => five(h).close(h.open(PATH, { flags: Open.TRUNC, write: true })),
    } as const
    const tries = [
      [OWNER, SET_USER | 0o666, 0o666],
      [OWNER, SET_USER | SET_GROUP | 0o777, 0o777],
      [OWNER, SET_GROUP | 0o777, 0o777],
      // Nobody can run it as the group, so for who is in that this bit means something else.
      [OWNER, SET_GROUP | 0o666, SET_GROUP | 0o666],
      [STRANGER, SET_USER | SET_GROUP | 0o666, 0o666],
      [OWNER, STICKY | 0o666, STICKY | 0o666],
      [ROOT, SET_USER | SET_GROUP | 0o777, SET_USER | SET_GROUP | 0o777],
    ] as const
    const watched = {
      "": () => {},
      ", while a program watches": (h: Hand) => watchAll(h, "/open"),
      ", while the page watches": (h: Hand) => hearOf(h, Change.WRITTEN | Change.ATTRIBUTES),
    } as const
    const runs = Object.entries(calls).flatMap(([what, call]) =>
      Object.entries(watched).flatMap(([how, watch]) =>
        tries.map((one) => [`${what}${how}`, call, watch, ...one] as const),
      ),
    )
    for (const [what, call, watch, user, mode, left] of runs) {
      const h = new Hand(false)
      const made = h.as(OWNER).open(PATH, { flags: Open.CREAT, write: true })
      f.equal("a file", fill(h, made, SIZE), 0)
      h.as(ROOT).chmod(PATH, mode)
      watch(h)
      const fd = h.as(user).open(PATH, { write: true })
      const said = `${what} by ${user}, ${mode.toString(8)}`
      const seen = (): string => (h.look(PATH).mode & 0o7777).toString(8)
      f.equal(`${said}: a write of nothing`, write(h, fd, 0), 0)
      f.equal(`${said}: leaves all`, seen(), mode.toString(8))
      f.equal(said, call(h, fd), 0)
      f.equal(`${said}: the mode`, seen(), left.toString(8))
      f.isWhole(h)
    }
  },
  "a call that sets no time doesn't ask for the file"(f) {
    const h = new Hand(false)
    h.as(STRANGER)
    for (const path of ["/open/none", "/etc/passwd", "/etc/passwd/none", "/home/u/ro"])
      f.equal(path, setTimes(h, path, 0), 0)
    f.equal("what isn't open", setTimesOpen(h, NOTHING_OPEN, 0), 0)
    f.isWhole(h)
  },
  "a directory cannot be renamed within a parent the caller can search but cannot write"(f) {
    const h = new Hand(false)
    f.equal("mkdir", mkdir(h.as(ROOT), "/search/self"), 0)
    f.equal("rename", rename(h.as(OWNER), "/search/self", "/search/l2"), Errno.ACCES)
    f.isWhole(h)
  },
  "a directory gets another one above it only from who may write to it"(f) {
    const h = new Hand(false)
    h.as(OWNER)
    f.equal("mkdir", mkdir(h, "/open/theirs"), 0)
    h.as(STRANGER)
    f.equal("another name", rename(h, "/open/theirs", "/open/still"), 0)
    f.equal("another directory", rename(h, "/open/still", "/open/d/still"), Errno.ACCES)
    h.chmod("/open/still", 0o777)
    f.equal("one that all can write to", rename(h, "/open/still", "/open/d/still"), 0)
    h.chmod("/open/d/still", 0o500)
    f.equal("root", rename(h.as(ROOT), "/open/d/still", "/open/still"), 0)
    f.equal(
      "its own, without the right",
      rename(h.as(OWNER), "/open/still", "/open/d/s"),
      Errno.ACCES,
    )
    f.isWhole(h)
  },
  "of several things that are wrong, rename tells what Linux tells"(f) {
    const h = new Hand(false)
    const { ACCES, INVAL, ISDIR, NAMETOOLONG, NOENT, NOTDIR, NOTEMPTY, BUSY } = StoreErrno
    const LONG = "n".repeat(256)
    h.chmod("/open/d", 0o755)
    for (const path of [
      "/open/d/in",
      "/open/d/in/deep",
      "/open/full",
      "/open/full/in",
      "/open/none",
    ])
      f.equal(`mkdir ${path}`, mkdir(h, path), 0)
    h.chmod("/open/d/in", 0o755)
    symlink(h, "text", "/open/d/link")
    h.as(STRANGER)
    for (const [from, to, want] of [
      // The directory says no before anybody asks what the files are.
      ["/open/a", "/open/d/in", ACCES],
      ["/open/full", "/open/d/link", ACCES],
      ["/open/full", "/open/d/in", ACCES],
      ["/open/d/in", "/open/a", ACCES],
      ["/open/a", "/open/full", ISDIR],
      ["/open/full", "/open/a", NOTDIR],
      ["/open/a", "/open/a/", NOTDIR],
      // Each is somewhere in the other one.
      ["/open/d", "/open/d/in/new", INVAL],
      ["/open/d/in", "/open/d", NOTEMPTY],
      ["/open/d/link", "/open/d", NOTEMPTY],
      ["/open/d/link/", "/open/d", NOTEMPTY],
      ["/open/nothing", `/open/${LONG}`, NOENT],
      ["/open/a", `/open/${LONG}`, NAMETOOLONG],
      [`/open/${LONG}`, "/open/a/x", NOTDIR],
      ["/open/.", `/open/${LONG}`, BUSY],
    ] as const)
      f.equal(`rename ${from.slice(0, 20)} to ${to.slice(0, 20)}`, rename(h, from, to), want)
    h.as(ROOT)
    f.equal("a full one", rename(h, "/open/none", "/open/full"), NOTEMPTY)
    f.equal("an empty one", rename(h, "/open/full", "/open/none"), 0)
    f.equal("mkdir", mkdir(h, `/open/${LONG}`), NAMETOOLONG)
    f.equal("a size below 0", truncate(h, "/open/nothing", -1), INVAL)
    f.equal("of nothing that is open", resize(h, NOTHING_OPEN, -1), INVAL)
    f.isWhole(h)
  },
  "a second name is one of the link, or with a flag one of the file"(f) {
    const h = new Hand(false)
    symlink(h, "/open/a", "/open/way")
    symlink(h, "/open/none", "/open/nowhere")
    symlink(h, "/open/d", "/open/folder")
    const { NOENT, PERM } = Errno
    f.equal("of the link", link(h, "/open/way", "/open/link"), 0)
    f.equal("of the file", link(h, "/open/way", "/open/file", FOLLOW), 0)
    const number = (path: string): number => h.look(path, { nofollow: true }).ino
    f.equal("the link", number("/open/link"), number("/open/way"))
    f.equal("the file", number("/open/file"), number("/open/a"))
    f.equal("the names of the file", h.look("/open/a").nlink, 2)
    f.equal("of nothing", link(h, "/open/nowhere", "/open/c", FOLLOW), NOENT)
    f.equal("of a directory", link(h, "/open/folder", "/open/c", FOLLOW), PERM)
    f.isWhole(h)
  },
  // All texts together could have 16 KiB, and an open with `O_CREAT` counted anew behind each link at the end of its path.
  "a path goes through 40 links and no more, however long their texts are"(f) {
    const h = new Hand(false)
    const { LOOP } = Errno
    const [MOST, DETOUR] = [40, "./".repeat(1990)]
    for (let i = 1; i <= MOST + 1; i++) symlink(h, `${DETOUR}hop${i - 1}`, `/open/hop${i}`)
    link(h, "/open/a", "/open/hop0")
    const [last, beyond] = [`/open/hop${MOST}`, `/open/hop${MOST + 1}`]
    f.equal("a file behind 40", h.look(last).ino, h.look("/open/a").ino)
    f.equal("behind 41", h.stat(beyond), -LOOP)
    const flags = Open.CREAT
    f.isTrue("an open that could make it", h.open(last, { flags }) >= 0)
    f.equal("behind 41", h.open(beyond, { flags }), -LOOP)
    for (let i = 1; i <= 10; i++) symlink(h, i === 1 ? "/open" : `up${i - 1}`, `/open/up${i}`)
    for (let i = 1; i <= 4; i++) symlink(h, `/open/up10/end${i - 1}`, `/open/end${i}`)
    f.equal("four times eleven links", h.open("/open/end4", { flags, write: true }), -LOOP)
    f.equal("nothing is made", h.stat("/open/end0"), -Errno.NOENT)
    f.isTrue("three times eleven", h.open("/open/end3", { flags, write: true }) >= 0)
    f.equal("the new file", h.look("/open/end0").size, 0)
    const [thirty, tooMany] = ["/open/up10/up10/up10", "/open/up10/up10/up10/up10/up1"]
    f.equal("30 links to each of two names", rename(h, `${thirty}/end0`, `${thirty}/new`), 0)
    f.equal("the same for a second name", link(h, `${thirty}/new`, `${thirty}/end0`), 0)
    f.equal("41 to the second", rename(h, "/open/new", `${tooMany}/other`), LOOP)
    f.equal("41 to the first", rename(h, `${tooMany}/new`, "/open/other"), LOOP)
    f.isWhole(h)
  },
  // Tools add up what files take. It was counted in pieces of 512 bytes.
  "a file takes whole pages, whether its path or its descriptor is asked"(f) {
    const h = new Hand(false)
    const PATH = "/open/measured"
    const fd = open(h, PATH, Open.CREAT)
    const sizes = [
      [0, 0],
      [1, 8],
      [4096, 8],
      [4097, 16],
      [5000, 16],
      [60_000, 120],
    ] as const
    for (const [size, want] of sizes) {
      f.equal(`write ${size}`, fillAt(h, fd, 0, size), 0)
      f.equal(`fstat of ${size}`, fstat(h, fd), 0)
      f.equal(`its descriptor, ${size} bytes`, blocksOf(h), want)
      f.equal(`stat of ${size}`, stat(h, PATH), 0)
      f.equal(`its path, ${size} bytes`, blocksOf(h), want)
    }
    for (const path of ["/open", "/dev/null"]) {
      f.equal(`stat of ${path}`, stat(h, path), 0)
      f.equal(path, blocksOf(h), 0)
    }
    f.isWhole(h)
  },
  // It changed the file that the link leads to.
  "nobody changes the mode of a link itself"(f) {
    const h = new Hand(false)
    symlink(h, "/open/a", "/open/way")
    f.equal("of the link", chmod(h, "/open/way", 0o600, 0), ENOTSUP)
    f.equal("for somebody else", chmod(h.as(STRANGER), "/open/way", 0o600, 0), ENOTSUP)
    f.equal("the mode of the file", h.look("/open/a").mode, 0o666)
    f.equal("the mode of the link", h.look("/open/way", { nofollow: true }).mode, 0o777)
    f.equal("of a file", chmod(h.as(ROOT), "/open/a", 0o640, 0), 0)
    f.equal("its mode", h.look("/open/a").mode, 0o640)
    f.equal("of the file behind the link", chmod(h, "/open/way", 0o600), 0)
    f.equal("its mode then", h.look("/open/a").mode, 0o600)
    f.isWhole(h)
  },
  "an open says that a directory is there, and that a link is none"(f) {
    const h = new Hand(false)
    symlink(h, "/open/d", "/open/way")
    const [NEW, FOLDER] = [Open.CREAT | Open.EXCL, Open.DIRECTORY]
    const { EXIST, ISDIR, LOOP, NOTDIR } = Errno
    for (const [path, flags, want] of [
      ["/", NEW, EXIST],
      ["/open/.", NEW, EXIST],
      ["/open/d/..", NEW, EXIST],
      ["/open/d/./", NEW, EXIST],
      ["/open/d", NEW, EXIST],
      ["/open/new/", NEW, ISDIR],
      ["/open/new/", Open.CREAT | Open.TRUNC, ISDIR],
      ["/open/d/", Open.CREAT | Open.TRUNC, ISDIR],
      ["/open/.", Open.CREAT, ISDIR],
      ["/open/way", 0, LOOP],
      ["/open/way", FOLDER, NOTDIR],
      ["/open/way", FOLDER | Open.PATH, NOTDIR],
      ["/open/a", FOLDER, NOTDIR],
    ] as const)
      f.equal(`${path}, ${flags}`, h.open(path, { flags, nofollow: true }), -want)
    f.isWhole(h)
  },
  // It said what it thought of the path.
  "no open makes a directory, and it says so before it looks for the path"(f) {
    const h = new Hand(false)
    const flags = Open.CREAT | Open.DIRECTORY
    const TOO_LONG = "x".repeat(AREA.LONGEST_PATH + 1)
    for (const path of ["", "/none/new", TOO_LONG, "/open/d", "/open/a", "/open/new", "new"])
      f.equal(
        `"${path.slice(0, 10)}"`,
        h.open(path, { flags, dir: path === "new" ? NOTHING_OPEN : undefined }),
        -Errno.INVAL,
      )
    f.isTrue("a name is only opened", h.open("/open/d", { flags: flags | Open.PATH }) >= 0)
    f.isWhole(h)
  },
  // It said 0 for any number. As on Linux, only `read` asks what the file is, and `readv` of nothing doesn't.
  "a read or a write of nothing asks what the descriptor is"(f) {
    const h = new Hand(false)
    const { BADF, ISDIR } = Errno
    const [reads, folder, name] = [
      h.open("/open/a"),
      h.open("/open/d", { flags: Open.DIRECTORY }),
      h.open("/open/a", { flags: Open.PATH }),
    ]
    pipe(h)
    const [end, start] = [name + 1, name + 2]
    for (const [what, fd, ofRead, ofWrite] of [
      ["nothing open", NOTHING_OPEN, BADF, BADF],
      ["a file to read", reads, 0, BADF],
      ["a directory", folder, ISDIR, BADF],
      ["a name", name, BADF, BADF],
      ["the end of a pipe", end, 0, BADF],
      ["its start", start, BADF, 0],
    ] as const)
      for (const pieces of [[], [0], [0, 0]]) {
        const errno = ofRead === ISDIR && pieces.length !== 1 ? 0 : ofRead
        f.equal(`read of ${what}, ${pieces.length} pieces`, read(h, fd, ...pieces), errno)
        f.equal(`write to ${what}, ${pieces.length} pieces`, write(h, fd, ...pieces), ofWrite)
      }
    f.isWhole(h)
  },
  // `preadv` and `pwritev` were over at the first empty piece, and for `preadv` that is the end of the file.
  "a list goes on after an empty piece"(f) {
    const h = new Hand(false)
    const fd = h.open("/open/pieces", { flags: Open.CREAT, write: true })
    f.equal("the file", fill(h, fd, 100), 0)
    for (const pieces of [
      [0, 3],
      [5, 0],
      [3, 0, 5],
      [0, 0, 7, 0, 0, 2],
    ]) {
      const want = pieces.reduce((sum, bytes) => sum + bytes)
      for (const [what, call] of [
        ["pwritev", () => writeAt(h, fd, 10, ...pieces)],
        ["preadv", () => readAt(h, fd, 10, ...pieces)],
        ["writev", () => write(h, fd, ...pieces)],
        ["readv", () => (seek(h, fd, 0), read(h, fd, ...pieces))],
      ] as const) {
        f.equal(`${what} of ${pieces}`, call(), 0)
        f.equal(`${what} of ${pieces}, its count`, moved(h), want)
      }
    }
    f.isWhole(h)
  },
  // It waited for the disk, and failed when that had no room.
  "a file that is only in memory is saved at once, whatever the disk says"(f) {
    const h = new Hand(true)
    const program = new Program(h)
    const { root, store } = h.world
    root.mount("/open/d")
    const [flags, write] = [Open.CREAT, true]
    const inMemory = h.open("/open/d/file", { flags, write })
    const folder = h.open("/open/d", { flags: Open.DIRECTORY })
    const onDisk = h.open("/open/kept", { flags, write })
    for (const fd of [inMemory, onDisk]) f.equal("write", fill(h, fd, 100), 0)
    let waits = 0
    program.onPark = () => {
      waits++
      store[Head.SYNC_DONE] = store[Head.SYNC_WANT]!
      store[Head.SYNC_ERRNO] = Errno.IO
      const { kernel, tasks } = h.world
      const other = tasks.find((task) => task.slot !== h.task.slot)!
      const waiting = kernel.proc(h.task.slot, P.Wake)
      const idle = kernel.proc(other.slot, P.Wake)
      h.world.wakes.diskAnswered()
      f.isTrue("the disk woke its waiter", kernel.proc(h.task.slot, P.Wake) !== waiting)
      f.equal("the other process did not wait for the disk", kernel.proc(other.slot, P.Wake), idle)
    }
    const saves = (state: string, wantOnDisk: number, wantWaits: number): void => {
      for (const [what, fd, want, times] of [
        ["a file in memory", inMemory, 0, 0],
        ["a directory in memory", folder, 0, 0],
        ["a file that is kept", onDisk, wantOnDisk, wantWaits],
      ] as const)
        for (const [name, call] of [
          ["fsync", () => program.sync(fd)],
          ["fdatasync", () => program.datasync(fd)],
        ] as const) {
          waits = 0
          f.equal(`${name} of ${what}, ${state}`, call(), want)
          f.equal(`${name} of ${what}, ${state}: its waits`, waits, times)
        }
    }
    saves("while the disk has no room", Errno.IO, 1)
    store[Head.DISK_GONE] = 1
    saves("when the disk is gone", Errno.IO, 0)
    f.isWhole(h)
  },
  // The times of a file changed, and it was cut and saved, through a name that nobody had opened as a file.
  "a name that is open is no file"(f) {
    const h = new Hand(false)
    const [file, folder] = ["/open/a", "/open/d"].map((path) => h.open(path, { flags: Open.PATH }))
    const tables = copyOf(tablesOf(h.world))
    for (const fd of [file!, folder!, NOTHING_OPEN]) {
      f.equal(`fsync of ${fd}`, save(h, fd), Errno.BADF)
      f.equal(`lseek of ${fd}`, seek(h, fd, 1), Errno.BADF)
      f.equal(`futimens of ${fd}`, setTimesOpen(h, fd), Errno.BADF)
      f.equal(`fchmod of ${fd}`, fchmod(h, fd, 0o600), Errno.BADF)
      f.equal(`ftruncate of ${fd}`, resize(h, fd, 0), Errno.BADF)
      f.equal(`readdir of ${fd}`, list(h, fd), Errno.BADF)
    }
    f.equal("what is different afterwards", differences(tables, tablesOf(h.world), true).join(), "")
    for (const fd of [file!, folder!]) f.equal(`fstat of ${fd}`, fstat(h, fd), 0)
    f.isWhole(h)
  },
  "truncate asks what a name is before it asks its mode"(f) {
    const h = new Hand(false)
    h.chmod("/dev/null", 0o444)
    const { ACCES, INVAL, ISDIR } = Errno
    for (const [path, want] of [
      ["/dev/null", INVAL],
      ["/etc", ISDIR],
      ["/etc/passwd", ACCES],
    ] as const)
      f.equal(path, truncate(h.as(STRANGER), path, 0), want)
    f.isWhole(h)
  },
  "only who has opened a directory to read it gets its names"(f) {
    showsNamesToReaders(f, new Hand(false))
  },
  "the same while the page watches files"(f) {
    const h = new Hand(false)
    hearOf(h, Change.READ)
    showsNamesToReaders(f, h)
    f.equal("what the page still wants to hear", h.world.store[Head.WATCHED], Change.READ)
  },
  "a directory that is gone has nothing in it, not even itself"(f) {
    const h = new Hand(false)
    mkdir(h, "/open/gone")
    const fd = h.open("/open/gone", { flags: Open.DIRECTORY })
    f.equal("readdir", list(h, fd), 0)
    f.isTrue("it has the first two", moved(h) > 0)
    rmdir(h, "/open/gone")
    f.equal("readdir afterwards", list(h, fd), 0)
    f.equal("bytes", moved(h), 0)
    f.isWhole(h)
  },
  "no way leads up from a directory that is gone"(f) {
    const h = new Hand(false)
    const { by } = h.world
    const rowOf = (path: string): number => h.world.rowOf(path)
    const [ABOVE, HERE, MANY] = ["/open/above", "/open/above/here", 100]
    mkdir(h, ABOVE)
    mkdir(h, HERE)
    const row = rowOf(ABOVE)
    const [{ ino }, own] = [h.look(ABOVE), h.look(HERE).ino]
    f.equal("chdir", by.chdir(h.task, HERE), 0)
    f.equal("rmdir", rmdir(h, HERE), 0)
    f.equal("up from what is gone", h.look("..").ino, ino)
    f.equal("rmdir above", rmdir(h, ABOVE), 0)
    // Until one of them has the row that the upper directory had. Its number is another one.
    const taken = Array.from({ length: MANY }, (_, i) => `/open/new${i}`).find((path) => {
      mkdir(h, path)
      mkdir(h, `${path}/inside`)
      return rowOf(path) === row
    })
    f.isTrue("somebody else has its row", taken !== undefined)
    f.equal("up from there", h.look("..").ino, own)
    f.equal("and once more", h.look("../..").ino, own)
    f.equal("a name of the other one", h.stat("../inside"), -Errno.NOENT)
    f.equal("a new file", h.open("../new", { flags: Open.CREAT, write: true }), -Errno.NOENT)
    f.isWhole(h)
  },
  // An exception ended the program, or the link was made.
  "a call with a place outside the memory fails and changes nothing"(f) {
    const h = new Hand(false)
    const fd = h.open("/open/a", { write: true })
    f.equal("write", fill(h, fd, 100), 0)
    f.equal("seek", seek(h, fd, 10), 0)
    f.equal("a read that works", read(h, fd, 5), 0)
    const tables = copyOf(tablesOf(h.world))
    for (const [what, call] of Object.entries(placeless)) {
      f.equal(what, call(h, fd), Errno.FAULT)
      const changes = differences(tables, tablesOf(h.world), true)
      f.equal(`what is different after ${what}`, changes.join(), "")
    }
    f.isWhole(h)
  },
  "an image file without a handle fails before any bytes are copied"(f) {
    for (const threaded of [false, true]) {
      const h = new Hand(false)
      const image = new Image([programOf(100, 0)])
      image.giveTo(h.world)
      image.install(h.world, "/open/tool", 0)
      const fd = h.open("/open/tool")
      if (threaded) secondThread(h)
      const restore = lose(h, fd, Lost.HANDLE)
      h.world.kernel.awaitLock = () => {
        throw new Error("the call is made again")
      }
      f.equal("read", read(h, fd, 10), Errno.BADF)
      f.equal("pread", readAt(h, fd, 0, 10), Errno.BADF)
      f.equal("copies without a handle", image.shown, 0)
      restore()
      f.equal("read with the handle", read(h, fd, 10), 0)
      f.equal("copies with a handle", image.shown, 1)
      staysInRust(f, h)
      f.isWhole(h)
    }
  },
  // As in tables that are wrong. A look without the lock may see this for a file that is just closing, and is made again.
  "a read of an open file with nothing behind it fails, and isn't made again for ever"(f) {
    for (const what of Object.values(Lost))
      for (const isThreaded of [false, true]) {
        const h = new Hand(false)
        const { kernel } = h.world
        const fd = h.open("/open/a", { write: true })
        f.equal("write", fill(h, fd, 100), 0)
        if (isThreaded) secondThread(h)
        const giveBack = lose(h, fd, what)
        kernel.awaitLock = () => {
          throw new Error("the call is made again")
        }
        const name = `without ${what}${isThreaded ? ", with threads" : ""}`
        f.equal(`read ${name}`, read(h, fd, 10), Errno.BADF)
        f.equal(`pread ${name}`, readAt(h, fd, 0, 10), Errno.BADF)
        giveBack()
        f.equal("a read of all of it", readAt(h, fd, 0, 100), 0)
        staysInRust(f, h)
        f.isWhole(h)
      }
  },
  "nothing is left of the open directory whose rows the next one gets"(f) {
    const h = new Hand(false)
    const { files, kernel } = h.world
    const rowsOf = (file: number) => {
      const target = kernel.fileWord(file, F.Target)
      const place = files.at.handle + target * HandleField.WORDS + HandleField.DIR_AT
      return { file, target, place: files.w[place], mark: kernel.fileWord(file, F.Mark) }
    }
    const fd = h.open("/open", { flags: Open.DIRECTORY })
    f.equal("a list of it", list(h, fd), 0)
    const file = kernel.file(h.task.slot, fd)
    // A handler that runs in the middle of a call leaves this.
    setFileWord(h, file, F.Mark, 1)
    const old = rowsOf(file)
    f.isTrue("it has a place and a mark", old.place !== 0 && old.mark !== 0)
    h.world.five.close(fd)
    f.equal("chdir", chdir(h, "/open/d"), 0)
    const next = rowsOf(kernel.words[PROC_BASE + h.task.slot * P.WORDS + P.Cwd]! - 1)
    f.equal("rows of the next one", `${next.file} ${next.target}`, `${old.file} ${old.target}`)
    f.equal("its place", next.place, 0)
    f.equal("its mark", next.mark, 0)
    f.isWhole(h)
  },
  "a link that is open can be read by its descriptor"(f) {
    const h = new Hand(false)
    symlink(h, "/open/none", "/open/way")
    const fd = h.open("/open/way", { flags: Open.PATH, nofollow: true })
    const text = (): string => new TextDecoder().decode(bytesOf(h))
    f.equal("the link", readlink(h, "", fd), 0)
    f.equal("its text", text(), "/open/none")
    unlink(h, "/open/way")
    f.equal("without a name", readlink(h, "", fd), 0)
    f.equal("its text then", text(), "/open/none")
    atTheEnd.text = 0
    f.equal("without a name, where the memory ends", readlink(h, "", fd), 0)
    f.equal("its text once more", text(), "/open/none")
    atTheEnd.text = undefined
    const { BADF, INVAL, NOENT } = Errno
    f.equal("a file", readlink(h, "", h.open("/open/a")), NOENT)
    f.equal("where the program is", readlink(h, ""), NOENT)
    f.equal("nothing open", readlink(h, "", NOTHING_OPEN), BADF)
    f.equal("a file by its name", readlink(h, "/open/a"), INVAL)
    f.isWhole(h)
  },
  "both ends of a pipe are the same file, and another pipe is another one"(f) {
    const h = new Hand(false)
    // So that the numbers of the pipes are not those of their ends.
    h.open("/open/a")
    pipe(h)
    pipe(h)
    const files = [1, 2, 3, 4].map((fd) => {
      f.equal(`fstat of ${fd}`, fstat(h, fd), 0)
      return identityOf(h)
    })
    const [first, last, other, end] = files
    f.equal("the first pipe", last, first)
    f.equal("the second", end, other)
    f.isTrue("they differ", first !== other)
    f.isWhole(h)
  },
  // The other program got bytes from the middle of the read, which then had a gap.
  "nobody else reads what a long read has not come to yet"(f) {
    const [WANTED, THEIRS, WORD] = [28_000, 100, 4]
    const { h, reader, child, fd } = longFile()
    const pages = [2, 5].map((index) => new ColdFile(h, "/open/long", index))
    let parks = 0
    reader.onPark = () => {
      pages[parks]!.answer()
      child.list([BUFFER, THEIRS])
      f.equal("the child reads", child.read(fd), 0)
      f.equal("from there on", numbersOf(child)[0], (WANTED + parks * THEIRS) / WORD)
      parks++
    }
    reader.list([BUFFER, WANTED])
    f.equal("read", reader.read(fd), 0)
    f.equal("waits", parks, 2)
    f.equal("its count", reader.moved, WANTED)
    const gap = numbersOf(reader).findIndex((value, index) => value !== index)
    f.equal("where it has a gap", gap, -1)
    f.isWhole(h)
  },
  "a long read of a file that somebody cuts leaves the position where it came to"(f) {
    const STEP = AREA.STAGE_BYTES
    for (const waits of [[2], [2, 5]]) {
      const { h, reader, child, fd } = longFile()
      const pages = waits.map((index) => new ColdFile(h, "/open/long", index))
      const left = waits.length * STEP
      let parks = 0
      reader.onPark = () => {
        pages[parks++]!.answer()
        if (parks < waits.length) return
        f.equal("the child cuts the file", h.world.by.truncate(child.by!, fd, left), 0)
        f.equal("its size then", sizeOf(h, child, fd), left)
      }
      reader.list([BUFFER, 3 * STEP])
      f.equal("read", reader.read(fd), 0)
      f.equal("waits", parks, waits.length)
      f.equal("its count", reader.moved, left)
      const end = h.open("/open/long", { write: true, appends: true })
      f.equal("somebody adds to it", fill(h, end, 40), 0)
      reader.onPark = () => f.isTrue("the next read waits for nothing", false)
      f.equal("the next read", reader.read(fd), 0)
      f.equal("gets what is new", reader.moved, 40)
      f.isWhole(h)
    }
  },
  "a long read of a file that somebody cuts leaves the position to whoever has moved it"(f) {
    const [STEP, THEIRS] = [AREA.STAGE_BYTES, 7]
    const { h, reader, child, fd } = longFile()
    const page = new ColdFile(h, "/open/long", 2)
    reader.onPark = () => {
      page.answer()
      f.equal("the child cuts the file", h.world.by.truncate(child.by!, fd, STEP), 0)
      f.equal("its size then", sizeOf(h, child, fd), STEP)
      f.equal("and moves the position", child.seekTo(fd, THEIRS), 0)
    }
    reader.list([BUFFER, 3 * STEP])
    f.equal("read", reader.read(fd), 0)
    f.equal("its count", reader.moved, STEP)
    child.list([BUFFER, 3 * STEP])
    f.equal("the next read", child.read(fd), 0)
    f.equal("begins where the child wanted", child.moved, STEP - THEIRS)
    f.isWhole(h)
  },
  "whoever watches files hears of every call that changes one"(f) {
    const h = new Hand(false)
    const { five } = h.world
    eventsOf(h.world)
    const watcher = new WatchProgram(h)
    const news = watcher.inotify(Flag.NONBLOCK)!
    /** All that was told since the last look. */
    const told = (): number =>
      Array.from(String(watcher.news(news)).matchAll(/:([0-9a-f]+)/g)).reduce(
        (all, [, change]) => all | Number.parseInt(change!, 16),
        0,
      )
    watcher.observe(news, "/open", ALL_CHANGES | Bit.RECURSIVE)
    const fd = open(h, "/open/seen", Open.CREAT)
    f.isTrue("a new file", (told() & Change.CREATED) !== 0)
    watcher.observe(news, "/open/seen", ALL_CHANGES)
    const calls: readonly (readonly [what: string, call: () => number, wanted: Change])[] = [
      ["write", () => fill(h, fd, 100), Change.WRITTEN],
      ["pread", () => readAt(h, fd, 0, 10), Change.READ],
      ["pwrite", () => writeAt(h, fd, 50, 100), Change.WRITTEN],
      ["ftruncate", () => resize(h, fd, 80), Change.WRITTEN],
      ["truncate", () => truncate(h, "/open/seen", 60), Change.WRITTEN],
      ["truncate to more", () => truncate(h, "/open/seen", 70), Change.WRITTEN],
      ["O_TRUNC", () => five.close(open(h, "/open/seen", Open.TRUNC)), Change.WRITTEN],
      ["chmod", () => chmod(h, "/open/seen", 0o600), Change.ATTRIBUTES],
      ["fchmod", () => fchmod(h, fd, 0o644), Change.ATTRIBUTES],
      ["utimensat", () => setTimes(h, "/open/seen"), Change.ATTRIBUTES],
      ["futimens", () => setTimesOpen(h, fd), Change.ATTRIBUTES],
      ["link", () => link(h, "/open/seen", "/open/other"), Change.CREATED],
      ["symlink", () => symlink(h, "seen", "/open/way"), Change.CREATED],
      ["mkdir", () => mkdir(h, "/open/fresh"), Change.CREATED],
      ["rename", () => rename(h, "/open/other", "/open/fresh/other"), Change.MOVED_TO],
      ["unlink", () => unlink(h, "/open/fresh/other"), Change.DELETED],
      ["rmdir", () => rmdir(h, "/open/fresh"), Change.DELETED],
      ["unlink of the last name", () => unlink(h, "/open/seen"), Change.DELETED],
      ["close", () => five.close(fd), Change.GONE],
    ]
    for (const [what, call, wanted] of calls) {
      told()
      f.equal(what, call(), 0)
      f.isTrue(`${what}: nobody is told of ${Change[wanted]}`, (told() & wanted) !== 0)
    }
    f.isWhole(h)
    isInRust(f, h, "path_open_mode", "fd_write", "fd_pread", "fd_pwrite", "fd_filestat_set_size")
    isInRust(f, h, "path_truncate", "path_filestat_set_mode", "fd_filestat_set_mode")
    isInRust(f, h, "path_filestat_set_times", "fd_filestat_set_times", "path_link", "path_symlink")
    isInRust(f, h, "path_create_directory_mode", "path_rename", "path_unlink_file")
    isInRust(f, h, "path_remove_directory")
  },
  // `access` said yes to everything but running a file.
  "access asks the mode of a file, as an open does"(f) {
    const h = new Hand(false)
    const { ACCES } = Errno
    h.open("/open/closed", { flags: Open.CREAT, write: true })
    h.chmod("/open/closed", 0)
    h.open("/open/tool", { flags: Open.CREAT, write: true })
    h.chmod("/open/tool", 0o711)
    symlink(h, "/open/closed", "/open/way")
    for (const [user, path, wanted, want] of [
      [OWNER, "/etc/passwd", READS, 0],
      [OWNER, "/etc/passwd", WRITES, ACCES],
      [OWNER, "/etc/passwd", READS | WRITES, ACCES],
      [OWNER, "/home/u/ro", READS, 0],
      [OWNER, "/home/u/ro", WRITES, ACCES],
      [STRANGER, "/open/closed", 0, 0],
      [STRANGER, "/open/closed", READS, ACCES],
      [STRANGER, "/open/way", READS, ACCES],
      [STRANGER, "/open/tool", RUNS, 0],
      [STRANGER, "/open/tool", RUNS | READS, ACCES],
      [STRANGER, "/dev/null", READS | WRITES, 0],
      [STRANGER, "/dev/null", RUNS, ACCES],
      [ROOT, "/open/closed", READS | WRITES, 0],
      [ROOT, "/open/closed", RUNS, ACCES],
      [ROOT, "/open/tool", READS | WRITES | RUNS, 0],
    ] as const)
      f.equal(`${path} for user ${user}, ${wanted}`, access(h.as(user), path, wanted), want)
    h.as(ROOT).chmod("/open/d", 0o700)
    f.equal("a directory of root", access(h.as(STRANGER), "/open/d", RUNS), ACCES)
    h.as(ROOT).chmod("/open/d", 0)
    f.equal("root searches it all the same", access(h.as(ROOT), "/open/d", RUNS), 0)
    f.isWhole(h)
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
