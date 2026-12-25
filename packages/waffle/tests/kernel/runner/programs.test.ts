import { expect, test } from "bun:test"
import { readCommand } from "./command.ts"
import type { Guest } from "./guests.ts"
import { When } from "./names.ts"
import { guestsOf } from "./prepare.ts"
import { eachOnce } from "./programs.ts"

const threads: Guest = { name: "threads", source: "/one/threads.c" }
const both = (one: Guest, other: Guest): Guest[] =>
  eachOnce(
    new Map([
      ["first", [one]],
      ["second", [other]],
    ]),
  )

test("suites share a program, wherever each of them has it", () => {
  const there = { ...threads, isApart: true, path: "/opt/threads" }
  expect(both(threads, there).map(({ name }) => name)).toEqual(["threads"])
})
test("two programs with one name are refused, with the places of both", () => {
  const message = "two programs are called threads: /one/threads.c and /other/threads.c"
  expect(() => both(threads, { ...threads, source: "/other/threads.c" })).toThrow(message)
  expect(() => both(threads, { ...threads, isUnprepared: true })).toThrow("are called threads")
})
/** CI builds the programs of all these suites together, and one suite alone doesn't see those of the others. */
test("no two programs of the suites that run on every change share a name", async () => {
  const { jobs, wanted } = readCommand([When.Change, "browsers,bun"])
  const guests = await guestsOf(jobs, wanted)
  expect(guests.get("page-calls")?.length).toBeGreaterThan(0)
  expect(() => eachOnce(guests)).not.toThrow()
})
