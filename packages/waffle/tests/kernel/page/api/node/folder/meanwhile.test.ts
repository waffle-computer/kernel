/** What a call answers when somebody else changes, in the middle of it, what it is about. */
import { requiredVolumes } from "../../../../core/volume-calls.ts"
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import {
  EBADF,
  EEXIST,
  EIO,
  ENOENT,
  EXDEV,
  FdFlag,
  Open,
} from "../../../../../../kernel/abi/wire.ts"
import { computer } from "../../../../../../kernel/node/folder/computer.ts"
import { HeldFiles } from "../../../../../../kernel/node/folder/files.ts"
import { CoreInRust } from "../../../../../../kernel/node/folder/in-rust/core.ts"
import { folderOf } from "../../../../../../kernel/node/folder/install.ts"
import type { Table } from "../../../../../../kernel/node/folder/table.ts"
import { open } from "../../../../compare/case.ts"
import { Program } from "../../../../compare/program.ts"
import { FOLDER } from "../../../../core/outside.ts"
import { Core } from "../../../../core/builds.ts"
import { Access, F, P } from "../../../../../../kernel/tables/layout.ts"
import { FOLLOW } from "../../../../../../kernel/abi/file-calls.ts"
import type { WorkerCalls } from "../../../../../../kernel/worker/task/binding.ts"
import { RustCalls } from "../../../../../../kernel/core/host/rust-calls.ts"
import type { Tables } from "../../../../../../kernel/tables/readers.ts"
import { comparisonKernel } from "../../../../processes.ts"
import type { Task } from "../../../../../../kernel/worker/task/task.ts"
import { Kind } from "../../../../../../kernel/tables/kinds.ts"
import { MountField } from "../../../../../../kernel/tables/store.ts"
import { mountRow, volumesOf } from "../../../../../../kernel/tables/mounts.ts"
import { chooseForFile } from "../../../../scene.ts"
import { AT_CWD, broken, makeWorld, newWorker, OTHER, type World } from "../../../../world.ts"
import { mountIn } from "./in-world.ts"
import { INSIDE, openIn, Tree } from "./tree.ts"
import { auditKernel } from "../../../../audit/kernel.ts"

const core = await chooseForFile(afterAll)
const PATH_BYTES = 4096
/** More than there are free rows before that of the folder. */
const MOST_NEW = 100
let tree: Tree
/** What the threads share of the folder. */
let table: Table
let world: World
/** Another Worker with a thread of the same process. */
let other: World
/** Done once, when the computer is asked the next time what a file is. */
let meanwhile: (() => void) | undefined
let pendingLookup = false
/** The same when it opens the next one for a program. It can answer an errno instead. */
let whileOpening: (() => number | undefined) | undefined

beforeEach(() => {
  tree = new Tree()
  world = makeWorld()
  other = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
  pendingLookup = false
  meanwhile = whileOpening = undefined
  table = mountIn([world, other], tree, {
    openData(file, flags) {
      const work = whileOpening
      whileOpening = undefined
      return work?.() ?? computer.openData(file, flags)
    },
    look(file) {
      const work = meanwhile
      meanwhile = undefined
      work?.()
      return computer.look(file)
    },
  })
})
afterEach(() => {
  tree.remove()
  expect(pendingLookup).toBe(false)
})

const enter = ({ by, seat }: World, path: string): number =>
  by.chdir(seat.proc, `${FOLDER}/${path}`)
const openFile = ({ by, seat }: World, path: string, access = Access.Read): number =>
  by.open(seat.proc, AT_CWD, `${FOLDER}/${path}`, true, 0, access, 0, 0)
/** All that the kernel knows of an open file. */
const rowOf = (kernel: Tables, file: number): readonly number[] =>
  Array.from({ length: F.WORDS }, (_, word) => kernel.fileWord(file, word))
