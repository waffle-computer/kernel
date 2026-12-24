import { expect, test } from "bun:test"
import type { Guest } from "./guests.ts"
import { eachOnce } from "./programs.ts"
import { SUITES } from "./suites.ts"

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
test("all suites can be built in one run", async () => {
  const guests = new Map<string, readonly Guest[]>()
  for (const [name, suite] of Object.entries(SUITES))
    guests.set(name, (await suite.guests?.([])) ?? [])
  expect(eachOnce(guests).length).toBeGreaterThan(0)
})
