/** What the page makes and takes away beside running programs. Each step changes only what it has seen. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Open } from "../../../kernel/abi/wire.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { Places } from "../../../kernel/page/api/catalog/places.ts"
import { MountKind } from "../../../kernel/page/api/mounts/options.ts"
import { AsRoot } from "../../../kernel/page/own/as-root.ts"
import { makeConsole } from "../../../kernel/page/own/console.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { nameMachine } from "../../../kernel/page/own/machine-id.ts"
import { Mounts } from "../../../kernel/page/own/mounts/mounts.ts"
import { addNameFiles } from "../../../kernel/page/own/name-files.ts"
import { Supplies } from "../../../kernel/page/own/supplies.ts"
import { ZONES, Zones } from "../../../kernel/page/own/zones.ts"
import type { PageFiles } from "../../../kernel/page/page-files.ts"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.ts"
import { Access, USER } from "../../../kernel/tables/layout.ts"
import { FileType } from "../../../kernel/tables/files.ts"
import { chooseForFile } from "../scene.ts"
import { afterLook } from "./after-look.ts"
import { machineOf } from "./api/life/machine.ts"
import type { Beside, Someone } from "./beside.ts"

await chooseForFile(afterAll)
const ID = "0123456789abcdef0123456789abcdef"
const TOKYO = "Asia/Tokyo"
const PATH = "/bin/tool"
const text = new TextEncoder()
const NO_PROGRAMS = new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
const contents = (word: number, size: number) => ({ source: new Int32Array(8).fill(word), size })
const FIRST = contents(1, 1)
const SECOND = contents(2, 8)
const ends: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const end of ends.splice(0)) await end()
})
function mountsOf(files: PageFiles): Mounts {
  const mounts = new Mounts(new Steps(files))
  ends.push(() => mounts.end())
  return mounts
}
const orderAt = (place: string) =>
  ({ type: MountKind.Memory, place, isMade: false, mode: 0o755, maxBytes: undefined }) as const
const inodeOf = ({ system }: Beside, path: string): number => {
  const seen = system.stat(path)
  if (typeof seen === "number") throw new Error(`nothing at ${path}: ${seen}`)
  return seen.ino
}
const errnoOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 0,
    (error: unknown) => (isVfsErrnoError(error) ? error.errno : error),
  )
/** Other bytes in the place of all that is in a file, which nobody has to bring for that. */
function replace(program: Someone, path: string, bytes: Uint8Array): void {
  const fd = program.open(path, { how: Open.TRUNC, access: Access.Write })
  expect(program.writeTo(fd, bytes)).toBe(bytes.length)
  expect(program.close(fd)).toBe(0)
}

test("the page makes its own files, and programs find them with the right owner and mode", async () => {
  const { files, beside } = machineOf()
  const root = new AsRoot(files)
  const zones = new Zones(TOKYO, new Supplies())
  await zones.open(root)
  expect(files.inRust!.look(`${ZONES}/Asia`)).toMatchObject({ canComeLater: true })
  await zones.name(`${ZONES}/Asia`)
  expect(files.inRust!.look(`${ZONES}/${TOKYO}`)).toMatchObject({ canComeLater: true })
  await zones.name(`${ZONES}/${TOKYO}`)
  await nameMachine(root, ID)
  await addNameFiles(root)
  await makeConsole(root)
  const places = new Places(files.inRust!.placesOf(files), NO_PROGRAMS)
  expect(await places.take(PATH, FIRST)).toBe(true)
  expect(await places.change(PATH, FIRST, SECOND)).toBeDefined()
  const { system } = beside
  expect(system.stat(PATH)).toMatchObject({ mode: 0o755, uid: 0 })
  await places.leave(PATH)
  for (const path of [`${ZONES}/${TOKYO}`, "/etc/machine-id", "/etc/hosts", "/dev/console"])
    expect(system.stat(path)).toMatchObject({ uid: path === "/dev/console" ? USER : 0 })
  expect(system.stat(PATH)).toBeLessThan(0)
})

test("a mount covers no other directory than the one that was seen", async () => {
  const { files, beside } = machineOf()
  const mounts = mountsOf(files)
  expect(await files.inRust!.system.openDirectory(files, "/home")).toBeUndefined()
  const { user } = beside
  expect(user.mkdir("/home/theirs")).toBe(0)
  const etc = inodeOf(beside, "/etc")
  afterLook(files, "/home/theirs", () => {
    expect(user.rmdir("/home/theirs")).toBe(0)
    expect(user.symlink("/etc", "/home/theirs")).toBe(0)
  })
  expect(await errnoOf(mounts.mount(orderAt("/home/theirs")))).toBe(Errno.EACCES)
  expect(inodeOf(beside, "/etc")).toBe(etc)
  expect(mounts.list()).toHaveLength(1)
})

test("a mount says where a link has led", async () => {
  const { files, beside } = machineOf()
  const { system } = beside
  expect(system.mkdir("/real")).toBe(0)
  expect(system.symlink("/real", "/link")).toBe(0)
  const mounted = await files.inRust!.mounts.mount(files, "/link", { pages: 1 })
  expect(mounted).toMatchObject({ place: "/real" })
})

test("a folder for programs is made where a link leads", async () => {
  const { files, beside } = machineOf()
  const { system } = beside
  expect(system.symlink("/gone/shared", "/shared")).toBe(0)
  expect(await files.inRust!.system.openDirectory(files, "/shared")).toBeUndefined()
  expect(system.stat("/gone/shared")).toMatchObject({ type: FileType.DIR, uid: USER })
})

test("a mount goes also when a directory above it gets another name meanwhile", async () => {
  const { files, beside } = machineOf()
  const mounts = mountsOf(files)
  const { system } = beside
  for (const path of ["/old", "/old/in"]) expect(system.mkdir(path)).toBe(0)
  const below = inodeOf(beside, "/old/in")
  const { id } = await mounts.mount(orderAt("/old/in"))
  expect(system.write("/old/in/file", text.encode("x"))).toBe(1)
  afterLook(files, ".", () => expect(system.rename("/old", "/new")).toBe(0))
  await mounts.unmount(id, false)
  expect(inodeOf(beside, "/new/in")).toBe(below)
  expect(system.stat("/new/in/file")).toBeLessThan(0)
  expect(mounts.list()).toHaveLength(1)
})

test("a program that somebody writes to right after the look at it stays", async () => {
  const { files, beside } = machineOf()
  const places = new Places(files.inRust!.placesOf(files), NO_PROGRAMS)
  expect(await places.take(PATH, FIRST)).toBe(true)
  const bytes = text.encode("#!/bin/sh\n")
  afterLook(files, PATH, () => replace(beside.system, PATH, bytes))
  await places.leave(PATH)
  expect(beside.system.stat(PATH)).toMatchObject({ size: bytes.length })
  expect(await places.isOurs(PATH)).toBe(false)
})
