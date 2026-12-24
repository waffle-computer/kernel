/**
 * The time zones as files, where programs look for them: `/usr/share/zoneinfo`, and `/etc/localtime` for the page's own.
 *
 * Each file is made when a program first asks for its name, and its contents come when one first reads it. So a page that shows a
 * prompt has not loaded them, and zones that nobody uses take no room in the tables. A listing shows only those that somebody has
 * asked for.
 */
import { readZoneEntryTzif } from "../../../core/tz/loader.ts"
import { isZoneDirectory, lookupZoneEntry, type ZoneEntry } from "../../../core/tz/lookup.ts"
import {
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  type StoreStat as Stat,
  StoreErrno as Errno,
  Time,
  Volumes,
} from "../../core.ts"
import { CannotBring, type Supplier } from "../../late/pending.ts"
import { isSameSource } from "../../late/source.ts"
import type { AsRoot } from "./as-root.ts"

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

function sourceOfZone({ blobIndex }: ZoneEntry): Int32Array {
  const source = new Int32Array(SOURCE_WORDS)
  source[0] = TZIF
  source[1] = blobIndex
  return source
}

export class Zones implements Supplier {
  private root!: AsRoot
  /** Those that have a file, by their contents. */
  private readonly given = new Map<number, ZoneEntry>()

  constructor(
    /** The page's own. */
    private readonly zone: string,
    private readonly read: (entry: ZoneEntry) => Promise<Uint8Array> = readZoneEntryTzif,
  ) {}

  /** Before the first program. */
  async open(root: AsRoot): Promise<void> {
    this.root = root
    const { files } = root
    await root.act(ZONES, () => files.makeDirs(ZONES))
    // Zones that somebody has put into the volume are used instead of these.
    if (await this.isEmpty()) await this.mount()
    await this.link()
  }
  private isEmpty(): Promise<boolean> {
    const { root } = this
    const { files } = root
    const open = (): number => files.open(ROOT_INO, ZONES, OpenFlag.DIRECTORY, 0)
    return root.using(ZONES, open, async (handle) => {
      let isEmpty = true
      const see = (name: string): boolean => (isEmpty = name === "." || name === "..")
      await root.act(ZONES, () => files.readdir(handle, 0, see))
      return isEmpty
    })
  }
  private async mount(): Promise<void> {
    const { root } = this
    const { files } = root
    await root.act(ZONES, () => new Volumes(files).mount(ZONES))
    await root.act(ZONES, () => files.awaitNames(ZONES))
  }
  private async link(): Promise<void> {
    const { root } = this
    const { files } = root
    const target = `${ZONES}/${this.zone}`
    const old = await this.statOf(LOCALTIME)
    if (old && (!isOurs(old) || (await this.targetOf(LOCALTIME)) === target)) return
    if (old) await root.act(LOCALTIME, () => files.unlink(ROOT_INO, LOCALTIME))
    else await root.act(FOLDER, () => files.makeDirs(FOLDER))
    await root.act(LOCALTIME, () => files.symlink(target, ROOT_INO, LOCALTIME))
    const open = (): number => files.open(ROOT_INO, LOCALTIME, OpenFlag.PATH | OpenFlag.NOFOLLOW, 0)
    await root.using(LOCALTIME, open, (handle) =>
      root.act(LOCALTIME, () => files.utimes(handle, OURS, OURS)),
    )
  }
  private async statOf(path: string): Promise<Stat | undefined> {
    const { root } = this
    const { files } = root
    const stat = newStat()
    let isThere = true
    await root.act(path, () => {
      const errno = files.stat(ROOT_INO, path, false, stat)
      isThere = errno !== -Errno.NOENT
      return isThere ? errno : 0
    })
    return isThere ? stat : undefined
  }
  private async targetOf(path: string): Promise<string> {
    const { root } = this
    const { files } = root
    let target = ""
    await root.act(path, () => {
      const found = files.readlink(ROOT_INO, path)
      if (typeof found === "number") return found
      target = found
      return 0
    })
    return target
  }

  readonly name = async (path: string): Promise<void> => {
    if (!path.startsWith(`${ZONES}/`)) return
    const { root } = this
    const { files } = root
    const id = path.slice(ZONES.length + 1)
    if (isZoneDirectory(id)) {
      await root.act(path, () => files.makeDirs(path))
      await root.act(path, () => files.awaitNames(path))
      return
    }
    const entry = lookupZoneEntry(id)
    if (!entry) return
    this.given.set(entry.blobIndex, entry)
    await root.act(path, () => files.pend(path, sourceOfZone(entry), entry.byteLength, FILE_MODE))
  }
  readonly contents = async (source: Int32Array): Promise<Uint8Array> => {
    const entry = this.given.get(source[1]!)
    if (!entry || !isSameSource(source, sourceOfZone(entry))) throw new CannotBring(Errno.IO)
    return this.read(entry)
  }
}
