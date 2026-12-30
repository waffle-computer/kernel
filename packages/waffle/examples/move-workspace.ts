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
/** A file is read and written in parts, because one call can't read a large one, and it may not fit into memory. */
const PART_BYTES = 4 * 1024 * 1024
/** The new version has no larger files. */
const LARGEST_FILE_BYTES = 4_299_190_272
/** Fails for a name that isn't UTF-8 and keeps a byte order mark, so that no name changes without a word. */
const names = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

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
    if (kind !== Kind.File && kind !== Kind.Link)
      throw new Error(`${path} is a ${kind}, which can't be copied`)
    const sameAs = this.firstPaths.get(ino)
    if (sameAs !== undefined) {
      this.entries.push({ ...entry, sameAs })
      return
    }
    this.firstPaths.set(ino, path)
    if (kind === Kind.Link) {
      this.entries.push({ ...entry, target: names.decode(await this.root.readlink(path)) })
      return
    }
    this.entries.push({ ...entry, size: await this.copy(path) })
  }
  /** Answers how many bytes the file has. */
  private async copy(path: string): Promise<number> {
    const file = await this.root.openRevision(path)
    try {
      if (file.size > LARGEST_FILE_BYTES)
        throw new Error(`${path} has ${file.size} bytes, and the new version can't store so many`)
      const size = Number(file.size)
      for (let at = 0; at < size;) {
        const part = new Uint8Array(Math.min(PART_BYTES, size - at))
        const count = await file.read(part, BigInt(at))
        if (count === 0) throw new Error(`${path} ends after ${at} of ${size} bytes`)
        this.contents.push(new Blob([part.subarray(0, count)]))
        at += count
      }
      return size
    } finally {
      await file.close()
    }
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

const isFileSize = (size: number): boolean =>
  Number.isSafeInteger(size) && size >= 0 && size <= LARGEST_FILE_BYTES

/** The entries of a backup, and where the bytes of the files begin. Rejects when it is shorter or longer than its list says. */
async function openBackup(backup: Blob): Promise<{ entries: readonly Entry[]; start: number }> {
  const incomplete = (): Error => new Error("The backup isn't complete, so nothing was restored")
  if (backup.size < LENGTH_BYTES) throw incomplete()
  const [length = 0] = new Uint32Array(await backup.slice(0, LENGTH_BYTES).arrayBuffer())
  const start = LENGTH_BYTES + length
  if (backup.size < start) throw incomplete()
  const entries: readonly Entry[] = JSON.parse(await backup.slice(LENGTH_BYTES, start).text())
  const sizes = entries.map(({ size = 0 }) => size)
  if (!sizes.every(isFileSize)) throw incomplete()
  const end = sizes.reduce((sum, size) => sum + size, start)
  if (backup.size !== end) throw incomplete()
  return { entries, start }
}
async function putFile(root: RootedFilesystem, path: string, contents: Blob): Promise<void> {
  const stage = await root.stageFile()
  try {
    for (let at = 0; at < contents.size; at += PART_BYTES)
      await stage.write(new Uint8Array(await contents.slice(at, at + PART_BYTES).arrayBuffer()))
    await stage.finish()
    const operation = crypto.randomUUID()
    await root.replaceFile(path, stage, { operation, exclusive: true, durability: "visible" })
  } catch (error) {
    await stage.abort()
    throw error
  }
}

/** Puts a backup into `root`, which has to be empty. Everything is saved when this resolves. */
export async function restore(root: RootedFilesystem, backup: Blob): Promise<void> {
  const { entries, start } = await openBackup(backup)
  let at = start
  for (const entry of entries) {
    const { path, target, size } = entry
    if (entry.kind === Kind.Folder && path !== TOP) await root.mkdir(path)
    if (target !== undefined) {
      await root.symlink(target, path)
      await root.setTimes(path, timesOf(entry), { follow: false })
    }
    if (size === undefined) continue
    await putFile(root, path, backup.slice(at, at + size))
    at += size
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
