import { describe, expect, test } from "bun:test"
import { encodePathBytes } from "../core/path-bytes.js"
import { readZoneTzif } from "../core/tz/index.js"
import type { VfsEngine } from "../vfs/engine.js"
import { openAtDir, probeAt, realpathAt, statAtWithCacheability } from "../vfs/engine-wasi-ops.js"
import { Errno, isVfsErrnoError } from "../vfs/errno.js"
import { ProbeStatus } from "../vfs/transport/lane-layout.js"
import type { CallerContext } from "../vfs/types.js"
import { rejection } from "./fixtures/catalog-mount-harness.js"
import { stagedKind } from "./fixtures/staged-kind.js"
import {
  linkChain,
  type WatchedRoot,
  type WatchedVolume,
  watchedEngine,
} from "./fixtures/watched-volume.js"

/** For walks over long links, which `expectBounded` holds to what the links themselves cost. */
const LONG_LOOKUP_LIMIT = 50_000

/** What one name holds: nothing, a link to `link`, a file, or a directory of named entries. */
type Entry =
  | { readonly kind: "missing" | "file" }
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "directory"; readonly name: string; readonly entry: Entry }

const MISSING: Entry = { kind: "missing" }
const FILE: Entry = { kind: "file" }
const link = (target: string): Entry => ({ kind: "link", target })
const directory = (name: string, entry: Entry): Entry => ({ kind: "directory", name, entry })

function describeEntry(path: string, entry: Entry): string {
  if (entry.kind === "link") return `${path} -> ${entry.target}`
  if (entry.kind === "directory") return describeEntry(`${path}/${entry.name}`, entry.entry)
  return `${path} ${entry.kind}`
}

async function build(root: WatchedRoot, path: string, entry: Entry): Promise<void> {
  if (entry.kind === "missing") return
  if (entry.kind === "directory") {
    await root.mkdir(path)
    return build(root, `${path}/${entry.name}`, entry.entry)
  }
  // Only a rename puts an entry at /etc/localtime, where the virtual one counts as existing.
  if (entry.kind === "link") await root.symlink(entry.target, "staged")
  else await (await root.open("staged", { access: "write", create: true })).close()
  await root.rename("staged", path)
}

const TARGETS = [
  "localtime",
  "zoneinfo",
  "usr",
  "etc",
  "share",
  "..",
  "../etc",
  "../etc/localtime",
  "../localtime",
  "../zoneinfo",
  "../share/zoneinfo",
  "/localtime",
  "/zoneinfo",
  "/share/zoneinfo",
  "usr/share",
  "share/zoneinfo",
  "etc/localtime",
  "/usr",
  "/usr/share",
  "/usr/share/zoneinfo",
  "/etc",
  "/etc/localtime",
]
const LINKS = TARGETS.map(link)

const ZONEINFO_ENTRIES = [MISSING, directory("Asia", MISSING)].concat(LINKS)
const SHARE_ENTRIES = LINKS.concat(ZONEINFO_ENTRIES.map((entry) => directory("zoneinfo", entry)))
const USR_ENTRIES = [MISSING, directory("share", MISSING)].concat(
  LINKS,
  SHARE_ENTRIES.map((entry) => directory("share", entry)),
)
const ETC_ENTRIES = [MISSING, directory("localtime", MISSING), directory("localtime", FILE)].concat(
  LINKS,
  LINKS.map((entry) => directory("localtime", entry)),
)

const PATHS = [
  "/usr",
  "/usr/share",
  "/usr/share/zoneinfo",
  "/usr/share/zoneinfo/Asia/Tokyo",
  "/usr/share/zoneinfo/..",
  "/etc",
  "/etc/localtime",
  "/etc/zoneinfo",
  "/etc/share/zoneinfo",
]

const WALKS: readonly ((engine: VfsEngine, path: string) => Promise<unknown>)[] = [
  (engine, path) => engine.statPath(path),
  (engine, path) => engine.statPath(path, { follow: false }),
  stagedKind,
]

/** Undefined if every walk ends in a result or an errno, else what the first other one threw. */
async function runawayWalk(engine: VfsEngine, volume: WatchedVolume): Promise<string | undefined> {
  for (const path of PATHS) {
    for (const walk of WALKS) {
      volume.lookups = 0
      const failure = await walk(engine, path).then(
        () => undefined,
        (error: Error) => error,
      )
      if (failure && !isVfsErrnoError(failure)) return `${path}: ${failure.message}`
    }
  }
  return undefined
}

