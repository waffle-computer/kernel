/** The time zones belong to the system. So programs can read them whatever else is in memory, and however little may be. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { readZoneEntryTzif } from "../../../../../core/tz/loader.ts"
import { listAllTimeZoneIds, lookupZoneEntry } from "../../../../../core/tz/lookup.ts"
import { fillOnPage } from "../../../../../kernel/page/own/fill-on-page.ts"
import { AsRoot } from "../../../../../kernel/page/own/as-root.ts"
import { Supplies } from "../../../../../kernel/page/own/supplies.ts"
import { ZONES, Zones } from "../../../../../kernel/page/own/zones.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"
import { FIRST_VOLUME, MountField, PAGE } from "../../../../../kernel/tables/store.ts"
import { mountRow } from "../../../../../kernel/tables/mounts.ts"
import { newStat, ROOT_INO } from "../../../../../kernel/tables/files.ts"
import { chooseForFile } from "../../../scene.ts"
import { Disk, errnoOf, type FileRuntime } from "../files/file-runtime.ts"
import { endAll, start } from "../rooted/product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const TOKYO = "Asia/Tokyo"
/** More than any zone has. */
const MOST_BYTES = 10_000
const LINUX_ENOSPC = 28
/** More than any budget here has. */
const MANY_PAGES = 100
/** Fewer than there are zones, so some have to leave the cache. */
const CACHE_PAGES = 512

/** Asks for a zone as a program does, and brings its contents as the page does. Answers what is wrong, or nothing. */
async function wrongWith(
  { files, filesystem }: FileRuntime,
  zones: Zones,
  supplies: Supplies,
  id: string,
) {
  const path = `${ZONES}/${id}`
  const folders = id.split("/").slice(0, -1)
  for (let depth = 1; depth <= folders.length; depth++)
    await zones.name(`${ZONES}/${folders.slice(0, depth).join("/")}`)
  await zones.name(path)
  const stat = newStat()
  const places = files.inRust ? files.inRust.placesOf(files) : files
  const errno = await places.patient(() => places.stat(ROOT_INO, path, true, stat))
  if (errno !== 0) return `${id}: stat ${errno}`
  const source = stat.source.slice()
  const bytes = await supplies.bringOf(source)!(source, new AbortController().signal)
  const filled = await fillOnPage(files)(stat.row, source, bytes)
  if (filled !== 0) return `${id}: ${filled}`
  const wanted = await readZoneEntryTzif(lookupZoneEntry(id)!)
  const found = await filesystem.readFile(path, { maxBytes: MOST_BYTES })
  return found && Buffer.compare(found, wanted) === 0 ? undefined : `${id}: other contents`
}
async function wrongZones(all: FileRuntime, ids: readonly string[]): Promise<string[]> {
  const supplies = new Supplies()
  const zones = new Zones(TOKYO, supplies)
  await zones.open(new AsRoot(all.files))
  const wrong: string[] = []
  for (const id of ids) {
    const what = await wrongWith(all, zones, supplies, id)
    if (what) wrong.push(what)
  }
  return wrong
}
const taken = ({ w }: PageFiles): number => w[mountRow(FIRST_VOLUME) + MountField.PAGES]!

const BUDGETS = [0, 1, PAGE, 20 * PAGE]
const ROOTS = [
  { root: "a saved root", disk: Disk.CALM, filesystem: { storage: "opfs" } },
  { root: "a root in memory", disk: Disk.NONE, filesystem: {} },
] as const
const CASES = ROOTS.flatMap((root) => BUDGETS.map((tmpfsBytes) => ({ ...root, tmpfsBytes })))

test.each(CASES)(
  "each zone can be read beside $root when a program has filled a budget of $tmpfsBytes bytes",
  async ({ disk, filesystem: wanted, tmpfsBytes }) => {
    const options = { filesystem: wanted, filesystemBudget: { tmpfsBytes } }
    const all = await start({ disk, options, pages: CACHE_PAGES })
    const { files, filesystem } = all
    const write = (at: number): Promise<unknown> =>
      errnoOf(filesystem.writeFile(`/run/${at}`, new Uint8Array(PAGE)))
    let count = 0
    while (count < MANY_PAGES && (await write(count)) !== LINUX_ENOSPC) count++
    expect(count).toBeLessThanOrEqual(tmpfsBytes / PAGE)
    const before = taken(files)
    expect(await wrongZones(all, listAllTimeZoneIds())).toEqual([])
    // They take nothing from programs, and give them nothing.
    expect(taken(files)).toBe(before)
    expect(await write(MANY_PAGES)).toBe(LINUX_ENOSPC)
  },
)
