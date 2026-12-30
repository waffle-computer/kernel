import { afterAll, expect, test } from "bun:test"
import { Access, Errno } from "../../../kernel/tables/layout.ts"
import { AT_CWD, Callers } from "../callers.ts"
import { Program } from "../compare/program.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

const PIECE = 65536
const PATH = "/open/a"

function writer() {
  const world = makeWorld()
  const task = world.tasks[0]!
  const fd = world.by.open(task, AT_CWD, PATH, true, 0, Access.Write, 0, 0)
  expect(fd).toBeGreaterThanOrEqual(0)
  const program = new Program(world, false)
  const by = new Callers(world, program)
  return { program, write: (bytes: Uint8Array) => by.write(task, fd, bytes) }
}

for (const count of [-1, 2]) {
  test(`a write rejects a count of ${count} for the last byte`, () => {
    const { program, write } = writer()
    let calls = 0
    program.around = (_, make) => {
      if (++calls > 2) throw new Error("unexpected extra write")
      const errno = make()
      if (calls === 2) new DataView(program.memory.buffer).setInt32(program.out, count, true)
      return errno
    }
    expect(() => write(new Uint8Array(PIECE + 1))).toThrow("invalid write count")
    expect(calls).toBe(2)
  })
}

test("a complete write stops at the last byte, even at a piece boundary", () => {
  const { write } = writer()
  for (const length of [0, PIECE, PIECE + 1]) expect(write(new Uint8Array(length))).toBe(length)
})

test("a short final write returns the bytes that got through", () => {
  const { program, write } = writer()
  let calls = 0
  program.around = (_, make) => {
    if (++calls === 1) return make()
    if (calls > 2) throw new Error("unexpected extra write")
    new DataView(program.memory.buffer).setInt32(program.out, 1, true)
    return 0
  }
  expect(write(new Uint8Array(PIECE + 2))).toBe(PIECE + 1)
  expect(calls).toBe(2)
})

test("a refused write reports earlier progress or the error if nothing got through", () => {
  const { program, write } = writer()
  let calls = 0
  program.around = (_, make) => (++calls === 1 ? make() : Errno.NOSPC)
  expect(write(new Uint8Array(PIECE + 1))).toBe(PIECE)
  expect(write(new Uint8Array(1))).toBe(-Errno.NOSPC)
  expect(calls).toBe(3)
})
