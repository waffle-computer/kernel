import { expect, test } from "bun:test"
import { join } from "node:path"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "../../subprocess-caps.ts"
import type { Guest } from "./guests.ts"
import { When } from "./names.ts"
import { eachOnce, refuseReleasedNames } from "./programs.ts"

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
test("a program is refused when a released one has its name", () => {
  const released = [{ id: "sleep", path: "/usr/bin/sleep", aliases: [] }]
  const sleep: Guest = { name: "sleep", source: "/one/sleep.c" }
  expect(() => refuseReleasedNames([threads, sleep], released)).toThrow(
    "a program of the tests is called like a released one, sleep: /one/sleep.c",
  )
  refuseReleasedNames([threads, { ...sleep, name: "libc.sleep" }], released)
})
/** CI builds the programs of all these suites together, and one suite alone doesn't see those of the others. */
test(
  "no program of the suites that run on every change has the name of another or of a released one",
  async () => {
    const script = join(import.meta.dir, "check-names.ts")
    const child = Bun.spawn([process.execPath, script, When.Change, "browsers,bun"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: CHILD_LIMIT_MS,
    })
    const [count, errors] = await Promise.all(
      [child.stdout, child.stderr].map((stream) => new Response(stream).text()),
    )
    expect(errors).toBe("")
    expect(await child.exited).toBe(0)
    expect(Number(count)).toBeGreaterThan(0)
  },
  SUBPROCESS_TEST_MS,
)
