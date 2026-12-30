/** Calls about the folder with what hardly any C library passes on: wrong addresses, many pieces, long paths, and too much at once. */
import { act as applyAction, LibcOpen } from "../../../../../../kernel/worker/task/spawn.ts"
import "../../../../../../kernel/core-install.ts"
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import * as fs from "node:fs"
import { type FileAction, FileActionKind } from "../../../../../../kernel/abi/calls.ts"
import {
  EBADF,
  EEXIST,
  EFAULT,
  EINVAL,
  EIO,
  EISDIR,
  ENAMETOOLONG,
  ENOTTY,
  ERANGE,
  Open,
  RIGHT_READ,
  SetTime,
  Whence,
} from "../../../../../../kernel/abi/wire.ts"
import { AREA } from "../../../../../../kernel/core/area.ts"
import { Answer } from "../../../../../../kernel/core/shared-numbers.ts"
import { areaOf } from "../../../../../../kernel/core/tables.ts"
import { type Computer, computer } from "../../../../../../kernel/node/folder/computer.ts"
import { CoreInRust, FIRST, SECOND } from "../../../../../../kernel/node/folder/in-rust/core.ts"
import { Left } from "../../../../../../kernel/node/folder/paths.ts"
import { thread } from "../../../../compare/case.ts"
import { type Given, Program } from "../../../../compare/program.ts"
import { Core } from "../../../../core/builds.ts"
import { FOLDER, mountProc } from "../../../../core/outside.ts"
import { Access } from "../../../../../../kernel/tables/layout.ts"
import { LockKeeper } from "../../../../lock-keeper.ts"
import type { RustCore } from "../../../../core.ts"
import { STAT_BYTES } from "../../../../../../kernel/abi/file-calls.ts"
import { Unfinished } from "../../../../../../kernel/worker/task/unfinished.ts"
import { chooseForFile } from "../../../../scene.ts"
import { AT_CWD, makeWorld, OTHER, type World } from "../../../../world.ts"
import { mountIn } from "./in-world.ts"
import { Tree } from "./tree.ts"

const core = await chooseForFile(afterAll)
const TEXT = "0123456789"
const FOLLOW = 1
/** Behind the program's memory, however large that is. */
const NOWHERE = { at: 0xffff_fff0 }
/** Where a program has what it reads. */
const BUFFER = 32768
/** More bytes than are put together before they are written. */
const LONG = 40_000
/** More than the host moves at once, and memory for that. */
const VERY_LONG = 3 * 2 ** 19
const PAGES = 40
/** So many bytes that a program moves count as one more of its calls. */
const BYTES_PER_CALL = 2 ** 14
/** What `readv` takes at most. */
const MOST_PIECES = 1024
const PATH_MAX = 4096
/** Of 40 links that one path may have. */
const MANY_LINKS = 25
/** A descriptor that nobody has yet. */
const CHILDS = 9
const FIONREAD = 0x541b
const TCGETS = 0x5401

let tree: Tree
let world: World
let program: Program
/** What the computer does instead. */
let own: Partial<Computer>
beforeEach(() => {
  tree = new Tree()
  fs.writeFileSync(tree.at("file"), TEXT)
  world = makeWorld()
  own = {}
  mountIn([world], tree, {
    read: (...given) => (own.read ?? computer.read)(...given),
    look: (...given) => (own.look ?? computer.look)(...given),
    create: (...given) => (own.create ?? computer.create)(...given),
    textOf: (...given) => (own.textOf ?? computer.textOf)(...given),
  })
  program = new Program(world, false, new WebAssembly.Memory({ initial: PAGES }))
})
afterEach(() => tree.remove())

const openFile = (path: string, access = Access.Read | Access.Write, oflags = 0): number =>
  world.by.open(world.seat.proc, AT_CWD, `${FOLDER}/${path}`, true, oflags, access, 0, 0o644)
const placeOf = (fd: number): number => world.by.seek(world.seat.proc, fd, 0, Whence.CUR)
const moved = (): string => new TextDecoder().decode(program.moved())
const textAt = (path: string): string => fs.readFileSync(tree.at(path), "utf8")
/** What the last `getcwd` has told: how long the path is, and the path. */
const lengthTold = (): number =>
  new DataView(program.memory.buffer).getUint32(program.outs[1]!, true)
