/** What a call answers when somebody else changes, in the middle of it, what it is about. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { Access, EBADF, ENOENT, Open } from "../../../../../../kernel/abi/wire.ts"
import { computer } from "../../../../../../kernel/node/folder/computer.ts"
import { FOLDER } from "../../../../core/outside.ts"
import { Kind, P, ROOT_INO, Volumes } from "../../../../core.ts"
import { makeWorld, type World } from "../../../../world.ts"
import { mountIn } from "./in-world.ts"
import { openIn, Tree } from "./tree.ts"

let tree: Tree
let world: World
/** Done once, when the computer is asked the next time what a file is. */
let meanwhile: (() => void) | undefined

beforeEach(() => {
  tree = new Tree()
  world = makeWorld()
  meanwhile = undefined
  mountIn(world, tree, {
    look(file) {
      const work = meanwhile
      meanwhile = undefined
      work?.()
      return computer.look(file)
    },
  })
})
afterEach(() => tree.remove())

const enter = (path: string): number =>
  world.calls.enter(world.seat.proc.slot, ROOT_INO, `${FOLDER}/${path}`)
const openFile = (path: string): number =>
  world.calls.openIn(world.seat.proc, ROOT_INO, `${FOLDER}/${path}`, true, 0, Access.READ, 0, 0)

test("the path of the working directory is never that of another open file", () => {
  const { calls, kernel, seat } = world
  const { proc } = seat
  expect(enter("a/b")).toBe(0)
  const left = kernel.proc(proc.slot, P.Cwd) - 1
  let opened = 0
  meanwhile = () => {
    expect(enter("a")).toBe(0)
    opened = kernel.file(proc.home, openFile("file"))
  }
  expect(calls.getcwd(proc)).toBe(`${FOLDER}/a`)
  // Otherwise nothing has happened here that could go wrong.
  expect(opened).toBe(left)
})
test("a call for a file is EBADF when its row has just become another file's", () => {
  const { calls, kernel, seat } = world
  const { proc } = seat
  const fd = openFile("file")
  const row = kernel.file(proc.home, fd)
  expect(calls.close(proc, fd)).toBe(0)
  const other = calls.openIn(proc, ROOT_INO, "/new", true, Open.CREAT, Access.READ, 0, 0o644)
  expect(kernel.file(proc.home, other)).toBe(row)
  // So the kernel goes on when it has looked at the kind of the file before that.
  const { read, readAt, name } = calls.added[Kind.FOLDER]!
  const into = new Uint8Array(1)
  expect([read(proc, row, into, false), readAt!(proc, row, into, 0)]).toEqual([-EBADF, -EBADF])
  expect(name!(row)).toBe("(unreachable)")
})
test("a file isn't opened when its folder was unmounted before the program had it", () => {
  let unmounted = -1
  const before = openIn(tree).length
  meanwhile = () => void (unmounted = new Volumes(world.files).unmount(FOLDER))
  expect(openFile("file")).toBe(-ENOENT)
  expect(unmounted).toBe(0)
  expect(openIn(tree).length).toBe(before)
})
