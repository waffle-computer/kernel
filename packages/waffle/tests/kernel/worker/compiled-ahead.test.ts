/** A program in a file that a Worker compiles before anybody starts it. */
import { expect } from "bun:test"
import { sourceOf } from "../../../kernel/late/source.ts"
import { compile } from "../../../kernel/worker/compile.ts"
import { sh } from "../../../kernel/worker/driver.ts"
import type { Compiled, CompiledFile } from "../../../kernel/worker/program.ts"
import { keyOf } from "../../../kernel/worker/program-file.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { bootWith } from "../check.ts"
import { newStat, NONE, OpenFlag, ROOT_INO } from "../core.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { build } from "./module.ts"

const PATH = "/tmp/tool"
const SYNTAX_ERROR = 2
const STRANGER = build({ functions: [{ code: [], export: "_start" }], pages: 1 })

/** A Worker that notes what it compiles beside its shell, and what it tells the others. Its first compiles end with `failures`. */
async function worker(failures: readonly Error[] = []) {
  const compiled: number[] = []
  const told: CompiledFile[] = []
  /** The number of each program that it has compiled, and how many bytes came with it. */
  const shared: (readonly [number, number | undefined])[] = []
  const host = await bootWith(
    [{ id: "dash", path: "/usr/bin/dash", aliases: [] }],
    () => `${RELEASE}/dash.wasm`,
    undefined,
    {
      share: ({ id }, bytes) => void shared.push([id, bytes?.length]),
      shareFile: (file) => void told.push(file),
      diagnostic: () => {},
      compile(id, source, checked, signal) {
        const failure = id === 0 ? undefined : failures[compiled.length]
        if (id !== 0) compiled.push(id)
        if (failure) return Promise.reject(failure)
        const admitter = () => Promise.resolve(rewriteInterruptsOwned)
        return compile(id, source, { admitter }, checked, signal)
      },
    },
  )
  const run = async (script: string) => {
    const { out, status } = await sh(host, script)
    return { out, status }
  }
  return { host, compiled, shared, told, run }
}
const put = (host: SuspendHost, bytes: Uint8Array): Promise<unknown> =>
  host.files.put(PATH, bytes, 0o755)
async function keyIn({ files }: SuspendHost): Promise<string> {
  const stat = newStat()
  expect(await files.patient(() => files.stat(ROOT_INO, PATH, true, stat))).toBe(0)
  return keyOf(stat)
}

