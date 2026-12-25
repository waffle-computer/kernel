/** One case for each thing the five calls must get right, with the answer written down. */
import { EACCES, EBADF, EFAULT, EINVAL, EISDIR, ENAMETOOLONG, ENOENT, ENOTDIR, ENXIO, FdFlag, FT_CHAR, FT_DIR, Open, Signal } from "../../../packages/waffle/kernel/core-ts/abi/wire.ts"
import { HandleField as H, Head, InodeField as I } from "../../../packages/waffle/kernel/core-ts/files/src/shared/layout.ts"
import { NAME_REMOVED } from "../../../packages/waffle/kernel/core-ts/files/src/shared/lookup.ts"
import { Errno as StoreErrno, FileType, ROOT_INO } from "../../../packages/waffle/kernel/core-ts/files/src/store.ts"
import { GONE } from "../../../packages/waffle/kernel/core-ts/abi/calls.ts"
import { Volumes } from "../../../packages/waffle/kernel/core-ts/late/volumes.ts"
import type { CombinedCalls } from "../../../packages/waffle/kernel/core-ts/combined/calls.ts"
import { Device } from "../../../packages/waffle/kernel/core-ts/combined/devices.ts"
import { Disposition } from "../../../packages/waffle/kernel/core-ts/combined/kernel/kernel.ts"
import { Errno, F, FD_CLOEXEC, FileKind, Kept, MAX_FDS, MAX_FILES, P } from "../../../packages/waffle/kernel/core-ts/combined/kernel/layout.ts"
import { DEVICE_LINKS } from "../../../packages/waffle/kernel/core-ts/combined/system-image.ts"
import { DupFlag, FOLLOW, NO_DISPATCH, STAT_BYTES, StatHas } from "../../../packages/waffle/kernel/core-ts/combined/core/five.ts"
import { allWritten, answering, AT_CWD, broken, LONG, makeWorld, maskIn, newTask, newWorker, OTHER, TOOL, USERS, type World } from "./world.ts"

const PATH_AT = 4096
const OUT_AT = 512
const PAGE_BYTES = 65536
const [ROOT, OWNER, GROUP, STRANGER] = [0, 1, 2, 3] as const
const { EXIST, LOOP } = StoreErrno
const { MFILE, NFILE } = Errno
const SET_AT = 256
const OLD_AT = 264
const NOTHING = -1
/** What `old` holds before each call. */
const UNTOUCHED = 0x5555_5555_5555_5555n
const bit = (signal: number): bigint => 1n << BigInt(signal - 1)

interface How {
  readonly dir?: number
  readonly nofollow?: boolean
  readonly flags?: number
  readonly write?: boolean
  readonly appends?: boolean
  readonly mode?: number
}
interface Seen { readonly type: number; readonly ino: number; readonly mode: number; readonly uid: number; readonly gid: number; readonly nlink: number; readonly size: number; readonly rdev: number; readonly has: number }

/** The calls as a program would make them, and what else happens in the system meanwhile. */
export class Hand {
  readonly wrong: string[] = []
  world: World
  /** Another Worker. What it changes, the one under test can only learn from the tables. */
  readonly other: CombinedCalls
  constructor(readonly durable: boolean) {
    this.world = makeWorld(durable)
    const { kernel: { memory }, at, tasks } = this.world
    this.other = newWorker(memory, at, OTHER, tasks).calls
  }
  /** Go on in another Worker with the same tables. */
  with(world: World): this {
    this.world = world
    return this
  }
  as(user: number): this {
    this.world.seat.proc = this.world.tasks[user]!
    return this
  }
  get task(): World["tasks"][number] {
    return this.world.seat.proc
  }
  equal(what: string, got: unknown, want: unknown): void {
    if (got !== want) this.wrong.push(`${what}: ${String(got)} instead of ${String(want)}`)
  }
  private put(path: string): void {
    const { bytes } = this.world.guest
    for (let i = 0; i < path.length; i++) bytes[PATH_AT + i] = path.charCodeAt(i)
  }
  /** The descriptor, or -errno. */
  open(path: string, { dir = AT_CWD, nofollow = false, flags = 0, write = false, appends = false, mode = 0o666 }: How = {}): number {
    const { five, guest } = this.world
    this.put(path)
    guest.view.setInt32(OUT_AT, NOTHING, true)
    const errno = five.open(dir, nofollow ? 0 : FOLLOW, PATH_AT, path.length, flags, write ? 0x42 : 0x2, appends ? FdFlag.APPEND : 0, mode, OUT_AT)
    const fd = guest.view.getInt32(OUT_AT, true)
    if (errno !== 0) this.equal(`descriptor after a failed open of ${path}`, fd, NOTHING)
    return errno === 0 ? fd : -errno
  }
  stat(path: string, { dir = AT_CWD, nofollow = false }: How = {}): number {
    this.put(path)
    return 0 - this.world.five.stat(dir, nofollow ? 0 : FOLLOW, PATH_AT, path.length, OUT_AT, STAT_BYTES)
  }
  look(path: string, how: How = {}): Seen {
    this.world.guest.bytes.fill(0xee, OUT_AT, OUT_AT + STAT_BYTES)
    this.equal(`stat ${path}`, this.stat(path, how), 0)
    const { view } = this.world.guest
    const long = (at: number): number => Number(view.getBigUint64(OUT_AT + at, true))
    const word = (at: number): number => view.getUint32(OUT_AT + at, true)
    return { ino: long(8), type: long(16), nlink: long(24), size: long(32), has: word(64), mode: word(68), uid: word(72), gid: word(76), rdev: long(88) }
  }
  /** Sets the mask, and returns the old one, or a negative result. */
  mask(how: number, set: bigint): bigint | number {
    const { guest } = this.world
    guest.view.setBigUint64(SET_AT, set, true)
    guest.view.setBigUint64(OLD_AT, UNTOUCHED, true)
    const result = maskIn(this.world, how, SET_AT, OLD_AT)
    return result === 0 ? guest.view.getBigUint64(OLD_AT, true) : result
  }
  /** Something the system does as root, from another Worker. */
  root(what: string, act: (calls: CombinedCalls) => number): void {
    const { task } = this
    this.as(ROOT)
    this.other.actFor(this.task.slot)
    const result = act(this.other)
    if (result < 0) this.wrong.push(`${what}: ${result}`)
    this.world.seat.proc = task
  }
  chmod(path: string, mode: number): void {
    this.root(`chmod ${path}`, (calls) => calls.chmod(this.task, AT_CWD, path, true, mode))
  }
  unlink(path: string): void {
    this.root(`unlink ${path}`, (calls) => calls.unlink(this.task, AT_CWD, path))
  }
  rename(from: string, to: string): void {
    this.root(`rename ${from}`, (calls) => calls.rename(this.task, AT_CWD, from, AT_CWD, to))
  }
  /** The names of descriptors, as in a page. */
  addProc(): void {
    const { files } = this.world
    files.makeDirs("/proc")
    this.equal("mounted", new Volumes(files).mount("/proc", { computed: true }) > 0, true)
    for (const [name, target] of Object.entries(DEVICE_LINKS)) files.symlink(target, ROOT_INO, `/dev/${name}`)
  }
  link(from: string, to: string): void {
    this.root(`link ${from}`, (calls) => calls.link(this.task, AT_CWD, from, true, AT_CWD, to))
  }
  /** The name that the word of the open file says, without a search for another one. */
  openedName(fd: number): string {
    const { at, files } = this.world
    const { w } = files
    const handle = this.row(fd, F.Target)
    const [ino, entry] = [H.INODE, H.DIR_AT].map((field) => w[at.handle + handle * H.WORDS + field]!) as [number, number]
    if (entry === 0) return "nobody has noted it"
    if ((entry & NAME_REMOVED) !== 0) return "removed"
    return files.isNameOf(entry, ino) ? String(files.pathOfOpen(ino, handle)) : "the name of another file"
  }
  row(fd: number, field: F): number {
    const { kernel } = this.world
    return kernel.fileWord(kernel.file(this.task.slot, fd), field)
  }
  head(field: number): number {
    return this.world.files.w[field]!
  }
}

