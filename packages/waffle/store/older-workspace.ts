/**
 * Workspaces that versions 0.0.169 to 0.0.212 have saved in OPFS. Each is a folder of its own, beside the files of today's volumes, and
 * nothing here can read one. A new volume under the same name would look as if everything in the old one was lost, so none is made.
 * Versions before that had other folders. 0.0.212 passed over those too, and nobody looks for them here.
 */
import { Trouble, VolumeError } from "./disk/damage.ts"

/** All that anybody here may do with these folders. */
export interface Folder {
  keys(): AsyncIterable<string>
  /** Never makes one. */
  getDirectoryHandle(name: string): Promise<Folder>
}

/** What these versions called the folder with all workspaces. After a clear of the site's data they gave the next one a random end. */
const PLAIN = "waffle-disks"
/** A volume's file has a dot in its name. */
const PLACE = /^waffle-disks(?:-[^.]*)?$/
/** A folder with a random end counted only with this in it. Without it nobody ever saw what a page had left there. */
const MARK = "waffle-storage-root.mark"
/** The first file of a workspace. What is left of a removed one lacks it. */
const META = "meta"
export const isOlderPlace = (name: string): boolean => PLACE.test(name)

/** The browser's answers when there is no folder of that name: nothing at all, or a file. Every other error leaves it open. */
const NO_FOLDER: readonly unknown[] = ["NotFoundError", "TypeMismatchError"]
async function orNothing<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work()
  } catch (error) {
    if (NO_FOLDER.includes((error as { name?: unknown } | undefined)?.name)) return undefined
    throw error
  }
}

/** Looks into folders, and calls `before` each time that the browser is asked. */
class Look {
  constructor(private readonly before: () => Promise<void>) {}

  async hasWorkspace(root: Folder, place: string, name: string): Promise<boolean> {
    const all = await this.open(root, place)
    // By its list, because browsers refuse to look for some names that a volume can have.
    const names = await this.list(all)
    if (!all || !names.includes(name)) return false
    if (place !== PLAIN && !names.includes(MARK)) return false
    return (await this.list(await this.open(all, name))).includes(META)
  }
  private async open(folder: Folder, name: string): Promise<Folder | undefined> {
    await this.before()
    return orNothing(() => folder.getDirectoryHandle(name))
  }
  private async list(folder: Folder | undefined): Promise<readonly string[]> {
    if (!folder) return []
    await this.before()
    const names: string[] = []
    await orNothing(async () => {
      for await (const name of folder.keys()) names.push(name)
    })
    return names
  }
}

/**
 * Before a volume counts as one that isn't there. Rejects when one of these places has a workspace of its name, and when the browser
 * can't tell. `volume` is the name as its file has it, `places` are those in the root, and `before` rejects once the site was cleared.
 */
export async function refuseOlder(
  volume: string,
  root: Folder,
  places: readonly string[],
  before: () => Promise<void>,
): Promise<void> {
  if (places.length === 0) return
  // These versions took the name as it was.
  const name = decodeURIComponent(volume)
  const look = new Look(before)
  for (const place of places)
    if (await look.hasWorkspace(root, place, name))
      throw new VolumeError(Trouble.FOREIGN, savedByOlder(name))
  // Whoever hears that there is none makes a file next.
  await before()
}
const savedByOlder = (name: string): string =>
  `The workspace "${name}" was saved by an older version of Waffle, and this version can't read it. It is untouched. ` +
  "Open it with @waffle-os/runtime 0.0.212 to copy its files out, or use another name."
