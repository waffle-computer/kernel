/** A directory whose files are not in the tables: what the walk says of it, and what all calls do that nobody has told of it. */
import { volumesFor } from "./volume-calls.ts"
import "../../../kernel/core-install.ts"
import { afterAll, beforeEach, expect, test } from "bun:test"
import { EAGAIN, EBADF, EINVAL, ESPIPE } from "../../../core/control/errno.ts"
import { Open, Whence } from "../../../kernel/abi/wire.ts"
import type { Arrived } from "../../../kernel/node/folder/core.ts"
import { copyOf, differences, tablesOf } from "../compared-tables.ts"
import { pipe } from "../compare/case.ts"
import { Ended, Program } from "../compare/program.ts"
import { Access, P } from "../../../kernel/tables/layout.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { FROM_ELSEWHERE } from "../core.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { OUTSIDE, ROOT_INO, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { chooseForFile } from "../scene.ts"
import { AT_CWD, makeWorld, type World } from "../world.ts"
import { Core } from "./builds.ts"
import {
  addKind,
  FOLDER,
  LINKS,
  mountOutside,
  mountProc,
  openInFolder,
  PARENTS,
  type PathCase,
  PATHS,
  refuseThere,
  Start,
} from "./outside.ts"

const core = await chooseForFile(afterAll)
// Linux checks whether a pipe can seek before checking access. TypeScript checks access first.
const WRONG_PIPE_END = core === Core.TYPESCRIPT ? EBADF : ESPIPE
const FD = 3
/** By which locks know the file there. */
const FILE = 9
/** A directory in the folder where paths begin. */
const INSIDE = 10
/** The operations of `flock`. */
const Flock = { EXCLUSIVE: 2, NONBLOCK: 4, UNLOCK: 8 } as const
/** What `fd_lock` can do: take a lock for the process, or for the open file. */
const SetLock = { OF_PROCESS: 1, OF_FILE: 4 } as const
let world: World
let folder: number
let places: Readonly<Record<NonNullable<PathCase["from"]>, number>>

beforeEach(() => {
  world = makeWorld()
  const { files, kernel, root, seat } = world
  addKind(kernel)
  for (const [path, target] of Object.entries(LINKS)) root.symlink(target, path)
  mountProc(root)
  folder = mountOutside(world)
  places = {
    start: TICKETS.start,
    cwd: openInFolder(world, folder, { ticket: TICKETS.cwd }),
    fd: openInFolder(world, folder, { fd: FD, ticket: TICKETS.fd, number: FILE }),
  }
  files.actFor(0, 0, seat.proc.slot)
})

/** By which whoever knows the folder has these open. */
const TICKETS = { start: 77, cwd: 78, fd: 79 } as const
type Look = "find" | "parentOf"
/** What the walk answers, and what is left of the path. */
function walked(look: Look, { path, start = Start.ROOT }: PathCase): string {
  const { files } = world
  const { outside } = files.paths
  Object.assign(outside, { directory: 0, from: FROM_ELSEWHERE, rest: "nobody has said" })
  let dir = ROOT_INO
  if (start === Start.OPEN) dir = files.find(ROOT_INO, Start.OPEN, true)
  // `base` in `fast.ts` does this for a call.
  if (start === Start.IN_FOLDER) {
    dir = folder
    outside.from = places.start
  }
  const result = look === "find" ? files.find(dir, path, true) : files.parentOf(dir, path)
  expect([path, result, outside.directory]).toEqual([path, OUTSIDE, folder])
  const from = Object.entries(places).find(([, row]) => row === outside.from)?.[0]
  return `${from ?? outside.from} ${outside.rest}`
}
const wanted = ({ from, rest }: PathCase): string => `${from ?? FROM_ELSEWHERE} ${rest}`

test("the walk says where a path leaves the tables, and what is left of it", () => {
  expect(PATHS.map((one) => walked("find", one))).toEqual(PATHS.map(wanted))
})
test("so it does for a call that is about the last name", () => {
  expect(PARENTS.map((one) => walked("parentOf", one))).toEqual(PARENTS.map(wanted))
})
/** What whoever knows the folder hears from the core in Rust when `look` makes a call with each of these paths. */
function heard(
  paths: readonly PathCase[],
  look: (by: Task, dirfd: number, path: string) => unknown,
): readonly string[] {
  const { by, seat } = world
  const { proc } = seat
  const came: Arrived[] = []
  refuseThere(world, (at) => void came.push(at))
  openInFolder(world, folder, { fd: INSIDE, ticket: TICKETS.start })
  const starts = {
    [Start.ROOT]: AT_CWD,
    [Start.OPEN]: by.open(proc, AT_CWD, Start.OPEN, true, 0, Access.Read, 0, 0),
    [Start.IN_FOLDER]: INSIDE,
  }
  return paths.map(({ path, start = Start.ROOT }) => {
    came.length = 0
    look(proc, starts[start], path)
    const said = came.map(({ where, from, rest }) => {
      const opened = Object.entries(TICKETS).find(([, ticket]) => ticket === from)?.[0]
      return `${where.directory === folder ? "" : "elsewhere "}${opened ?? from} ${rest}`
    })
    return said.join(" and ")
  })
}
const testInRust = test.skipIf(core === Core.TYPESCRIPT)
testInRust("the core in Rust says the same to whoever knows the folder", () => {
  const { by } = world
  expect(heard(PATHS, (p, dirfd, path) => by.stat(p, dirfd, path, true))).toEqual(PATHS.map(wanted))
})
testInRust("so it does for a call that is about the last name", () => {
  const { by } = world
  expect(heard(PARENTS, (p, dirfd, path) => by.mkdir(p, dirfd, path, 0o700))).toEqual(
    PARENTS.map(wanted),
  )
})
test("nothing else is outside, and a link to it is still a link", () => {
  const { files } = world
  const inode = (path: string, follow = true): number => files.find(ROOT_INO, path, follow)
  expect(inode("/to", false)).toBeGreaterThan(0)
  expect(files.parentOf(ROOT_INO, FOLDER)).toBe(inode("/open"))
  expect(inode("/open/e")).toBeGreaterThan(0)
  expect(inode("/open/a/x")).toBe(-StoreErrno.NOTDIR)
  // Nobody remembers this path for the next time.
  expect(inode(`${FOLDER}/a`)).toBe(OUTSIDE)
  files.paths.outside.directory = 0
  expect(inode(`${FOLDER}/a`)).toBe(OUTSIDE)
  expect(files.paths.outside.directory).toBe(folder)
})
test("whoever looks for a directory with another user's rights gets there too", () => {
  const { files } = world
  files.actFor(1002, 200)
  expect(files.find(ROOT_INO, `${FOLDER}/a`, true)).toBe(OUTSIDE)
})

/** Each call with a path, in the folder and from an open file in it. */
function callsOn(path: string, dirfd: number): Readonly<Record<string, number>> {
  const { by, seat } = world
  const p: Task = seat.proc
  const link = by.readlink(p, dirfd, path)
  return {
    access: by.call(p, "path_access", dirfd, path, 0, FOLLOW),
    chmod: by.chmod(p, dirfd, path, 0o700),
    create: by.open(p, dirfd, path, true, Open.CREAT, Access.Read | Access.Write, 0, 0o600),
    empty: by.open(p, dirfd, path, true, Open.TRUNC, Access.Write, 0, 0),
    linkFrom: by.link(p, dirfd, path, false, AT_CWD, "/open/hard"),
    linkTo: by.link(p, AT_CWD, "/open/a", false, dirfd, path),
    mkdir: by.mkdir(p, dirfd, path, 0o700),
    open: by.open(p, dirfd, path, true, 0, Access.Read, 0, 0),
    readlink: typeof link === "number" ? link : 0,
    renameFrom: by.rename(p, dirfd, path, AT_CWD, "/open/moved"),
    renameTo: by.rename(p, AT_CWD, "/open/a", dirfd, path),
    rmdir: by.rmdir(p, dirfd, path),
    symlink: by.symlink(p, "a", dirfd, path),
    unlink: by.unlink(p, dirfd, path),
  }
}
test("a call that nobody has told of the folder refuses, and changes nothing", () => {
  const { files } = world
  const before = copyOf(tablesOf(world))
  for (const [path, dirfd] of [
    [`${FOLDER}/a`, AT_CWD],
    ["a", FD],
    ["a", AT_CWD],
  ] as const) {
    const answers = callsOn(path, dirfd)
    const wrong = Object.entries(answers).filter(([, errno]) => errno !== -StoreErrno.NOTSUP)
    expect([path, wrong]).toEqual([path, []])
  }
  expect(differences(before, tablesOf(world))).toEqual([])
  files.actFor(0, 0)
  expect(files.find(ROOT_INO, "/open/a", true)).toBeGreaterThan(0)
})
test("a read at a place asks the kind of the file, once nothing else is wrong", () => {
  const { calls } = world
  const program = new Program(world, false)
  // The lowest descriptors that are free.
  const [reads, writes, nobodyHas] = [0, 1, 40]
  expect(pipe(program)).toBe(0)
  expect(program.write(writes, 10)).toBe(0)
  const answers = (position: number): unknown =>
    [reads, writes, FD, nobodyHas].map((fd) => program.readAt(fd, position, 4))
  expect(answers(0)).toEqual([ESPIPE, WRONG_PIPE_END, ESPIPE, EBADF])
  expect(answers(-1)).toEqual([EINVAL, EINVAL, EINVAL, EINVAL])

  const asked: number[][] = []
  calls.added[Kind.FOLDER] = {
    type: 0,
    read: () => -ESPIPE,
    write: () => -ESPIPE,
    readAt: (_, file, into, position) => {
      asked.push([file, into.length, position])
      return into.fill(position).length
    },
  }
  expect(answers(-1)).toEqual([EINVAL, EINVAL, EINVAL, EINVAL])
  expect(asked).toEqual([])
  expect(answers(5)).toEqual([ESPIPE, WRONG_PIPE_END, 0, EBADF])
  expect(asked).toEqual([[places.fd, 4, 5]])
  expect(program.readAt(FD, 9, 2)).toBe(0)
  expect(Array.from(program.moved())).toEqual([9, 9])
})
test("so does a write at a place", () => {
  const { calls } = world
  const program = new Program(world, false)
  const [reads, writes, own, nobodyHas] = [0, 1, 4, 40]
  expect(pipe(program)).toBe(0)
  openInFolder(world, folder, { fd: own, access: Access.Read | Access.Write })
  const answers = (position: number): unknown =>
    [reads, writes, FD, own, nobodyHas].map((fd) => program.writeAt(fd, position, 4))
  expect(answers(0)).toEqual([WRONG_PIPE_END, ESPIPE, EBADF, ESPIPE, EBADF])
  const asked: [bytes: number[], position: number][] = []
  let room = 7
  calls.added[Kind.FOLDER] = {
    type: 0,
    read: () => -ESPIPE,
    write: () => -ESPIPE,
    writeAt(_, __, from, position) {
      asked.push([Array.from(from), position])
      const taken = Math.min(from.length, room)
      room -= taken
      return taken
    },
  }
  expect(answers(-1)).toEqual([EINVAL, EINVAL, EINVAL, EINVAL, EINVAL])
  expect(asked).toEqual([])
  expect(answers(5)).toEqual([WRONG_PIPE_END, ESPIPE, EBADF, 0, EBADF])
  expect(program.writeAt(own, 9, 4)).toBe(0)
  // The second one gets no more in than there is room, and asks once more for the rest.
  const [bytes] = asked[0]!
  expect(asked).toEqual([
    [bytes, 5],
    [bytes, 9],
    [bytes.slice(3), 12],
  ])
  expect(Array.from(program.moved())).toEqual(bytes.slice(0, 3))
})
test("locks know a file that is not in the store by the number that its row says", () => {
  const program = new Program(world, false)
  const [one, same, other, none] = [FD, 4, 5, 6]
  openInFolder(world, folder, { fd: same, number: FILE })
  openInFolder(world, folder, { fd: other, number: FILE + 1 })
  // The computer is still opening this one.
  openInFolder(world, folder, { fd: none })
  const flock = (fd: number, operation: number): unknown =>
    program.call("fd_flock", fd, operation | Flock.NONBLOCK)
  const answers = [one, same, other, none].map((fd) => flock(fd, Flock.EXCLUSIVE))
  // Linux doesn't know such a descriptor either. The core in TypeScript says that the file can have no locks.
  const notYet = core === Core.TYPESCRIPT ? EINVAL : EBADF
  expect(answers).toEqual([0, EAGAIN, 0, notYet])
  expect(flock(one, Flock.UNLOCK)).toBe(0)
  expect(flock(same, Flock.EXCLUSIVE)).toBe(0)
})
test("whoever closes a file that is not in the store loses its locks there, and wakes who waits for one", () => {
  const { by, kernel, seat } = world
  const { slot } = seat.proc
  const program = new Program(world, false)
  const [one, same, third] = [4, 5, 6]
  for (const fd of [one, same, third])
    openInFolder(world, folder, { fd, access: Access.Read | Access.Write, number: FILE })
  const lock = (fd: number, command: number): unknown =>
    program.call("fd_lock", fd, command, LockMode.WRITE, Whence.SET, 0, 0)
  expect(lock(one, SetLock.OF_PROCESS)).toBe(0)
  expect(lock(same, SetLock.OF_FILE)).toBe(EAGAIN)
  // A process loses its ranges with the first descriptor of the file that it closes, whichever that is.
  expect(by.close(seat.proc, third)).toBe(0)
  expect(lock(same, SetLock.OF_FILE)).toBe(0)

  expect(program.call("fd_flock", one, Flock.EXCLUSIVE)).toBe(0)
  expect(program.call("fd_flock", same, Flock.EXCLUSIVE)).toBe(Ended.WAITS)
  const before = kernel.proc(slot, P.Wake)
  expect(by.close(seat.proc, one)).toBe(0)
  expect(kernel.proc(slot, P.Wake)).not.toBe(before)
  expect(program.call("fd_flock", same, Flock.EXCLUSIVE)).toBe(0)
})
test("what is open in the folder keeps it, and without that it goes", () => {
  const { files, kernel, seat, by } = world
  const volumes = volumesFor(world)
  files.actFor(0, 0)
  expect(volumes.mount(FOLDER, { outside: true })).toBe(-StoreErrno.BUSY)
  expect(volumes.mount(`${FOLDER}/a`)).toBe(-StoreErrno.NOTSUP)
  expect(volumes.unmount(`${FOLDER}/a`)).toBe(-StoreErrno.NOTSUP)
  expect(volumes.unmount(FOLDER)).toBe(-StoreErrno.BUSY)
  expect(by.close(seat.proc, FD)).toBe(0)
  expect(volumes.unmount(FOLDER)).toBe(-StoreErrno.BUSY)
  expect(kernel.proc(seat.proc.home, P.Cwd)).toBe(places.cwd + 1)
  expect(by.chdir(seat.proc, "/")).toBe(0)
  files.actFor(0, 0)
  expect(volumes.unmount(`${FOLDER}/`)).toBe(0)
  expect(files.find(ROOT_INO, `${FOLDER}/a`, true)).toBe(-StoreErrno.NOENT)
  expect(files.find(ROOT_INO, FOLDER, true)).toBeGreaterThan(0)
})
