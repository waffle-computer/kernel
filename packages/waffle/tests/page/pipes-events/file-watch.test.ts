/** `runtime.filesystem.watch`: what the page hears of changes, by itself and by programs. The tables are real ones. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { WatchBatch } from "../../../kernel/page/watch-batch.ts"
import { type Made, makeRuntime } from "../../kernel/page/api/fake-worker.ts"
import type { Someone } from "../../kernel/page/beside.ts"
import { ProgramCalls } from "../../kernel/page/program-calls.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

/** One change more than a queue of the kernel holds, which is as many as Linux has. */
const TOO_MANY = 16_385
const PATIENCE_MS = 10_000

const encoder = new TextEncoder()
const made: Made[] = []
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose()
})

interface Page extends Made {
  readonly program: Someone
}
async function start(): Promise<Page> {
  const page = makeRuntime({})
  made.push(page)
  await page.runtime.filesystem.mkdirp("/tmp/in/below")
  return { ...page, program: page.beside.system }
}

class Heard {
  readonly batches: WatchBatch[] = []
  closes = 0
  private readonly watch: { readonly closed: Promise<void>; close(): void }
  private constructor({ runtime }: Page, path: string, recursive: boolean) {
    this.watch = runtime.filesystem.watch(path, {
      recursive,
      onBatch: (batch) => void this.batches.push(batch),
      onClose: () => void this.closes++,
    })
  }
  /** The kernel knows of the watch when this is over, and nothing has been heard yet. */
  static async on(page: Page, path: string, recursive = false): Promise<Heard> {
    // Create it before subscribing so only a write can announce that the watch is ready.
    const probe = `${path}/probe`
    expect(page.program.write(probe, new Uint8Array())).toBe(0)
    const heard = new Heard(page, path, recursive)
    while (heard.batches.length === 0) {
      expect(page.program.write(probe, encoder.encode("x"))).toBe(1)
      // FileCalls.sync awaits PageWatches.flush, which delivers every queued batch before
      // it returns. A write before registration has no event. None can arrive after forget().
      await page.runtime.filesystem.sync()
    }
    expect(heard.all()).toContain("change probe")
    heard.forget()
    return heard
  }
  all(): string[] {
    return this.batches.flatMap(({ kind, events }) =>
      kind === "events" ? events.map(({ type, name }) => `${type} ${name}`) : [kind],
    )
  }
  forget(): void {
    this.batches.length = 0
  }
  async until(what: string): Promise<void> {
    const end = performance.now() + PATIENCE_MS
    while (!this.all().includes(what)) {
      if (performance.now() > end) throw new Error(`no ${what}, but ${this.all().join(", ")}`)
      await Bun.sleep(1)
    }
  }
  /** Until nothing more comes of what has been done already. */
  async isQuiet(): Promise<void> {
    for (let count = -1; count !== this.batches.length; await Bun.sleep(20))
      count = this.batches.length
  }
  close(): Promise<void> {
    this.watch.close()
    return this.watch.closed
  }
}

test("a page that waits hears of a program's write and of its own", async () => {
  const page = await start()
  const { filesystem } = page.runtime
  await filesystem.writeFile("/tmp/in/one", "1")
  const heard = await Heard.on(page, "/tmp/in")
  page.program.write("/tmp/in/one", encoder.encode("22"))
  await heard.until("change one")
  expect(await filesystem.readText("/tmp/in/one")).toBe("22")
  await heard.isQuiet()
  heard.forget()
  await filesystem.writeFile("/tmp/in/one", "333")
  await heard.until("change one")
  await filesystem.remove("/tmp/in/one")
  await heard.until("rename one")
})

test("only a recursive watch hears of what is below, with the path from its directory", async () => {
  const page = await start()
  const flat = await Heard.on(page, "/tmp/in")
  const deep = await Heard.on(page, "/tmp/in", true)
  await flat.isQuiet()
  flat.forget()
  page.program.write("/tmp/in/below/file", encoder.encode("x"))
  await deep.until("rename below/file")
  page.program.write("/tmp/in/last", encoder.encode("x"))
  await flat.until("rename last")
  expect(flat.all().filter((each) => each.includes("below"))).toEqual([])
})

test("a watch that is closed ends once, and the others of the same directory go on", async () => {
  const page = await start()
  const first = await Heard.on(page, "/tmp/in")
  const second = await Heard.on(page, "/tmp/in")
  await first.isQuiet()
  first.forget()
  await Promise.all([first.close(), first.close()])
  page.program.write("/tmp/in/after", encoder.encode("x"))
  await second.until("rename after")
  expect(first.all()).toEqual([])
  expect(first.closes).toBe(1)
  expect(second.closes).toBe(0)
})

test("more changes than there is room for are told as an overflow, and all of them are done", async () => {
  const page = await start()
  const heard = await Heard.on(page, "/tmp/in")
  // The page can't look before this is over, as it does all of it at once.
  for (let turn = 0; turn < TOO_MANY; turn++)
    page.program.write(`/tmp/in/${turn % 2 ? "odd" : "even"}`, encoder.encode(`${turn}`))
  await heard.until("overflow")
  await heard.isQuiet()
  expect(await page.runtime.filesystem.readText("/tmp/in/even")).toBe(`${TOO_MANY - 1}`)
  heard.forget()
  page.program.write("/tmp/in/next", encoder.encode("x"))
  await heard.until("rename next")
  expect(heard.all()).not.toContain("overflow")
})

test("a watch ends with its directory, and with the runtime", async () => {
  const page = await start()
  await page.runtime.filesystem.mkdirp("/tmp/short")
  const short = await Heard.on(page, "/tmp/short")
  const long = await Heard.on(page, "/tmp/in")
  await page.runtime.filesystem.remove("/tmp/short/probe")
  await page.runtime.filesystem.remove("/tmp/short")
  while (short.closes === 0) await Bun.sleep(1)
  expect(long.closes).toBe(0)
  await page.runtime.dispose()
  expect([short.closes, long.closes]).toEqual([1, 1])
})

test("a page that finds no free watcher is told so, and watches as soon as there is one", async () => {
  const page = await start()
  const { world } = page.beside
  const task = page.beside.newProcess()
  const calls = new ProgramCalls(world, task)
  const take = (): number => calls.call("inotify_init1", 0)
  let last = take()
  for (let next = last; next >= 0; next = take()) last = next
  const refused = Promise.withResolvers<Error>()
  page.runtime.filesystem.watch("/tmp/in", { onError: refused.resolve })
  expect((await refused.promise).message).toContain("cannot watch /tmp/in")
  expect(world.by.close(task, last)).toBe(0)
  const heard = await Heard.on(page, "/tmp/in")
  page.program.write("/tmp/in/later", encoder.encode("x"))
  await heard.until("rename later")
})