describe("path walks through links around the zone data", () => {
  test("end when /usr and /etc link to names inside each other's virtual directory", async () => {
    const { volume, engine, root } = await watchedEngine()
    await root.symlink("localtime", "usr")
    await root.symlink("zoneinfo", "etc")
    expect(await runawayWalk(engine, volume)).toBeUndefined()
    expect(await rejection(engine.statPath("/etc/localtime"))).toMatchObject({
      errno: Errno.ENOENT,
    })
    await root.close()
  })

  test("end for every combination of links", async () => {
    const runaway: string[] = []
    for (const usr of USR_ENTRIES) {
      for (const etc of ETC_ENTRIES) {
        const { volume, engine, root } = await watchedEngine()
        await build(root, "usr", usr)
        await build(root, "etc", etc)
        const failure = await runawayWalk(engine, volume)
        if (failure)
          runaway.push(`${describeEntry("/usr", usr)}, ${describeEntry("/etc", etc)}: ${failure}`)
        await root.close()
      }
    }
    expect(runaway).toEqual([])
  }, 120_000)
})

const LINKS_TO_USR = 10
const STEPS_PER_LINK = 100
const CLIMB = "zoneinfo/../"

const probeFile = (engine: VfsEngine, path: string) =>
  probeAt(engine, [encodePathBytes(path)], "file", { allowAbsolute: true })

/** `/usr` leads through a long chain of links to `/image`. */
async function distantUsr() {
  const watched = await watchedEngine()
  const { volume, engine, root } = watched
  volume.limit = LONG_LOOKUP_LIMIT
  await root.mkdir("d")
  await root.mkdir("image/share", { recursive: true })
  await linkChain(root, LINKS_TO_USR, STEPS_PER_LINK, "image")
  await root.symlink("hop0", "usr")

  const usrCost = await volume.lookupsOf(() => engine.statPath("/usr/share"))
  /** The checks may find `/usr/share` a few times, but not once per climb. */
  const expectBounded = async (walk: () => Promise<unknown>) =>
    expect(await volume.lookupsOf(walk)).toBeLessThan(4 * usrCost)
  return { ...watched, expectBounded }
}

describe("a path that climbs out of the zone data again and again", () => {
  test("finds /usr/share once, not once per climb", async () => {
    const { engine, root, expectBounded } = await distantUsr()
    await root.symlink(`${CLIMB.repeat(50)}zoneinfo/UTC`, "image/share/last")
    await root.symlink(`${CLIMB.repeat(50)}last`, "image/share/first")
    const path = "/image/share/first"
    await expectBounded(async () => expect((await engine.statPath(path)).kind).toBe("file"))
    await expectBounded(async () => expect(await stagedKind(engine, path)).toBe("file"))
    await expectBounded(() => realpathAt(engine, encodePathBytes(path)))
    await root.close()
  })

  test("costs a probe for a served /etc file no more", async () => {
    const { engine, root, expectBounded } = await distantUsr()
    const probe = (path: string) => probeFile(engine, path)
    await root.symlink(`${CLIMB.repeat(20)}missing/name`, "image/share/first")
    await expectBounded(async () =>
      expect((await probe("/image/share/first")).statuses).toEqual(
        Uint8Array.of(ProbeStatus.ENOENT),
      ),
    )
    // The climbs still lead to the file served in the root's missing /etc.
    await root.symlink(`${CLIMB.repeat(20)}../../etc/hosts`, "image/share/hosts")
    await expectBounded(async () =>
      expect((await probe("/image/share/hosts")).statuses).toEqual(Uint8Array.of(ProbeStatus.FILE)),
    )
    // An absolute link restarts the path at the root, but not what the walk has learned.
    await root.symlink(`/image/share/${CLIMB.repeat(20)}../../etc/hosts`, "image/share/absolute")
    await root.symlink(`${CLIMB.repeat(20)}absolute`, "image/share/last")
    await expectBounded(async () =>
      expect((await probe("/image/share/last")).statuses).toEqual(Uint8Array.of(ProbeStatus.FILE)),
    )
    await root.close()
  })
})

test("a probe that /usr changes under asks where /usr/share is once more, not at every step", async () => {
  const { volume, engine, root, expectBounded } = await distantUsr()
  await root.mkdir("next/share", { recursive: true })
  await root.mkdir("pause")
  let pauses = 0
  volume.afterLookup = async (name) => {
    if (name !== "pause") return
    pauses += 1
    if (pauses > 1) return
    await root.rename("image", "before")
    await root.rename("next", "image")
  }
  const path = `/image/share/${CLIMB}../../pause/../image/share/${CLIMB.repeat(20)}missing/name`
  await expectBounded(async () =>
    expect((await probeFile(engine, path)).statuses).toEqual(Uint8Array.of(ProbeStatus.ENOENT)),
  )
  // The walk met another /usr/share than the one it knew, and started over once.
  expect(pauses).toBe(2)
  await root.close()
})

