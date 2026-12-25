/** The directory that a process works in, when another of its threads leaves it at a bad moment. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { Access } from "../../../../../../kernel/abi/wire.ts"
import { computer } from "../../../../../../kernel/node/folder/computer.ts"
import { FOLDER } from "../../../../core/outside.ts"
import { P, ROOT_INO } from "../../../../core.ts"
import { makeWorld } from "../../../../world.ts"
import { mountIn } from "./in-world.ts"
import { Tree } from "./tree.ts"

let tree: Tree
beforeEach(() => {
  tree = new Tree()
})
afterEach(() => tree.remove())

test("the path of the working directory is never that of another open file", () => {
  const world = makeWorld()
  const { calls, kernel, seat } = world
  const { proc } = seat
  const enter = (path: string): number => calls.enter(proc.slot, ROOT_INO, `${FOLDER}/${path}`)
  let meanwhile = (): void => {}
  mountIn(world, tree, {
    look(file) {
      const now = meanwhile
      meanwhile = () => {}
      now()
      return computer.look(file)
    },
  })
  expect(enter("a/b")).toBe(0)
  const left = kernel.proc(proc.slot, P.Cwd) - 1
  let opened = 0
  meanwhile = () => {
    expect(enter("a")).toBe(0)
    const fd = calls.openIn(proc, ROOT_INO, `${FOLDER}/file`, true, 0, Access.READ, 0, 0)
    opened = kernel.file(proc.home, fd)
  }
  expect(calls.getcwd(proc)).toBe(`${FOLDER}/a`)
  // Otherwise nothing has happened here that could go wrong.
  expect(opened).toBe(left)
})
