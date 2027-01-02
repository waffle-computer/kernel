/** Programs that users bring may have threads. Here they all take turns in one Worker, `suites/foreign.ts` gives them more. */
import { expect } from "bun:test"
import { Errno } from "../../../kernel/tables/layout.ts"
import { sh } from "./driver.ts"
import { testReleased } from "../program-tests.ts"
import { build } from "./module.ts"
import { Neighbourhood } from "./neighbour.ts"
import {
  computes,
  fills,
  JOINED,
  joins,
  leaves,
  NO_THREAD,
  meeting,
  printsOnce,
  readsFar,
  spawnsLater,
  startsForever,
  takesName,
  threadStartsForever,
  writesFar,
} from "./threaded.ts"

const PAGES_PER_MIB = 16
/** How long one runs that never ends. */
const SHORT_MS = 1500
/** Only what hangs takes so long. */
const HANG_MS = 30_000

/** Runs `/work/a` and so on beside a neighbour that must not notice. Answers what `script` printed, or undefined when it had to be killed. */
async function beside(
  programs: Readonly<Record<string, Uint8Array>>,
  script = "/work/a 2>/dev/null; echo $?",
  limitMs = HANG_MS,
): Promise<string | undefined> {
  const n = await Neighbourhood.open()
  for (const [name, bytes] of Object.entries(programs)) n.root.put(`/work/${name}`, bytes, 0o755)
  const { result, wrong } = await n.beside(script, limitMs)
  expect(wrong).toEqual([])
  // What it left must not break the next ones.
  expect((await n.beside("echo a | cat")).wrong).toEqual([])
  return result?.out
}
/** Start the module directly. On ENOEXEC, env's execvp tries to read it as a shell script. */
async function refused(bytes: Uint8Array): Promise<void> {
  const n = await Neighbourhood.open()
  const path = "/work/a"
  n.root.put(path, bytes, 0o755)
  const { result, wrong } = await n.beside(
    "echo a | cat",
    HANG_MS,
    async (host, script, options) => {
      const start = sh(host, "", { ...options, argv: [path] })
      await expect(start).rejects.toMatchObject({ errno: Errno.NOEXEC })
      return sh(host, script, options)
    },
  )
  expect(wrong).toEqual([])
  expect(result?.out).toBe("a\n")
}
/** The same with a program that never ends by itself. */
async function besideEndless(a: Uint8Array): Promise<void> {
  expect(await beside({ a }, undefined, SHORT_MS)).toBeUndefined()
}
const threadedWith = (more: number): Uint8Array => meeting(0, { pages: 1 + more })
/** A few of them, one after the other. */
const test = (name: string, work: () => Promise<void>): void =>
  testReleased(name, work, 3 * HANG_MS)

test("threads begin, each after the start function, and wait for each other", async () => {
  const out = await beside({ a: joins }, "/work/a; echo $?; /work/a; echo $?")
  expect(out).toBe(`${JOINED}\n${JOINED}\n`)
})
test("a program ends while its thread computes", async () => {
  expect(await beside({ a: leaves(7) })).toBe("7\n")
})
test("threads that compute are ended", async () => {
  await besideEndless(computes())
})
test("threads that fill their memory for good are ended", async () => {
  await besideEndless(fills(64 * PAGES_PER_MIB))
})
test("a start function that never ends is a part of its program, also in a thread", async () => {
  await besideEndless(startsForever)
  expect(await beside({ a: threadStartsForever })).toBe("9\n")
})
test("a program cannot have a function that the kernel calls by itself", async () => {
  await refused(takesName)
})
test("a program with threads cannot fork", async () => {
  const forks = build({
    shared: true,
    imports: [{ module: "runtime_proc", name: "fork_reserve", params: [], results: [0x7f] }],
    functions: [{ code: [], export: "_start" }],
  })
  await refused(forks)
})
test("one program with threads after the other in one process, and one without", async () => {
  const out = await beside(
    { a: joins, b: leaves(3) },
    "sh -c 'exec /work/a'; echo $?; sh -c 'exec /work/b'; echo $?; sh -c 'exec echo c'",
  )
  expect(out).toBe(`${JOINED}\n3\nc\n`)
})
test("a program begins with its own bytes in its memory, whoever had that before", async () => {
  const out = await beside(
    { a: printsOnce, b: joins },
    "/work/a; /work/a; /work/b; echo $?; /work/a",
  )
  expect(out).toBe(`a\na\n${JOINED}\na\n`)
})
test("a program with more memory finds nothing of one that wrote behind its own end", async () => {
  // The first makes the memory large, which stays so.
  const programs = { a: threadedWith(9), b: writesFar(), c: readsFar() }
  expect(await beside(programs, "/work/a; /work/b; /work/c; echo $?")).toBe("0\n")
})
test("a program whose file is written again gets no more threads", async () => {
  const programs = { a: spawnsLater, other: joins }
  const script = (into: string): string =>
    `cd /work; : >begun; { until [ -s begun ]; do cat /dev/null; done; cat other >${into}; echo; } | ./a >begun; echo $?`
  expect(await beside(programs, script("b"))).toBe("0\n")
  expect(await beside(programs, script("a"))).toBe(`${NO_THREAD}\n`)
})
