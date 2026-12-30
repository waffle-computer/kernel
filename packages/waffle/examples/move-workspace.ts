/**
 * Moves a folder from a workspace of @waffle-os/runtime 0.0.212 into one of a later version. The app with the old version calls
 * `backUp`, a person keeps the file, and the app with the new version calls `restore`. Both use only calls that both versions have.
 */
import type { RootedFilesystem } from "../index.js"

const Kind = { Folder: "directory", File: "file", Link: "symlink" } as const
interface Times {
  readonly atimeNs: string
  readonly mtimeNs: string
}
interface Entry extends Times {
  readonly path: string
  readonly kind: string
  readonly mode: number
  /** How many bytes the backup has of a file. */
  readonly size?: number
  /** Where a symbolic link points. */
  readonly target?: string
  /** Another path of the same file. */
  readonly sameAs?: string
}

/** The backup begins with the length of the list of entries. Then come the list and the bytes of all files, in the same order. */
const LENGTH_BYTES = 4
const MODE_BITS = 0o7777
const TOP = "."
/** Fails for a name that isn't UTF-8, so that no name changes without a word. */
const names = new TextDecoder("utf-8", { fatal: true })

class Backup {
  readonly entries: Entry[] = []
  readonly contents: Blob[] = []
  private readonly firstPaths = new Map<bigint, string>()
  constructor(private readonly root: RootedFilesystem) {}

  async add(path: string): Promise<void> {
    const stat = await this.root.stat(path, { follow: false })
    const { kind, ino } = stat
    const [atimeNs, mtimeNs] = [String(stat.atimeNs), String(stat.mtimeNs)]
    const entry = { path, kind, mode: stat.mode & MODE_BITS, atimeNs, mtimeNs }
    if (kind === Kind.Folder) {
      this.entries.push(entry)
      for (const name of await this.namesIn(path)) await this.add(inFolder(path, name))
      return
    }
    if (kind === Kind.Link) {
      this.entries.push({ ...entry, target: names.decode(await this.root.readlink(path)) })
      return
    }
    if (kind !== Kind.File) throw new Error(`${path} is a ${kind}, which can't be copied`)
    const sameAs = this.firstPaths.get(ino)
    if (sameAs !== undefined) {
      this.entries.push({ ...entry, sameAs })
      return
    }
    this.firstPaths.set(ino, path)
    const { bytes } = await this.root.readFile(path)
    this.entries.push({ ...entry, size: bytes.length })
    this.contents.push(new Blob([bytes.slice()]))
  }
  private async namesIn(folder: string): Promise<string[]> {
    const found: string[] = []
    for await (const page of this.root.readdir(folder))
      found.push(...page.map(({ name }) => names.decode(name)))
    return found.filter((name) => name !== "." && name !== "..")
  }
}
const inFolder = (folder: string, name: string): string =>
  folder === TOP ? name : `${folder}/${name}`

/** One file with everything in `root`. Rejects when something in there can't be copied. */
export async function backUp(root: RootedFilesystem): Promise<Blob> {
  const backup = new Backup(root)
  await backup.add(TOP)
  const list = new TextEncoder().encode(JSON.stringify(backup.entries))
  const length = new Uint32Array([list.length])
  return new Blob([length, list, ...backup.contents])
}

/** Puts a backup into `root`, which has to be empty. Everything is saved when this resolves. */
export async function restore(root: RootedFilesystem, backup: Blob): Promise<void> {
  const [length = 0] = new Uint32Array(await backup.slice(0, LENGTH_BYTES).arrayBuffer())
  let at = LENGTH_BYTES + length
  const entries: readonly Entry[] = JSON.parse(await backup.slice(LENGTH_BYTES, at).text())
  for (const entry of entries) {
    const { path, target, size } = entry
    if (entry.kind === Kind.Folder && path !== TOP) await root.mkdir(path)
    if (target !== undefined) {
      await root.symlink(target, path)
      await root.setTimes(path, timesOf(entry), { follow: false })
    }
    if (size === undefined) continue
    const bytes = new Uint8Array(await backup.slice(at, at + size).arrayBuffer())
    at += size
    const operation = crypto.randomUUID()
    await root.replaceFile(path, bytes, { operation, exclusive: true, durability: "visible" })
    await finish(root, entry)
  }
  // A file gets its mode and times before its other names, because the runtime refuses to change some files that have more than one.
  for (const { path, sameAs } of entries) if (sameAs !== undefined) await root.link(sameAs, path)
  // A new name changes the time of its folder, so folders come last, and each after those in it.
  const folders = entries.filter(({ kind }) => kind === Kind.Folder)
  for (const folder of folders.toReversed()) await finish(root, folder)
  await root.sync()
}
async function finish(root: RootedFilesystem, entry: Entry): Promise<void> {
  await root.chmod(entry.path, entry.mode)
  await root.setTimes(entry.path, timesOf(entry))
}
const timesOf = ({ atimeNs, mtimeNs }: Times) => ({
  atimeNs: BigInt(atimeNs),
  mtimeNs: BigInt(mtimeNs),
})
