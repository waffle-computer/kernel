/** What calls of the page on files say when a table is found broken: those that wait for a turn, the lock or the disk, and later ones. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { isInRust } from "../core/files.ts"
import { LockTaken } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { Disk, fileRuntime } from "./api/files/file-runtime.ts"
import { machineOf } from "./api/life/machine.ts"
import { bytesOf } from "./api/rooted/product.ts"
import { BROKEN, noteBroken, uncaughtIn } from "./broken-note.ts"

await chooseForFile(afterAll)

const rustOnly = test.skipIf(!isInRust())
const NAMED = `Error: ${BROKEN}`
/** The page would have looked again by then. */
const QUIET_MS = 30
const MIB = 1024 * 1024
/** Fewer than the program has, so it can't come in one step. */
const CACHE_PAGES = 256
const CANCELLED = "nobody waits for this start"

const refusal = (call: Promise<unknown>): Promise<string> =>
  call.then((answer) => `it answered ${String(answer)}`, String)

/** A page whose files are there, with a program in the image and an open file for it. */
async function withTool(tool: Uint8Array<ArrayBuffer>) {
  const { runtime, filesystem, files, core } = await fileRuntime({
    disk: Disk.CALM,
    pages: CACHE_PAGES,
    tool,
  })
  const { kernel } = core!
  await filesystem.writeFile("/work/other", "other")
  const root = await filesystem.root("/bin")
  const file = await root.open("tool", { access: "readwrite" })
  // It fails with the same error, but gives the page back.
  const end = (): Promise<string> => refusal(runtime.dispose())
  return { filesystem, root, file, kernel, rust: files.inRust!, end }
}

rustOnly("a call that waits for the disk names the table, and so do those behind it", async () => {
  const { files, kernel } = machineOf()
  const begun: string[] = []
  const first = refusal(files.patient(() => (begun.push("first"), BLOCK)))
  const second = refusal(files.patient(() => begun.push("second")))
  await Bun.sleep(QUIET_MS)
  noteBroken(kernel)
  expect(await Promise.all([first, second])).toEqual([NAMED, NAMED])
  expect(begun).not.toContain("second")
})

rustOnly("a call that finds the lock taken each time names the table", async () => {
  const { files, kernel } = machineOf()
  const waiting = refusal(
    files.patient(() => {
      throw new LockTaken()
    }),
  )
  await Bun.sleep(QUIET_MS)
  noteBroken(kernel)
  expect(await waiting).toBe(NAMED)
})

rustOnly("the table is the reason, and not the end of the runtime or of the start", async () => {
  const { files, kernel } = machineOf(undefined, new LastCalls(0, AbortSignal.abort()))
  const start = new Steps(files, AbortSignal.abort(CANCELLED))
  expect(await refusal(start.attempt(() => 0))).toBe(CANCELLED)
  const last = files.patient(() => {
    noteBroken(kernel)
    return BLOCK
  })
  expect(await refusal(last)).toBe(NAMED)
  expect(await refusal(start.attempt(() => 0))).toBe(NAMED)
})

rustOnly("a fill goes on with no further part, and lets the next call have its turn", async () => {
  const { filesystem, file, kernel, rust, end } = await withTool(new Uint8Array(4 * MIB))
  const fill = rust.fill.bind(rust)
  let parts = 0
  const trace = spyOn(rust, "fill").mockImplementation((part, data) => {
    const next = fill(part, data)
    if (next === undefined || next <= 0) return next
    parts++
    noteBroken(kernel)
    return next
  })
  try {
    const writing = refusal(file.write(Uint8Array.of(66), { offset: 0n }))
    const reading = refusal(filesystem.readText("/work/other"))
    expect(await Promise.all([writing, reading])).toEqual([NAMED, NAMED])
    expect(parts).toBe(1)
  } finally {
    trace.mockRestore()
    await end()
  }
})

rustOnly("every later call on a file, a folder or a path names the table", async () => {
  const uncaught = await uncaughtIn(async () => {
    const { filesystem, root, file, kernel, end } = await withTool(bytesOf("first second"))
    const into = new Uint8Array(5)
    noteBroken(kernel)
    const calls: Readonly<Record<string, () => Promise<unknown>>> = {
      read: () => file.read(into),
      "read at a place": () => file.read(into, { offset: 6n }),
      write: () => file.write(into, { offset: 0n }),
      "seek from the end": () => file.seek(0n, "end"),
      "lock from the end": () => file.lock({ style: "posix", type: "exclusive", whence: "end" }),
      open: () => root.open("tool"),
      stat: () => root.stat("tool"),
      unlink: () => root.unlink("tool"),
      readText: () => filesystem.readText("/work/other"),
      writeFile: () => filesystem.writeFile("/work/other", "more"),
      sync: () => filesystem.sync(),
    }
    const said: Record<string, string> = {}
    for (const [what, call] of Object.entries(calls)) said[what] = await refusal(call())
    await end()
    expect(said).toEqual(Object.fromEntries(Object.keys(calls).map((what) => [what, NAMED])))
  })
  expect(uncaught).toEqual([])
})