const cwd = (): string =>
  Buffer.from(program.bytes.subarray(program.out, program.out + lengthTold())).toString()
const listOf = (...numbers: readonly number[]): Uint8Array =>
  new Uint8Array(Uint32Array.from(numbers).buffer)

test("each piece goes on where the one before has ended", () => {
  const fd = openFile("file")
  expect([program.readAt(fd, 2, 3, 4), moved()]).toEqual([0, "2345678"])
  expect([program.read(fd, 1, 2), moved(), placeOf(fd)]).toEqual([0, "012", 3])
  expect([program.writeAt(fd, 1, LONG, LONG), program.word()]).toEqual([0, 2 * LONG])
  expect(fs.readFileSync(tree.at("file")).subarray(1)).toEqual(Buffer.from(program.moved()))
  expect(textAt("file")[0]).toBe("0")
})
test("a piece may be longer than what the host moves at once", () => {
  const fd = openFile("file")
  expect([program.writeAt(fd, 1, VERY_LONG), program.word()]).toEqual([0, VERY_LONG])
  const written = Buffer.from(program.moved())
  expect(fs.readFileSync(tree.at("file")).subarray(1)).toEqual(written)
  program.bytes.fill(0, BUFFER)
  expect([program.readAt(fd, 1, VERY_LONG), program.word()]).toEqual([0, VERY_LONG])
  expect(Buffer.from(program.moved())).toEqual(written)
})
test("a read that comes to the end is over, whatever somebody else writes behind it meanwhile", () => {
  const fd = openFile("file")
  own.read = (...given) => {
    const count = computer.read(...given)
    fs.appendFileSync(tree.at("file"), "more")
    return count
  }
  expect([program.read(fd, TEXT.length + 1, 4), moved()]).toEqual([0, TEXT])
})
test("what was read before something goes wrong counts", () => {
  const fd = openFile("file")
  const read = (...pieces: readonly number[]): unknown =>
    program.call("fd_read", fd, listOf(...pieces))
  expect([read(NOWHERE.at, 8, BUFFER, 4), placeOf(fd)]).toEqual([EFAULT, 0])
  let reads = 0
  own.read = (...given) => (reads++ === 0 ? computer.read(...given) : -EIO)
  expect([program.read(fd, 2, 2), moved(), placeOf(fd)]).toEqual([0, "01", 2])
  expect([program.read(fd, 2, 2), placeOf(fd)]).toEqual([EIO, 2])
})
test("nothing moves when the program could not hear of it", () => {
  const fd = openFile("file")
  const piece = listOf(BUFFER, 4)
  expect([program.call("fd_read", fd, piece, NOWHERE), placeOf(fd)]).toEqual([EFAULT, 0])
  expect(program.call("fd_write", fd, piece, NOWHERE)).toBe(EFAULT)
  expect(program.call("fd_seek", fd, 4, Whence.SET, NOWHERE)).toBe(EFAULT)
  expect([textAt("file"), placeOf(fd)]).toEqual([TEXT, 0])
  expect(program.call("fd_filestat_get", fd, NOWHERE)).toBe(EFAULT)
  const whole = { ...NOWHERE, length: STAT_BYTES }
  expect(program.call("fd_filestat_ext", fd, whole)).toBe(EFAULT)
  expect(program.call("path_filestat_ext", AT_CWD, FOLLOW, FOLDER, whole)).toBe(EFAULT)
  const rights = 1n << 6n
  const path = `${FOLDER}/new`
  const opens = program.call("path_open", AT_CWD, 0, path, Open.CREAT, rights, 0n, 0, NOWHERE)
  expect([opens, fs.existsSync(tree.at("new"))]).toEqual([EFAULT, false])
})
test("a link says nothing to an address behind the memory", () => {
  tree.link("file", "link")
  const read = (to: Given): unknown =>
    program.call("path_readlink", AT_CWD, `${FOLDER}/link`, to, undefined)
  expect(read({ ...NOWHERE, length: 4 })).toBe(EFAULT)
  expect([read(4), lengthTold()]).toEqual([0, 4])
})
test("a call takes as many pieces as Linux does", () => {
  const fd = openFile("file")
  const ones = (count: number): readonly number[] => Array.from({ length: count }, () => 1)
  expect([program.read(fd, ...ones(MOST_PIECES)), moved()]).toEqual([0, TEXT])
  expect([program.readAt(fd, 0, ...ones(MOST_PIECES + 1))]).toEqual([EINVAL])
})
test.each([
  ["", false],
  [", with another thread", true],
])(
  "a directory has nothing to read, also for who wants no bytes, and a list without bytes reads none%s",
  (_, isThreaded) => {
    // Whoever isn't alone looks once more, with the lock.
    if (isThreaded) thread(program)
    const fd = openFile("a", Access.Read)
    const read = [program.read(fd, 4), program.read(fd, 0), program.read(fd, 0, 0)]
    expect(read).toEqual([EISDIR, EISDIR, 0])
    const readAt = [program.readAt(fd, 0, 4), program.readAt(fd, 0, 0), program.readAt(fd, 0, 0, 0)]
    // The core in TypeScript asks the directory all the same.
    expect(readAt).toEqual([EISDIR, EISDIR, core === Core.TYPESCRIPT ? EISDIR : 0])
    const file = openFile("file")
    expect([program.read(file, 0), program.readAt(file, 0, 0)]).toEqual([0, 0])
    expect([program.readAt(file, 1, 2), moved()]).toEqual([0, TEXT.slice(1, 3)])
  },
)
test.if(core !== Core.TYPESCRIPT)(
  "a file says how much of it is left to read, and is no terminal",
  () => {
    const fd = openFile("file")
    const ask = (asked: number): unknown => program.call("tty_ioctl", fd, asked)
    expect([ask(FIONREAD), program.word()]).toEqual([0, TEXT.length])
    expect(program.read(fd, 4)).toBe(0)
    expect([ask(FIONREAD), program.word()]).toEqual([0, TEXT.length - 4])
    expect(ask(TCGETS)).toBe(-ENOTTY)
    const onlyName = openFile("file", Access.Read, Open.PATH)
    expect(program.call("tty_ioctl", onlyName, FIONREAD)).toBe(-EBADF)
  },
)
test("times that make no sense and sizes below 0 change nothing", () => {
  const fd = openFile("file")
  const path = `${FOLDER}/file`
  fs.utimesSync(tree.at("file"), 1, 1)
  const both = SetTime.MTIME | SetTime.MTIME_NOW
  const calls: readonly (readonly [string, ...Given[]])[] = [
    ["fd_filestat_set_times", fd, 0n, 0n, both],
    ["path_filestat_set_times", AT_CWD, FOLLOW, path, 0n, 0n, both],
    ["fd_filestat_set_size", fd, -1n],
    ["path_truncate", AT_CWD, path, -1n],
  ]
  for (const [name, ...given] of calls)
    expect([name, program.call(name, ...given)]).toEqual([name, EINVAL])
  expect([fs.statSync(tree.at("file")).mtimeMs, textAt("file")]).toEqual([1000, TEXT])
})
test("a program hears how long the path of its directory is, also when it has no room for that", () => {
  const { by, seat } = world
  const path = `${FOLDER}/a/b`
  expect(by.chdir(seat.proc, path)).toBe(0)
  expect([program.call("getcwd", path.length - 1), lengthTold()]).toEqual([ERANGE, path.length])
  expect([program.call("getcwd", path.length), lengthTold()]).toEqual([0, path.length])
  expect(cwd()).toBe(path)
  expect(program.call("getcwd", { at: BUFFER, length: path.length }, NOWHERE)).toBe(EFAULT)
})
test("a path is as long as all that is left of it, with what its links say", () => {
  const { by, seat } = world
  const { proc } = seat
  const [half, whole] = ["./".repeat(PATH_MAX / 4), "./".repeat(PATH_MAX / 2 - 100)]
  // Into the folder, and out of it.
  expect(by.symlink(proc, `${FOLDER}/${whole}`, AT_CWD, "/open/in")).toBe(0)
  tree.link(`/open/${whole}`, "out")
  const enter = (path: string): number => by.chdir(proc, path)
  expect([enter("/open/in/a"), enter(`${FOLDER}/out/d`)]).toEqual([0, 0])
  const long = [enter(`/open/in/${half}a`), enter(`${FOLDER}/out/${half}d`)]
  // In TypeScript only a path that leaves the folder is measured again.
  expect(long).toEqual([core === Core.TYPESCRIPT ? 0 : -ENAMETOOLONG, -ENAMETOOLONG])
})
test.if(core !== Core.TYPESCRIPT)(
  "a path that is longer than its place in the core's memory is not written there",
  () => {
    const rust = world.kernel.core as RustCore
    const area = areaOf(rust.modules, rust.around.at, rust.worker)
    const before = area.slice()
    const inFolder = new CoreInRust(rust)
    const leave = (bytes: number): number => inFolder.leave(SECOND, new Left("x".repeat(bytes), 0))
    expect(leave(AREA.LONGEST_PATH + 1)).toBe(-ENAMETOOLONG)
    expect(Buffer.compare(area, before)).toBe(0)
    expect(leave(AREA.LONGEST_PATH)).toBe(SECOND.goesOn)
  },
)
test("what one call has found out counts for no other one", () => {
  const { by, root, seat } = world
  const { proc } = seat
  mountProc(root)
  tree.link("file", "link")
  tree.link(`/open/link${MANY_LINKS - 1}`, "out")
  // The first one asks what an open file is called, and the second one what a link says.
  const names = [`/proc/self/fd/${openFile("file")}`, `${FOLDER}/link`]
  expect(names.map((path) => by.readlink(proc, AT_CWD, path))).toEqual([`${FOLDER}/file`, "file"])
  for (let i = 0; i < MANY_LINKS; i++)
    expect(by.symlink(proc, i === 0 ? "/open" : `link${i - 1}`, AT_CWD, `/open/link${i}`)).toBe(0)
  const directory = openFile(".", Access.Read)
  const enter = (from: number, path: string): number =>
    by.open(proc, from, path, true, 0, Access.Read, 0, 0)
  expect(enter(AT_CWD, `/open/link${MANY_LINKS - 1}/d`)).toBeGreaterThan(directory)
  expect(enter(directory, "out/d")).toBeGreaterThan(directory)
})
test.if(core !== Core.TYPESCRIPT)(
  "a call that is left to TypeScript is not about the folder, wherever the one before it has led",
  () => {
    const { by, kernel, seat } = world
    const { proc } = seat
    const rust = kernel.core as RustCore
    const inFolder = new CoreInRust(rust)
    const come = (): readonly boolean[] =>
      [FIRST, SECOND].map((side) => inFolder.arrivedAt(proc.slot, side) !== undefined)
    expect(by.rename(proc, AT_CWD, `${FOLDER}/file`, AT_CWD, `${FOLDER}/moved`)).toBe(0)
    expect(come()).toEqual([true, true])
    // The core makes all calls itself by now that can have a path, so here one says that it doesn't.
    const leaves = { ...rust.kernel, bind: () => Answer.NOT_HERE }
    kernel.core = Object.create(rust, { kernel: { value: leaves } }) as RustCore
    expect(program.call("bind", CHILDS, new Uint8Array(2))).toBe(EBADF)
    expect(come()).toEqual([false, false])
  },
)
test.if(core !== Core.TYPESCRIPT)(
  "a call in the folder counts like any other one of its program, and many bytes as more of them",
  () => {
    const fd = openFile("file")
    const rust = world.kernel.core as RustCore
    const spend = rust.spend.bind(rust)
    let spent = 0
    rust.spend = (calls) => {
      spent += calls
      spend(calls)
    }
    const spentBy = (call: () => unknown): number => {
      spent = 0
      expect(call()).toBe(0)
      return spent
    }
    expect(spentBy(() => program.call("path_access", AT_CWD, `${FOLDER}/file`, 0, FOLLOW))).toBe(1)
    expect(spentBy(() => program.call("fd_tell", fd))).toBe(1)
    expect(spentBy(() => program.writeAt(fd, 0, VERY_LONG))).toBe(1 + VERY_LONG / BYTES_PER_CALL)
  },
)
test("a directory that has no name any more is gone once its process works in the folder", () => {
  const { by, root, seat } = world
  const { proc } = seat
  root.mkdir("/gone")
  const gone = root.look("/gone")
  const row = world.rowOf(gone)
  expect([by.chdir(proc, "/gone"), root.rmdir("/gone"), world.rowOf(gone)]).toEqual([0, 0, row])
  expect(by.chdir(proc, FOLDER)).toBe(0)
  expect(() => world.rowOf(gone)).toThrow("has no row")
})
test.if(core !== Core.TYPESCRIPT)(
  "a path that has left the folder arrives also when its call has to wait for the lock and begins anew",
  () => {
    const { by, kernel, seat } = world
    const { proc } = seat
    // The link of the tables is written over what was left of the path.
    expect(by.symlink(proc, "/home/u", AT_CWD, "/open/link")).toBe(0)
    tree.link("/open/link/file", "out")
    const lock = new LockKeeper(kernel, OTHER)
    let [reads, waits] = [0, 0]
    own.textOf = (...given) => {
      if (reads++ === 0) lock.take()
      return computer.textOf(...given)
    }
    kernel.awaitLock = () => {
      lock.drop()
      waits++
    }
    const fd = openFile("out", Access.Read)
    expect(fd).toBeGreaterThanOrEqual(0)
    expect([waits, reads]).toEqual([1, 2])
    expect(by.fstat(proc, fd)).toEqual(by.stat(proc, AT_CWD, "/home/u/file", true))
  },
)
test("a program that says it will write needs no right for that", () => {
  const how = [FOLLOW, `${FOLDER}/file`, Open.WRITE_INTENT, BigInt(RIGHT_READ), 0n, 0] as const
  expect(program.call("path_open", AT_CWD, ...how)).toBe(0)
  expect([program.write(program.word(), 1), program.word()]).toEqual([0, 1])
})
test("a file that somebody makes at the same moment is opened, unless it has to be new", () => {
  own.create = (...given) => {
    fs.writeFileSync(tree.at(given[1]), "theirs")
    return computer.create(...given)
  }
  expect(openFile("new", Access.Read, Open.CREAT)).toBeGreaterThanOrEqual(0)
  expect(openFile("other", Access.Read, Open.CREAT | Open.EXCL)).toBe(-EEXIST)
  expect([textAt("new"), textAt("other")]).toEqual(["theirs", "theirs"])
})
test("a child that runs no program yet opens files of the folder and works there", () => {
  const { by, calls, seat } = world
  const { proc } = seat
  const act = (action: FileAction): number =>
    applyAction(calls, proc, action, new Unfinished(proc.slot))
  let isMade = false
  // Somebody else makes the file at the same moment. The child has not said that it has to be new.
  own.create = (...given) => {
    if (!isMade) fs.writeFileSync(tree.at("new"), "theirs")
    isMade = true
    return computer.create(...given)
  }
  const oflags = LibcOpen.WRITE | (Open.CREAT << LibcOpen.OFLAGS_SHIFT)
  const opens = { kind: FileActionKind.OPEN, path: `${FOLDER}/new`, oflags, mode: 0o600 } as const
  expect(act({ ...opens, fd: CHILDS })).toBe(CHILDS)
  expect(by.write(proc, CHILDS, Buffer.from("own"))).toBe(3)
  expect([isMade, textAt("new")]).toEqual([true, "ownirs"])
  const directory = openFile("a/b", Access.Read)
  expect(act({ kind: FileActionKind.FCHDIR, fd: directory })).toBe(0)
  expect([program.call("getcwd", PATH_MAX), cwd()]).toEqual([0, `${FOLDER}/a/b`])
  expect(act({ kind: FileActionKind.CHDIR, path: "../.." })).toBe(0)
  expect([program.call("getcwd", PATH_MAX), cwd()]).toEqual([0, FOLDER])
})
test("what goes wrong in the host itself reaches whoever runs the program", () => {
  const fd = openFile("file")
  own.look = () => {
    throw new Error("the host is wrong")
  }
  expect(() => program.call("fd_filestat_get", fd)).toThrow("the host is wrong")
  own = {}
  expect(program.call("fd_filestat_get", fd)).toBe(0)
})
