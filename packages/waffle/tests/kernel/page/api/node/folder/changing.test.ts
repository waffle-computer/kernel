/** What a program's change of the folder does when the computer refuses it, or when somebody else changes the same thing meanwhile. */
import { setProcessWord } from "../../../../processes.ts"
import "../../../../../../kernel/core-install.ts"
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import * as fs from "node:fs"
import { EAGAIN, EFBIG, EOVERFLOW } from "../../../../../../core/control/errno.ts"
import {
  EACCES,
  EBADF,
  EBUSY,
  EDQUOT,
  EEXIST,
  EINVAL,
  EIO,
  EISDIR,
  ELOOP,
  EMFILE,
  ENFILE,
  ENOENT,
  ENOSPC,
  ENOTEMPTY,
  ENOTSUP,
  EPERM,
  EROFS,
  EXDEV,
  FdFlag,
  FT_DIR,
  FT_FILE,
  Open,
  Whence,
} from "../../../../../../kernel/abi/wire.ts"
import { type Computer, computer, For } from "../../../../../../kernel/node/folder/computer.ts"
import type { Table } from "../../../../../../kernel/node/folder/table.ts"
import { Program } from "../../../../compare/program.ts"
import { Core } from "../../../../core/builds.ts"
import { FOLDER } from "../../../../core/outside.ts"
import { Access, F, FILE_BASE, FileKind, P } from "../../../../../../kernel/tables/layout.ts"
import { LockMode } from "../../../../../../kernel/tables/file-locks.ts"
import { MAX_FILES } from "../../../../core.ts"
import { chooseForFile } from "../../../../scene.ts"
import { AT_CWD, makeWorld, newWorker, OTHER, type World } from "../../../../world.ts"
import { mountIn } from "./in-world.ts"
import { filesIn, INSIDE, openIn, SECRET, Tree } from "./tree.ts"

const core = await chooseForFile(afterAll)
const BOTH = Access.Read | Access.Write
const NEW = Open.CREAT | Open.EXCL
/** Everything is taken away from what the user of this process makes. */
const WHOLE_MASK = 0o777
const SHORT = 3
/** Has the rows of the table that no program needs. */
const THREAD = 1
/** Where a program has what it writes. */
const PIECES = 32768
/** Where `fd_fdstat_get` tells the flags, behind the type. */
const FLAGS_AT = 2
/** Where a file ends at the latest, on Linux. */
const LAST_BYTE = 2n ** 63n - 1n
/** What `fd_lock` can do: take a lock for the process, or for the open file. */
const SetLock = { OF_PROCESS: 1, OF_FILE: 4 } as const
/** Nobody whom the mount's owner knows. */
const STRANGER = 1002
let tree: Tree
let table: Table
let world: World
/** Another Worker with a thread of the same process, for what happens in the middle of a call. */
let other: World
/** What the computer does instead, by the names of its calls. */
let own: Partial<Computer>
let opened: readonly string[]
/** Asks `own` anew for each call. */
const changeable = Object.fromEntries(
  Object.keys(computer).map((name) => [name, (...given: unknown[]) => callOf(name)(...given)]),
) as Partial<Computer>
const callOf = (name: string): ((...given: unknown[]) => unknown) =>
  ({ ...computer, ...own })[name as keyof Computer] as (...given: unknown[]) => unknown
const mask = process.umask()

beforeEach(() => {
  tree = new Tree()
  world = makeWorld()
  other = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
  own = {}
  table = mountIn([world, other], tree, changeable)
  opened = openIn(tree)
})
afterEach(() => {
  process.umask(mask)
  tree.remove()
})

interface Asked {
  readonly oflags?: number
  readonly access?: number
  readonly fdflags?: number
  readonly mode?: number
}
const openFile = (
  path: string,
  { oflags = 0, access = BOTH, fdflags = 0, mode = 0o666 }: Asked = {},
  { by, seat } = world,
): number => by.open(seat.proc, AT_CWD, `${FOLDER}/${path}`, true, oflags, access, fdflags, mode)
const write = (fd: number, text: string, { by, seat } = world): number =>
  by.write(seat.proc, fd, Buffer.from(text))
