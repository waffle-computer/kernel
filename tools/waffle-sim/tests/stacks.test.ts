import { expect, test } from "bun:test"
import { fullGC } from "bun:jsc"
import { Verdict } from "../trace.ts"
import type { World } from "../world.ts"
import type * as errorsProgram from "./programs/errors.ts"
import { kinds, type ErrorKind } from "./programs/errors.ts"
import { failureOf, simulate, testProgram } from "./simulate.ts"

const errors = await testProgram<typeof errorsProgram>("errors")

/** The program makes an error, and looks at it for the first time some events later. */
const looksLate =
  (kind: ErrorKind, collect: () => void) =>
  async (world: World): Promise<void> => {
    const page = world.spawn("page", errors)
    await world.call(page, "keep", ({ keep }) => keep(kind))
    collect()
    await world.call(page, "wait", () => {})
    collect()
    world.note(await world.call(page, "look", ({ look }) => look()))
    await world.call(page, "send", ({ send }) => send())
  }

test.each(kinds)(
  "a collection before the first look at an error %s changes nothing that the program can write or send of it",
  async (kind) => {
    const plain = await simulate(looksLate(kind, () => {}))
    const collected = await simulate(looksLate(kind, fullGC))
    expect(plain.verdict).toBe(Verdict.PASSED)
    expect(collected.lines).toEqual(plain.lines)
  },
)

test("errors are as in a browser, apart from the frames", async () => {
  await simulate(async (world) => {
    const page = world.spawn("page", errors)
    const identities = await world.call(page, "identities", (program) => program.identities())
    expect(Object.entries(identities).filter(([, holds]) => !holds)).toEqual([])
    expect(await world.call(page, "engine", (program) => program.engineConstructor())).toBe(true)
    expect(await world.call(page, "write", ({ writeStack }) => writeStack("mine"))).toBe("mine")
  })
})

test("a program cannot bring the frames back", async () => {
  const { violation } = await simulate(async (world) => {
    const page = world.spawn("page", errors)
    await world
      .call(page, "limit", ({ setLimit }) => setLimit(5))
      .catch((error: Error) => {
        expect(error.message).toContain("it cannot set their number")
      })
    const local = new Error("of the scenario")
    expect(local.stack).toBe("Error: of the scenario")
  })
  expect(violation).toBeUndefined()
})

test("a run gives back what makes the stacks of everybody else", async () => {
  const members = () => [
    Object.getOwnPropertyDescriptors(Error),
    Object.getOwnPropertyDescriptor(Error.prototype, "stack"),
  ]
  const before = members()
  await simulate(() => Promise.resolve())
  expect(members()).toEqual(before)
  await failureOf(simulate(() => Promise.resolve(), { expected: ["another line"] }))
  expect(members()).toEqual(before)
  expect(new Error("outside").stack).toContain(import.meta.path)
})
