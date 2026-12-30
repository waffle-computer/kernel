/**
 * The page is gone at any moment. The next one finds the old file or the new one, never a part, and learns which of its
 * requests got through. The disk saves here before every step of the page, so there is a crash after every single change.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { Head } from "../../../../../kernel/tables/store.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { Disk, errnoOf, type FileRuntime } from "../files/file-runtime.ts"
import { bytesOf, durable, endAll, read, stageOf, start, visible, waiting } from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const OLD = "the old contents"
const NEW = "the new contents, which are longer"
const operation = "install"

/** Keeps what a crash would have left after each flush. */
class Crashing extends MemoryFile {
  readonly states: MemoryFile[] = []
  isKept = false
  override flush(): void {
    super.flush()
    if (this.isKept) this.states.push(this.crashed(() => false))
  }
}
/** From here on every step of the page waits until all before it is on the disk. */
function saveBeforeSteps(files: PageFiles): void {
  const patient = files.patient.bind(files)
  files.patient = async (work) => {
    const ticket = files.askSync()
    while (Atomics.load(files.w, Head.SYNC_DONE) - ticket < 0) await Bun.sleep(0)
    return patient(work)
  }
}
async function contents(root: RootedFilesystem): Promise<unknown> {
  const { kind } = await root.stat("a", { follow: false })
  return kind === "symlink" ? "a link" : read(root, "a")
}

interface Case {
  readonly after: string
  readonly isDurable?: boolean
  prepare?(root: RootedFilesystem, all: FileRuntime): Promise<void>
  ask(root: RootedFilesystem): Promise<unknown>
}
const CASES: Readonly<Record<string, Case>> = {
  "a file is replaced durably": {
    after: NEW,
    isDurable: true,
    ask: (root) => root.replaceFile("a", bytesOf(NEW), durable(operation)),
  },
  "a file is replaced": {
    after: NEW,
    ask: (root) => root.replaceFile("a", bytesOf(NEW), visible(operation)),
  },
  "a file is replaced with a stage": {
    after: NEW,
    isDurable: true,
    ask: async (root) => root.replaceFile("a", await stageOf(root, NEW), durable(operation)),
  },
  "a link is put in the place of a file": {
    after: "a link",
    isDurable: true,
    ask: (root) => root.replaceSymlink("a", "b", durable(operation)),
  },
  "a file is replaced behind a program's link": {
    after: NEW,
    prepare: async (root, { filesystem, beside }) => {
      await filesystem.mkdirp("/work/dir")
      expect(beside.user.symlink(".", "/work/dir/link")).toBe(0)
      await root.replaceFile("dir/a", bytesOf(OLD), visible("first of all"))
    },
    ask: (root) => root.replaceFile("dir/link/a", bytesOf(NEW), visible(operation)),
  },
}
/** What the next page finds, and that it can make the same request once more. */
async function look(
  file: MemoryFile,
  { after, prepare, ask }: Case,
): Promise<"committed" | "not-committed"> {
  // The one before it is gone.
  await endAll()
  const all = await start({ disk: Disk.CALM, file })
  const root = await all.filesystem.root(prepare ? "/work" : "/system")
  const folder = prepare ? await all.filesystem.root("/work/dir") : root
  const found = await contents(folder)
  expect([OLD, after]).toContain(found as string)
  const outcome = await root.reconcile(operation)
  if (outcome.status === "unknown") throw new Error("It has to know")
  expect([found, outcome.status]).toEqual([found, found === after ? "committed" : "not-committed"])
  const version = (await folder.stat("a", { follow: false })).version
  if (outcome.status === "committed") expect(outcome.receipt.version).toEqual(version)
  expect(waiting(all)).toEqual([])
  await ask(root)
  expect(await contents(folder)).toBe(after)
  const now = (await folder.stat("a", { follow: false })).version
  if (outcome.status === "committed") expect(now).toEqual(version)
  expect(waiting(all)).toEqual([])
  return outcome.status
}
for (const [what, one] of Object.entries(CASES))
  test(`${what}, and the page is gone at any moment`, async () => {
    const file = new Crashing()
    const all = await start({ disk: Disk.CALM, file })
    const { filesystem, files } = all
    await filesystem.mkdirp("/system")
    const root = await filesystem.root(one.prepare ? "/work" : "/system")
    await one.prepare?.(root, all)
    if (!one.prepare) await root.replaceFile("a", bytesOf(OLD), visible("first of all"))
    await root.sync()
    file.isKept = true
    saveBeforeSteps(files)
    await one.ask(root)
    const count = file.states.length
    if (!one.isDurable) await root.sync()
    const outcomes: string[] = []
    for (const state of file.states.splice(0)) outcomes.push(await look(new MemoryFile(state), one))
    // Once it got through, it stays so, and a durable one has got through when its caller hears of it.
    expect(outcomes.toSorted().toReversed()).toEqual(outcomes)
    expect(outcomes[0]).toBe("not-committed")
    expect(outcomes.at(-1)).toBe("committed")
    if (one.isDurable) expect(outcomes[count - 1]).toBe("committed")
    // At least the new file, its record and its name.
    expect(count).toBeGreaterThan(2)
  })

test("requests one after another each have their own answer after a crash", async () => {
  const file = new Crashing()
  const all = await start({ disk: Disk.CALM, file })
  const root = await all.filesystem.root("/")
  const ids = ["one", "two", "three"]
  file.isKept = true
  saveBeforeSteps(all.files)
  for (const id of ids) await root.replaceFile("a", bytesOf(id), visible(id))
  await root.sync()
  const seen = new Set<string>()
  for (const state of file.states.splice(0)) {
    await endAll()
    const next = await start({ disk: Disk.CALM, file: new MemoryFile(state) })
    const again = await next.filesystem.root("/")
    const done: string[] = []
    for (const id of ids) if ((await again.reconcile(id)).status === "committed") done.push(id)
    // In their order, and the file is as the last one of them left it.
    expect(done).toEqual(ids.slice(0, done.length))
    const last = done.at(-1)
    if (last) expect(await read(again, "a")).toBe(last)
    else expect(await errnoOf(again.stat("a"))).toBe(Errno.ENOENT)
    seen.add(done.join())
  }
  expect(Array.from(seen)).toEqual(["", "one", "one,two", "one,two,three"])
})
