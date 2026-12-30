/** A runtime ends also when what the call of a folder waits for never comes. The call is told so. */
import { afterAll, expect, test } from "bun:test"
import type { OpenFile, RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { BLOCK } from "../../../../../kernel/abi/calls.ts"
import { PAGE_OWNER } from "../../../../../kernel/tables/layout.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { Disk, errnoOf, fileRuntime, type FileRuntime } from "../files/file-runtime.ts"
import { abortable, bytesOf, durable, write } from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

/** How long the calls of a folder may still wait once the end has begun. */
const LIMIT_MS = 50
/** Whatever takes longer never ends. Without programs to end, a runtime waits for the lock twice for one second. */
const HANG_MS = 10_000
/** A disk never gets this far. */
const UNREACHED = 1_000_000
const WHOLE = { style: "flock", type: "exclusive" } as const
const RANGE = { style: "posix", type: "exclusive", start: 0n, length: 1n } as const

interface Begun {
  readonly all: FileRuntime
  readonly root: RootedFilesystem
}
async function begin(disk: Disk): Promise<Begun> {
  const options = { filesystem: { shutdownTimeoutMs: LIMIT_MS } }
  const all = await fileRuntime({ disk, options })
  await all.filesystem.ready()
  const root = await all.filesystem.root("/")
  await write(root, "data", "0123456789")
  return { all, root }
}
const openAll = (root: RootedFilesystem, count: number): Promise<OpenFile[]> =>
  Promise.all(Array.from({ length: count }, () => root.open("data", { access: "readwrite" })))
/**
 * Somebody has the lock of the kernel's tables from now on, and never gives it back. Only for a runtime without a disk: that of
 * the tests is in this thread and sleeps until it has the same lock, so nothing here would ever go on.
 */
function keepLock({ memory, at }: FileRuntime): void {
  new LockKeeper({ memory, at }, PAGE_OWNER + 3).take()
}
/** What the calls end with when the runtime ends while they wait. */
async function atEnd({ runtime }: FileRuntime, calls: readonly Promise<unknown>[]) {
  const answers = calls.map(errnoOf)
  const first = await Promise.race([Promise.race(answers), Bun.sleep(LIMIT_MS)])
  expect(first).toBeUndefined()
  // That programs could not be ended because of the lock is what this says then, and right.
  const end = runtime.dispose().catch(() => {})
  const all = Promise.all(answers).then(async (every) => {
    await end
    return every
  })
  return Promise.race([all, Bun.sleep(HANG_MS).then(() => "never ends")])
}

test("a runtime ends while the first lock of a folder waits for the kernel's lock", async () => {
  const { all, root } = await begin(Disk.NONE)
  const [file] = (await openAll(root, 1)) as [OpenFile]
  keepLock(all)
  expect(await atEnd(all, [file.lock(WHOLE)])).toEqual([Errno.ECANCELED])
})
test("a runtime ends while locks and files with locks wait for the kernel's lock", async () => {
  const { all, root } = await begin(Disk.NONE)
  const files = (await openAll(root, 5)) as [OpenFile, OpenFile, OpenFile, OpenFile, OpenFile]
  const [ranges, unlocks, waits, isNew, closes] = files
  await ranges.lock(RANGE)
  await unlocks.lock({ ...WHOLE, type: "shared" })
  await closes.lock({ ...WHOLE, type: "shared" })
  const { signal, abort } = abortable()
  const unwanted = waits.lock({ ...WHOLE, wait: true, signal })
  await Bun.sleep(LIMIT_MS)
  keepLock(all)
  abort()
  // In Rust nobody needs the kernel's lock to stop waiting.
  const { inRust } = all.files
  if (inRust) expect(await errnoOf(unwanted)).toBe(Errno.EINTR)
  const calls = [
    ranges.close(),
    unlocks.lock({ ...WHOLE, type: "unlock" }),
    isNew.lock(RANGE),
    closes.close(),
  ].concat(inRust ? [] : [unwanted])
  expect(await atEnd(all, calls)).toEqual(calls.map(() => Errno.ECANCELED))
})
test("a runtime ends while a folder waits for a disk that never answers", async () => {
  const { all, root } = await begin(Disk.CALM)
  const { files } = all
  const [file] = (await openAll(root, 1)) as [OpenFile]
  const askSync = files.askSync.bind(files)
  // What the end itself saves gets through.
  files.askSync = () => {
    files.askSync = askSync
    return askSync() + UNREACHED
  }
  files.read = () => BLOCK
  const calls = [
    root.replaceFile("new", bytesOf("x"), durable("never saved")),
    file.read(new Uint8Array(1), { offset: 0n }),
  ]
  expect(await atEnd(all, calls)).toEqual(calls.map(() => Errno.ECANCELED))
})