/** Processes open files until there is no room for more. */
function fillFiles(h: Hand): void {
  const { calls, five, tasks } = h.world
  const [first] = tasks
  for (let room = true; room; ) {
    h.world.seat.proc = newTask(calls, USERS[ROOT]!)
    for (let fd = 0; fd < MAX_FDS && room; fd++) room = h.open("/etc/passwd") >= 0
  }
  const last = h.task
  h.as(OWNER)
  h.equal("one more", h.open("/etc/passwd"), -NFILE)
  h.equal("before the path is looked at", h.open("/none"), -NFILE)
  h.equal("a new file", h.open("/open/late", { flags: Open.CREAT, write: true }), -NFILE)
  h.equal("was not made", h.stat("/open/late"), -ENOENT)
  h.world.seat.proc = last
  h.equal("a copy needs no room", five.dup(0, MAX_FDS - 1, DupFlag.EXACT), MAX_FDS - 1)
  h.equal("close a copy", five.close(MAX_FDS - 1), 0)
  h.equal("still full", h.open("/etc"), -NFILE)
  h.equal("close a file", five.close(0), 0)
  h.equal("room again", h.open("/etc"), 0)
  h.equal("only for one", h.open("/etc"), -NFILE)
  h.world.seat.proc = first!
}

export const cases: Readonly<Record<string, (h: Hand) => void>> = {
  "search permission on every directory of the way"(h) {
    const want = (user: number, path: string, result: number): void => h.equal(`${user} ${path}`, h.as(user).stat(path), result)
    for (const user of [ROOT, OWNER, GROUP]) want(user, "/home/u/pub/deep/er", 0)
    want(STRANGER, "/home/u/pub/deep/er", -EACCES)
    want(STRANGER, "/home/u", 0)
    // Its owner may, the others of the group may not.
    want(GROUP, "/home/v/secret", 0)
    want(OWNER, "/home/v/secret", -EACCES)
    want(ROOT, "/home/v/secret", 0)
    // A name may be searched for where names may not be listed, and the other way round.
    want(STRANGER, "/search/known", 0)
    want(STRANGER, "/search/unknown", -ENOENT)
    want(STRANGER, "/list/seen", -EACCES)
    want(STRANGER, "/list/unseen", -EACCES)
    want(STRANGER, "/list/.", -EACCES)
    want(STRANGER, "/list/..", -EACCES)
    want(STRANGER, "/list/", 0)
    // Only the bits of one of the three count, even when the next would allow it.
    h.chmod("/home/u/pub", 0o077)
    want(OWNER, "/home/u/pub/deep", -EACCES)
    want(GROUP, "/home/u/pub/deep", 0)
    h.chmod("/home/u/pub", 0o707)
    want(OWNER, "/home/u/pub/deep", 0)
    want(GROUP, "/home/u/pub/deep", -EACCES)
    want(ROOT, "/home/u/pub/deep", 0)
  },
  "permission of the file itself"(h) {
    const want = (user: number, path: string, how: How, result: number): void => {
      const fd = h.as(user).open(path, how)
      h.equal(`${user} ${path} ${JSON.stringify(how)}`, Math.min(fd, 0), result)
      if (fd >= 0) h.world.five.close(fd)
    }
    want(STRANGER, "/etc/passwd", {}, 0)
    want(STRANGER, "/etc/passwd", { write: true }, -EACCES)
    want(STRANGER, "/etc/passwd", { flags: Open.TRUNC }, -EACCES)
    want(STRANGER, "/etc/shadow", {}, -EACCES)
    want(STRANGER, "/etc/shadow", { flags: Open.PATH }, 0)
    want(STRANGER, "/etc/shadow", { flags: Open.PATH | Open.TRUNC, write: true }, 0)
    h.equal("the file that a stranger opened by name", h.as(ROOT).look("/etc/shadow").size, 10)
    want(STRANGER, "/etc/made-by-name", { flags: Open.PATH | Open.CREAT, write: true }, -ENOENT)
    want(ROOT, "/etc/shadow", { write: true }, 0)
    want(GROUP, "/home/u/group", {}, 0)
    want(GROUP, "/home/u/group", { write: true }, -EACCES)
    want(OWNER, "/home/u/group", { write: true }, 0)
    want(OWNER, "/home/u/ro", { write: true }, -EACCES)
    want(STRANGER, "/search", {}, -EACCES)
    want(STRANGER, "/list", {}, 0)
    // Whoever makes a file has it open as asked, whatever its mode says.
    want(OWNER, "/open/none", { flags: Open.CREAT, write: true, mode: 0 }, 0)
    want(OWNER, "/open/none", {}, -EACCES)
    want(OWNER, "/open/e/x", { flags: Open.CREAT, write: true }, -EACCES)
    h.equal("nothing was made", h.as(ROOT).stat("/open/e/x"), -ENOENT)
    h.as(OWNER).world.calls.umask(h.task, 0o027)
    want(OWNER, "/open/masked", { flags: Open.CREAT, write: true, mode: 0o666 }, 0)
    const made = h.look("/open/masked")
    h.equal("mode", made.mode, 0o640)
    h.equal("owner", made.uid, USERS[OWNER]!.uid)
    h.equal("group", made.gid, USERS[OWNER]!.gid)
  },
  "links"(h) {
    const passwd = h.look("/etc/passwd").ino
    for (const path of ["/l1", "/l2", "/chain3", "/chain39"]) h.equal(path, h.look(path).ino, passwd)
    h.equal("one link too many", h.stat("/chain40"), -LOOP)
    h.equal("one link too many", h.open("/chain40"), -LOOP)
    h.equal("the link itself", h.look("/l1", { nofollow: true }).type, FileType.LINK)
    h.equal("its size", h.look("/l1", { nofollow: true }).size, "/etc/passwd".length)
    h.equal("the last of a chain itself", h.look("/chain44", { nofollow: true }).type, FileType.LINK)
    h.equal("open a link itself", h.open("/l1", { nofollow: true }), -LOOP)
    h.equal("open a link itself by name", h.open("/l1", { nofollow: true, flags: Open.PATH }), 0)
    h.equal("a link is not emptied by name", h.open("/l2", { nofollow: true, flags: Open.PATH | Open.TRUNC | Open.CREAT, write: true }), 1)
    h.equal("what it leads to", h.look("/l2").size, 100)
    h.world.five.close(1)
    h.equal("a link on the way", h.look("/homel/file", { nofollow: true }).ino, h.look("/home/u/file").ino)
    h.equal("a link with a slash behind it", h.look("/homel/", { nofollow: true }).ino, h.look("/home/u").ino)
    h.equal("a relative link", h.look("/up/secret").ino, h.look("/home/v/secret").ino)
    h.equal("a link into a closed directory", h.as(OWNER).stat("/up/secret"), -EACCES)
    h.equal("a link through a closed directory", h.as(STRANGER).stat("/homel/pub/deep"), -EACCES)
    h.as(ROOT)
    h.equal("a link to nothing", h.stat("/nowhere"), -ENOENT)
    h.equal("a slash behind a link to a file", h.stat("/l1/"), -ENOTDIR)
    const around = (links: number): string => `${"/homel/../..".repeat(links - 1)}/homel`
    h.equal("forty links side by side", h.look(around(40)).ino, h.look("/home/u").ino)
    h.equal("one more", h.stat(around(41)), -LOOP)
  },
  "loops of links"(h) {
    for (const path of ["/loop1", "/loop2", "/loop1/x", "/open/self"]) {
      h.equal(`stat ${path}`, h.stat(path), -LOOP)
      h.equal(`open ${path}`, h.open(path), -LOOP)
      h.equal(`make ${path}`, h.open(path, { flags: Open.CREAT, write: true }), -LOOP)
    }
    h.equal("the link itself", h.look("/loop1", { nofollow: true }).type, FileType.LINK)
  },
  "dots"(h) {
    const same = (a: string, b: string): void => h.equal(`${a} is ${b}`, h.look(a).ino, h.look(b).ino)
    same("/..", "/")
    same("/../..", "/")
    same("/.", "/")
    same("//", "/")
    same("..", "/")
    same(".", "/open")
    same("./.././open/./d/..", "/open")
    same("/home/u/pub/deep/../../file", "/home/u/file")
    // Up from where the link leads, not from where it is.
    same("/homel/..", "/home")
    same("/homel/pub/../../u", "/home/u")
    h.equal("up from a file", h.stat("/etc/passwd/.."), -ENOTDIR)
    h.equal("up from nothing", h.stat("/etc/none/.."), -ENOENT)
    h.equal("three dots are a name", h.stat("/etc/..."), -ENOENT)
    h.rename("/home/u/pub", "/home/v/moved")
    same("/home/v/moved/..", "/home/v")
    same("/home/v/moved/deep/er/../../..", "/home/v")
  },
  "names that are missing or too long"(h) {
    const want = (path: string, result: number): void => {
      h.equal(`stat ${path.slice(0, 40)}`, h.stat(path), result)
      h.equal(`open ${path.slice(0, 40)}`, h.open(path), result)
    }
    want("", -ENOENT)
    want("/none", -ENOENT)
    want("none", -ENOENT)
    want("/none/x", -ENOENT)
    want("/etc/passwd/x", -ENOTDIR)
    want("/etc/passwd/", -ENOTDIR)
    want("/etc/pass", -ENOENT)
    want("/etc/passwd2", -ENOENT)
    want(`/${"n".repeat(255)}`, -ENOENT)
    want(`/${"n".repeat(256)}`, -ENAMETOOLONG)
    want(`/${"n".repeat(256)}/x`, -ENAMETOOLONG)
    want(`/none/${"n".repeat(256)}`, -ENOENT)
    want("/".repeat(4094) + "x", -ENOENT)
    want("/".repeat(4096), -ENAMETOOLONG)
    h.equal("the longest path", h.stat("/".repeat(4095)), 0)
    h.equal("a name in several slots", h.look(`/open/${LONG}`).size, 3)
    h.equal("almost that name", h.stat(`/open/${LONG.slice(0, -1)}+`), -ENOENT)
    const longest = `/open/${"m".repeat(255)}`
    h.equal("make the longest name", Math.min(0, h.open(longest, { flags: Open.CREAT, write: true })), 0)
    h.equal("find it", h.stat(longest), 0)
    h.equal("a relative path from a file", h.stat("x", { dir: h.open("/etc/passwd") }), -ENOTDIR)
    h.equal("a relative path from nothing", h.stat("x", { dir: 40 }), -EBADF)
    h.equal("an empty path from nothing", h.stat("", { dir: 40 }), -ENOENT)
    h.equal("an absolute path from nothing", h.stat("/etc", { dir: 40 }), 0)
    h.equal("from a directory", h.stat("passwd", { dir: h.open("/etc") }), 0)
  },
  "a full table of descriptors"(h) {
    for (let fd = 0; fd < MAX_FDS; fd++) h.equal("open", h.open("/etc/passwd"), fd)
    h.equal("one more", h.open("/etc/passwd"), -MFILE)
    h.equal("before the path is looked at", h.open("/none"), -MFILE)
    h.equal("after an empty path", h.open(""), -ENOENT)
    h.equal("a new file", h.open("/open/late", { flags: Open.CREAT, write: true }), -MFILE)
    h.equal("was not made", h.stat("/open/late"), -ENOENT)
    h.equal("dup", h.world.five.dup(3, 0, 0), -MFILE)
    h.equal("dup onto one", h.world.five.dup(3, 5, DupFlag.EXACT), 5)
    h.equal("close", h.world.five.close(9), 0)
    h.equal("the free one", h.open("/etc"), 9)
    h.as(OWNER).world.kernel.setProc(h.task.slot, P.FileLimit, 2)
    h.equal("under a limit", h.open("/etc"), 0)
    h.equal("under a limit", h.open("/etc"), 1)
    h.equal("at the limit", h.open("/etc"), -MFILE)
    h.equal("dup at the limit", h.world.five.dup(0, 0, 0), -MFILE)
    h.equal("dup beyond the limit", h.world.five.dup(0, 2, 0), -EINVAL)
    h.equal("dup onto one beyond the limit", h.world.five.dup(0, 2, DupFlag.EXACT), -EBADF)
  },
  "no handle left in the file store"(h) {
    fillFiles(h)
  },
  // Its ends take rows and no handles, so that rows run out first.
  "no row left in the table of open files"(h) {
    h.world.calls.pipe(h.task, 0)
    h.world.calls.pipe(h.task, 0)
    fillFiles(h)
    h.equal("rows", h.world.kernel.counts().files, MAX_FILES - Kept.Files)
  },
  "O_EXCL and making files"(h) {
    const make = { flags: Open.CREAT, write: true } as const
    const only = { flags: Open.CREAT | Open.EXCL, write: true } as const
    h.as(OWNER)
    h.equal("new", h.open("fresh", only), 0)
    h.equal("again", h.open("fresh", only), -EXIST)
    h.equal("without O_EXCL", h.open("fresh", make), 1)
    h.equal("a directory", h.open("d", only), -EXIST)
    h.equal("a directory, without O_EXCL", h.open("d", make), -EISDIR)
    h.equal("a link to a file", h.open("/l1", only), -EXIST)
    h.equal("a link to nothing", h.open("new", only), -EXIST)
    h.equal("a loop", h.open("/loop1", only), -EXIST)
    h.equal("through a link to nothing", h.open("new", make), 2)
    h.equal("it was made where the link says", h.look("made-through-a-link").type, FileType.FILE)
    h.equal("through a link to nowhere", h.open("/nowhere", make), -ENOENT)
    h.equal("with a slash behind it", h.open("dir/", make), -EISDIR)
    h.equal("under a file", h.open("fresh/x", make), -ENOTDIR)
    h.equal("in no directory", h.open("none/x", make), -ENOENT)
    h.equal("dots", h.open(".", make), -EISDIR)
    h.equal("O_DIRECTORY too", h.open("other", { flags: Open.CREAT | Open.DIRECTORY, write: true }), -EINVAL)
    h.equal("a link, not followed", h.open("/l1", { ...make, nofollow: true }), -LOOP)
  },
  "kinds of files"(h) {
    h.equal("a directory to read", h.open("/etc"), 0)
    h.equal("its kind", h.row(0, F.Kind), FileKind.Directory)
    h.equal("a directory to write", h.open("/etc", { write: true }), -EISDIR)
    h.equal("a directory to empty", h.open("/etc", { flags: Open.TRUNC }), -EISDIR)
    h.equal("a file as a directory", h.open("/etc/passwd", { flags: Open.DIRECTORY }), -ENOTDIR)
    h.equal("a directory as one", h.open("/etc", { flags: Open.DIRECTORY }), 1)
    h.equal("a device", h.open("/dev/null", { write: true }), 2)
    h.equal("its kind", h.row(2, F.Kind), FileKind.Device)
    h.equal("its number", h.row(2, F.Aux), Device.NULL)
    const device = h.look("/dev/null")
    h.equal("type of a device", device.type, FT_CHAR)
    h.equal("number of a device", device.rdev, Device.NULL)
    h.equal("has a number", device.has & StatHas.RDEV, StatHas.RDEV)
    h.equal("no terminal", h.open("/dev/tty"), -ENXIO)
    h.equal("a program of the image", h.open("/bin/tool"), 3)
    h.equal("its kind", h.row(3, F.Kind), FileKind.Image)
    h.equal("its size", h.look("/bin/tool").size, TOOL.length)
    h.equal("the program to write", h.open("/bin/tool", { write: true }), 4)
    h.equal("its kind", h.row(4, F.Kind), FileKind.Regular)
    const root = h.look("/")
    h.equal("type of the root", root.type, FT_DIR)
    h.equal("number of the root", root.ino, ROOT_INO)
    h.equal("emptied", h.open("/open/a", { flags: Open.TRUNC, write: true }), 5)
    h.equal("size", h.look("/open/a").size, 0)
  },
  "O_PATH, which only names a file"(h) {
    h.as(STRANGER)
    h.equal("to empty it", h.open("/etc/passwd", { flags: Open.PATH | Open.TRUNC, write: true }), 0)
    h.equal("it is still full", h.look("/etc/passwd").size, 100)
    h.equal("to empty a link", h.open("/l1", { flags: Open.PATH | Open.TRUNC, nofollow: true }), 1)
    h.equal("it still leads on", h.look("/l1").size, 100)
    h.equal("to make one", h.open("/open/late", { flags: Open.PATH | Open.CREAT, write: true }), -ENOENT)
    h.equal("a directory to write", h.open("/etc", { flags: Open.PATH, write: true }), 2)
    h.equal("a program of the image to write", h.open("/bin/tool", { flags: Open.PATH, write: true }), 3)
    h.equal("it is still one", h.row(3, F.Kind), FileKind.Image)
    h.equal("write", h.world.calls.write(h.task, 0, new Uint8Array(1)), -EBADF)
  },
  "a program of the image that is opened to append"(h) {
    h.equal("open", h.open("/bin/tool", { write: true, appends: true }), 0)
    h.equal("its size", h.look("/bin/tool").size, TOOL.length)
    h.equal("write", h.world.calls.write(h.task, 0, new Uint8Array(3)), 3)
    h.equal("its new size", h.look("/bin/tool").size, TOOL.length + 3)
  },
  "names that stand for a descriptor"(h) {
    h.addProc()
    h.as(OWNER)
    h.equal("open", h.open("/etc/passwd"), 0)
    for (const path of ["/dev/fd/0", "/dev/stdin", "/proc/self/fd/0"]) {
      h.equal(`stat ${path}`, h.look(path).size, 100)
      h.equal(`open ${path}`, h.open(path, { flags: Open.CREAT }), 1)
      h.equal("a file is opened anew", h.row(1, F.Refs), 1)
      h.equal("to write", h.open(path, { write: true, flags: Open.CREAT }), -EACCES)
      h.equal("close", h.world.five.close(1), 0)
    }
    h.equal("close", h.world.five.close(0), 0)
    h.world.kernel.pipe(h.task.slot, false)
    for (const path of ["/dev/fd/0", "/dev/stdin", "/proc/self/fd/0"]) {
      h.look(path)
      h.equal(`open ${path}`, h.open(path), 2)
      h.equal("a pipe is the same open file", h.row(2, F.Refs), 2)
      h.equal("to write", h.open(path, { write: true }), -EACCES)
      h.equal("close", h.world.five.close(2), 0)
    }
    for (const path of ["/dev/fd/9", "/dev/stderr", "/proc/self/fd/9", "/dev/fd/x", "/dev/none"]) {
      h.equal(`stat ${path}`, h.stat(path), -ENOENT)
      h.equal(`open ${path}`, h.open(path), -ENOENT)
    }
  },
  "O_CLOEXEC and FD_CLOEXEC"(h) {
    const { five, kernel } = h.world
    const isSet = (fd: number): boolean => (kernel.fdWord(h.task.slot, fd) & FD_CLOEXEC) !== 0
    h.open("/etc/passwd", { flags: Open.CLOEXEC })
    h.open("/etc/passwd")
    h.equal("open with it", isSet(0), true)
    h.equal("open without", isSet(1), false)
    h.equal("dup", five.dup(0, 0, 0), 2)
    h.equal("a copy has it not", isSet(2), false)
    h.equal("dup with it", five.dup(1, 0, DupFlag.CLOEXEC), 3)
    h.equal("this copy has it", isSet(3), true)
    h.equal("dup onto", five.dup(1, 0, DupFlag.EXACT), 0)
    h.equal("gone with what was there", isSet(0), false)
    h.equal("dup onto with it", five.dup(1, 2, DupFlag.EXACT | DupFlag.CLOEXEC), 2)
    h.equal("has it", isSet(2), true)
  },
  "dup"(h) {
    const { five, kernel } = h.world
    h.equal("open", h.open("/etc/passwd"), 0)
    h.equal("open", h.open("/open/a"), 1)
    const before = kernel.counts().files
    h.equal("from ten on", five.dup(0, 10, 0), 10)
    h.equal("the same file", kernel.file(h.task.slot, 10), kernel.file(h.task.slot, 0))
    h.equal("counted", h.row(0, F.Refs), 2)
    h.equal("onto an open one", five.dup(0, 1, DupFlag.EXACT), 1)
    h.equal("which is closed", kernel.counts().files, before - 1)
    h.equal("onto itself", five.dup(0, 0, DupFlag.EXACT), -EINVAL)
    h.equal("onto its own copy", five.dup(0, 1, DupFlag.EXACT), 1)
    h.equal("still counted right", h.row(0, F.Refs), 3)
    h.equal("one that is not open", five.dup(5, 6, DupFlag.EXACT), -EBADF)
    h.equal("one that is not open", five.dup(-1, 6, 0), -EBADF)
    h.equal("one that is not open", five.dup(MAX_FDS, 6, 0), -EBADF)
    h.equal("to a place that cannot be", five.dup(0, MAX_FDS, DupFlag.EXACT), -EBADF)
    h.equal("to a place that cannot be", five.dup(0, -1, DupFlag.EXACT), -EBADF)
    h.equal("from a place that cannot be", five.dup(0, MAX_FDS, 0), -EINVAL)
    h.equal("the last place", five.dup(0, MAX_FDS - 1, 0), MAX_FDS - 1)
    h.equal("none behind it", five.dup(0, MAX_FDS - 1, 0), -MFILE)
    const pipe = h.world.calls.pipe(h.task, 0)
    const [read, write] = [pipe & 0xffff, pipe >> 16]
    h.equal("a pipe", five.dup(write, 20, DupFlag.EXACT), 20)
    h.equal("over a pipe's end", five.dup(0, read, DupFlag.EXACT), read)
    h.equal("the pipe is still there", kernel.counts().pipes, 1)
    h.equal("close", five.close(write), 0)
    h.equal("close", five.close(20), 0)
    h.equal("the pipe is gone", kernel.counts().pipes, 0)
  },
  // `/proc/self/fd/N` says it. Package managers give one file many names, and programs look for their packages beside the one they opened.
  "the name that a file was opened by"(h) {
    const [first, second] = ["/open/a", "/open/d/second"]
    const want = (what: string, fd: number, name: string): void => h.equal(what, h.openedName(fd), name)
    const opened = (path: string, how?: How): number => {
      const fd = h.open(path, how)
      if (fd < 0) h.wrong.push(`open ${path}: ${fd}`)
      return fd
    }
    h.link(first, second)
    h.world.files.symlink("d/second", ROOT_INO, "/open/leads")
    const [one, two] = [opened(first), opened(second)]
    want("the first name", one, first)
    want("the second name", two, second)
    want("a remembered path", opened(second), second)
    h.look("/open/./d/second")
    want("after stat", opened("/open/./d/second"), second)
    want("through a link", opened("/open/leads"), second)
    want("through a link, with O_CREAT", opened("/open/leads", { flags: Open.CREAT, write: true }), second)
    want("from a directory", opened("second", { dir: opened("/open/d") }), second)
    want("with O_PATH", opened(second, { flags: Open.PATH }), second)
    want("the link itself", opened("/open/leads", { flags: Open.PATH, nofollow: true }), "/open/leads")
    want("emptied", opened(second, { flags: Open.TRUNC, write: true }), second)
    want("a new file", opened("/open/fresh", { flags: Open.CREAT, write: true }), "/open/fresh")
    want("a copy", h.world.five.dup(two, 0, 0), second)

    h.rename(second, "/open/moved")
    want("after a rename", two, "/open/moved")
    want("the other name after that", one, first)
    h.rename("/open/d", "/open/folder")
    h.rename("/open/moved", "/open/folder/moved")
    want("in a directory that was moved", two, "/open/folder/moved")
    const other = opened("/open/b")
    h.rename("/open/b", "/open/folder/moved")
    want("another file has its place", two, "removed")
    want("and has that name", other, "/open/folder/moved")
    want("the other name still", one, first)
    h.unlink("/open/folder/moved")
    want("a name that was removed", other, "removed")
    h.link(first, "/open/b")
    want("a new name is not the one it had", two, "removed")
    h.unlink(first)
    want("a file that has another one left", one, "removed")
  },
  // The disk Worker takes its inode back, which has to be on the list of what the disk lacks for that.
  "close the last of a file whose name has left memory"(h) {
    const { at, five, files: { w } } = h.world
    allWritten(h.world)
    h.equal("open", h.open("/open/a"), 0)
    const inode = at.inode + w[at.handle + h.row(0, F.Target) * H.WORDS + H.INODE]! * I.WORDS
    const named = w[inode + I.NAMED]!
    w[inode + I.NAMED] = 0
    h.equal("close", five.close(0), 0)
    h.equal("is on the list", w[inode + I.DIRTY] !== 0, h.durable)
    w[inode + I.NAMED] = named
  },
  "close, and the last of an unlinked file"(h) {
    const { five, files, kernel } = h.world
    h.equal("nothing open", five.close(0), EBADF)
    h.equal("no descriptor", five.close(-1), EBADF)
    h.equal("no descriptor", five.close(MAX_FDS), EBADF)
    h.equal("open", h.open("/home/u/file"), 0)
    h.equal("dup", five.dup(0, 0, 0), 1)
    const { ino } = h.look("/home/u/file")
    const [pages, rows] = [h.head(Head.PAGES_LEFT), kernel.counts().files]
    h.unlink("/home/u/file")
    h.equal("the name is gone", h.stat("/home/u/file"), -ENOENT)
    h.equal("close one", five.close(0), 0)
    h.equal("twice", five.close(0), EBADF)
    h.equal("the file is still there", files.typeOf(ino), FileType.FILE)
    h.equal("with its pages", h.head(Head.PAGES_LEFT), pages)
    h.equal("close the last", five.close(1), 0)
    h.equal("the file is gone", files.typeOf(ino), 0)
    // Pages that the disk has not seen yet stay until it has.
    h.equal("its pages are free", h.head(Head.PAGES_LEFT), h.durable ? pages : pages + 3)
    h.equal("and its row", kernel.counts().files, rows - 1)
    h.equal("open another", h.open("/open/a"), 0)
    h.unlink("/open/a")
    h.equal("open", h.open("/open/b"), 1)
    h.equal("dup onto the last of an unlinked file", five.dup(1, 0, DupFlag.EXACT), 0)
    h.equal("frees it", h.head(Head.PAGES_LEFT), h.durable ? pages : pages + 4)
  },
  "the mask, and signals that wait behind it"(h) {
    const { kernel, tasks } = h.world
    const { slot, pid } = h.task
    const all = 0x7fff_ffffn
    const waits = (): boolean => kernel.proc(slot, P.Pending) !== 0
    h.equal("at first", h.mask(0, bit(Signal.INT)), 0n)
    h.equal("one more", h.mask(0, bit(Signal.TERM)), bit(Signal.INT))
    h.equal("one less", h.mask(1, bit(Signal.INT)), bit(Signal.INT) | bit(Signal.TERM))
    h.equal("a new one", h.mask(2, all), bit(Signal.TERM))
    h.equal("KILL and STOP cannot be blocked", h.mask(0, 0n), all & ~bit(9) & ~bit(19))
    h.equal("a wrong way", h.mask(3, 0n), -EINVAL)
    h.equal("a wrong way", h.mask(-1, 0n), -EINVAL)
    h.equal("old was left alone", h.world.guest.view.getBigUint64(OLD_AT, true), UNTOUCHED)
    // Caught: it waits, and is ready to be delivered once nothing hides it.
    kernel.dispose(slot, Signal.INT, Disposition.Handle, false)
    kernel.kill(pid, Signal.INT)
    h.equal("hidden", kernel.deliverable(slot), false)
    h.equal("uncover", h.mask(1 | NO_DISPATCH, bit(Signal.INT)), all & ~bit(9) & ~bit(19))
    h.equal("ready", kernel.deliverable(slot), true)
    h.equal("hide again", h.mask(0, bit(Signal.INT)), all & ~bit(9) & ~bit(19) & ~bit(Signal.INT))
    h.equal("hidden again", kernel.deliverable(slot), false)
    // Ignored: gone as soon as it is.
    kernel.dispose(slot, Signal.INT, Disposition.Ignore, false)
    h.mask(1, bit(Signal.INT))
    h.equal("nothing waits", waits(), false)
    // Harmless by default.
    kernel.kill(pid, Signal.CHLD)
    h.mask(1, bit(Signal.CHLD))
    h.equal("nothing waits", waits(), false)
    // Deadly by default.
    kernel.kill(pid, Signal.TERM)
    h.equal("it lives", h.world.calls.gone(h.task), false)
    h.equal("it dies", h.mask(2, 0n), GONE)
    h.equal("it is gone", h.world.calls.gone(tasks[ROOT]!), true)
  },
  "only the old mask, and masks outside of memory"(h) {
    const { guest } = h.world
    const mask = (how: number, set: number, old: number): number => maskIn(h.world, how, set, old)
    h.mask(2, bit(Signal.INT))
    h.equal("ask", mask(0, 0, OLD_AT), 0)
    h.equal("answer", guest.view.getBigUint64(OLD_AT, true), bit(Signal.INT))
    h.equal("ask in a wrong way", mask(77, 0, OLD_AT), 0)
    h.equal("nothing to do", mask(0, 0, 0), 0)
    h.equal("set outside", mask(0, PAGE_BYTES - 7, 0), -EFAULT)
    h.equal("old outside", mask(0, SET_AT, PAGE_BYTES), -EFAULT)
    h.equal("old far outside", mask(0, SET_AT, -8), -EFAULT)
    h.equal("nothing changed", h.mask(0, 0n), bit(Signal.INT))
    // Both may be the same place.
    guest.view.setBigUint64(SET_AT, bit(Signal.TERM), true)
    h.equal("one place", mask(2, SET_AT, SET_AT), 0)
    h.equal("the old one", guest.view.getBigUint64(SET_AT, true), bit(Signal.INT))
    h.equal("the new one", h.mask(0, 0n), bit(Signal.TERM))
    guest.view.setBigUint64(PAGE_BYTES - 8, bit(Signal.INT), true)
    h.equal("the last bytes", mask(2, PAGE_BYTES - 8, PAGE_BYTES - 8), 0)
  },
  "addresses outside of memory"(h) {
    const { five, guest } = h.world
    const text = "/etc/passwd"
    for (let i = 0; i < text.length; i++) guest.bytes[PAGE_BYTES - text.length + i] = text.charCodeAt(i)
    const at = PAGE_BYTES - text.length
    h.equal("the last bytes", five.stat(AT_CWD, FOLLOW, at, text.length, OUT_AT, STAT_BYTES), 0)
    h.equal("one byte more", five.stat(AT_CWD, FOLLOW, at, text.length + 1, OUT_AT, STAT_BYTES), EFAULT)
    h.equal("a path far away", five.stat(AT_CWD, FOLLOW, -16, 8, OUT_AT, STAT_BYTES), EFAULT)
    h.equal("a length that wraps", five.stat(AT_CWD, FOLLOW, at, -at, OUT_AT, STAT_BYTES), EFAULT)
    h.equal("a result over the end", five.stat(AT_CWD, FOLLOW, at, text.length, PAGE_BYTES - STAT_BYTES + 1, STAT_BYTES), EFAULT)
    h.equal("a result at the end", five.stat(AT_CWD, FOLLOW, at - STAT_BYTES, 0, PAGE_BYTES - STAT_BYTES, STAT_BYTES), ENOENT)
    h.equal("a record of another size", five.stat(AT_CWD, FOLLOW, at, text.length, OUT_AT, 64), EINVAL)
    h.equal("open to the last word", five.open(AT_CWD, FOLLOW, at, text.length, 0, 2, 0, 0, PAGE_BYTES - 4), 0)
    for (let i = 0; i < text.length; i++) guest.bytes[at + i] = text.charCodeAt(i)
    h.equal("open over the end", five.open(AT_CWD, FOLLOW, at, text.length, Open.CREAT, 2, 0, 0, PAGE_BYTES - 3), EFAULT)
    h.equal("only one is open", h.world.kernel.counts().files, USERS.length + 1)
  },
  "answers that another Worker made wrong"(h) {
    h.as(GROUP)
    const { ino } = h.look("/home/u/file")
    h.equal("missing", h.stat("/home/u/later"), -ENOENT)
    h.rename("/home/u/file", "/home/u/later")
    h.equal("the new name", h.look("/home/u/later").ino, ino)
    h.equal("the old name", h.stat("/home/u/file"), -ENOENT)
    h.chmod("/home/u", 0o700)
    h.equal("no search any more", h.stat("/home/u/later"), -EACCES)
    h.chmod("/home/u", 0o750)
    h.equal("again", h.look("/home/u/later").ino, ino)
    h.chmod("/home/u/later", 0o600)
    h.equal("the new mode", h.look("/home/u/later").mode, 0o600)
    h.equal("no read any more", h.open("/home/u/later"), -EACCES)
    h.root("chown", (calls) => calls.files.chown(ROOT_INO, "/home/u/later", USERS[GROUP]!.uid, 1))
    h.equal("the new owner", h.look("/home/u/later").uid, USERS[GROUP]!.uid)
    h.equal("may read it", Math.min(0, h.open("/home/u/later")), 0)
    h.root("chown", (calls) => calls.files.chown(ROOT_INO, "/home/u", 1002, 200))
    h.equal("not the directory's group any more", h.stat("/home/u/later"), -EACCES)
    h.equal("but this one is", h.as(STRANGER).stat("/home/u/later"), 0)
    h.rename("/home/u/pub/deep", "/home/u/deep")
    h.equal("a directory that moved", h.stat("/home/u/pub/deep/er"), -ENOENT)
    h.equal("where it is now", h.stat("/home/u/deep/er"), 0)
    h.as(ROOT)
    h.equal("a link", h.look("/l1").size, 100)
    h.unlink("/l1")
    h.root("symlink", (calls) => calls.symlink(h.task, "/etc/shadow", AT_CWD, "/l1"))
    h.equal("the same link elsewhere", h.look("/l1").size, 10)
    h.equal("and one that leads to it", h.look("/l2").size, 10)
    h.unlink("/etc/shadow")
    h.equal("to nothing", h.stat("/l2"), -ENOENT)
    h.root("write", (calls) => { calls.files.putNow("/etc/passwd", new Uint8Array(7)); return 0 })
    h.equal("a new size", h.look("/etc/passwd").size, 7)
    // The number of a file that is gone is used again.
    h.unlink("/open/b")
    h.root("mkdir", (calls) => calls.mkdir(h.task, AT_CWD, "/open/b", 0o700))
    h.equal("another kind", h.look("/open/b").type, FileType.DIR)
    h.equal("made and gone", h.stat("/open/b/x"), -ENOENT)
    h.root("make", (calls) => { calls.files.putNow("/open/b/x", new Uint8Array(1)); return 0 })
    h.equal("now there", h.stat("/open/b/x"), 0)
    h.equal("not for others", h.as(OWNER).stat("/open/b/x"), -EACCES)
  },
  // A path is looked up without the lock, and what it leads to is opened with it.
  "what changes before the lock is there"(h) {
    if (!answering.isStepped) return
    const { files } = h.world
    const { ino } = h.look("/open/a")
    files.meanwhile = () => h.rename("/open/a", "/open/away")
    h.equal("renamed", h.open("/open/a"), -ENOENT)
    files.meanwhile = () => h.rename("/open/b", "/open/away")
    h.equal("another file under its name", h.open("/open/away"), 0)
    h.equal("not the first one", h.look("/open/away").ino !== ino, true)
    h.as(OWNER)
    h.look("/home/u/pub/deep/er")
    files.meanwhile = () => h.chmod("/home/u/pub", 0)
    h.equal("closed", h.open("/home/u/pub/deep/er"), -EACCES)
    files.meanwhile = () => h.chmod("/home/u/file", 0)
    h.equal("the file closed", h.open("/home/u/file"), -EACCES)
    files.meanwhile = () => h.root("make", (calls) => { calls.files.putNow("/open/born", new Uint8Array(3), 0o666); return 0 })
    h.equal("made by somebody else first", h.open("/open/born", { flags: Open.CREAT, write: true }), 0)
    h.equal("the same file", h.look("/open/born").size, 3)
  },
  "a directory that was removed"(h) {
    h.root("mkdir", (calls) => calls.mkdir(h.task, AT_CWD, "/open/d/gone", 0o777))
    h.root("chdir", (calls) => calls.chdir(h.world.tasks[OWNER]!, "/open/d/gone"))
    h.as(OWNER)
    h.equal("it is empty", h.stat("x"), -ENOENT)
    h.equal("it can be opened", h.open("."), 0)
    h.root("rmdir", (calls) => calls.rmdir(h.task, AT_CWD, "/open/d/gone"))
    h.equal("still there for who works in it", h.look(".").nlink, 0)
    h.equal("its name is gone", h.stat("/open/d/gone"), -ENOENT)
    h.equal("no new file", h.open("x", { flags: Open.CREAT, write: true }), -ENOENT)
    h.equal("none from its descriptor", h.open("x", { dir: 0, flags: Open.CREAT, write: true }), -ENOENT)
    const { calls } = h.world
    h.equal("no new directory", calls.mkdir(h.task, AT_CWD, "x", 0o777), -ENOENT)
    h.equal("no link", calls.symlink(h.task, "y", AT_CWD, "x"), -ENOENT)
    h.equal("no other name", calls.link(h.task, AT_CWD, "/open/a", true, AT_CWD, "x"), -ENOENT)
    h.equal("nothing moves here", calls.rename(h.task, AT_CWD, "/open/a", AT_CWD, "x"), -ENOENT)
  },
  "names that cannot be given or taken"(h) {
    const { calls } = h.world
    const { BUSY, NOTEMPTY } = StoreErrno
    for (const path of ["/", "/open/.", "/open/.."]) {
      h.equal(`unlink ${path}`, calls.unlink(h.task, AT_CWD, path), -EISDIR)
      h.equal(`rename to ${path}`, calls.rename(h.task, AT_CWD, "/open/d", AT_CWD, path), -BUSY)
      h.equal(`rename ${path}`, calls.rename(h.task, AT_CWD, path, AT_CWD, "/open/x"), -BUSY)
      h.equal(`link ${path}`, calls.link(h.task, AT_CWD, "/open/a", true, AT_CWD, path), -EXIST)
      h.equal(`symlink ${path}`, calls.symlink(h.task, "x", AT_CWD, path), -EXIST)
      h.equal(`mkdir ${path}`, calls.mkdir(h.task, AT_CWD, path, 0o777), -EXIST)
    }
    h.equal("rmdir /", calls.rmdir(h.task, AT_CWD, "/"), -BUSY)
    h.equal("rmdir .", calls.rmdir(h.task, AT_CWD, "/open/d/."), -EINVAL)
    h.equal("rmdir ..", calls.rmdir(h.task, AT_CWD, "/open/d/.."), -NOTEMPTY)
  },
  "the same path from other places and for other users"(h) {
    h.equal("a", h.as(OWNER).look("file", { dir: h.open("/home/u") }).size, 9000)
    h.equal("from here", h.stat("file"), -ENOENT)
    h.equal("as a link", h.look("/homel", { nofollow: true }).type, FileType.LINK)
    h.equal("followed", h.look("/homel").type, FT_DIR)
    h.root("chdir", (calls) => calls.chdir(h.world.tasks[OWNER]!, "/home/u"))
    h.equal("after chdir", h.look("file").size, 9000)
    h.equal("as another user", h.as(STRANGER).stat("/home/u/file"), -EACCES)
    h.world.kernel.setProc(h.task.slot, P.Gid, 100)
    h.equal("in another group", h.stat("/home/u/file"), 0)
    h.world.kernel.setProc(h.task.slot, P.Gid, 200)
    h.equal("and back", h.stat("/home/u/file"), -EACCES)
    h.root("unlink", (calls) => calls.unlink(h.task, AT_CWD, "/home/u/file"))
  },
}

/** What is wrong, one line each. */
export function fixedCases(): string[] {
  return Object.entries(cases).flatMap(([name, run]) => [false, true].flatMap((durable) => {
    const hand = new Hand(durable)
    run(hand)
    return hand.wrong.concat(broken(hand.world)).map((text) => `${name}${durable ? " (on disk)" : ""}: ${text}`)
  }))
}
