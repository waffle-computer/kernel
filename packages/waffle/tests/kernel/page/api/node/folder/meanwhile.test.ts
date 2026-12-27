/** What a call answers when somebody else changes, in the middle of it, what it is about. */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { EBADF, ENOENT, Open } from "../../../../../../kernel/abi/wire.ts"
import { computer } from "../../../../../../kernel/node/folder/computer.ts"
import { HeldFiles } from "../../../../../../kernel/node/folder/files.ts"
import { CoreInRust } from "../../../../../../kernel/node/folder/in-rust/core.ts"
import { folderOf } from "../../../../../../kernel/node/folder/install.ts"
import { Program } from "../../../../compare/program.ts"
import { FOLDER } from "../../../../core/outside.ts"
import { Access, F, Kind, P, type RustCore, Volumes } from "../../../../core.ts"
import { chooseForFile } from "../../../../scene.ts"
import { AT_CWD, broken, makeWorld, newWorker, OTHER, type World } from "../../../../world.ts"
import { mountIn } from "./in-world.ts"
import { openIn, Tree } from "./tree.ts"

await chooseForFile(afterAll)
const PATH_BYTES = 4096
let tree: Tree
let world: World
/** Another Worker with a thread of the same process. */
let other: World
/** Done once, when the computer is asked the next time what a file is. */
let meanwhile: (() => void) | undefined
/** The same when it opens the next one for a program. */
let whileOpening: (() => void) | undefined

beforeEach(() => {
  tree = new Tree()
  world = makeWorld()
  other = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
  meanwhile = whileOpening = undefined
  mountIn([world, other], tree, {
    openData(file, flags) {
      const work = whileOpening
      whileOpening = undefined
      work?.()
      return computer.openData(file, flags)
    },
    look(file) {
      const work = meanwhile
      meanwhile = undefined
      work?.()
      return computer.look(file)
    },
  })
})
afterEach(() => tree.remove())

const enter = ({ by, seat }: World, path: string): number =>
  by.chdir(seat.proc, `${FOLDER}/${path}`)
const openFile = ({ by, seat }: World, path: string): number =>
  by.open(seat.proc, AT_CWD, `${FOLDER}/${path}`, true, 0, Access.Read, 0, 0)

interface OnFile {
  read(into: Uint8Array): number
  readAt(into: Uint8Array): number
  name(): string
}
/** Calls on an open file, as the kernel goes on with them once it has seen of which kind that file is. */
function callsOn({ calls, kernel, seat: { proc } }: World, fd: number): OnFile {
  const core = kernel.core as RustCore | undefined
  if (core) {
    const inRust = new CoreInRust(core)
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
  const { read, readAt, name } = callsOn(world, fd)
  expect(by.close(proc, fd)).toBe(0)
  const next = by.open(proc, AT_CWD, "/new", true, Open.CREAT, Access.Read, 0, 0o644)
  expect(kernel.file(proc.home, next)).toBe(row)
  const into = new Uint8Array(1)
  expect([read(into), readAt(into)]).toEqual([-EBADF, -EBADF])
  expect(name()).toBe("(unreachable)")
})
test("a descriptor that is closed while its file is being opened can be another file's by then", () => {
  const { by, kernel, seat } = world
  const { proc } = seat
  // The next one gets the same descriptor and the same row.
  const fd = openFile(world, "file")
  const row = kernel.file(proc.home, fd)
  expect(by.close(proc, fd)).toBe(0)
  const before = openIn(tree)
  let kind: number | undefined
  whileOpening = () => {
    expect(other.by.close(proc, fd)).toBe(0)
    expect(other.by.open(proc, AT_CWD, "/new", true, Open.CREAT, Access.Read, 0, 0o644)).toBe(fd)
    expect(kernel.file(proc.home, fd)).toBe(row)
    kind = kernel.fileWord(row, F.Kind)
  }
  expect(openFile(world, "file")).toBe(fd)
  expect(kind).not.toBeUndefined()
  expect(kernel.fileWord(row, F.Kind)).toBe(kind!)
  expect(broken(world).concat(kernel.audit())).toEqual([])
  expect(openIn(tree)).toEqual(before)
})
test("a file isn't opened when its folder was unmounted before the program had it", () => {
  let unmounted = -1
  const before = openIn(tree).length
  meanwhile = () => void (unmounted = new Volumes(world.files).unmount(FOLDER))
  expect(openFile(world, "file")).toBe(-ENOENT)
  expect(unmounted).toBe(0)
  expect(openIn(tree).length).toBe(before)
})
