/** `runtime.mounts` and the file systems that a runtime starts with. */
import { diskLost } from "../../../audit/handles.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { MountKind } from "../../../../../kernel/page/api/mounts/options.ts"
import { NotBuiltYet } from "../../../../../kernel/page/api/not-built.ts"
import { Steps } from "../../../../../kernel/page/own/files/steps.ts"
import { Mounts } from "../../../../../kernel/page/own/mounts/mounts.ts"
import type { MountInfo, MountSpec } from "../../../../../kernel/page/types/mounts.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { OwnerLossReason, VfsError, VfsErrorCode } from "../../../../../vfs/runtime-error.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { Access } from "../../../../../kernel/tables/layout.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { FIRST_VOLUME, MountField } from "../../../../../kernel/tables/store.ts"
import { LockTaken } from "../../../../../kernel/tables/lock.ts"
import { mountRow } from "../../../../../kernel/tables/mounts.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { isInRust } from "../../../core/files.ts"
import { patiently } from "../../beside.ts"
import { Disk, errnoOf } from "../files/file-runtime.ts"
import { machineOf } from "../life/machine.ts"
import { endAll, read, start, write } from "../rooted/product.ts"
import { startLater } from "../start-later.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const KIB = 1024
const PAGE = 4 * KIB
const TOP = { at: "/", type: "tmpfs" } as const
const DISK_TOP = { at: "/", type: "diskfs" } as const
const saved = (more: RuntimeOptions = {}): RuntimeOptions => ({
  ...more,
  filesystem: { storage: "opfs" },
})
/** Of all that is in memory. */
const pagesIn = ({ w }: Pick<PageFiles, "w">): number =>
  w[mountRow(FIRST_VOLUME) + MountField.PAGES]!
const placeOf = ({ at }: MountInfo): string => String.fromCharCode(...at)
const inShort = (mounts: readonly MountInfo[]): string[] =>
  mounts.map((mount) => `${placeOf(mount)} ${mount.type}`)

test("programs find the file systems that every Linux has", async () => {
  const { runtime, filesystem } = await start()
  const { mounts } = runtime
  const all = mounts.list()
  const usual = ["/ tmpfs", "/run tmpfs", "/proc procfs", "/dev devfs"]
  expect(inShort(all)).toEqual(usual.concat("/dev/shm tmpfs"))
  expect(all.every(({ readOnly }) => !readOnly)).toBe(true)
  // Each is a file system of its own.
  const paths = ["/", "/run", "/proc", "/dev", "/dev/shm"]
  const stats = await Promise.all(paths.map((path) => filesystem.stat(path)))
  expect(new Set(stats.map((stat) => stat?.dev)).size).toBe(paths.length)
  expect(stats.map((stat) => stat!.mode).filter((_, at) => [1, 4].includes(at))).toEqual([
    0o755, 0o1777,
  ])
  expect((await filesystem.stat("/tmp"))?.mode).toBe(0o1777)
  expect(new Set(all.map(({ id }) => id)).size).toBe(all.length)
  expect(new Set(all.map(({ volume }) => volume)).size).toBe(all.length)
})
test("programs may write in those that they need", async () => {
  const { beside } = await start()
  for (const path of ["/tmp/a", "/run/a", "/dev/shm/a"])
    expect(beside.user.mkdir(path, 0o700)).toBe(0)
})
test("what was saved comes back, and what is beside it does not", async () => {
  const file = new MemoryFile()
  const disk = Disk.CALM
  const first = await start({ disk, file, options: saved() })
  expect(inShort(first.runtime.mounts.list())[0]).toBe("/ diskfs")
  await first.filesystem.writeFile("/run/file", "x")
  await first.filesystem.writeFile("/work/file", "x")
  await first.filesystem.sync()
  await endAll()
  const second = await start({ disk, file, options: saved() })
  expect(await second.filesystem.readText("/work/file")).toBe("x")
  expect(await second.filesystem.readText("/run/file")).toBeUndefined()
})
test("a saved file with the name of a usual place costs only that place", async () => {
  const file = new MemoryFile()
  const disk = Disk.CALM
  const errors: unknown[] = []
  const onError = (error: unknown): void => void errors.push(error)
  const first = await start({ disk, file, options: saved({ mounts: [DISK_TOP] }) })
  await first.filesystem.writeFile("/run", "mine")
  await first.filesystem.sync()
  await endAll()
  const second = await start({ disk, file, options: saved({ onError }) })
  expect(inShort(second.runtime.mounts.list())).toEqual(
    ["/ diskfs"].concat("/proc procfs", "/dev devfs", "/dev/shm tmpfs"),
  )
  expect(await second.filesystem.readText("/run")).toBe("mine")
  expect(errors).toMatchObject([{ errno: Errno.ENOTDIR }])
})

