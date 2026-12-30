/** What a call says that waits for something else than the disk when the workspace is lost, and a start that fails because of the loss. */
import { afterAll, expect, onTestFinished, spyOn, test } from "bun:test"
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { MountSpec } from "../../../../../kernel/page/types/mounts.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { OwnerLossReason, VfsErrorCode } from "../../../../../vfs/runtime-error.ts"
import { DISK_OWNER } from "../../../../../kernel/tables/layout.ts"
import { Durable, Head } from "../../../../../kernel/tables/store.ts"
import { loseDisk } from "../../../core.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { Tool } from "../catalog/world.ts"
import { machineOf } from "../life/machine.ts"
import { startLater } from "../start-later.ts"
import { Disk, errnoOf, type FileRuntime, fileRuntime } from "./file-runtime.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const SAVED: RuntimeOptions = { filesystem: { storage: "opfs", name: "project" } }
const LOSS = { reason: OwnerLossReason.Superseded, message: "somebody took it" }
const LOST = { code: VfsErrorCode.OwnerLost }
/** So long the lock is waited for before the loss. */
const QUIET_MS = 20

/** The disk Worker has marked its end, and the page doesn't know it yet. */
const mark = ({ files }: FileRuntime): void => loseDisk(files.w, files.at, DISK_OWNER + 1)
function lose(all: FileRuntime): void {
  mark(all)
  all.life!.ownership.lose(LOSS)
}
async function saved(): Promise<FileRuntime> {
  const all = await fileRuntime({ disk: Disk.CALM, options: SAVED })
  onTestFinished(() => all.runtime.dispose().catch(() => {}))
  await all.filesystem.ready()
  return all
}

test("a read of a program whose download never ends says at once that the workspace is lost", async () => {
  const all = await saved()
  const gate = Promise.withResolvers<void>()
  onTestFinished(() => gate.resolve())
  const tool = new Tool({ gate: gate.promise })
  await installPrograms(all.runtime, [tool.pkg])
  const folder = await all.filesystem.root("/usr/bin")
  const { signal } = new AbortController()
  const reading = [
    errnoOf(all.filesystem.readFile("/usr/bin/tool")),
    errnoOf(all.filesystem.readFile("/usr/bin/tool", { signal })),
    errnoOf(folder.readFile("tool")),
  ]
  while (tool.loads === 0) await Bun.sleep(1)
  await Bun.sleep(QUIET_MS)
  lose(all)
  expect(await Promise.all(reading)).toMatchObject([LOST, LOST, LOST])
})
test.each([
  ["has been told of the loss", lose],
  ["has not been told yet", mark],
])(
  "a read of a program's second name says so too when the bytes were there already and the page %s",
  async (_, happens) => {
    const all = await saved()
    await installPrograms(all.runtime, [new Tool().pkg])
    await all.filesystem.readFile("/usr/bin/tool")
    const { subtle } = crypto
    const digest = subtle.digest.bind(subtle)
    // The page compares the bytes of both names before it takes them.
    const comparing = spyOn(subtle, "digest").mockImplementation((...given) => {
      happens(all)
      return digest(...given)
    })
    onTestFinished(() => comparing.mockRestore())
    expect(await errnoOf(all.filesystem.readFile("/bin/tool"))).toMatchObject(LOST)
    expect(comparing).toHaveBeenCalled()
  },
)
test("a lock that somebody else has is waited for no longer", async () => {
  const all = await saved()
  await all.filesystem.writeFile("/data", "x")
  const root = await all.filesystem.root("/")
  const open = () => root.open("data", { access: "readwrite" })
  const [holder, waiter] = [await open(), await open()]
  await holder.lock({ style: "flock", type: "exclusive" })
  const waiting = errnoOf(waiter.lock({ style: "flock", type: "exclusive", wait: true }))
  await Bun.sleep(QUIET_MS)
  lose(all)
  expect(await waiting).toMatchObject(LOST)
})
test.each([
  ["has been told of the loss", true],
  ["has not been told yet that the disk Worker has marked its end", false],
])("a start that fails when the page %s says so, and so do later calls", async (_, isTold) => {
  // A start doesn't go on without a mount that the page asks for.
  const mounts: readonly MountSpec[] = [
    { at: "/", type: "diskfs" },
    { at: "/tmp", type: "tmpfs" },
  ]
  const { runtime, life, lastCalls, resolve } = startLater({ ...SAVED, mounts, onError: () => {} })
  onTestFinished(() => runtime.dispose().catch(() => {}))
  const machine = machineOf(undefined, lastCalls)
  const { files } = machine
  files.w[Head.DURABLE] = Durable.DISK
  loseDisk(files.w, files.at, DISK_OWNER + 1)
  // What the start needs next is only on the disk.
  files.patient = () => Promise.resolve(-StoreErrno.IO)
  if (isTold) life!.ownership.lose(LOSS)
  resolve(machine)
  const { filesystem } = runtime
  expect(await errnoOf(filesystem.ready())).toMatchObject(LOST)
  expect(filesystem.state).toMatchObject({ status: "failed", error: LOST })
  expect(filesystem.ownershipLost).toBe(true)
  expect(await errnoOf(filesystem.readFile("/x"))).toMatchObject(LOST)
})
