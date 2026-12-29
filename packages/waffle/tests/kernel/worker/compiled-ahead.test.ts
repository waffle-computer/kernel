/** A program in a file that a Worker compiles before anybody starts it. */
import { afterEach, expect, mock, spyOn } from "bun:test"
import { sourceOf } from "../../../kernel/late/source.ts"
import { compile } from "../../../kernel/worker/compile.ts"
import { sh } from "./driver.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import type { Compiled, CompiledFile } from "../../../kernel/worker/program.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { nsAt } from "../../../store/time.ts"
import { bootWith } from "../check.ts"
import { Access, FileSystem, InodeField, keyOf, NONE, ProgramFiles } from "../core.ts"
import { CheckedCore } from "../core/checked.ts"
import { RELEASE } from "../places.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { AT_CWD, type World } from "../world.ts"
import { build } from "./module.ts"
import { auditKernel } from "../audit/kernel.ts"

const PATH = "/tmp/tool"
const SYNTAX_ERROR = 2
const TRAPPED = 1
const STRANGER = build({ functions: [{ code: [], export: "_start" }], pages: 1 })
const RETURNING = build({
  imports: [{ module: "wasi_snapshot_preview1", name: "proc_exit", params: [I32], results: [] }],
  functions: [{ code: [], export: "_start" }],
  pages: 1,
})

afterEach(() => mock.restore())
/** A Worker that notes what it compiles beside its shell, and what it tells the others. Its first compiles end with `failures`. */
async function worker(failures: readonly Error[] = []) {
  const compiled: number[] = []
  const told: CompiledFile[] = []
  const shared: Compiled[] = []
  const host = await bootWith(
    [{ id: "dash", path: "/usr/bin/dash", aliases: [] }],
    () => `${RELEASE}/dash.wasm`,
    undefined,
    {
      share: (each) => void shared.push(each),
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
async function put(host: SuspendHost, bytes: Uint8Array): Promise<void> {
  const { root } = await sceneOf(host)
  root.put(PATH, bytes, 0o755)
}
async function keyIn(host: SuspendHost): Promise<string> {
  const scene = await sceneOf(host)
  const { store, at } = scene
  const file = scene.root.look(PATH)
  const row = at.inode + scene.rowOf(file) * InodeField.WORDS
  const version = nsAt(store, row + InodeField.CONTENTS)
  return keyOf({ volume: file.dev - FileSystem.FILES, ino: file.ino, version })
}
/** Writes over the first bytes of a file. Answers how many. */
function writeOver({ by, tasks: [root] }: World, path: string, bytes: Uint8Array): number {
  const fd = by.open(root!, AT_CWD, path, true, 0, Access.Write, 0, 0)
  expect(fd).toBeGreaterThanOrEqual(0)
  const count = by.write(root!, fd, bytes)
  expect(by.close(root!, fd)).toBe(0)
  return count
}

testReleased(
  "its first start finds it compiled, and other Workers hear which file it is",
  async () => {
    const { host, compiled, told, run } = await worker()
    await put(host, RETURNING)
    await host.compileAhead(PATH)
    expect(compiled).toEqual([NONE])
    expect(told).toHaveLength(1)
    expect(await run(PATH)).toEqual({ out: "", status: 0 })
    expect(compiled).toEqual([NONE])
    expect(auditKernel(host.kernel)).toEqual([])
    // The module returns from _start. The Worker checks for a handler before it accepts that return.
    if (host.core instanceof CheckedCore)
      expect(host.core.tally.calls.holds_back?.taken).toBeGreaterThan(0)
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
  const { core } = other.host
  const reads = core ? spyOn(core, "readProgram") : spyOn(ProgramFiles.prototype, "read")
  expect(await other.run(`echo alpha | ${PATH} a`)).toEqual({ out: "alpha\n", status: 0 })
  expect([other.compiled, reads.mock.calls]).toEqual([[], []])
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
  "what is kept about the file of a program that can fork has none of its bytes",
  async () => {
    const { host, shared, told } = await worker()
    const bytes = await Bun.file(`${RELEASE}/bash.wasm`).bytes()
    host.image.vouched.add(await sourceOf(bytes), bytes.length)
    await put(host, bytes)
    await host.compileAhead(PATH)
    const [other] = shared.filter(({ id }) => id !== 0)
    // Whoever has to make its copies gets them here.
    expect(other?.source).toHaveLength(bytes.length)
    expect(told.map(({ compiled: { id, source } }) => [id, source])).toEqual([
      [other!.id, undefined],
    ])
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
  expect(await run(PATH)).toEqual({ out: "", status: TRAPPED })
  expect(compiled).toEqual([NONE, NONE])
})
testReleased("what somebody writes to while it is read is not taken for a program", async () => {
  const { host, compiled, told, run } = await worker()
  const scene = await sceneOf(host)
  let refused = 0
  let isRead = false
  // Each time somebody writes one turn later, until all of it has been read before that.
  for (let turns = 0; !isRead; turns++) {
    // Another file each time. One that has these bytes already would stay as it is, and somebody may know it.
    if (turns > 0) expect(scene.root.unlink(PATH)).toBe(0)
    await put(host, STRANGER)
    const before = compiled.length
    const ahead = host.compileAhead(PATH)
    for (let turn = 0; turn < turns; turn++) await Promise.resolve()
    isRead = compiled.length > before
    expect(writeOver(scene, PATH, STRANGER.subarray(0, 1))).toBe(1)
    await ahead
    if (compiled.length === before) refused++
    expect(told).toHaveLength(compiled.length)
  }
  expect(refused).toBeGreaterThan(0)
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
  const scene = await sceneOf(host)
  const { root } = scene
  // Of the same length: the one does nothing, and the other traps.
  const [good, bad] = [1, 0].map((code) =>
    build({ functions: [{ code: [code], export: "_start" }], pages: 1 }),
  ) as [Uint8Array, Uint8Array]
  const HARD = "/tmp/hard"
  /** Runs it after this Worker has heard once more of all that was compiled so far. */
  const statusOf = async (path = PATH): Promise<number> => {
    for (const file of told) host.learnFile(file)
    return (await run(path)).status
  }
  await put(host, good)
  await host.compileAhead(PATH)
  expect(root.link(PATH, HARD)).toBe(0)
  expect([await statusOf(), await statusOf(HARD)]).toEqual([0, 0])
  expect(writeOver(scene, HARD, bad)).toBe(bad.length)
  expect(await statusOf()).toBe(TRAPPED)
  expect(writeOver(scene, PATH, good)).toBe(good.length)
  expect(await statusOf()).toBe(0)
  root.put("/tmp/new", bad, 0o755)
  expect(root.rename("/tmp/new", PATH)).toBe(0)
  expect([await statusOf(), await statusOf(HARD)]).toEqual([TRAPPED, 0])
})
testReleased("a file that nobody may run stays so when it is compiled ahead", async () => {
  const { host, run } = await worker()
  const { root } = await sceneOf(host)
  root.put(PATH, STRANGER, 0o644)
  await host.compileAhead(PATH)
  expect((await run(PATH)).status).toBe(126)
})