test("a list says exactly what there is", async () => {
  const alone = await start({ options: { mounts: [{ ...TOP, rootMode: 0o711 }] } })
  expect(inShort(alone.runtime.mounts.list())).toEqual(["/ tmpfs"])
  expect(await alone.filesystem.stat("/dev/null")).toBeUndefined()
  expect(await alone.filesystem.stat("/proc/self")).toBeUndefined()
  expect((await alone.filesystem.stat("/"))?.mode).toBe(0o711)
  await endAll()
  const mounts: MountSpec[] = [
    TOP,
    { at: "/dev", type: "devfs" },
    { at: "/dev/mine", type: "tmpfs", rootMode: 0o700, createMountPoint: true },
    { at: "/proc", type: "procfs" },
  ]
  const some = await start({ options: { filesystem: { mounts } } })
  const right = ["/ tmpfs", "/dev devfs", "/dev/mine tmpfs", "/proc procfs"]
  expect(inShort(some.runtime.mounts.list())).toEqual(right)
  expect((await some.filesystem.stat("/dev/mine"))?.mode).toBe(0o700)
  expect(await some.filesystem.stat("/dev/null")).toBeDefined()
})
test("a start fails when it can't have what the list asks for", async () => {
  const mounts: MountSpec[] = [TOP, { at: "/missing", type: "tmpfs" }]
  const { runtime, resolve } = startLater({ mounts })
  resolve(machineOf())
  expect(await errnoOf(runtime.filesystem.ready())).toBe(Errno.ENOENT)
  expect(() => runtime.mounts.list()).toThrow("No such file or directory: /missing")
  await runtime.dispose()
})

