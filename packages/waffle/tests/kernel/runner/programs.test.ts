import { expect, test } from "bun:test"
import type { Guest } from "./guests.ts"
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
