/**
 * Makes a volume with the large tree under Bun, once for all tests: `/big`, with a git repository in it that has all of
 * it in one commit. Usage: bun make.ts OUT [FILES]. OUT/volume is the volume, OUT/facts.json what is in it.
 */
import { closeSync, fsyncSync, ftruncateSync, fstatSync, openSync, readSync, writeSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import type { DiskFile } from "../../files/src/shared/disk-file.ts"
import { Files } from "../../combined/files.ts"
import { kernelLayout, newMemory } from "../../combined/kernel/memory.ts"
import { Head } from "../../files/src/shared/layout.ts"
import { openVolume } from "../../files/src/shared/volume.ts"
import { OpenFlag, ROOT_INO } from "../../files/src/store.ts"
import { must } from "../../files/src/tree-input.ts"
import { contentsOf, planOf } from "./plan.ts"

const [out = "", files] = process.argv.slice(2)
const USER = 1000
const TOP = "/big"
/** Long before the commit, so that git need not doubt a file that has the date of its index. */
const DATE = 1_767_225_600
const NEW = OpenFlag.CREAT | OpenFlag.WRITE
const OWNER = 1
/** After so many files what is in memory is saved. */
const PER_COMMIT = 10_000
const LARGE = 1 << 20

class VolumeOnDisk implements DiskFile {
  private readonly fd: number
  constructor(path: string) {
    this.fd = openSync(path, "w+")
  }
  close(): void {
    closeSync(this.fd)
  }
  read(into: Uint8Array, { at }: { at: number }): number {
    return readSync(this.fd, into, 0, into.length, at)
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    return writeSync(this.fd, from, 0, from.length, at)
  }
  flush(): void {
    fsyncSync(this.fd)
  }
  truncate(size: number): void {
    ftruncateSync(this.fd, size)
  }
  getSize(): number {
    return fstatSync(this.fd).size
  }
}

const plan = await planOf(files === undefined ? undefined : Number(files))
await mkdir(out, { recursive: true })
const scratch = await mkdtemp("/work/tmp/redesign-late-tree-")

async function git(...args: string[]): Promise<void> {
  const env = { ...process.env, GIT_AUTHOR_NAME: "lab", GIT_AUTHOR_EMAIL: "lab@example.com", GIT_COMMITTER_NAME: "lab", GIT_COMMITTER_EMAIL: "lab@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }
  const { exited } = Bun.spawn(["git", "-C", scratch].concat(args), { env, stdout: "ignore", stderr: "inherit" })
  if ((await exited) !== 0) throw new Error(`git ${args[0]}`)
}
/** What git keeps for the tree, made here. */
async function repository(): Promise<Map<string, Uint8Array | undefined>> {
  for (const path of plan.directories) await mkdir(`${scratch}/${path}`, { recursive: true })
  for (const [path, size] of plan.files) await writeFile(`${scratch}/${path}`, contentsOf(path, size))
  for (const [path, target] of plan.links) await symlink(target, `${scratch}/${path}`)
  await git("init", "-q", "-b", "main")
  await git("add", "-A", "-f")
  await git("commit", "-q", "-m", "all of it")
  await git("repack", "-a", "-d", "-q")
  await git("prune-packed", "-q")
  const found = new Map<string, Uint8Array | undefined>([[".git", undefined]])
  for (const entry of await readdir(`${scratch}/.git`, { recursive: true, withFileTypes: true })) {
    const path = `${entry.parentPath.slice(scratch.length + 1)}/${entry.name}`
    if (path.startsWith(".git/hooks")) continue
    found.set(path, entry.isDirectory() ? undefined : new Uint8Array(await readFile(`${scratch}/${path}`)))
  }
  return found
}

function fill(own: Map<string, Uint8Array | undefined>): object {
  const count = plan.files.length + plan.directories.length + plan.links.length + own.size + 1000
  // With little room in the tables names would leave memory, and nobody could bring them back here.
  const at = kernelLayout({ rows: Math.ceil(count * 2.5), pages: 65_536 })
  const memory = newMemory(at)
  const file = new VolumeOnDisk(`${out}/volume`)
  const disk = openVolume(memory, at, OWNER + 1, file)
  const store = new Files(memory, at, OWNER)
  const words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const { cache } = disk as unknown as { readonly cache: { evict(page: number): void } }
  let bytes = 0
  let since = 0
  const save = (): void => {
    disk.commit()
    while (disk.step());
    // Nobody asks for pages here. The first time takes away the second chance.
    for (let time = 0; time < 2; time++) disk.locked(() => {
      for (let page = 1; page < words[Head.PAGE_HIGH]!; page++) cache.evict(page)
    })
    since = 0
  }
  function put(path: string, contents: Uint8Array): void {
    const handle = must(store.open(ROOT_INO, `${TOP}/${path}`, NEW, 0o644), path)
    must(store.write(handle, contents, 0), path)
    must(store.utimes(handle, BigInt(DATE) * 1_000_000_000n, BigInt(DATE) * 1_000_000_000n), path)
    store.close(handle)
    bytes += contents.length
    if (++since === PER_COMMIT || contents.length > LARGE) save()
  }
  store.actFor(0, 0)
  must(store.mkdir(ROOT_INO, TOP, 0o755), TOP)
  must(store.chown(ROOT_INO, TOP, USER, USER), TOP)
  store.actFor(USER, USER)
  for (const path of plan.directories) must(store.mkdir(ROOT_INO, `${TOP}/${path}`, 0o755), path)
  for (const [path, size] of plan.files) put(path, contentsOf(path, size))
  for (const [path, target] of plan.links) must(store.symlink(target, ROOT_INO, `${TOP}/${path}`), path)
  for (const [path, contents] of Array.from(own).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (contents) put(path, contents)
    else must(store.mkdir(ROOT_INO, `${TOP}/${path}`, 0o755), path)
  }
  save()
  const size = file.getSize()
  file.close()
  return { files: plan.files.length, directories: plan.directories.length, links: plan.links.length, own: own.size, bytes, volume: size }
}
try {
  const facts = fill(await repository())
  await writeFile(`${out}/facts.json`, JSON.stringify(facts))
  console.log(JSON.stringify(facts))
} finally {
  await rm(scratch, { recursive: true })
}