/** Another thread closes the file at `fd` and opens `path`, which gets its descriptor and its row. Answers what the kernel knows of it. */
function putsInPlace(fd: number, path: string): readonly number[] {
  const { by, kernel, seat } = other
  const row = kernel.file(seat.proc.home, fd)
  expect(by.close(seat.proc, fd)).toBe(0)
  const next = by.open(seat.proc, AT_CWD, path, true, Open.CREAT, Access.Read, 0, 0o644)
  expect([next, kernel.file(seat.proc.home, next)]).toEqual([fd, row])
  return rowOf(kernel, row)
}
/** Unmounts the folder. The directory that comes next at `path` has the row of the one that stood for it. */
function putsDirectoryInPlace(path: string): void {
  const { by, seat, store } = other
  // The only mount in this scene is the folder.
  const mounted = volumesOf(store)
  expect(mounted).toHaveLength(1)
  const directory = store[mountRow(mounted[0]!) + MountField.ROOT]!
  expect(directory).toBeGreaterThan(0)
  expect(requiredVolumes(world).unmount(FOLDER)).toBe(0)
  expect(volumesOf(store)).toEqual([])
  let made = -1
  for (let i = 0; i < MOST_NEW && made !== directory; i++) {
    expect(by.mkdir(seat.proc, AT_CWD, `${path}${i}`, 0o777)).toBe(0)
    made = other.rowOf(`${path}${i}`)
  }
  expect(made).toBe(directory)
}

interface OnFile {
  read(into: Uint8Array): number
  readAt(into: Uint8Array): number
  name(): string
}
/** Calls on an open file, as the kernel goes on with them once it has seen of which kind that file is. */
function callsOn(calls: WorkerCalls, proc: Task, fd: number): OnFile {
  const { kernel } = calls
  if (calls instanceof RustCalls) {
    const inRust = new CoreInRust(calls.core)
    const files = new HeldFiles(folderOf(kernel), inRust)
    const { held, where } = inRust.heldAt(proc.slot, fd)!
    return {
      read: (into) => files.read(held, into),
      readAt: (into) => files.readAt(held, into, 0),
      name: () => files.shownName(held.ticket, where),
    }
  }
  const row = kernel.file(proc.home, fd)
  const { read, readAt, name } = calls.added[Kind.FOLDER]!
  return {
    read: (into) => read(proc, row, into, false),
    readAt: (into) => readAt!(proc, row, into, 0),
    name: () => name!(row),
  }
}

/** In a memory of its own, because other calls run in the middle of this one. */
function cwdOf(caller: World): string {
  const program = new Program(caller, false)
  expect(program.call("getcwd", PATH_BYTES)).toBe(0)
  const [text, length] = program.outs
  const count = new DataView(program.memory.buffer).getUint32(length!, true)
  return new TextDecoder().decode(program.bytes.subarray(text!, text! + count))
}

test("the path of the working directory is never that of another open file", () => {
  const { kernel, seat } = world
  const { proc } = seat
  expect(enter(world, "a/b")).toBe(0)
  const left = kernel.proc(proc.slot, P.Cwd) - 1
  let opened = 0
  meanwhile = () => {
    expect(enter(other, "a")).toBe(0)
    opened = kernel.file(proc.home, openFile(other, "file"))
  }
  expect(cwdOf(world)).toBe(`${FOLDER}/a`)
  // Otherwise nothing has happened here that could go wrong.
  expect(opened).toBe(left)
})
test("a call for a file is EBADF when its row has just become another file's", () => {
  const { by, kernel, seat } = world
  const { proc } = seat
  const fd = openFile(world, "file")
  const row = kernel.file(proc.home, fd)
  const { read, readAt, name } = callsOn(world.calls, proc, fd)
  expect(by.close(proc, fd)).toBe(0)
  const next = by.open(proc, AT_CWD, "/new", true, Open.CREAT, Access.Read, 0, 0o644)
  expect(kernel.file(proc.home, next)).toBe(row)
  const into = new Uint8Array(1)
  expect([read(into), readAt(into)]).toEqual([-EBADF, -EBADF])
  expect(name()).toBe("(unreachable)")
})
/** What the other thread opens there. A file of the folder has a number of its own, by which locks know it. */
const NEXT = { "a file of the tables": "/new", "another file of the folder": `${FOLDER}/a/file` }
for (const [what, path] of Object.entries(NEXT))
  for (const isOpened of [true, false])
    test(`a descriptor that is closed while its file ${isOpened ? "is being" : "can't be"} opened can be that of ${what} by then`, () => {
      const { by, kernel, seat } = world
      const { proc } = seat
      // The next one gets the same descriptor.
      const fd = openFile(world, "file")
      expect(by.close(proc, fd)).toBe(0)
      const before = openIn(tree)
      let next: readonly number[] = []
      whileOpening = () => {
        next = putsInPlace(fd, path)
        return isOpened ? undefined : -EIO
      }
      expect(openFile(world, "file")).toBe(isOpened ? fd : -EIO)
      expect(rowOf(kernel, kernel.file(proc.home, fd))).toEqual(next)
      expect(broken(world).concat(auditKernel(kernel))).toEqual([])
      expect(by.close(proc, fd)).toBe(0)
      expect(openIn(tree)).toEqual(before)
    })