test("a page has no folders of a computer", async () => {
  const { runtime } = await start()
  const { mounts } = runtime
  const before = mounts.list()
  const mounted = mounts.mount({ at: "/work", type: "host", hostPath: "/", readOnly: true })
  expect(await errnoOf(mounted)).toBe(Errno.ENOTSUP)
  await expect(mounted).rejects.toThrow("A page cannot mount a directory of the computer")
  expect(mounts.list()).toEqual(before)
})
test("a folder of the computer goes again, and nothing can be mounted on it", async () => {
  const { filesystem, files } = await start()
  await filesystem.writeFile("/work/host/file", "below")
  const calls: string[] = []
  const mounts = new Mounts(new Steps(files), {
    open: ({ hostPath }) => void calls.push(`open ${hostPath}`),
    close: async () => void calls.push("close"),
  })
  const before = mounts.list()
  const at = { place: "/work/host", isMade: false }
  const { id } = await mounts.mount({
    ...at,
    type: MountKind.Host,
    hostPath: "/there",
    readOnly: false,
    noexec: false,
    crossMounts: true,
    owner: { uid: 0, gid: 0 },
  })
  expect(inShort(mounts.list()).at(-1)).toBe("/work/host host")
  const second = { ...at, type: MountKind.Memory, mode: 0o755, maxBytes: undefined }
  expect(await errnoOf(mounts.mount(second))).toBe(isInRust() ? Errno.EBUSY : Errno.ENOTSUP)
  await mounts.unmount(id, false)
  expect(calls).toEqual(["open /there", "close"])
  expect(mounts.list()).toEqual(before)
  expect(await filesystem.readText("/work/host/file")).toBe("below")
  await mounts.end()
})
test("a mount hides what is there, until it is gone with all that is in it", async () => {
  const { runtime, filesystem, files } = await start()
  const { mounts } = runtime
  const before = mounts.list()
  await filesystem.writeFile("/work/dir/file", "below")
  const used = pagesIn(files)
  const info = await mounts.mount({ at: "/work/dir", type: "tmpfs" })
  expect(inShort([info])).toEqual(["/work/dir tmpfs"])
  expect(mounts.list().at(-1)).toEqual(info)
  expect(await filesystem.readText("/work/dir/file")).toBeUndefined()
  for (let at = 0; at < 20; at++) await filesystem.writeFile(`/work/dir/sub/${at}`, "x")
  expect(await errnoOf(mounts.mount({ at: "/work/dir", type: "tmpfs" }))).toBe(Errno.EBUSY)
  await mounts.unmount(info.id)
  expect(mounts.list()).toEqual(before)
  expect(await filesystem.readText("/work/dir/file")).toBe("below")
  expect(pagesIn(files)).toBe(used)
  // Nobody can mean the new one with the old name.
  expect((await mounts.mount({ at: "/work/dir", type: "tmpfs" })).id).not.toBe(info.id)
  expect(await errnoOf(mounts.unmount(info.id))).toBe(Errno.ENOENT)
})
test("a mount below a hidden directory goes with Rust, and with TypeScript once it is seen again", async () => {
  const { runtime, filesystem, files } = await start()
  const { mounts } = runtime
  const before = mounts.list()
  await filesystem.writeFile("/a/b/file", "below")
  const used = pagesIn(files)
  const inner = await mounts.mount({ at: "/a/b", type: "tmpfs" })
  await filesystem.writeFile("/a/b/file", "inner")
  const outer = await mounts.mount({ at: "/a", type: "tmpfs" })
  const first = await errnoOf(mounts.unmount(inner.id))
  expect(first).toEqual(isInRust() ? { answer: undefined } : Errno.ENOENT)
  // The calls after it are not held up.
  await filesystem.writeFile("/a/file", "outer")
  await mounts.unmount(outer.id)
  if (!isInRust()) await mounts.unmount(inner.id)
  expect(mounts.list()).toEqual(before)
  expect(await filesystem.readText("/a/b/file")).toBe("below")
  expect(pagesIn(files)).toBe(used)
})
test("a mount in use stays", async () => {
  const { runtime, filesystem } = await start()
  const { mounts } = runtime
  const outer = await mounts.mount({ at: "/a", type: "tmpfs", createMountPoint: true })
  const inner = await mounts.mount({ at: "/a/b", type: "tmpfs", createMountPoint: true })
  expect(await errnoOf(mounts.unmount(outer.id))).toBe(Errno.EBUSY)
  const folder = await filesystem.root("/a/b")
  expect(await errnoOf(mounts.unmount(inner.id))).toBe(Errno.EBUSY)
  await expect(mounts.unmount(inner.id, { detach: true })).rejects.toThrow(NotBuiltYet)
  await write(folder, "file", "still there")
  expect(await read(folder, "file")).toBe("still there")
  await folder.close()
  await mounts.unmount(inner.id, { detach: true })
  await mounts.unmount(outer.id)
  const [top] = mounts.list()
  expect(await errnoOf(mounts.unmount(top!.id))).toBe(Errno.EBUSY)
  expect(await errnoOf(mounts.unmount("mnt-99"))).toBe(Errno.ENOENT)
})
test("a mount is found under the name that it has now", async () => {
  const { runtime, filesystem } = await start()
  const { mounts } = runtime
  const { id } = await mounts.mount({ at: "/old/in", type: "tmpfs", createMountPoint: true })
  await filesystem.writeFile("/old/in/file", "x")
  await filesystem.move("/old", "/new")
  expect(inShort(mounts.list()).at(-1)).toBe("/new/in tmpfs")
  expect(await filesystem.readText("/new/in/file")).toBe("x")
  await mounts.unmount(id)
  expect(await filesystem.readText("/new/in/file")).toBeUndefined()
})
test("only a directory can be covered, and no program says where", async () => {
  const { runtime, filesystem, beside } = await start()
  const { mounts } = runtime
  await filesystem.mkdirp("/work/dir")
  await filesystem.writeFile("/work/file", "x")
  beside.root.symlink("/work/dir", "/trusted")
  expect(beside.user.symlink("/home", "/work/planted")).toBe(0)
  const at = (place: string): Promise<unknown> =>
    errnoOf(mounts.mount({ at: place, type: "tmpfs" }))
  expect(await at("/work/missing")).toBe(Errno.ENOENT)
  expect(await at("/work/file")).toBe(Errno.ENOTDIR)
  expect(await at("/work/planted")).toBe(Errno.EACCES)
  expect(await at("/work/../")).toBe(Errno.EBUSY)
  expect(await at("/proc/self")).toBe(Errno.EACCES)
  const info = await mounts.mount({ at: "/trusted", type: "tmpfs" })
  expect(placeOf(info)).toBe("/work/dir")
})
test("a mount says where it is also when others have the lock just then", async () => {
  const { runtime, files, beside } = await start()
  const { mounts } = runtime
  beside.root.mkdir("/real")
  beside.root.symlink("/real", "/link")
  let busy = 0
  const blocked = (): never => {
    busy++
    throw new LockTaken()
  }
  if (files.inRust) files.inRust.mounts.pathOf = blocked
  else {
    const pathOf = files.pathOf.bind(files)
    files.pathOf = (row) => (files.lock.held() ? pathOf(row) : blocked())
  }
  expect(placeOf(await mounts.mount({ at: "/link", type: "tmpfs" }))).toBe("/real")
  expect(busy).toBeGreaterThan(0)
  const before = busy
  expect(mounts.list().map(placeOf)).toContain("/real")
  expect(busy).toBeGreaterThan(before)
})
test("the system's own come back as they were", async () => {
  const { runtime, filesystem, beside } = await start()
  const { mounts } = runtime
  const idOf = (place: string): string => mounts.list().find((each) => placeOf(each) === place)!.id
  for (const place of ["/dev/shm", "/proc", "/dev"]) await mounts.unmount(idOf(place))
  expect(await filesystem.stat("/dev/null")).toBeUndefined()
  expect(await filesystem.readText("/proc/uptime")).toBeUndefined()
  await mounts.mount({ at: "/dev", type: "devfs" })
  await mounts.mount({ at: "/proc", type: "procfs" })
  expect(await filesystem.stat("/dev/null")).toBeDefined()
  expect(await filesystem.stat("/dev/ptmx")).toBeDefined()
  // With the core in Rust the page finds what a program does: the name of a terminal goes with its master.
  expect((await filesystem.stat("/dev/pts/0")) === undefined).toBe(isInRust())
  expect(
    beside.user.open("/dev/ptmx", { access: Access.Read | Access.Write }),
  ).toBeGreaterThanOrEqual(0)
  expect(await filesystem.stat("/dev/pts/0")).toBeDefined()
  expect((await filesystem.stat("/dev/fd", { follow: false }))?.target).toBe("/proc/self/fd")
  expect((await filesystem.readText("/proc/uptime"))?.length).toBeGreaterThan(0)
})
test("calls at the same time come one after another", async () => {
  const { runtime } = await start()
  const { mounts } = runtime
  const order = { at: "/once", type: "tmpfs", createMountPoint: true } as const
  const answers = await Promise.all([1, 2, 3].map(() => errnoOf(mounts.mount(order))))
  expect(answers.slice(1)).toEqual([Errno.EBUSY, Errno.EBUSY])
  const { id } = mounts.list().at(-1)!
  const ends = await Promise.all([1, 2].map(() => errnoOf(mounts.unmount(id))))
  expect(ends).toEqual([{ answer: undefined }, Errno.ENOENT])
})

