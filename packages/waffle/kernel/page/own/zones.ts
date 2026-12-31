/**
 * The time zones as files, where programs look for them: `/usr/share/zoneinfo`, and `/etc/localtime` for the page's own.
 *
 * Each file is made when a program first asks for its name, and its contents come when one first reads it. So a page that shows a
 * prompt has not loaded them, and zones that nobody uses take no room in the tables. A listing shows only those that somebody has
 * asked for.
 */
import { readZoneEntryTzif } from "../../../core/tz/loader.ts"
import { isZoneDirectory, lookupZoneEntry, type ZoneEntry } from "../../../core/tz/lookup.ts"
import type { AsRoot } from "./as-root.ts"
import type { Supplies } from "./supplies.ts"

export const ZONES = "/usr/share/zoneinfo"
export const LOCALTIME = "/etc/localtime"
/** What stands for a zone's contents: these letters, which each such file begins with, and the number of the contents. */
const TZIF = 0x66695a54
const SOURCE_WORDS = 8

export class Zones {
  private root!: AsRoot
  /** The contents that `supplies` knows. Some zones have the same. */
  private readonly given = new Set<number>()

  constructor(
    /** The page's own. */
    private readonly zone: string,
    private readonly supplies: Supplies,
    private readonly read: (entry: ZoneEntry) => Promise<Uint8Array> = readZoneEntryTzif,
  ) {}

  /** Before the first program. */
  async open(root: AsRoot): Promise<void> {
    this.root = root
    const { files } = root
    const localtime = { path: LOCALTIME, target: `${ZONES}/${this.zone}` }
    await root.made(files.inRust.system.zones(files, ZONES, localtime))
  }

  /** Puts the file of a zone there, when a program asks for one that has none. */
  readonly name = async (path: string): Promise<void> => {
    if (!path.startsWith(`${ZONES}/`)) return
    const { root } = this
    const { files } = root
    const id = path.slice(ZONES.length + 1)
    const { system } = files.inRust
    if (isZoneDirectory(id)) return root.made(system.zoneFolder(files, path))
    const entry = lookupZoneEntry(id)
    if (!entry) return
    await root.made(system.zone(files, path, this.sourceOf(entry), entry.byteLength))
  }
  private sourceOf(entry: ZoneEntry): Int32Array {
    const { given, supplies } = this
    const { blobIndex } = entry
    const source = new Int32Array(SOURCE_WORDS)
    source[0] = TZIF
    source[1] = blobIndex
    if (!given.has(blobIndex)) supplies.add(source, () => this.read(entry))
    given.add(blobIndex)
    return source
  }
}
