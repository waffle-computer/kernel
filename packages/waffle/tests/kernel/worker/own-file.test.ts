/** A program with threads that comes from outside starts all of them from the file that it began with, which it may change. */
import { expect } from "bun:test"
import type { Program } from "../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { testReleased } from "../program-tests.ts"
import { build, constant, type Import, call } from "./module.ts"
import { Neighbourhood } from "./neighbour.ts"
import { goesOnAs, ITS, JOINED, joins, rewrites, takesPlace } from "./threaded.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"

const HANG_MS = 60_000
const KILLED = 137
const EXIT: Import = {
  module: "wasi_snapshot_preview1",
  name: "proc_exit",
  params: [I32],
  results: [],
}
/** A Worker that has none of these programs yet when it takes a thread. */
class Elsewhere extends SuspendHost {
  protected override settled(): Program | undefined {
    return undefined
  }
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
