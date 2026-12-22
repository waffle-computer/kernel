import { expect, test } from "bun:test"
import { encodePathBytes } from "../core/path-bytes.js"
import { VfsEngine } from "../vfs/engine.js"
import { probeAt } from "../vfs/engine-wasi-ops.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { ProbeStatus } from "../vfs/transport/lane-layout.js"
import type { CallerContext } from "../vfs/types.js"
import { linkChain, watchedEngine } from "./fixtures/watched-volume.js"

type ProbeOptions = NonNullable<Parameters<typeof probeAt>[3]>

/** Whether a probe for the missing `path` says a file is served there. */
async function serves(engine: VfsEngine, path: string, options: ProbeOptions = {}) {
  const probe = await probeAt(engine, [encodePathBytes(path)], "file", {
    allowAbsolute: true,
    ...options,
  })
  return probe.statuses[0] === ProbeStatus.FILE
}

const GUEST: CallerContext = { contextKey: 7, uid: 1000, gid: 1000, umask: 0o022 }

async function emptyRoot(volumeId: string) {
  const budget = new TmpfsBudget(1 << 20)
  const engine = new VfsEngine({ tmpfsBudget: budget })
  const driver = new TmpfsDriver({ volumeId, budget, rootMode: 0o755 })
  await engine.mount({ at: "/", driver, type: "tmpfs" })
  return { engine, root: await engine.openRoot("/") }
}

test("virtual machine-id requires exact path bytes", async () => {
  const { engine, root } = await emptyRoot("machine-id-bytes")
  const matches = (path: string) => serves(engine, path, { hasMachineId: true })

  expect(await matches("/etc/machine-id")).toBe(true)
  expect(await matches("\ufeff/etc/machine-id")).toBe(false)
  await root.symlink("\ufeff/etc/machine-id", "bom-link")
  expect(await matches("/bom-link")).toBe(false)
  await root.mkdir("etc")
  expect(await matches("/etc/machine-id")).toBe(true)
  expect(await matches("/etc/\ufeffmachine-id")).toBe(false)
})

test("synthetic /etc names follow the table and yield to a physical file", async () => {
  const { engine, root } = await emptyRoot("synthetic-etc-names")
  const stat = (path: string) =>
    engine.statPath(path).then(
      () => true,
      () => false,
    )

  expect(await serves(engine, "/etc/hosts")).toBe(true)
  expect(await serves(engine, "/etc/resolv.conf")).toBe(true)
  expect(await serves(engine, "/etc/services")).toBe(true)
  expect(await serves(engine, "/etc/machine-id")).toBe(false)
  expect(await serves(engine, "/etc/passwd")).toBe(false)
  await root.mkdir("etc")
  expect(await stat("/etc/hosts")).toBe(false)
  expect(await serves(engine, "/etc/hosts")).toBe(true)
  // A directory in the entry's place is what the probe finds, so nothing is served.
  await root.mkdir("etc/hosts")
  expect(await serves(engine, "/etc/hosts")).toBe(false)
  expect(await serves(engine, "/etc/services")).toBe(true)
})

/** Links and directories that lead to `/etc`, whether or not it exists. */
async function linksToEtc(volumeId: string) {
  const watched = await emptyRoot(volumeId)
  const { root } = watched
  await root.mkdir("work/deep", { recursive: true })
  await root.symlink("etc", "relative")
  await root.symlink("/etc/", "absolute")
  await root.symlink("/etc/hosts", "work/file")
  await root.symlink("/etc/hosts/", "work/slash")
  await root.symlink("../../work/../relative/services", "work/deep/climbs")
  return watched
}

const SERVED = [
  "/etc/./hosts",
  "/etc//hosts",
  "/../etc/hosts",
  "/work/../etc/hosts",
  "/relative/hosts",
  "/absolute/hosts",
  "/work/file",
  "/work/deep/climbs",
  "/work/deep/../../absolute/services",
]
const NOT_SERVED = [
  "/etc",
  "/etc/",
  "/etc/.",
  "/etc/hosts/",
  "/etc/hosts/.",
  "/etc/hosts/name",
  "/etc/../etc/none",
  "/work/etc/hosts",
  "/work/hosts",
  "/work/file/",
  "/work/file/name",
  "/work/slash",
  "/none/../etc/hosts",
]

test.each([
  ["missing", false],
  ["real", true],
])("links and dots lead to the files served in a %s /etc", async (state, exists) => {
  const { engine, root } = await linksToEtc(`synthetic-${state}-etc`)
  if (exists) await root.mkdir("etc")
  for (const path of SERVED) expect([path, await serves(engine, path)]).toEqual([path, true])
  for (const path of NOT_SERVED) expect([path, await serves(engine, path)]).toEqual([path, false])
  // From another directory, and from a handle that may not leave its own.
  const work = await engine.retainDirectory(encodePathBytes("/work"))
  const top = await engine.retainDirectory(encodePathBytes("/"))
  const confined = { rooted: false, allowAbsolute: false }
  expect(await serves(engine, "../etc/hosts", { cwd: work })).toBe(true)
  expect(await serves(engine, "etc/hosts", { cwd: work })).toBe(false)
  expect(await serves(engine, "../etc/hosts", { cwd: work, ...confined })).toBe(false)
  expect(await serves(engine, "file", { cwd: work, ...confined })).toBe(false)
  expect(await serves(engine, "relative/hosts", { cwd: top, ...confined })).toBe(true)
  for (const directory of [work, top]) await engine.releaseRetainedDirectory(directory)
})

test("a directory the caller may not search hides the served files behind it", async () => {
  const { engine, root } = await linksToEtc("synthetic-permissions")
  await root.chmod("work", 0o700)
  expect(await serves(engine, "/work/file", { caller: GUEST })).toBe(false)
  expect(await serves(engine, "/work/../etc/hosts", { caller: GUEST })).toBe(false)
  expect(await serves(engine, "/etc/hosts", { caller: GUEST })).toBe(true)
  expect(await serves(engine, "/work/file")).toBe(true)
})

test("a path whose links are longer than one path may be still names a served file", async () => {
  const { volume, engine, root } = await watchedEngine()
  volume.limit = 10_000
  await root.mkdir("d")
  await linkChain(root, 2, 800, "relative/hosts")
  await root.symlink("etc", "relative")
  expect(await serves(engine, "/hop0")).toBe(true)
})

test("a time zone name that links into the missing /etc is not a served file there", async () => {
  const { engine, root } = await watchedEngine()
  await root.mkdir("usr/share/zoneinfo/Asia", { recursive: true })
  await root.symlink("/etc/hosts", "usr/share/zoneinfo/Asia/Tokyo")
  expect(await serves(engine, "/usr/share/zoneinfo/Asia/Tokyo")).toBe(true)
  expect(await serves(engine, "/etc/localtime")).toBe(false)
})
