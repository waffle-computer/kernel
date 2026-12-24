/** The time zones and the files in `/etc` on a volume whose folders are not as usual. A start takes nothing away from it. */
import { expect, test } from "bun:test"
import { AsRoot } from "../../../../../kernel/page/own/as-root.ts"
import { furnish } from "../../../../../kernel/page/own/furnish.ts"
import { MACHINE_ID } from "../../../../../kernel/page/own/machine-id.ts"
import { Supplies } from "../../../../../kernel/page/own/supplies.ts"
import { LOCALTIME, ZONES, Zones } from "../../../../../kernel/page/own/zones.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { newStat, ROOT_INO } from "../../../core.ts"
import { machineOf } from "./machine.ts"

const TOKYO = "Asia/Tokyo"
const LINK = `${ZONES}/${TOKYO}`
const HOSTS = "/etc/hosts"
const linkAt = (files: PageFiles, path: string): string | number => files.readlink(ROOT_INO, path)
/** Links that are longer than one path together, and end in `/etc`. */
const LONG = `/tmp/${"./".repeat(1500)}`

/** `/etc` is gone, and `make` puts something else there. Answers how the start of the zones went. */
async function openWith(make: (files: PageFiles) => void) {
  const { files } = machineOf()
  expect(files.rmdir(ROOT_INO, "/etc")).toBe(0)
  make(files)
  const opened = await new Zones(TOKYO, new Supplies()).open(new AsRoot(files)).then(
    () => "open",
    () => "refused",
  )
  return { files, opened }
}

test("a missing /etc is made", async () => {
  const { files, opened } = await openWith(() => {})
  expect([opened, linkAt(files, LOCALTIME)]).toEqual(["open", LINK])
})
test("an /etc that is a link to a folder gets the zone there", async () => {
  const { files, opened } = await openWith((files) => {
    files.makeDirs("/tmp/real")
    files.symlink("/tmp/real", ROOT_INO, "/tmp/hop")
    files.symlink(`${LONG}hop`, ROOT_INO, "/tmp/far")
    files.symlink(`${LONG}far`, ROOT_INO, "/etc")
  })
  expect([opened, linkAt(files, "/tmp/real/localtime")]).toEqual(["open", LINK])
})
test("an /etc that leads nowhere, to itself or to a file stays as it is", async () => {
  const kinds: Readonly<Record<string, (files: PageFiles) => void>> = {
    nowhere: (files) => files.symlink("/nowhere/etc", ROOT_INO, "/etc"),
    itself: (files) => files.symlink("/etc", ROOT_INO, "/etc"),
    file: (files) => files.putNow("/etc", new Uint8Array(1)),
  }
  for (const [kind, make] of Object.entries(kinds)) {
    const { files, opened } = await openWith(make)
    expect([kind, opened]).toEqual([kind, "refused"])
    expect([kind, files.namesIn("/tmp")]).toEqual([kind, [".", ".."]])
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
const isThere = (files: PageFiles, path: string): boolean =>
  files.stat(ROOT_INO, path, false, newStat()) === 0

test("what has no place in a volume keeps nothing else out of it", async () => {
  const kinds: Readonly<Record<string, readonly string[]>> = {
    [ZONES]: [MACHINE_ID, HOSTS],
    [MACHINE_ID]: [LOCALTIME, HOSTS],
    "/etc/.unfinished-names": [LOCALTIME, MACHINE_ID],
  }
  for (const [taken, others] of Object.entries(kinds)) {
    const { files } = machineOf()
    // A folder has no place for a file, nor a file for a folder.
    if (taken === ZONES) files.makeDirs("/usr/share")
    if (taken === ZONES) files.putNow(ZONES, new Uint8Array(1))
    else files.makeDirs(taken)
    expect([taken, await furnishAll(files)]).toEqual([taken, 1])
    expect([taken, others.filter((path) => isThere(files, path))]).toEqual([taken, others])
  }
})
test("a start ends on every volume whose /usr and /etc lead into each other", async () => {
  const places = ["/etc", "/etc/share", "/usr", "/usr/share", ZONES, "/usr/share/zoneinfo/Asia"]
  for (const usr of places)
    for (const etc of places) {
      const { files } = machineOf()
      expect(files.rmdir(ROOT_INO, "/etc")).toBe(0)
      files.symlink(usr, ROOT_INO, "/usr")
      files.symlink(etc, ROOT_INO, "/etc")
      // Each of the two leads nowhere or round in a circle, so nothing has a place.
      expect([usr, etc, await furnishAll(files)]).toEqual([usr, etc, 3])
      expect(files.namesIn("/").toSorted()).toEqual([".", "..", "bin", "dev", "etc", "tmp", "usr"])
    }
})
