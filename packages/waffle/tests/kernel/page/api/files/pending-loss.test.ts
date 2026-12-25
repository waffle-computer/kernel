/** What a page's call answers that is under way when the workspace is lost, what a start tells that has lost it, and what goes on. */
import { expect, onTestFinished, test } from "bun:test"
import { addedTo } from "../../../../../kernel/core-install.ts"
import { installImage, SystemImage } from "../../../../../kernel/late/system-image.ts"
import { PageStore } from "../../../../../kernel/page/own/store.ts"
import { PageFiles } from "../../../../../kernel/page/page-files.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { OwnerLossReason, VfsErrorCode } from "../../../../../vfs/runtime-error.ts"
import {
  DISK_OWNER,
  Kernel,
  kernelLayout,
  loseDisk,
  newMemory,
  PAGE_OWNER,
  StoreErrno,
} from "../../../core.ts"
import { NearDisk } from "../../../late/near-disk.ts"
import { startLater } from "../start-later.ts"
import { Disk, errnoOf, fileRuntime } from "./file-runtime.ts"

const SAVED: RuntimeOptions = { filesystem: { storage: "opfs", name: "project" } }
const LOSS = { reason: OwnerLossReason.Superseded, message: "somebody took it" }
const LOST = { code: VfsErrorCode.OwnerLost }
/** More than any file here has. */
const MOST = 1000
const encoder = new TextEncoder()
type Files = Runtime["filesystem"]
/** Also after a failure, so that the next test can have the page. */
const endAfterwards = (runtime: Runtime): void =>
  onTestFinished(() => runtime.dispose().catch(() => {}))

const calls: Readonly<Record<string, (files: Files) => Promise<unknown>>> = {
  readFile: (files) => files.readFile("/work/long"),
  listFiles: (files) => files.listFiles("/work"),
  stat: (files) => files.stat("/work/long"),
  remove: (files) => files.remove("/work/tree"),
  move: (files) => files.move("/work/tree/a/x", "/work/tree/y"),
  chmod: (files) => files.chmod("/work/long", 0o600),
  mkdirp: (files) => files.mkdirp("/work/tree/a"),
}
for (const [name, call] of Object.entries(calls))
  test(`${name} that is under way when the workspace is lost says so`, async () => {
    const { runtime, filesystem, files, life } = await fileRuntime({
      disk: Disk.CALM,
      options: SAVED,
    })
    endAfterwards(runtime)
    await filesystem.mkdirp("/work/tree/a")
    await filesystem.writeFile("/work/tree/a/x", "x")
    await filesystem.writeFile("/work/long", new Uint8Array(1024 * 1024))
    await filesystem.sync()
    // After its first step, as when the page's turn ends there.
    const patient = files.patient.bind(files)
    files.patient = async (work) => {
      const result = await patient(work)
      if (!files.isLost) {
        loseDisk(files.w, files.at, DISK_OWNER + 1)
        life!.ownership.lose(LOSS)
      }
      return result
    }
    expect(await errnoOf(call(filesystem))).toMatchObject(LOST)
  })
test("calls that wait behind another one when the workspace is lost say so", async () => {
  const { runtime, filesystem, files, life } = await fileRuntime({
    disk: Disk.CALM,
    options: SAVED,
  })
  endAfterwards(runtime)
  await filesystem.writeFile("/work/long", new Uint8Array(1024 * 1024))
  await filesystem.writeFile("/work/old", "old")
  await filesystem.sync()
  const read = files.read.bind(files)
  files.read = (...given) => {
    queueMicrotask(() => {
      loseDisk(files.w, files.at, DISK_OWNER + 1)
      life!.ownership.lose(LOSS)
    })
    files.read = read
    return read(...given)
  }
  const waiting = [
    filesystem.readFile("/work/long"),
    // Neither of these has begun by then.
    filesystem.readText("/work/old"),
    filesystem.remove("/work/old", { ifContent: encoder.encode("old") }),
  ]
  for (const error of await Promise.all(waiting.map(errnoOf))) expect(error).toMatchObject(LOST)
})
test("a call after the loss changes nothing for the programs that go on", async () => {
  const { runtime, filesystem, files, life } = await fileRuntime({
    disk: Disk.CALM,
    options: SAVED,
  })
  endAfterwards(runtime)
  await filesystem.writeFile("/work/old", "old")
  loseDisk(files.w, files.at, DISK_OWNER + 1)
  life!.ownership.lose(LOSS)
  expect(await errnoOf(filesystem.remove("/work/old"))).toMatchObject(LOST)
  const { contents } = new PageStore(files)
  expect(await contents.readAnyway("/work/old", MOST)).toEqual(encoder.encode("old"))
})
test("a start that has lost its workspace never says that it is ready", async () => {
  const at = kernelLayout({ pages: 1024, processes: 32 })
  const memory = newMemory(at)
  new NearDisk(memory, at, false)
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  kernel.mutex.mayPark = false
  const states: string[] = []
  const onStateChange = ({ status }: { status: string }): void => void states.push(status)
  const { runtime, life, lastCalls, resolve } = startLater({
    filesystem: { ...SAVED.filesystem, onStateChange },
    onError: () => {},
  })
  runtime.filesystem.onOwnershipLost = ({ reason }) =>
    void states.push(`${reason} while ${runtime.filesystem.state.status}`)
  endAfterwards(runtime)
  const files = new PageFiles(memory, at, lastCalls)
  const image = new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  await installImage(files, image)
  loseDisk(files.w, files.at, DISK_OWNER + 1)
  life!.ownership.lose(LOSS)
  resolve({
    kernel,
    files,
    image,
    watches: () => addedTo(kernel).watches,
    bring: () => Promise.resolve(-StoreErrno.IO),
    placeCopies: () => {},
    packedProblem: () => undefined,
    stop: () => Promise.resolve(true),
  })
  expect(await errnoOf(runtime.filesystem.ready())).toMatchObject(LOST)
  expect(states).toEqual(["failed", "superseded while failed"])
})
test("a name is still found after a loss, because a lookup is no file call", async () => {
  const { runtime, filesystem, files, life } = await fileRuntime({
    disk: Disk.CALM,
    options: SAVED,
  })
  endAfterwards(runtime)
  await filesystem.writeFile("/etc/hosts", "10.1.2.3 box\n")
  const network = await runtime.network()
  loseDisk(files.w, files.at, DISK_OWNER + 1)
  life!.ownership.lose(LOSS)
  expect(await network.lookup("box")).toEqual([{ address: "10.1.2.3", family: 4 }])
  expect(await errnoOf(filesystem.readText("/etc/hosts"))).toMatchObject(LOST)
})
test("the end waits for the file that a lookup reads, and later ones read none", async () => {
  const { runtime, filesystem, files } = await fileRuntime()
  endAfterwards(runtime)
  await filesystem.writeFile("/etc/hosts", "10.1.2.3 box\n")
  const store = new PageStore(files)
  const goOn = Promise.withResolvers<void>()
  const patient = files.patient.bind(files)
  files.patient = async (work) => {
    await goOn.promise
    return patient(work)
  }
  const reading = store.contents.readAnyway("/etc/hosts", MOST)
  let isOver = false
  const end = store.end().then(() => void (isOver = true))
  await Bun.sleep(0)
  expect(isOver).toBe(false)
  goOn.resolve()
  expect(await reading).toEqual(encoder.encode("10.1.2.3 box\n"))
  await end
  expect(await errnoOf(store.contents.readAnyway("/etc/hosts", MOST))).toBe(Errno.ECANCELED)
})
