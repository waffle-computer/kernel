/** The time zones and the files in `/etc` on a volume whose folders are not as usual. A start takes nothing away from it. */
import { afterAll, expect, test } from "bun:test"
import { AsRoot } from "../../../../../kernel/page/own/as-root.ts"
import { furnish } from "../../../../../kernel/page/own/furnish.ts"
import { MACHINE_ID } from "../../../../../kernel/page/own/machine-id.ts"
import { Supplies } from "../../../../../kernel/page/own/supplies.ts"
import { LOCALTIME, ZONES, Zones } from "../../../../../kernel/page/own/zones.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import type { Root } from "../../../callers.ts"
import { machineOf } from "./machine.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const TOKYO = "Asia/Tokyo"
const LINK = `${ZONES}/${TOKYO}`
const HOSTS = "/etc/hosts"
/** Where a file for names is until it is whole. Rust makes it whole at once, so it needs no such place. */
const UNFINISHED = "/etc/.unfinished-names"
/** Links that are longer than one path together, and end in `/etc`. */
const LONG = `/tmp/${"./".repeat(1500)}`

/** `/etc` is gone, and `make` puts something else there. Answers how the start of the zones went. */
async function openWith(make: (root: Root) => void) {
  const { files, beside } = machineOf()
  const { root } = beside
  expect(root.rmdir("/etc")).toBe(0)
  make(root)
  const opened = await new Zones(TOKYO, new Supplies()).open(new AsRoot(files)).then(
    () => "open",
    () => "refused",
  )
  return { root, opened }
}

test("a missing /etc is made", async () => {
  const { root, opened } = await openWith(() => {})
  expect([opened, root.readlink(LOCALTIME)]).toEqual(["open", LINK])
})
test("an /etc that is a link to a folder gets the zone there", async () => {
  const { root, opened } = await openWith((before) => {
    before.mkdir("/tmp/real")
    before.symlink("/tmp/real", "/tmp/hop")
    before.symlink(`${LONG}hop`, "/tmp/far")
    before.symlink(`${LONG}far`, "/etc")
  })
  expect([opened, root.readlink("/tmp/real/localtime")]).toEqual(["open", LINK])
})
test("an /etc that leads nowhere, to itself or to a file stays as it is", async () => {
  const kinds: Readonly<Record<string, (root: Root) => void>> = {
    nowhere: (root) => root.symlink("/nowhere/etc", "/etc"),
    itself: (root) => root.symlink("/etc", "/etc"),
    file: (root) => root.put("/etc", new Uint8Array(1)),
  }
  for (const [kind, make] of Object.entries(kinds)) {
    const { root, opened } = await openWith(make)
    expect([kind, opened]).toEqual([kind, "refused"])
    expect([kind, root.names("/tmp")]).toEqual([kind, []])
  }
})
/** All that a start puts into `files`. Answers how many parts of it had no place there. */
async function furnishAll(files: PageFiles): Promise<number> {
  const errors: unknown[] = []
  await furnish(new AsRoot(files), {
    zones: new Zones(TOKYO, new Supplies()),
    machineId: "0123456789abcdef0123456789abcdef",
    signal: new AbortController().signal,
    onError: (error) => errors.push(error),
  })
  return errors.length
}

test("what has no place in a volume keeps nothing else out of it", async () => {
  const kinds: Readonly<Record<string, readonly string[]>> = {
    [ZONES]: [MACHINE_ID, HOSTS],
    [MACHINE_ID]: [LOCALTIME, HOSTS],
    [UNFINISHED]: [LOCALTIME, MACHINE_ID],
  }
  for (const [taken, others] of Object.entries(kinds)) {
    const { files, beside } = machineOf()
    const { root } = beside
    // A folder has no place for a file, nor a file for a folder.
    if (taken === ZONES) root.mkdir("/usr/share")
    if (taken === ZONES) root.put(ZONES, new Uint8Array(1))
    else root.mkdir(taken)
    const errors = taken === UNFINISHED && files.inRust ? 0 : 1
    expect([taken, await furnishAll(files)]).toEqual([taken, errors])
    expect([taken, others.filter((path) => !root.isThere(path))]).toEqual([taken, []])
  }
})
test("a start ends on every volume whose /usr and /etc lead into each other", async () => {
  const places = ["/etc", "/etc/share", "/usr", "/usr/share", ZONES, "/usr/share/zoneinfo/Asia"]
  for (const usr of places)
    for (const etc of places) {
      const { files, beside } = machineOf()
      const { root } = beside
      expect(root.rmdir("/etc")).toBe(0)
      root.symlink(usr, "/usr")
      root.symlink(etc, "/etc")
      const before = root.names("/")
      // Each of the two leads nowhere or round in a circle, so nothing has a place.
      expect([usr, etc, await furnishAll(files)]).toEqual([usr, etc, 3])
      expect(root.names("/")).toEqual(before)
    }
})