// The core in Rust looks and closes in one call, and `core/outside-changes.ts` stops that at every step.
test.if(core === Core.TYPESCRIPT)(
  "a descriptor of a file that can't be opened may be closed right before it is taken back",
  () => {
    const { by, kernel, seat } = world
    const { proc } = seat
    const fd = openFile(world, "file")
    expect(by.close(proc, fd)).toBe(0)
    let next: readonly number[] = []
    whileOpening = () => {
      const owner = comparisonKernel(kernel)
      const { lock } = owner
      owner.lock = () => {
        owner.lock = lock
        next = putsInPlace(fd, "/new")
        owner.lock()
      }
      return -EIO
    }
    expect(openFile(world, "file")).toBe(-EIO)
    expect(next.length).toBeGreaterThan(0)
    expect(rowOf(kernel, kernel.file(proc.home, fd))).toEqual(next)
    expect(broken(world).concat(auditKernel(kernel))).toEqual([])
  },
)
test("a file that can't be opened has no descriptor", () => {
  const before = openFile(world, "file")
  const count = openIn(tree).length
  whileOpening = () => -EIO
  expect(openFile(world, "file")).toBe(-EIO)
  expect(openIn(tree).length).toBe(count)
  // The next one gets what that one would have had.
  expect(openFile(world, "file")).toBe(before + 1)
})
test.if(core !== Core.TYPESCRIPT)(
  "fcntl changes no other file that gets the descriptor meanwhile",
  () => {
    const { by, kernel, seat } = world
    const { proc } = seat
    const fd = openFile(world, "file", Access.Write)
    let next: readonly number[] = []
    whileOpening = () => {
      next = putsInPlace(fd, "/new")
      return undefined
    }
    expect(by.setFlags(proc, fd, FdFlag.APPEND)).toBe(-EBADF)
    expect(rowOf(kernel, kernel.file(proc.home, fd))).toEqual(next)
  },
)
test("a file isn't opened when its folder was unmounted before the program had it", () => {
  let unmounted = -1
  const before = openIn(tree).length
  meanwhile = () => void (unmounted = requiredVolumes(world).unmount(FOLDER))
  expect(openFile(world, "file")).toBe(-ENOENT)
  expect(unmounted).toBe(0)
  expect(openIn(tree).length).toBe(before)
})
/** Calls with a path. Each goes on in the folder in its own way. */
const WITH_PATH: Readonly<Record<string, (program: Program, path: string) => unknown>> = {
  "a look": (program, path) => program.call("path_access", AT_CWD, path, 0, FOLLOW),
  "an open": open,
  "a new name": (program, path) => program.call("path_rename", AT_CWD, path, AT_CWD, `${path}r`),
}
for (const [what, call] of Object.entries(WITH_PATH))
  test.if(core !== Core.TYPESCRIPT)(
    `${what} finds the file that is there by now when the folder is unmounted before it gets in`,
    () => {
      const path = `${FOLDER}/late`
      const rust = rustCalls().core
      const spend = rust.spend.bind(rust)
      let isUnmounted = false
      // The core has just said that the path leads into the folder.
      rust.spend = (calls) => {
        rust.spend = spend
        spend(calls)
        expect(requiredVolumes(other).unmount(FOLDER)).toBe(0)
        table.shut()
        const { by, seat } = other
        const fd = by.open(seat.proc, AT_CWD, path, true, Open.CREAT, Access.Read, 0, 0o644)
        expect(by.close(seat.proc, fd)).toBe(0)
        isUnmounted = true
      }
      expect(call(new Program(world, false), path)).toBe(0)
      expect(isUnmounted).toBe(true)
    },
  )