testReleased(
  "its first start finds it compiled, and other Workers hear which file it is",
  async () => {
    const { host, compiled, told, run } = await worker()
    await put(host, STRANGER)
    await host.compileAhead(PATH)
    expect(compiled).toEqual([NONE])
    expect(told).toHaveLength(1)
    expect(await run(PATH)).toEqual({ out: "", status: 0 })
    expect(compiled).toEqual([NONE])
    expect(host.kernel.audit()).toEqual([])
  },
)
testReleased("a Worker that heard of it reads and compiles nothing", async () => {
  const first = await worker()
  await put(first.host, STRANGER)
  await first.host.compileAhead(PATH)
  const other = await worker()
  await put(other.host, STRANGER)
  const [{ compiled }] = first.told as [CompiledFile]
  // Each has a system of its own here, so the file has another key.
  other.host.learnFile({ key: await keyIn(other.host), compiled })
  expect(await other.run(PATH)).toEqual({ out: "", status: 0 })
  expect(other.compiled).toEqual([])
})
testReleased("nor does it read one that the page vouches for", async () => {
  const bytes = await Bun.file(`${RELEASE}/grep.wasm`).bytes()
  const source = await sourceOf(bytes)
  const [first, other] = [await worker(), await worker()]
  for (const { host } of [first, other]) {
    host.image.vouched.add(source, bytes.length)
    await put(host, bytes)
  }
  await first.host.compileAhead(PATH)
  const [{ compiled }] = first.told as [CompiledFile]
  other.host.learnFile({ key: await keyIn(other.host), compiled })
  const { files } = other.host
  const readAt = files.readAt.bind(files)
  let reads = 0
  files.readAt = (...given) => (reads++, readAt(...given))
  expect(await other.run(`echo alpha | ${PATH} a`)).toEqual({ out: "alpha\n", status: 0 })
  expect([other.compiled, reads]).toEqual([[], 0])
})
testReleased("one that the page vouches for keeps its number", async () => {
  const { host, compiled, told, run } = await worker()
  const bytes = await Bun.file(`${RELEASE}/grep.wasm`).bytes()
  host.image.vouched.add(await sourceOf(bytes), bytes.length)
  await put(host, bytes)
  await host.compileAhead(PATH)
  expect(told.map(({ compiled: { id } }) => id)).toEqual(compiled)
  expect(compiled).toEqual([host.image.entries.length])
  expect(await run(`echo alpha | ${PATH} a`)).toEqual({ out: "alpha\n", status: 0 })
  expect(compiled).toHaveLength(1)
})
testReleased(
  "the page gets the bytes of a program that can fork, once, to make copies from",
  async () => {
    const { host, shared, told, run } = await worker()
    const bytes = await Bun.file(`${RELEASE}/bash.wasm`).bytes()
    host.image.vouched.add(await sourceOf(bytes), bytes.length)
    await put(host, bytes)
    await host.compileAhead(PATH)
    expect((await run(`${PATH} -c :`)).status).toBe(0)
    const [{ id }] = told.map(({ compiled }) => compiled) as [Compiled]
    expect(shared.filter(([program]) => program === id)).toEqual([[id, bytes.length]])
    // Every Worker has the system's own programs.
    expect(shared).toContainEqual([0, undefined])
  },
)
testReleased("a start that comes meanwhile waits for the same work", async () => {
  const { host, compiled, run } = await worker()
  await put(host, STRANGER)
  const [, { status }] = await Promise.all([host.compileAhead(PATH), run(PATH)])
  expect(status).toBe(0)
  expect(compiled).toEqual([NONE])
})
testReleased("what is no program, or isn't there, is told to nobody but its start", async () => {
  const { host, told, run } = await worker()
  await host.compileAhead(PATH)
  await put(host, STRANGER.subarray(0, STRANGER.length - 1))
  await host.compileAhead(PATH)
  expect(told).toEqual([])
  // A shell takes what is no program for a script.
  expect((await run(`${PATH} 2>/dev/null`)).status).toBe(SYNTAX_ERROR)
})
testReleased("other contents are another program", async () => {
  const { host, compiled, run } = await worker()
  await put(host, STRANGER)
  await host.compileAhead(PATH)
  await put(host, build({ functions: [{ code: [0], export: "_start" }], pages: 1 }))
  expect((await run(PATH)).status).not.toBe(0)
  expect(compiled).toEqual([NONE, NONE])
})
testReleased("what somebody writes to while it is read is not taken for a program", async () => {
  const { host, compiled, told, run } = await worker()
  await put(host, STRANGER)
  const { files } = host
  const readAt = files.readAt.bind(files)
  const written: number[] = []
  files.readAt = (handle, into, at) => {
    const n = readAt(handle, into, at)
    if (written.length > 0) return n
    const writing = files.open(ROOT_INO, PATH, OpenFlag.WRITE, 0)
    written.push(files.write(writing, STRANGER.subarray(0, 1), 0))
    files.close(writing)
    return n
  }
  await host.compileAhead(PATH)
  expect(written).toEqual([1])
  expect([compiled, told]).toEqual([[], []])
  expect((await run(PATH)).status).toBe(0)
})
testReleased("a script still runs after somebody wanted it compiled", async () => {
  const { host, compiled, told, run } = await worker()
  await put(host, new TextEncoder().encode("#!/usr/bin/dash\necho script\n"))
  await host.compileAhead(PATH)
  expect([compiled, told]).toEqual([[], []])
  expect(await run(PATH)).toEqual({ out: "script\n", status: 0 })
})
testReleased(
  "two at once compile it once, and give back what they took for its bytes",
  async () => {
    const { host, compiled } = await worker()
    // Large enough to be counted.
    const bytes = await Bun.file(`${RELEASE}/grep.wasm`).bytes()
    host.image.vouched.add(await sourceOf(bytes), bytes.length)
    await put(host, bytes)
    const held = host.kernel.memoryHeld()
    await Promise.all([host.compileAhead(PATH), host.compileAhead(PATH)])
    expect(compiled).toHaveLength(1)
    expect(host.kernel.memoryHeld()).toBe(held)
  },
)
const PASSING = [new RangeError("out of memory"), new TypeError("the tool was not loaded")]
for (const failure of PASSING)
  testReleased(`after a ${failure.name} the first start compiles it again`, async () => {
    const { host, compiled, told, run } = await worker([failure])
    await put(host, STRANGER)
    await host.compileAhead(PATH)
    expect(told).toEqual([])
    expect((await run(PATH)).status).toBe(0)
    expect(compiled).toEqual([NONE, NONE])
  })
testReleased("a start that waited for work that failed tries once more", async () => {
  const { host, compiled, run } = await worker(PASSING.slice(0, 1))
  await put(host, STRANGER)
  const [, { status }] = await Promise.all([host.compileAhead(PATH), run(PATH)])
  expect(status).toBe(0)
  expect(compiled).toEqual([NONE, NONE])
})
testReleased("contents, not names, decide what is compiled", async () => {
  const { host, told, run } = await worker()
  const { files } = host
  // Of the same length: the one does nothing, and the other traps.
  const [good, bad] = [1, 0].map((code) =>
    build({ functions: [{ code: [code], export: "_start" }], pages: 1 }),
  ) as [Uint8Array, Uint8Array]
  const HARD = "/tmp/hard"
  /** Runs it after this Worker has heard once more of all that was compiled so far. */
  const runs = async (path = PATH): Promise<boolean> => {
    for (const file of told) host.learnFile(file)
    return (await run(path)).status === 0
  }
  const writeOver = (path: string, bytes: Uint8Array): void => {
    const handle = files.open(ROOT_INO, path, OpenFlag.WRITE, 0)
    expect(files.write(handle, bytes, 0)).toBe(bytes.length)
    files.close(handle)
  }
  await put(host, good)
  await host.compileAhead(PATH)
  expect(files.link(ROOT_INO, PATH, ROOT_INO, HARD)).toBeGreaterThanOrEqual(0)
  expect([await runs(), await runs(HARD)]).toEqual([true, true])
  writeOver(HARD, bad)
  expect(await runs()).toBe(false)
  writeOver(PATH, good)
  expect(await runs()).toBe(true)
  await files.put("/tmp/new", bad, 0o755)
  expect(files.rename(ROOT_INO, "/tmp/new", ROOT_INO, PATH)).toBeGreaterThanOrEqual(0)
  expect([await runs(), await runs(HARD)]).toEqual([false, true])
})
testReleased("a file that nobody may run stays so when it is compiled ahead", async () => {
  const { host, run } = await worker()
  await host.files.put(PATH, STRANGER, 0o644)
  await host.compileAhead(PATH)
  expect((await run(PATH)).status).toBe(126)
})
