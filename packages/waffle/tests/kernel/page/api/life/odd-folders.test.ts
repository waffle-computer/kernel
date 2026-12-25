/** The time zones on a volume whose folders are not as usual. A start takes nothing away from it. */
import { expect, test } from "bun:test"
import { AsRoot } from "../../../../../kernel/page/own/as-root.ts"
import { Supplies } from "../../../../../kernel/page/own/supplies.ts"
import { LOCALTIME, ZONES, Zones } from "../../../../../kernel/page/own/zones.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { ROOT_INO } from "../../../core.ts"
import { machineOf } from "./machine.ts"

const TOKYO = "Asia/Tokyo"
const LINK = `${ZONES}/${TOKYO}`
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