function expectReplacement(call: () => unknown): void {
  let replaced = false
  meanwhile = () => {
    putsDirectoryInPlace("/next")
    replaced = true
  }
  expect(call()).toBe(-ENOENT)
  expect(replaced).toBe(true)
}
test("a directory that comes in the place of a folder is not taken for it", () => {
  expectReplacement(() => openFile(world, "file"))
})
test.if(core !== Core.TYPESCRIPT)(
  "a path that leaves a folder goes nowhere from a directory that has come in its place",
  () => {
    const { by, seat } = world
    expectReplacement(() => by.stat(seat.proc, AT_CWD, `${FOLDER}/../etc`, true))
  },
)
/** Change the descriptor after Rust asked for the host, before the host looks it up. */
function beforeLookup(what: "outside_open" | "outside_cwd", change: () => void): void {
  const rust = rustCalls().core
  pendingLookup = true
  const locked = rust.locked.bind(rust)
  rust.locked = (name, ...args) => {
    if (name === what) {
      rust.locked = locked
      pendingLookup = false
      change()
    }
    return locked(name, ...args)
  }
}
function rustCalls(): RustCalls {
  const calls = world.calls
  if (!(calls instanceof RustCalls)) throw new Error("expected the Rust folder binding")
  return calls
}
test.if(core !== Core.TYPESCRIPT)("a read after OUTSIDE sees a closed descriptor", () => {
  const fd = openFile(world, "file")
  const program = new Program(world, false)
  beforeLookup("outside_open", () => expect(other.by.close(other.seat.proc, fd)).toBe(0))
  expect(program.read(fd, INSIDE.length)).toBe(EBADF)
})
test.if(core !== Core.TYPESCRIPT)("a read after OUTSIDE sees a stored file", () => {
  const fd = openFile(world, "file")
  const program = new Program(world, false)
  beforeLookup("outside_open", () => putsInPlace(fd, "/open/b"))
  expect(program.read(fd, INSIDE.length)).toBe(0)
  expect(Array.from(program.moved())).toEqual([1])
})
test.if(core !== Core.TYPESCRIPT)("a read after OUTSIDE sees a different mounted file", () => {
  const replacement = "new"
  writeFileSync(tree.at("a/file"), replacement)
  const fd = openFile(world, "file")
  const program = new Program(world, false)
  beforeLookup("outside_open", () => {
    expect(other.by.close(other.seat.proc, fd)).toBe(0)
    expect(openFile(other, "a/file")).toBe(fd)
  })
  expect(program.read(fd, INSIDE.length)).toBe(0)
  expect(Buffer.from(program.moved()).toString()).toBe(replacement)
})
test.if(core !== Core.TYPESCRIPT)("getcwd after OUTSIDE sees a move to a stored directory", () => {
  expect(enter(world, "a/b")).toBe(0)
  beforeLookup("outside_cwd", () => expect(other.by.chdir(other.seat.proc, "/open")).toBe(0))
  expect(cwdOf(world)).toBe("/open")
})
test.if(core !== Core.TYPESCRIPT)(
  "a link out of a mounted folder checks both names in order",
  () => {
    const program = new Program(world, false)
    const link = (from: string, to: string) =>
      program.call("path_link", AT_CWD, 0, `${FOLDER}/${from}`, AT_CWD, to)
    expect([
      link("missing", "/open/unused"),
      link("missing", "/open"),
      link("file", "/open"),
    ]).toEqual([ENOENT, ENOENT, EEXIST])
    expect(link("file", "/open/unused")).toBe(EXDEV)
    expect(program.call("path_rename", AT_CWD, `${FOLDER}/missing`, AT_CWD, "/open")).toBe(EXDEV)
  },
)