const placeOf = (fd: number, { by, seat } = world): number => by.seek(seat.proc, fd, 0, Whence.CUR)
const close = (fd: number, { by, seat } = world): number => by.close(seat.proc, fd)
const mkdir = (path: string, mode: number): number =>
  world.by.mkdir(world.seat.proc, AT_CWD, `${FOLDER}/${path}`, mode)
/** `writev`, as a program makes it. */
function writePieces(fd: number, pieces: readonly string[]): unknown {
  const program = new Program(world, false)
  const list: number[] = []
  let from = PIECES
  for (const piece of pieces) {
    const bytes = Buffer.from(piece)
    program.bytes.set(bytes, from)
    list.push(from, bytes.length)
    from += bytes.length
  }
  return program.call("fd_write", fd, new Uint8Array(Uint32Array.from(list).buffer))
}
const textAt = (path: string): string => fs.readFileSync(tree.at(path), "utf8")
const modeAt = (path: string): number => fs.statSync(tree.at(path)).mode & 0o7777
/** Does `first` once, right before the computer makes the call. */
function before<Name extends keyof Computer>(name: Name, first: () => void): void {
  const call = computer[name] as (...given: unknown[]) => unknown
  const instead = (...given: unknown[]): unknown => {
    own = {}
    first()
    return call(...given)
  }
  own = { [name]: instead }
}