test("a file system in memory takes no more than it may", async () => {
  const { runtime, filesystem } = await start()
  // A page that is begun counts as a whole one.
  const maxBytes = 4 * PAGE - 1
  const at = "/small"
  await runtime.mounts.mount({ at, type: "tmpfs", maxBytes, createMountPoint: true })
  const bytes = new Uint8Array(4 * PAGE)
  await filesystem.writeFile("/small/a", bytes)
  expect(await errnoOf(filesystem.writeFile("/small/b", new Uint8Array(8 * PAGE)))).toBe(
    Errno.ENOSPC,
  )
  await filesystem.remove("/small/a")
  await filesystem.writeFile("/small/b", bytes)
  // The others have their own limits.
  await filesystem.writeFile("/run/a", new Uint8Array(16 * PAGE))
})
test.each([
  [Disk.NONE, {}],
  [Disk.CALM, saved()],
])("all files in memory share the budget, with a disk that is %s", async (disk, more) => {
  const filesystemBudget = { tmpfsBytes: 16 * PAGE }
  const { runtime, filesystem } = await start({ disk, options: { ...more, filesystemBudget } })
  const order = { at: "/big", type: "tmpfs", maxBytes: 64 * PAGE, createMountPoint: true } as const
  await runtime.mounts.mount(order)
  const write = (path: string, pages: number): Promise<unknown> =>
    errnoOf(filesystem.writeFile(path, new Uint8Array(pages * PAGE)))
  const right = { answer: undefined }
  expect(await write("/run/a", 32)).toBe(Errno.ENOSPC)
  expect(await write("/run/a", 8)).toEqual(right)
  // What the first one has is not there for the others.
  expect(await write("/big/a", 12)).toBe(Errno.ENOSPC)
  expect(await write("/big/a", 4)).toEqual(right)
  expect(await write("/dev/shm/a", 8)).toBe(Errno.ENOSPC)
  // Saved files are not in it, and those of a root in memory are.
  expect(await write("/work/a", 32)).toEqual(disk === Disk.CALM ? right : Errno.ENOSPC)
  await filesystem.remove("/work/a").catch(() => {})
  await filesystem.remove("/run/a")
  expect(await write("/big/b", 8)).toEqual(right)
})

