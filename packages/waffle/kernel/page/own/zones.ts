/**
 * The time zones as files, where programs look for them: `/usr/share/zoneinfo`, and `/etc/localtime` for the page's own.
 *
 * Each file is made when a program first asks for its name, and its contents come when one first reads it. So a page that shows a
 * prompt has not loaded them, and zones that nobody uses take no room in the tables. A listing shows only those that somebody has
 * asked for.
 */
import type { FilesInTypescript } from "./files-in-typescript.ts"
import { readZoneEntryTzif } from "../../../core/tz/loader.ts"
import { isZoneDirectory, lookupZoneEntry, type ZoneEntry } from "../../../core/tz/lookup.ts"
import { FileType, OpenFlag, ROOT_INO, type Stat, Time } from "../../tables/files.ts"
import { SYSTEM_PAGES } from "../../tables/store.ts"
import { Volumes } from "../../core.ts"
import type { PageFiles } from "../page-files.ts"
import type { AsRoot } from "./as-root.ts"
import type { Supplies } from "./supplies.ts"

export const ZONES = "/usr/share/zoneinfo"
const FOLDER = "/etc"
export const LOCALTIME = `${FOLDER}/localtime`
/** What stands for a zone's contents: these letters, which each such file begins with, and the number of the contents. */
const TZIF = 0x66695a54
const SOURCE_WORDS = 8
const FILE_MODE = 0o444
const OURS = 0n

/** A link that we made has no time. One that somebody else has made stays, whatever the page's zone is. */
const isOurs = ({ type, times }: Stat): boolean =>
  type === FileType.LINK && times[Time.MODIFIED] === 0 && times[Time.MODIFIED + 1] === 0

export class Zones {
  private root!: AsRoot<PageFiles>
  /** The contents that `supplies` knows. Some zones have the same. */
  private readonly given = new Set<number>()

  constructor(
    /** The page's own. */
    private readonly zone: string,
    private readonly supplies: Supplies,
    private readonly read: (entry: ZoneEntry) => Promise<Uint8Array> = readZoneEntryTzif,
  ) {}

  /** Before the first program. */
  async open(root: AsRoot<PageFiles>): Promise<void> {
    this.root = root
    const { files } = root
    const { inRust } = files
    if (inRust)
      return root.made(inRust.system.zones(files, ZONES, { path: LOCALTIME, target: this.target }))
    await root.act(ZONES, () => files.makeDirs(ZONES))
    // Zones that somebody has put into the volume are used instead of these.
    if (await this.isEmpty(files)) await this.mount(files)
    await this.link(files)
  }
  private isEmpty(files: FilesInTypescript): Promise<boolean> {
    const { root } = this
    const open = (): number => files.open(ROOT_INO, ZONES, OpenFlag.DIRECTORY, 0)
    return root.using(ZONES, open, async (handle) => {
      let isEmpty = true
      const see = (name: string): boolean => (isEmpty = name === "." || name === "..")
      await root.act(ZONES, () => files.readdir(handle, 0, see))
      return isEmpty
    })
  }
  private async mount(files: FilesInTypescript): Promise<void> {
    const { root } = this
    const volumes = new Volumes(files)
    const options = { pages: SYSTEM_PAGES, hasOwnRoom: true }
    await root.act(ZONES, () => volumes.mount(ZONES, options))
    await root.act(ZONES, () => files.awaitNames(ZONES))
  }
  private get target(): string {
    return `${ZONES}/${this.zone}`
  }
  private async link(files: FilesInTypescript): Promise<void> {
    const { root, target } = this
    const old = await root.statOf(LOCALTIME)
    if (old && (!isOurs(old) || (await this.targetOf(files, LOCALTIME)) === target)) return
    if (old) await root.act(LOCALTIME, () => files.unlink(ROOT_INO, LOCALTIME))
    else await root.act(FOLDER, () => files.makeDirs(FOLDER))
    await root.act(LOCALTIME, () => files.symlink(target, ROOT_INO, LOCALTIME))
    const open = (): number => files.open(ROOT_INO, LOCALTIME, OpenFlag.PATH | OpenFlag.NOFOLLOW, 0)
    await root.using(LOCALTIME, open, (handle) =>
      root.act(LOCALTIME, () => files.utimes(handle, OURS, OURS)),
    )
  }
  private async targetOf(files: FilesInTypescript, path: string): Promise<string> {
    const { root } = this
    let target = ""
    await root.act(path, () => {
      const found = files.readlink(ROOT_INO, path)
      if (typeof found === "number") return found
      target = found
      return 0
    })
    return target
  }

  /** Puts the file of a zone there, when a program asks for one that has none. */
  readonly name = async (path: string): Promise<void> => {
    if (!path.startsWith(`${ZONES}/`)) return
    const { root } = this
    const { files } = root
    const id = path.slice(ZONES.length + 1)
    const { inRust } = files
    if (isZoneDirectory(id)) {
      if (inRust) return root.made(inRust.system.zoneFolder(files, path))
      await root.act(path, () => files.makeDirs(path))
      await root.act(path, () => files.awaitNames(path))
      return
    }
    const entry = lookupZoneEntry(id)
    if (!entry) return
    const source = this.sourceOf(entry)
    const { byteLength } = entry
    if (inRust) return root.made(inRust.system.zone(files, path, source, byteLength))
    await root.act(path, () => files.pend(path, source, byteLength, FILE_MODE))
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
