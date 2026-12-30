/** A directory whose files are not in the tables: where a path leaves them, and what the kernel does by itself with a file that is open there. */
import { requiredVolumes, volumesFor } from "./volume-calls.ts"
import "../../../kernel/core-install.ts"
import { afterAll, beforeEach, expect, test } from "bun:test"
import {
  EAGAIN,
  EBADF,
  EBUSY,
  EEXIST,
  EINVAL,
  ENOENT,
  ENOTDIR,
  ENOTSUP,
  ESPIPE,
} from "../../../core/control/errno.ts"
import { FT_DIR, FT_FILE, FT_SYMLINK, Open, Whence } from "../../../kernel/abi/wire.ts"
import { Arrived } from "../../../kernel/node/folder/core.ts"
import { type Computer, computer } from "../../../kernel/node/folder/computer.ts"
import { addCalls } from "../../../kernel/node/folder/in-rust/install.ts"
import { OpenFiles } from "../../../kernel/node/folder/open-files.ts"
import { Table, TABLE_BYTES } from "../../../kernel/node/folder/table.ts"
import { Turn, TURN_WORDS } from "../../../kernel/node/folder/turn.ts"
import { copyOf, differences, tablesOf } from "../compared-tables.ts"
import { pipe } from "../compare/case.ts"
import { Ended, Program } from "../compare/program.ts"
import { Access, F, P } from "../../../kernel/tables/layout.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { NO_TICKET } from "../../../kernel/core/shared-numbers.ts"
import type { RustCore } from "../core.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { WorkerCalls } from "../../../kernel/worker/task/binding.ts"
import { chooseForFile } from "../scene.ts"
import { AT_CWD, makeWorld, USERS, type World } from "../world.ts"
import { Core } from "./builds.ts"
import {
  addKind,
  FOLDER,
  folderCoreOf,
  LINKS,
  mountOutside,
  mountProc,
  openInFolder,
  PARENTS,
  type PathCase,
  PATHS,
  refuseThere,
  Start,
  told,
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
/** Somebody who is neither the owner of anything there nor of its group. */
const STRANGER = 3
let world: World
let folder: number
/** Where the paths of calls have come into the folder since somebody has looked. */
let came: Arrived[]

/** By which whoever knows the folder has these open. */
const TICKETS = { start: 77, cwd: 78, fd: 79 } as const

beforeEach(() => {
  world = makeWorld()
  const { kernel, root } = world
  addKind(kernel)
  for (const [path, target] of Object.entries(LINKS)) root.symlink(target, path)
  mountProc(root)
  folder = mountOutside(world)
  openInFolder(world, folder, { ticket: TICKETS.cwd })
  openInFolder(world, folder, { fd: FD, ticket: TICKETS.fd, number: FILE })
  came = []
  told.length = 0
})

/** From now on every call there is refused, by whoever knows the folder. The core in TypeScript does it by itself. */
function refuses(): void {
  refuseThere(world, (at) => void came.push(at))
  // Until then the programs have calls without anybody who knows the folder.
  world.by.beginAnew()
}
/** Makes a call that has to come into the folder and is refused there. Answers where it has come in. */
function arrivedBy(call: () => unknown, { slot }: Task = world.seat.proc): readonly Arrived[] {
  came.length = 0
  let answer: unknown
  const asked = (): number => {
    answer = call()
    return answer as number
  }
  const at = world.kernel.core ? asked() : folderCoreOf(world.calls).follow(slot, asked)
  expect(answer).toBe(-ENOTSUP)
  return at instanceof Arrived ? [at] : came.slice()
}
/** The open file in the folder where a path begins, and what is left of its text. */
function said({ where, from, rest }: Arrived): string {
  const opened = Object.entries(TICKETS).find(([, ticket]) => ticket === from)?.[0]
  return `${where.directory === folder ? "" : "elsewhere "}${opened ?? from} ${rest}`
}
const wanted = ({ from, rest }: PathCase): string => `${from ?? NO_TICKET} ${rest}`
/** What whoever knows the folder hears when `look` makes a call with each of these paths. */
function heard(
  paths: readonly PathCase[],
  look: (by: Task, dirfd: number, path: string) => unknown,
): readonly string[] {
  refuses()
  const { by, seat } = world
  const { proc } = seat
  openInFolder(world, folder, { fd: INSIDE, ticket: TICKETS.start })
  const open = by.open(proc, AT_CWD, Start.OPEN, true, 0, Access.Read, 0, 0)
  expect(open).toBeGreaterThanOrEqual(0)
  const starts = { [Start.ROOT]: AT_CWD, [Start.OPEN]: open, [Start.IN_FOLDER]: INSIDE }
  return paths.map(({ path, start = Start.ROOT }) =>
    arrivedBy(() => look(proc, starts[start], path))
      .map(said)
      .join(" and "),
  )
}

test("whoever knows the folder hears where a path leaves the tables, and what is left of it", () => {
  const { by } = world
  expect(heard(PATHS, (p, dirfd, path) => by.stat(p, dirfd, path, true))).toEqual(PATHS.map(wanted))
})
test("so it does for a call that is about the last name", () => {
  const { by } = world
  expect(heard(PARENTS, (p, dirfd, path) => by.mkdir(p, dirfd, path, 0o700))).toEqual(
    PARENTS.map(wanted),
  )
})
test("nothing else is outside, and a link to it is still a link", () => {
  refuses()
  const { by, root, seat } = world
  const { proc } = seat
  expect(root.look("/to", false).type).toBe(FT_SYMLINK)
  expect(by.readlink(proc, AT_CWD, "/to")).toBe(FOLDER)
  // The name of the folder itself is in a directory of the tables.
  expect(by.mkdir(proc, AT_CWD, FOLDER, 0o700)).toBe(-EEXIST)
  expect(by.rmdir(proc, AT_CWD, FOLDER)).toBe(-EBUSY)
  expect(root.look("/open/e").type).toBe(FT_DIR)
  expect(root.stat("/open/a/x")).toBe(-ENOTDIR)
  expect(came).toEqual([])
  // Nobody remembers this path for the next time.
  const path = `${FOLDER}/a`
  const twice = [path, path].map((each) => arrivedBy(() => root.stat(each), world.tasks[0]))
  expect(twice.map((all) => all.map(said))).toEqual([[`${NO_TICKET} /a`], [`${NO_TICKET} /a`]])
})
test("whoever looks for a directory with another user's rights gets there too, as that user", () => {
  refuses()
  const { by, tasks } = world
  const stranger = tasks[STRANGER]!
  const at = arrivedBy(() => by.stat(stranger, AT_CWD, `${FOLDER}/a`, true), stranger)
  expect(at.map(said)).toEqual([`${NO_TICKET} /a`])
  expect(at.map(({ where }) => where.caller)).toEqual([USERS[STRANGER]!])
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
test("a call that is refused there changes nothing", () => {
  refuses()
  const { root } = world
  const before = copyOf(tablesOf(world))
  for (const [path, dirfd, from] of [
    [`${FOLDER}/a`, AT_CWD, NO_TICKET],
    ["a", FD, TICKETS.fd],
    ["a", AT_CWD, TICKETS.cwd],
  ] as const) {
    came.length = 0
    const answers = callsOn(path, dirfd)
    const wrong = Object.entries(answers).filter(([, errno]) => errno !== -ENOTSUP)
    expect([path, wrong]).toEqual([path, []])
    // The core in Rust has asked for each of them.
    const asked = world.kernel.core ? Object.keys(answers) : []
    expect(came.map(({ from }) => from)).toEqual(asked.map(() => from))
  }
  expect(differences(before, tablesOf(world))).toEqual([])
  expect(["/open/a", "/open/hard", "/open/moved"].map((path) => root.isThere(path))).toEqual([
    true,
    false,
    false,
  ])
})

/** Moves bytes from or to a place in the file, and answers how many. */
type Move = (piece: Uint8Array, position: number) => number
interface Moves {
  readonly readAt?: Move
  readonly writeAt?: Move
}
/** The descriptor of the computer. No call gets to that one. */
const COMPUTERS = 1234
const never = (): never => {
  throw new Error("nobody asks for that")
}
/** Opens a file of the folder as `fd`. Whoever knows the folder does `moves` in it, once the core has found nothing wrong. */
function opensMoving(calls: WorkerCalls, fd: number, access: number, moves: Moves): void {
  const { readAt = never, writeAt = never } = moves
  if ("fast" in calls) {
    const row = openInFolder(world, folder, { fd, access, type: FT_FILE, ticket: TICKETS.start })
    const isIt = (file: number): void => expect(file).toBe(row)
    calls.added[Kind.FOLDER] = {
      type: FT_FILE,
      read: never,
      write: never,
      readAt: (_, file, into, position) => (isIt(file), readAt(into, position)),
      writeAt: (_, file, from, position) => (isIt(file), writeAt(from, position)),
    }
    return
  }
  const isIt = (file: number): void => expect(file).toBe(COMPUTERS)
  const own: Computer = {
    ...computer,
    look: never,
    close: never,
    read: (file, into, position) => (isIt(file), readAt(into, position)),
    write: (file, from, position) => (isIt(file), writeAt(from, position ?? never())),
  }
  const table = new Table(new SharedArrayBuffer(TABLE_BYTES))
  const [thread, turn] = [0, new Turn(new Int32Array(TURN_WORDS))]
  const row = table.take(thread)
  table.set(row, { file: COMPUTERS, seen: undefined as never, isShut: false })
  addCalls(calls.core as RustCore, new OpenFiles(() => ({ table, turn, thread }), own))
  openInFolder(world, folder, { fd, access, type: FT_FILE, ticket: table.ticketOf(row) })
}
test("a read at a place asks whoever knows the file, once nothing else is wrong", () => {
  const asked: number[][] = []
  const [reads, writes, own, nobodyHas] = [0, 1, 4, 40]
  opensMoving(world.calls, own, Access.Read, {
    readAt: (into, position) => {
      asked.push([into.length, position])
      return into.fill(position).length
    },
  })
  const program = new Program(world, false)
  expect(pipe(program)).toBe(0)
  expect(program.write(writes, 10)).toBe(0)
  const answers = (position: number): unknown =>
    [reads, writes, own, nobodyHas].map((fd) => program.readAt(fd, position, 4))
  expect(answers(-1)).toEqual([EINVAL, EINVAL, EINVAL, EINVAL])
  expect(asked).toEqual([])
  expect(answers(5)).toEqual([ESPIPE, WRONG_PIPE_END, 0, EBADF])
  expect(asked).toEqual([[4, 5]])
  expect(program.readAt(own, 9, 2)).toBe(0)
  expect(Array.from(program.moved())).toEqual([9, 9])
})
test("so does a write at a place", () => {
  const asked: [bytes: number[], position: number][] = []
  let room = 7
  const [reads, writes, own, nobodyHas] = [0, 1, 4, 40]
  opensMoving(world.calls, own, Access.Read | Access.Write, {
    writeAt(from, position) {
      asked.push([Array.from(from), position])
      const taken = Math.min(from.length, room)
      room -= taken
      return taken
    },
  })
  const program = new Program(world, false)
  expect(pipe(program)).toBe(0)
  const answers = (position: number): unknown =>
    [reads, writes, FD, own, nobodyHas].map((fd) => program.writeAt(fd, position, 4))
  expect(answers(-1)).toEqual([EINVAL, EINVAL, EINVAL, EINVAL, EINVAL])
  expect(asked).toEqual([])
  expect(answers(5)).toEqual([WRONG_PIPE_END, ESPIPE, EBADF, 0, EBADF])
  expect(program.writeAt(own, 9, 4)).toBe(0)
  const [bytes] = asked[0]!
  // The second one gets no more in than there is room. The core in TypeScript asks once more for the rest.
  const rest: typeof asked = core === Core.TYPESCRIPT ? [[bytes.slice(3), 12]] : []
  expect(asked).toEqual([[bytes, 5] as (typeof asked)[number], [bytes, 9]].concat(rest))
  expect(Array.from(program.moved())).toEqual(bytes.slice(0, 3))
})
test.if(core === Core.TYPESCRIPT)(
  "TypeScript finds no places in a file whose folder nobody has told it of",
  () => {
    const program = new Program(world, false)
    openInFolder(world, folder, { fd: INSIDE, access: Access.Write })
    expect([program.readAt(FD, 0, 4), program.writeAt(INSIDE, 0, 4)]).toEqual([ESPIPE, ESPIPE])
  },
)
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
  const { kernel, root, seat, by } = world
  const { proc } = seat
  const volumes = volumesFor(world)
  const cwd = kernel.proc(proc.home, P.Cwd) - 1
  expect(volumes.mount(FOLDER, { outside: true })).toBe(-EBUSY)
  expect(volumes.mount(`${FOLDER}/a`)).toBe(-ENOTSUP)
  expect(volumes.unmount(`${FOLDER}/a`)).toBe(-ENOTSUP)
  expect(volumes.unmount(FOLDER)).toBe(-EBUSY)
  expect(told).toEqual([])
  expect(by.close(proc, FD)).toBe(0)
  expect(told).toEqual([TICKETS.fd])
  // The directory of the process is still there.
  expect(volumes.unmount(FOLDER)).toBe(-EBUSY)
  expect([kernel.fileWord(cwd, F.Kind), kernel.fileWord(cwd, F.Aux)]).toEqual([
    Kind.FOLDER,
    TICKETS.cwd,
  ])
  expect(by.chdir(proc, "/")).toBe(0)
  expect(told).toEqual([TICKETS.fd, TICKETS.cwd])
  requiredVolumes(world).unmount(`${FOLDER}/`)
  expect(root.stat(`${FOLDER}/a`)).toBe(-ENOENT)
  expect(root.look(FOLDER).type).toBe(FT_DIR)
})