test("a system beside a saved root starts without any budget, and saves", async () => {
  const options = saved({ filesystemBudget: { tmpfsBytes: 1 } })
  const { filesystem } = await start({ disk: Disk.CALM, options })
  expect(await errnoOf(filesystem.writeFile("/run/a", "x"))).toBe(Errno.ENOSPC)
  await filesystem.writeFile("/work/a", "x")
  expect(await filesystem.readText("/work/a")).toBe("x")
})

const IN_TMP: MountSpec[] = [
  DISK_TOP,
  { at: "/tmp", type: "tmpfs", rootMode: 0o1777 },
  { at: "/dev/shm", type: "tmpfs", rootMode: 0o1777, createMountPoint: true },
]
test.each([
  ["/run", saved()],
  ["/tmp", saved({ mounts: IN_TMP })],
])("many files in memory at %s leave the saved ones their room", async (dir, options) => {
  const { filesystem, beside } = await start({ disk: Disk.CALM, options, pages: 4096 })
  for (let at = 0; at < 300; at++) await filesystem.writeFile(`/work/${at}`, `${at}`)
  await filesystem.sync()
  const make = (path: string): Promise<number> =>
    patiently(() => beside.user.write(path, new Uint8Array(0)))
  let count = 0
  let errno = 0
  for (; errno === 0; count++) errno = await make(`${dir}/${count}`)
  expect(errno).toBe(-StoreErrno.NOSPC)
  // The devices count too.
  expect(count).toBeGreaterThan(3900)
  expect(count).toBeLessThan(4096)
  expect(await errnoOf(filesystem.writeFile("/dev/shm/a", "x"))).toBe(Errno.ENOSPC)
  await filesystem.writeFile("/work/new", "x")
  expect((await filesystem.listFiles("/work")).length).toBe(301)
  expect(await filesystem.readText("/work/299")).toBe("299")
  await filesystem.remove(`${dir}/0`)
  expect(await make(`${dir}/again`)).toBe(0)
})
test("devices that don't all fit are taken back", async () => {
  const { runtime, filesystem } = await start()
  const { mounts } = runtime
  const idOf = (place: string): string => mounts.list().find((each) => placeOf(each) === place)!.id
  for (const place of ["/dev/shm", "/dev"]) await mounts.unmount(idOf(place))
  await filesystem.mkdirp("/run/a")
  const before = mounts.list()
  // The names of files in `/` can leave the tables. These can't.
  let count = 0
  while ((await errnoOf(filesystem.writeFile(`/run/a/${count}`, ""))) !== Errno.ENOSPC) count++
  // Room for a few of them.
  for (let at = 0; at < 4; at++) await filesystem.remove(`/run/a/${at}`)
  const order = { at: "/dev", type: "devfs" } as const
  expect(await errnoOf(mounts.mount(order))).toBe(Errno.ENOSPC)
  expect(mounts.list()).toEqual(before)
  expect((await filesystem.listFiles("/dev")).length).toBe(0)
  for (let at = 4; at < 100; at++) await filesystem.remove(`/run/a/${at}`)
  await mounts.mount(order)
  expect(await filesystem.stat("/dev/null")).toBeDefined()
})

test("a list is there at once, and says when the files are gone", async () => {
  const { runtime, life, resolve } = startLater(saved())
  expect(runtime.mounts.list()).toEqual([])
  resolve(machineOf())
  await runtime.filesystem.ready()
  expect(runtime.mounts.list().length).toBeGreaterThan(0)
  life!.ownership.lose({ reason: OwnerLossReason.StorageLost, message: "gone" })
  const error = await Promise.resolve()
    .then(() => runtime.mounts.list())
    .catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(VfsError)
  expect(error).toMatchObject({ code: VfsErrorCode.OwnerLost })
  await runtime.dispose()
  expect(() => runtime.mounts.list()).toThrow("Runtime is disposed")
  await expect(runtime.mounts.mount(TOP)).rejects.toThrow()
})
test("mounts can come and go as long as the disk is slow", async () => {
  const { runtime, filesystem, files } = await start({ disk: Disk.FORGETFUL, options: saved() })
  const { mounts } = runtime
  await filesystem.writeFile("/work/dir/file", "below")
  const info = await mounts.mount({ at: "/work/dir", type: "tmpfs" })
  await filesystem.writeFile("/work/dir/other", "above")
  for (let at = 0; at < 20; at++) await filesystem.writeFile(`/work/more/${at}`, "x")
  await filesystem.sync()
  expect(await filesystem.readText("/work/dir/other")).toBe("above")
  await mounts.unmount(info.id)
  expect(await filesystem.readText("/work/dir/file")).toBe("below")
  expect(diskLost(files)).toBe(false)
})