test("a new file has the mode that its program wants, whatever the mask of this process's user", () => {
  process.umask(WHOLE_MASK)
  const file = openFile("new", { oflags: NEW })
  const directory = mkdir("all", 0o1777)
  process.umask(mask)
  expect([file >= 0, directory]).toEqual([true, 0])
  expect([modeAt("new"), modeAt("all")]).toEqual([0o644, 0o1755])
})
test("whoever makes a file nobody may use can use it", () => {
  const file = openFile("new", { oflags: NEW, fdflags: FdFlag.APPEND, mode: 0 })
  expect(write(file, "text")).toBe(4)
  expect([modeAt("new"), openFile("a/file", { mode: 0 }) >= 0]).toEqual([0, true])
  fs.chmodSync(tree.at("new"), 0o600)
  expect(textAt("new")).toBe("text")
})
test("what a directory's own rules take away from everything new in it stays away", () => {
  process.umask(0o022)
  // As with a default ACL that lets in nobody but the owner.
  own = {
    create: (directory, name, flags, mode) => computer.create(directory, name, flags, mode & 0o700),
    mkdir: (directory, name, mode) => computer.mkdir(directory, name, mode & 0o700),
  }
  expect([openFile("new", { oflags: NEW }) >= 0, mkdir("dir", 0o777)]).toEqual([true, 0])
  expect([modeAt("new"), modeAt("dir")]).toEqual([0o600, 0o700])
})
test("a file system without modes keeps nobody from making files", () => {
  own = { setMode: () => -EPERM }
  process.umask(WHOLE_MASK)
  const file = openFile("new", { oflags: NEW })
  const directory = mkdir("dir", 0o777)
  process.umask(mask)
  expect([write(file, "text"), directory]).toEqual([4, 0])
  // Otherwise nobody can remove it.
  fs.chmodSync(tree.at("dir"), 0o700)
})
test("a link that somebody puts where a file is about to be made leads nobody to what it means", () => {
  const plant = (): void => tree.link(`${tree.outside}/file`, "new")
  before("create", plant)
  expect(openFile("new", { oflags: NEW })).toBe(-EEXIST)
  fs.unlinkSync(tree.at("new"))
  before("create", plant)
  // It is looked for again, and the program has no such file of its own.
  expect(openFile("new", { oflags: Open.CREAT | Open.TRUNC })).toBe(-ENOENT)
  expect(fs.readFileSync(`${tree.outside}/file`, "utf8")).toBe(SECRET)
  expect(openIn(tree)).toEqual(opened)
})
test("a file that somebody else makes at the same moment is opened, unless it has to be new", () => {
  const plant = (): void => fs.writeFileSync(tree.at("new"), "theirs")
  before("create", plant)
  expect(openFile("new", { oflags: NEW })).toBe(-EEXIST)
  fs.unlinkSync(tree.at("new"))
  before("create", plant)
  const file = openFile("new", { oflags: Open.CREAT })
  expect(write(file, "own")).toBe(3)
  expect(textAt("new")).toBe("ownirs")
})
test("what somebody puts in the place of a new directory gets nothing of its mode", () => {
  const madeAnd = (plant: () => void): Partial<Computer> => ({
    mkdir(directory, name, mode) {
      const errno = computer.mkdir(directory, name, mode)
      fs.rmdirSync(tree.at(name))
      plant()
      return errno
    },
  })
  fs.chmodSync(tree.outside, 0o700)
  own = madeAnd(() => tree.link(tree.outside, "link"))
  expect(mkdir("link", 0o777)).toBe(0)
  own = madeAnd(() => fs.writeFileSync(tree.at("text"), "", { mode: 0o600 }))
  // Under this mask a new directory would have just the mode of that file.
  process.umask(0o177)
  expect(mkdir("text", 0o777)).toBe(0)
  process.umask(mask)
  expect([fs.statSync(tree.outside).mode & 0o777, modeAt("text")]).toEqual([0o700, 0o600])
  expect(openIn(tree)).toEqual(opened)
})
test("a new directory passes on the group that it has from the one above", () => {
  fs.chmodSync(tree.top, 0o2755)
  process.umask(WHOLE_MASK)
  const made = mkdir("new", 0o755)
  process.umask(mask)
  expect([made, modeAt("new")]).toEqual([0, 0o2755])
})
test("nobody asks the computer to change a link's mode, which some systems take for its file's", () => {
  let asked = 0
  own = { setMode: () => asked++ }
  tree.link(`${tree.outside}/file`, "link")
  const { by, seat } = world
  const given = [AT_CWD, `${FOLDER}/link`, 0, 0o600] as const
  const answer = by.call(seat.proc, "path_filestat_set_mode", ...given)
  expect([answer, asked]).toEqual([-ENOTSUP, 0])
})
test("somebody who may not write a file can't empty it, nor learn names where he may not look", () => {
  const { by, kernel, seat } = world
  const { proc } = seat
  fs.chmodSync(tree.at("file"), 0o644)
  fs.chmodSync(tree.at("a"), 0o766)
  setProcessWord(kernel, proc.home, P.Uid, STRANGER)
  setProcessWord(kernel, proc.home, P.Gid, STRANGER)
  expect(openFile("file", { oflags: Open.TRUNC, access: Access.Read })).toBe(-EACCES)
  expect(textAt("file")).toBe(INSIDE)
  const unlink = (path: string): number => by.unlink(proc, AT_CWD, `${FOLDER}/${path}`)
  expect([mkdir("a/b", 0o777), unlink("a/none")]).toEqual([-EACCES, -EACCES])
  // Dots are no name that anybody could take away, so nobody is asked for a right.
  fs.chmodSync(tree.at("a"), 0o755)
  expect(unlink("a/..")).toBe(-EISDIR)
})
test("no name of a directory that has another one ever reaches the computer", () => {
  const reached: string[] = []
  const isDots = (given: unknown): boolean => typeof given === "string" && /^\.\.?\/*$/.test(given)
  own = Object.fromEntries(
    Object.entries(computer).map(([name, call]) => [
      name,
      (...given: unknown[]) => {
        if (given.some(isDots)) reached.push(name)
        return (call as (...given: unknown[]) => unknown)(...given)
      },
    ]),
  ) as Partial<Computer>
  const { by, seat } = world
  const { proc } = seat
  const at = (path: string): string => `${FOLDER}/${path}`
  const link = (from: string, to: string): number =>
    by.link(proc, AT_CWD, at(from), false, AT_CWD, at(to))
  const rename = (from: string, to: string): number =>
    by.rename(proc, AT_CWD, at(from), AT_CWD, at(to))
  const answers = (path: string): readonly number[] => [
    mkdir(path, 0o777),
    by.symlink(proc, "text", AT_CWD, at(path)),
    link("file", path),
    link(path, "new"),
    by.rmdir(proc, AT_CWD, at(path)),
    by.unlink(proc, AT_CWD, at(path)),
    rename(path, "new"),
    rename("file", path),
  ]
  const right = (removed: number): readonly number[] =>
    [EEXIST, EEXIST, EEXIST, EPERM, removed, EISDIR, EBUSY, EBUSY].map((errno) => -errno)
  for (const path of ["a/.", "a/./", "."]) expect(answers(path)).toEqual(right(EINVAL))
  for (const path of ["a/..", "a/../", ".."]) expect(answers(path)).toEqual(right(ENOTEMPTY))
  expect(reached).toEqual([])
})
test("a slash behind a name counts also when the path leads out of the folder again", () => {
  const { by, seat } = world
  const symlink = (path: string): number => by.symlink(seat.proc, "text", AT_CWD, path)
  const answers = ["/open/not-yet/", `${FOLDER}/../not-yet/`, `${FOLDER}/../not-yet`].map(symlink)
  expect(answers).toEqual([-ENOENT, -ENOENT, 0])
})
for (const readOnly of [false, true]) {
  test.if(core !== Core.TYPESCRIPT)(
    `link from the store checks the mounted destination before crossing devices (readOnly=${readOnly})`,
    () => {
      table.mounted({ ...table.mountedAs, readOnly })
      const { by, seat } = world
      const link = (name: string) =>
        by.link(seat.proc, AT_CWD, "/open/a", false, AT_CWD, `${FOLDER}/${name}`)
      expect([link("unused/"), link("unused"), link("file/")]).toEqual([
        -ENOENT,
        readOnly ? -EROFS : -EXDEV,
        -EEXIST,
      ])
      expect(fs.existsSync(tree.at("unused"))).toBe(false)
    },
  )
}
test("both paths of a call can lead out of the folder, and in again", () => {
  const { by, seat } = world
  const { proc } = seat
  const [around, back] = [`${FOLDER}/..`, `${FOLDER}/../d`]
  const move = (from: string, to: string): number => by.rename(proc, AT_CWD, from, AT_CWD, to)
  const link = (from: string, to: string): number => by.link(proc, AT_CWD, from, false, AT_CWD, to)
  close(by.open(proc, AT_CWD, "/open/one", true, NEW, BOTH, 0, 0o666))
  expect([move(`${around}/one`, `${around}/two`), link(`${around}/two`, `${around}/one`)]).toEqual([
    0, 0,
  ])
  expect([move(`${back}/file`, `${back}/a/new`), link(`${back}/a/new`, `${back}/file`)]).toEqual([
    0, 0,
  ])
  expect(textAt("file")).toBe(INSIDE)
  // Only one of them ends in the folder, or none leads anywhere.
  const [inside, outside, missing] = [`${back}/file`, `${around}/one`, `${around}/none`]
  for (const call of [move, link]) {
    const existing = call === link && core !== Core.TYPESCRIPT ? -EEXIST : -EXDEV
    expect([call(inside, outside), call(outside, inside)]).toEqual([existing, existing])
    expect(call(outside, `${back}/unused`)).toBe(-EXDEV)
    expect(call(missing, outside)).toBe(-ENOENT)
  }
  // As on Linux, `rename` compares the disks of both directories before it looks for the names, and `link` looks for the first one before.
  // The core in TypeScript compares the disks first for both.
  const ofLink = core === Core.TYPESCRIPT ? -EXDEV : -ENOENT
  expect([move(missing, inside), link(missing, inside)]).toEqual([-EXDEV, ofLink])
})
test("two paths that go in and out for ever end as one that does", () => {
  const { by, seat } = world
  const { proc } = seat
  const turns = `${FOLDER}/round/file`
  tree.link(`${FOLDER}/../d/round`, "round")
  const answers = [
    by.rename(proc, AT_CWD, turns, AT_CWD, turns),
    by.rename(proc, AT_CWD, `${FOLDER}/file`, AT_CWD, turns),
    by.rename(proc, AT_CWD, turns, AT_CWD, "/open/new"),
    by.unlink(proc, AT_CWD, turns),
  ]
  expect(answers).toEqual([-ELOOP, -ELOOP, -ELOOP, -ELOOP])
})
test("a file that is open for neither reading nor writing can't be cut, as in the kernel's files", () => {
  const { by, seat } = world
  const cut = (dir: string): number => {
    const oflags = Open.CREAT
    const fd = by.open(seat.proc, AT_CWD, `${dir}/file`, true, oflags, 0, 0, 0o666)
    return by.truncate(seat.proc, fd, 1)
  }
  expect([cut(FOLDER), cut("/open")]).toEqual([-EINVAL, -EINVAL])
  expect(textAt("file")).toBe(INSIDE)
})
test("no size below 0 empties a file, also when no C library has looked at it first", () => {
  const { by, seat } = world
  const ownPath = "/open/own"
  const own = by.open(seat.proc, AT_CWD, ownPath, true, Open.CREAT, BOTH, 0, 0o666)
  const file = openFile("file")
  for (const size of [-1, Number.MIN_SAFE_INTEGER, -(2 ** 63)]) {
    const byNumber = [own, file].map((fd) => by.truncate(seat.proc, fd, size))
    const byPath = [ownPath, `${FOLDER}/file`].map((path) =>
      by.call(seat.proc, "path_truncate", AT_CWD, path, size),
    )
    expect(byNumber.concat(byPath)).toEqual([-EINVAL, -EINVAL, -EINVAL, -EINVAL])
  }
  expect(textAt("file")).toBe(INSIDE)
})
test("a process that can have no more descriptors makes no file and empties none", () => {
  const { kernel, seat } = world
  const first = openFile("file")
  const held = openIn(tree)
  setProcessWord(kernel, seat.proc.home, P.FileLimit, first + 1)
  expect(openFile("new", { oflags: Open.CREAT })).toBe(-EMFILE)
  expect(openFile("a/file", { oflags: Open.TRUNC })).toBe(-EMFILE)
  expect([fs.existsSync(tree.at("new")), textAt("a/file")]).toEqual([false, INSIDE])
  expect(openIn(tree)).toEqual(held)
})
test("so it is when no more files can be open in the whole system, or in the folder", () => {
  const { words } = world.kernel
  const kinds = Array.from(
    { length: MAX_FILES },
    (_, file) => FILE_BASE + file * F.WORDS + F.Kind,
  ).filter((at) => words[at] === FileKind.Free)
  const tries = (): readonly number[] => [
    openFile("new", { oflags: Open.CREAT }),
    openFile("a/file", { oflags: Open.TRUNC }),
  ]
  for (const at of kinds) words[at] = FileKind.Regular
  expect(tries()).toEqual([-ENFILE, -ENFILE])
  for (const at of kinds) words[at] = FileKind.Free
  while (table.take(THREAD) >= 0);
  expect(tries()).toEqual([-ENFILE, -ENFILE])
  expect([fs.existsSync(tree.at("new")), textAt("a/file")]).toEqual([false, INSIDE])
  expect(openIn(tree)).toEqual(opened)
})
test("the kernel knows of what type an open file is, and how a program has opened it", () => {
  const program = new Program(world, false)
  const told = (fd: number): readonly number[] => {
    expect(program.call("fd_fdstat_get", fd)).toBe(0)
    const at = new DataView(program.memory.buffer, program.out)
    return [at.getUint8(0), at.getUint16(FLAGS_AT, true)]
  }
  const file = openFile("file", { fdflags: FdFlag.APPEND })
  const directory = openFile("a", { access: Access.Read, oflags: Open.DIRECTORY })
  expect([told(file), told(directory)]).toEqual([
    [FT_FILE, FdFlag.APPEND],
    [FT_DIR, 0],
  ])
  expect(world.by.setFlags(world.seat.proc, file, FdFlag.NONBLOCK)).toBe(0)
  expect(told(file)).toEqual([FT_FILE, FdFlag.NONBLOCK])
})
test("a lock from the position or from the end is on the bytes that are meant when it is taken", () => {
  const { by, seat } = world
  const program = new Program(world, false)
  const [first, second] = [openFile("file"), openFile("file")]
  expect(by.seek(seat.proc, first, SHORT, Whence.SET)).toBe(SHORT)
  const lock = (whence: Whence, start: number | bigint, length: number): unknown =>
    program.call("fd_lock", first, SetLock.OF_PROCESS, LockMode.WRITE, whence, start, length)
  expect([lock(Whence.CUR, -1, 1), lock(Whence.END, -1, 0)]).toEqual([0, 0])
  expect([lock(Whence.CUR, -SHORT - 1, 1), lock(Whence.END, -INSIDE.length - 1, 0)]).toEqual([
    EINVAL,
    EINVAL,
  ])
  expect(lock(Whence.END, LAST_BYTE, 1)).toBe(EOVERFLOW)
  const isTaken = (at: number): boolean =>
    program.call("fd_lock", second, SetLock.OF_FILE, LockMode.READ, Whence.SET, at, 1) === EAGAIN
  const bytes = Array.from({ length: INSIDE.length + 2 }, (_, at) => at)
  expect(bytes.filter(isTaken)).toEqual([
    SHORT - 1,
    INSIDE.length - 1,
    INSIDE.length,
    INSIDE.length + 1,
  ])
})
test("a file that the computer refuses to make or to open leaves no descriptor", () => {
  const next = openFile("a/file")
  expect(close(next)).toBe(0)
  const held = openIn(tree)
  own = { create: () => -ENOSPC, openData: () => -EIO }
  expect(openFile("new", { oflags: Open.CREAT })).toBe(-ENOSPC)
  expect(openFile("file")).toBe(-EIO)
  expect(openIn(tree)).toEqual(held)
  own = {}
  expect(openFile("file")).toBe(next)
})
test("a folder that can't be looked at answers with the computer's error", () => {
  own = { look: () => -EIO }
  expect([openFile("file"), mkdir("new", 0o777)]).toEqual([-EIO, -EIO])
  own = {}
  expect(openFile("file")).toBeGreaterThanOrEqual(0)
})
test("a file is written where it was when the computer doesn't open it once more for the end", () => {
  const { by, seat } = world
  const file = openFile("file")
  own = { openData: () => -EACCES }
  expect(by.setFlags(seat.proc, file, FdFlag.APPEND)).toBe(-EACCES)
  own = {}
  expect([write(file, "X"), textAt("file")]).toEqual([1, "Xnside"])
})
test("a descriptor that a program guesses is of no use before its file is open", () => {
  const next = openFile("file")
  expect(close(next)).toBe(0)
  const answers: number[] = []
  before("create", () =>
    answers.push(write(next, "x", other), placeOf(next, other), close(next, other)),
  )
  expect(openFile("new", { oflags: NEW })).toBe(next)
  expect(answers).toEqual([-EBADF, -EBADF, 0])
  // Whoever closes it means it.
  expect(write(next, "x")).toBe(-EBADF)
  expect(textAt("new")).toBe("")
})
test("what a program has closed is closed on the computer, also before it was open", () => {
  const next = openFile("file")
  expect(close(next)).toBe(0)
  expect(openIn(tree)).toEqual(opened)
  before("create", () => close(next, other))
  expect(openFile("new", { oflags: NEW })).toBe(next)
  expect(openIn(tree)).toEqual(opened)
})
test.each([
  ["the first", [-ENOSPC, 0], -ENOSPC],
  ["the second", [0, -EDQUOT], -EDQUOT],
  ["both", [-EIO, -ENOSPC], -EIO],
] as const)(
  "a program hears it when the computer closes %s descriptor of its file with an error, and both are gone",
  (_, errnos, heard) => {
    const file = openFile("file")
    // For writes at the end it gets a second one.
    expect(world.by.setFlags(world.seat.proc, file, FdFlag.APPEND)).toBe(0)
    const both = filesIn(tree).slice(opened.length)
    const closed: number[] = []
    own = { close: (one) => computer.close(one) || errnos[closed.push(one) - 1]! }
    expect([close(file), close(file)]).toEqual([heard, -EBADF])
    expect([both.length, closed.toSorted()]).toEqual([2, both.toSorted()])
    expect(openIn(tree)).toEqual(opened)
  },
)
test("whoever puts another file in the place of one doesn't hear what the computer says about that one", () => {
  own = { close: (file) => computer.close(file) || -EIO }
  const [file, other] = [openFile("file"), openFile("file")]
  const { by, seat } = world
  expect(by.dup(seat.proc, file, other, true, false)).toBe(other)
  // The file is still open under its other number.
  expect([close(file), openIn(tree).length]).toEqual([0, opened.length + 1])
  const [from, to] = by.pipe(seat.proc)
  expect([close(from), close(to), close(other)]).toEqual([0, 0, -EIO])
  expect(openIn(tree)).toEqual(opened)
})
test("a program doesn't hear at a close what the computer has said about an earlier file", () => {
  const [file, other, third] = [openFile("file"), openFile("file"), openFile("file")]
  const { by, seat } = world
  own = { close: (one) => computer.close(one) || -EIO }
  expect(by.dup(seat.proc, file, other, true, false)).toBe(other)
  own = {}
  expect(close(third)).toBe(0)
})
test("no error of the computer gets out of a close, and one that says nothing to a program is EIO", () => {
  const NOT_OPEN = 2 ** 30
  expect(computer.close(NOT_OPEN)).toBe(-EIO)
})
test("a quota that is used up has its own errno, though Node has no name for it", () => {
  const error = Object.assign(new Error("as Node throws it"), {
    code: "Unknown system error -122",
    errno: -122,
  })
  const directory = {
    toString() {
      throw error
    },
  } as unknown as number
  expect(computer.mkdir(directory, "new", 0)).toBe(-EDQUOT)
})
test("a file that isn't opened after all takes nothing from whoever has its descriptor by then", () => {
  const next = openFile("file")
  expect(close(next)).toBe(0)
  let theirs = -1
  own = {
    create() {
      close(next, other)
      theirs = openFile("a/file", {}, other)
      return -ENOSPC
    },
  }
  expect(openFile("new", { oflags: NEW })).toBe(-ENOSPC)
  expect(theirs).toBe(next)
  expect(write(theirs, "own")).toBe(3)
  expect(textAt("a/file")).toBe("ownide")
})
test("a write that the computer makes only in part moves on by that part, and one that fails doesn't", () => {
  const file = openFile("file")
  let isFull = false
  own = {
    write(to, from, position) {
      if (isFull) return -ENOSPC
      isFull = true
      return computer.write(to, from.subarray(0, SHORT), position)
    },
  }
  expect([write(file, "abcdef"), placeOf(file)]).toEqual([SHORT, SHORT])
  expect([write(file, "abcdef"), placeOf(file)]).toEqual([-ENOSPC, SHORT])
  expect(textAt("file")).toBe("abcide")
})
test("nothing is written at a place that is too far for a number, and least of all at the start", () => {
  const file = openFile("file")
  const { by, seat } = world
  const last = Number.MAX_SAFE_INTEGER
  expect(by.call(seat.proc, "fd_seek", file, last, Whence.SET)).toBe(0)
  // So a file system answers that has room for such a file.
  own = { write: (_, from) => from.length }
  expect(write(file, "a")).toBe(1)
  own = {}
  expect([write(file, "b"), textAt("file")]).toEqual([-EFBIG, INSIDE])
})
test("what is written at the end goes behind what somebody else has written there meanwhile", () => {
  const file = openFile("file", { fdflags: FdFlag.APPEND })
  before("write", () => fs.appendFileSync(tree.at("file"), "-theirs"))
  expect(write(file, "-own")).toBe(4)
  const text = `${INSIDE}-theirs-own`
  expect([textAt("file"), placeOf(file)]).toEqual([text, text.length])
})
test("a short line in several pieces goes to the computer in one write", () => {
  const lengths: number[] = []
  own = {
    write: (to, from, position) => (lengths.push(from.length), computer.write(to, from, position)),
  }
  const file = openFile("file", { fdflags: FdFlag.APPEND })
  expect(writePieces(file, ["one", " line", "\n"])).toBe(0)
  expect([lengths, textAt("file")]).toEqual([[9], `${INSIDE}one line\n`])
})
test("a date from before 1970 stays when a program changes the other one", () => {
  const before = new Date(-4750)
  fs.utimesSync(tree.at("file"), before, before)
  const { by, seat } = world
  const file = openFile("file")
  expect(by.setReadTime(seat.proc, file, 1_600_000_000_000_000_000n)).toBe(0)
  const { atimeMs, mtimeMs } = fs.statSync(tree.at("file"))
  expect([atimeMs, mtimeMs]).toEqual([1_600_000_000_000, before.getTime()])
})
test("a program that wants its writes to be on the disk gets that from the computer", () => {
  const asked: number[] = []
  own = {
    openData: (file, flags) => (asked.push(flags), computer.openData(file, flags)),
    save: () => -EIO,
  }
  const { by, seat } = world
  const file = openFile("file", { access: Access.Write, fdflags: FdFlag.SYNC })
  openFile("file", { fdflags: FdFlag.DSYNC })
  expect(by.setFlags(seat.proc, file, FdFlag.APPEND)).toBe(0)
  expect(asked).toEqual([
    For.WRITING | For.SAVING,
    For.BOTH | For.SAVING_CONTENTS,
    For.WRITING | For.SAVING | For.APPENDING,
  ])
  expect(by.call(seat.proc, "fd_sync", file)).toBe(-EIO)
})
