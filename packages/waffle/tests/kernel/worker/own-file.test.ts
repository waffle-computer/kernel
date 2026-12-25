/** A program with threads that comes from outside starts all of them from the file that it began with, which it may change. */
import { expect } from "bun:test"
import { sh } from "../../../kernel/worker/driver.ts"
import { KnownPrograms } from "../../../kernel/worker/known-programs.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootReleased } from "../check.ts"
import { bytesOf, EXIT, WRITE } from "../foreign/code.ts"
import { testReleased } from "../program-tests.ts"
import { build, constant, call, DROP } from "./module.ts"
import { Neighbourhood } from "./neighbour.ts"
import { goesOnAs, ITS, JOINED, joins, printsOnce, rewrites, takesPlace } from "./threaded.ts"

const HANG_MS = 60_000
const KILLED = 137
/** Nobody has compiled any program from a file yet. */
class NoneFromFiles extends KnownPrograms {
  override settledIn(): undefined {
    return undefined
  }
}
/** A Worker that has none of these programs yet when it takes a thread. */
class Elsewhere extends SuspendHost {
  override readonly programs = new NoneFromFiles(this.image)
}
/** The program is `c`, so that nobody has seen its file before. */
const SCRIPT = "cd /work; cp a c; ./c 4<b 5<>c 2>/dev/null; echo $?"
async function run(
  Host: typeof SuspendHost,
  a: Uint8Array,
  b: Uint8Array,
): Promise<string | undefined> {
  const n = await Neighbourhood.open({ Host })
  await n.host.files.put("/work/a", a, 0o755)
  await n.host.files.put("/work/b", b, 0o755)
  const { result, wrong } = await n.beside(SCRIPT, HANG_MS / 2)
  expect(wrong).toEqual([])
  expect((await n.beside("echo a | cat")).wrong).toEqual([])
  return result?.out
}
const plain = build({
  imports: [EXIT],
  functions: [{ code: constant(3).concat(call(0)), export: "_start" }],
})
const CHANGES: Readonly<Record<string, readonly [Uint8Array, Uint8Array]>> = {
  "its own bytes again": [rewrites(), rewrites()],
  "another program with threads": [rewrites(), takesPlace],
  "a program without threads": [rewrites(), plain],
  "no program": [rewrites(), new Uint8Array(5000).fill(7)],
  "nothing, but it is longer": [rewrites(3n << 30n), plain],
}
for (const [what, [a, b]] of Object.entries(CHANGES))
  testReleased(
    `a thread is never one of another program when its file gets ${what}`,
    async () => {
      expect(await run(SuspendHost, a, b)).toBe(`${ITS}\n`)
      expect(await run(Elsewhere, a, b)).toBe(`${KILLED}\n`)
    },
    2 * HANG_MS,
  )
testReleased(
  "a Worker that has never seen a program starts its threads from the file",
  async () => expect(await run(Elsewhere, joins, plain)).toBe(`${JOINED}\n`),
  HANG_MS,
)
testReleased(
  "a program with threads leaves its file when it goes on as another one",
  async () => {
    const n = await Neighbourhood.open()
    const { files } = n.host
    await files.put("/work/a", goesOnAs("/work/b"), 0o755)
    await files.put("/work/b", joins, 0o755)
    const before = files.handles().length
    for (let i = 0; i < 3; i++) {
      const { result, wrong } = await n.beside("/work/a; echo $?", HANG_MS / 2)
      expect([result?.out, wrong]).toEqual([`${JOINED}\n`, []])
    }
    expect(files.handles().length).toBe(before)
  },
  HANG_MS,
)
const [LIST, WRITTEN, LETTERS] = [16, 24, 32]
/** Prints a line and ends. */
const prints = build({
  imports: [EXIT, WRITE],
  functions: [
    {
      code: [1, LIST, 1, WRITTEN].flatMap(constant).concat(call(1), DROP, constant(0), call(0)),
      export: "_start",
    },
  ],
  data: [
    { at: LIST, bytes: bytesOf(LETTERS, 2) },
    { at: LETTERS, bytes: new TextEncoder().encode("a\n") },
  ],
})
testReleased(
  "only a program with threads has its own file open while it runs",
  async () => {
    const host = await bootReleased()
    const { files } = host
    files.makeDirs("/work")
    await files.put("/work/alone", prints, 0o755)
    await files.put("/work/threads", printsOnce, 0o755)
    await files.put("/work/becomes-alone", goesOnAs("/work/alone"), 0o755)
    await files.put("/work/becomes-echo", goesOnAs("/usr/bin/echo"), 0o755)
    const open: number[] = []
    // Each of them is in the middle of its write then.
    const stdout = (): void => void open.push(files.handles().length)
    const script = "echo; /work/threads; /work/alone; /work/becomes-alone; /work/becomes-echo; echo"
    expect(await sh(host, script, { stdout, atOnce: true })).toMatchObject({ status: 0 })
    const [before] = open as [number]
    expect(open).toEqual([before, before + 1, before, before, before, before])
  },
  HANG_MS,
)
