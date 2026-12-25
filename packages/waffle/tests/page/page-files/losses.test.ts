/** What a page is told when its disk is lost or refuses the last save, in the words of `docs/storage.md`. */
import { afterEach, beforeEach, expect, onTestFinished, spyOn, test } from "bun:test"
import type { FromDisk, OwnDiskSetup } from "../../../kernel/page/disk-messages.ts"
import { createRuntime } from "../../../kernel/page/api/start.ts"
import { startMachine } from "../../../kernel/page/own/machine.ts"
import { System } from "../../../kernel/page/system.ts"
import type { Runtime, RuntimeOptions } from "../../../runtime.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { Errno } from "../../../vfs/errno.ts"
import { OwnerLossReason } from "../../../vfs/runtime-error.ts"
import { machineOf } from "../../kernel/page/api/life/machine.ts"
import { startLater } from "../../kernel/page/api/start-later.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "../../kernel/page/played.ts"

const SAVED = { storage: "opfs", name: "project" } as const

const ends: (() => void)[] = []
beforeEach(() => void ends.push(playNoPrograms()))
afterEach(() => {
  for (const end of ends.splice(0)) end()
})

/** A disk Worker that gets its messages as a browser sends them, and has its Web Lock from the first one on. */
class Disk extends PlayedWorker {
  private readonly first = Promise.withResolvers<OwnDiskSetup>()
  readonly setup = this.first.promise
  private readonly over = Promise.withResolvers<void>()
  constructor(private readonly locks: PlayedLocks) {
    super()
  }
  override postMessage(message?: unknown): void {
    const got = structuredClone(message) as OwnDiskSetup | { readonly goAhead: true }
    if ("goAhead" in got) return
    void this.locks.request(lifeLock(got.life), {}, () => this.over.promise)
    this.first.resolve(got)
  }
  override vanish(): void {
    super.vanish()
    this.over.resolve()
  }
  says(data: FromDisk): void {
    this.onmessage?.({ data })
  }
}
/** A runtime with files that last, as a page makes it. Its disk Worker says what the test has it say. */
function withDisk(more: RuntimeOptions = {}): { runtime: Runtime; disk: Disk } {
  const locks = new PlayedLocks()
  const disk = new Disk(locks)
  const boot = System.boot.bind(System)
  const booting = spyOn(System, "boot").mockImplementation((options) => boot({ ...options, locks }))
  ends.push(() => booting.mockRestore())
  const workers = { disk: () => disk as unknown as Worker }
  const runtime = createRuntime({ filesystem: SAVED, workers, ...more }, startMachine)
  onTestFinished(() => runtime.dispose().catch(() => {}))
  return { runtime, disk }
}
const reasonOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => "there is no error",
    (error: unknown) => error,
  )
/** What the disk Worker is told, or why the start is over before that. */
const setupIn = ({ runtime, disk }: ReturnType<typeof withDisk>): Promise<unknown> =>
  Promise.race([disk.setup, reasonOf(runtime.filesystem.ready())])

test("a disk Worker is told how long to wait for the volume", async () => {
  const workspaceOwnership = { onBusy: "wait", reloadGraceMs: 5, handoffTimeoutMs: 7 } as const
  expect(await setupIn(withDisk({ workspaceOwnership }))).toMatchObject({
    patience: { onBusy: "wait", reloadGraceMs: 5, handoffTimeoutMs: 7 },
  })
})
// The Worker gets a copy of what it is told, and no browser copies a signal.
test("a start with the page's own signal reaches the disk Worker too", async () => {
  const { signal } = new AbortController()
  const setup = await setupIn(withDisk({ workspaceOwnership: { onBusy: "wait", signal } }))
  expect(setup).toMatchObject({ patience: { onBusy: "wait" } })
})
// The start fails with an `Error` that has no code.
test.failing(
  "a disk Worker that ends by itself during the start is a storage failure",
  async () => {
    const { runtime, disk } = withDisk()
    const starting = reasonOf(runtime.filesystem.ready())
    await disk.setup
    disk.says({ here: true })
    disk.vanish()
    expect(await starting).toMatchObject({ name: "VfsErrnoError", errno: Errno.EIO })
  },
)
// The status stays `ready`, reads still answer from memory, and writes fail with `EIO`.
test.failing(
  "a runtime that has lost its volume has failed, and says so to each call",
  async () => {
    const { runtime, life, resolve } = startLater({ filesystem: SAVED })
    onTestFinished(() => runtime.dispose().catch(() => {}))
    const { filesystem } = runtime
    resolve(machineOf())
    await filesystem.ready()
    life!.ownership.lose({ reason: OwnerLossReason.Fault, message: "the disk is gone" })
    expect(filesystem.ownershipLost).toBe(true)
    const calls = [
      filesystem.readFile("/tmp/file"),
      filesystem.writeFile("/tmp/file", "late"),
      filesystem.sync(),
    ]
    const lost = calls.map(() => ({ code: "OWNER_LOST" }))
    expect(filesystem.state.status).toBe("failed")
    expect(await Promise.all(calls.map(reasonOf))).toMatchObject(lost)
  },
)
// It only says that not all files were saved.
test.failing("an end that could not save a volume names it", async () => {
  const { runtime, resolve } = startLater({ filesystem: SAVED })
  resolve(machineOf(() => Promise.resolve(false)))
  await runtime.filesystem.ready()
  expect(String(await reasonOf(runtime.dispose()))).toContain(SAVED.name)
})
