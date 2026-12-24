/** Programs that users bring may have threads. Here they all take turns in one Worker, `suites/foreign.ts` gives them more. */
import { expect } from "bun:test"
import { testReleased } from "../program-tests.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { build } from "./module.ts"
import { Neighbourhood } from "./neighbour.ts"
import {
  computes,
  fills,
  JOINED,
  joins,
  leaves,
  NO_THREAD,
  spawnsLater,
  startsForever,
  takesName,
  threadStartsForever,
} from "./threaded.ts"

/** Not a shell, which would read the file as a script. */
const ASKS = "env /work/a 2>&1; echo $?"
/** ENOEXEC is 45 for those that have no words for it. */
const REFUSED = /(Exec format error|errno 45)\n126\n$/
const PAGES_PER_MIB = 16

/** Runs `/work/a` and so on beside a neighbour that must not notice. Answers what `script` printed, or undefined when it had to be killed. */
async function beside(
  programs: Readonly<Record<string, Uint8Array>>,
  script = "/work/a 2>/dev/null; echo $?",
  more: Parameters<typeof Neighbourhood.open>[0] = {},
): Promise<{ out: string | undefined; host: SuspendHost }> {
  const n = await Neighbourhood.open(more)
  for (const [name, bytes] of Object.entries(programs))
    await n.host.files.put(`/work/${name}`, bytes, 0o755)
  const { result, wrong } = await n.beside(script)
  expect(wrong).toEqual([])
  // What it left must not break the next ones.
  expect((await n.beside("echo a | cat")).wrong).toEqual([])
  return { out: result?.out, host: n.host }
}

testReleased("threads begin, each after the start function, and wait for each other", async () => {
  const { out } = await beside({ a: joins }, "/work/a; echo $?; /work/a; echo $?")
  expect(out).toBe(`${JOINED}\n${JOINED}\n`)
})
testReleased("a program ends while its thread computes", async () => {
  expect((await beside({ a: leaves(7) })).out).toBe("7\n")
})
testReleased("threads that compute are ended", async () => {
  expect((await beside({ a: computes() })).out).toBeUndefined()
})
testReleased("threads that fill their memory for good are ended", async () => {
  expect((await beside({ a: fills(64 * PAGES_PER_MIB) })).out).toBeUndefined()
})
testReleased(
  "a start function that never ends is a part of its program, also in a thread",
  async () => {
    expect((await beside({ a: startsForever })).out).toBeUndefined()
    expect((await beside({ a: threadStartsForever })).out).toBe("9\n")
  },
)
testReleased("a program cannot have a function that the kernel calls by itself", async () => {
  expect((await beside({ a: takesName }, ASKS)).out).toMatch(REFUSED)
})
testReleased("a program with threads cannot fork", async () => {
  const forks = build({
    shared: true,
    imports: [{ module: "runtime_proc", name: "fork_reserve", params: [], results: [0x7f] }],
    functions: [{ code: [], export: "_start" }],
  })
  expect((await beside({ a: forks }, ASKS)).out).toMatch(REFUSED)
})
testReleased(
  "one program with threads after the other in one process, and one without",
  async () => {
    const { out } = await beside(
      { a: joins, b: leaves(3) },
      "sh -c 'exec /work/a'; echo $?; sh -c 'exec /work/b'; echo $?; sh -c 'exec echo c'",
    )
    expect(out).toBe(`${JOINED}\n3\nc\n`)
  },
)
testReleased("a program whose file is written again gets no more threads", async () => {
  const programs = { a: spawnsLater, other: joins }
  const script = (into: string): string =>
    `cd /work; : >begun; { until [ -s begun ]; do cat /dev/null; done; cat other >${into}; echo; } | ./a >begun; echo $?`
  expect((await beside(programs, script("b"))).out).toBe("0\n")
  expect((await beside(programs, script("a"))).out).toBe(`${NO_THREAD}\n`)
})
