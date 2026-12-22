import { describe, expect, test } from "bun:test"
import { decodePathBytes } from "../core/path-bytes.js"
import { readZoneTzif } from "../core/tz/index.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, isVfsErrnoError } from "../vfs/errno.js"
import { OfdResourceKind, ProcessFdTable } from "../vfs/kernel/ofd.js"
import { openInStagedNamespace } from "../vfs/kernel/staged-open.js"
import { ZoneinfoDriver } from "../vfs/shared/zoneinfofs.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { type CallerContext, type InodeId, type LookupResult, ROOT_CALLER } from "../vfs/types.js"
import { rejection } from "./fixtures/catalog-mount-harness.js"

/** The longest walk below takes about 250. No timeout can stop a walk that never ends. */
const LOOKUP_LIMIT = 1_000

/** A root volume that stops a runaway walk and can act between two lookups of one walk. */
class WatchedVolume extends TmpfsDriver {
  lookups = 0
  onMissing: ((name: string) => Promise<void>) | undefined

  override async lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    this.lookups += 1
    // Not an errno, so no walk takes it for a missing file.
    if (this.lookups > LOOKUP_LIMIT) throw new Error("The walk does not end")
    const found = await super.lookup(context, directory, name)
    if (!found) await this.onMissing?.(decodePathBytes(name))
    return found
  }
}

async function watchedEngine() {
  const volume = new WatchedVolume({ volumeId: "root" })
  const engine = new VfsEngine({ timezone: "Asia/Tokyo" })
  await engine.mount({ at: "/", driver: volume })
  engine.serveZoneinfo(() => new ZoneinfoDriver())
  return { volume, engine, root: await engine.openRoot("/") }
}

type Root = Awaited<ReturnType<VfsEngine["openRoot"]>>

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

async function build(root: Root, path: string, entry: Entry): Promise<void> {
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

/** Open `path` as a spawn's file action does. */
async function stagedOpen(engine: VfsEngine, path: string): Promise<void> {
  const opened = await openInStagedNamespace(
    {
      engine,
      caller: ROOT_CALLER,
      cwd: undefined,
      fds: new ProcessFdTable(undefined, { lockOwnerPid: 1 }),
      guestFds: new Map(),
      virtualOfds: new Map(),
      hasMachineId: false,
      pinRegistry: undefined,
      onLastFdClosed: undefined,
      onLastRef: undefined,
    },
    {
      path,
      options: { access: "read" },
      nonBlock: false,
      rights: 0xffff_ffffn,
      wasiRightsBase: 0xffff_ffffn,
      wasiRightsInheriting: 0xffff_ffffn,
    },
    false,
  )
  if ("fifo" in opened) throw new Error("unexpected fifo")
  const { resource } = opened.ofd
  if (resource.kind === OfdResourceKind.VFS) await resource.file.close()
}

const WALKS: readonly ((engine: VfsEngine, path: string) => Promise<unknown>)[] = [
  (engine, path) => engine.statPath(path),
  (engine, path) => engine.statPath(path, { follow: false }),
  stagedOpen,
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

  test("still finds the zone data", async () => {
    const { volume, engine, root, repoint } = await twoImages()
    let repointed = 0
    volume.onMissing = async (name) => {
      if (name !== "zoneinfo" || repointed > 0) return
      repointed += 1
      await repoint()
    }
    const { size } = await engine.statPath("/usr/share/zoneinfo/Asia/Tokyo")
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