describe("one walk that asks for two directories", () => {
  test("keeps where /etc is apart from where /usr/share is", async () => {
    const { engine, root } = await watchedEngine()
    await root.mkdir("image/etc", { recursive: true })
    await root.mkdir("usr/share", { recursive: true })
    await root.symlink("image/etc", "etc")
    const { size } = await engine.statPath("/etc/localtime")
    expect(Number(size)).toBe((await readZoneTzif("Asia/Tokyo"))!.byteLength)
    await root.close()
  })

  test("climbs out of the zone data with the caller's own permissions", async () => {
    const { engine, root } = await watchedEngine()
    await root.mkdir("closed/share", { recursive: true })
    await root.symlink("closed", "usr")
    const share = await engine.retainDirectory(encodePathBytes("/usr/share"))
    const guest: CallerContext = { contextKey: 7, uid: 1000, gid: 1000, umask: 0o022 }
    const climb = () =>
      statAtWithCacheability(engine, encodePathBytes("zoneinfo/.."), { caller: guest, cwd: share })
    expect(await climb()).toMatchObject({ kind: "stat" })
    // The check that this is /usr/share needs no permission. Climbing to it does.
    await root.chmod("closed", 0o700)
    expect(await rejection(climb())).toMatchObject({ errno: Errno.EACCES })
    await engine.releaseRetainedDirectory(share)
    await root.close()
  })
})

test("a walk that creates /etc on its way finds the virtual localtime in it", async () => {
  const { root } = await watchedEngine()
  await root.symlink("image/etc", "etc")
  // The first name asks where /etc is while it is still missing.
  const path = "one/localtime/../../image/etc/localtime"
  expect(await rejection(root.mkdir(path, { recursive: true }))).toMatchObject({
    errno: Errno.EEXIST,
  })
  await root.close()
})

test("an /etc link into the zone data makes no opens there special", async () => {
  const { engine, root } = await watchedEngine()
  await root.symlink("/usr/share/zoneinfo", "etc")
  const zones = await engine.retainDirectory(encodePathBytes("/usr/share/zoneinfo"))
  const missing = { errno: Errno.ENOENT }
  const opened = openAtDir(engine, encodePathBytes("localtime"), { access: "read" }, { cwd: zones })
  expect(await rejection(opened)).toMatchObject(missing)
  expect(await rejection(stagedKind(engine, "localtime", zones))).toMatchObject(missing)
  expect(await rejection(stagedKind(engine, "hosts", zones))).toMatchObject(missing)
  await engine.releaseRetainedDirectory(zones)
  await root.close()
})

describe("a lookup that /usr changes under", () => {
  /** `/usr` leads to image `one`; `repoint` makes it lead to image `two`. */
  async function twoImages() {
    const watched = await watchedEngine()
    const { root } = watched
    for (const image of ["one", "two"]) await root.mkdir(`${image}/share`, { recursive: true })
    await root.symlink("one", "usr")
    const repoint = async () => {
      await root.symlink("two", "next")
      await root.rename("next", "usr")
    }
    return { ...watched, repoint }
  }

  test.each([
    ["before the check of the directory", "zoneinfo", "/usr/share/zoneinfo/Asia/Tokyo"],
    [
      "between two checks of one walk",
      "pause",
      "/usr/share/zoneinfo/../../../pause/../usr/share/zoneinfo/Asia/Tokyo",
    ],
  ])("still finds the zone data, %s", async (_when, trigger, path) => {
    const { volume, engine, root, repoint } = await twoImages()
    await root.mkdir("pause")
    let repointed = 0
    volume.afterLookup = async (name) => {
      if (name !== trigger || repointed > 0) return
      repointed += 1
      await repoint()
    }
    const { size } = await engine.statPath(path)
    expect(repointed).toBe(1)
    expect(Number(size)).toBe((await readZoneTzif("Asia/Tokyo"))!.byteLength)
    await root.close()
  })

  test("reports a directory that is not the canonical one as missing", async () => {
    const { engine, root } = await twoImages()
    const stat = engine.statPath("/two/share/zoneinfo")
    expect(await rejection(stat)).toMatchObject({ errno: Errno.ENOENT })
    expect((await engine.statPath("/usr/share/zoneinfo")).kind).toBe("directory")
    await root.close()
  })
})
