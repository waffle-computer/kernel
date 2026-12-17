import { expect, setDefaultTimeout, test } from "bun:test"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import type { ExtentWriteBatchItem } from "../vfs/diskfs/disk.js"
import { Errno, VfsEngine, VfsErrnoError } from "../vfs/index.js"
import type { VfsRootedFilesystem } from "../vfs/rooted.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/**
 * A commit that finds no room keeps its writes for the next one. Whatever happens meanwhile, reads
 * see every acknowledged change, and a volume opened again holds exactly what the last commit to
 * land had.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

const FULL = "storage is full"
const enc = new TextEncoder()
const dec = new TextDecoder()
const noRoom = () => new VfsErrnoError(Errno.ENOSPC, FULL)

/** Takes part of each batch and refuses the rest while full, as storage over its quota does. */
class FullDisk extends FaultingMemoryDisk {
  full = false
  refusals = 0
  onPublish: (() => void) | undefined

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    if (!this.full) return super.writeBatch(items)
    this.refusals++
    await super.writeBatch(items.slice(0, items.length >> 1))
    throw noRoom()
  }

  override async publishRoot(...args: Parameters<FaultingMemoryDisk["publishRoot"]>) {
    await super.publishRoot(...args)
    this.onPublish?.()
  }
}

interface Volume {
  readonly driver: DiskfsDriver
  readonly root: VfsRootedFilesystem
  close(): Promise<void>
}

async function open(disk: FaultingMemoryDisk): Promise<Volume> {
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  const close = async () => {
    await root.close()
    await driver.release()
  }
  return { driver, root, close }
}

/** What the volume should hold, by file name. */
type Files = Map<string, Uint8Array>

async function contents(root: VfsRootedFilesystem): Promise<Files> {
  const files: Files = new Map()
  for await (const page of root.readdir("."))
    for (const entry of page) {
      const name = dec.decode(entry.name)
      files.set(name, (await root.readFile(name)).bytes.slice())
    }
  return files
}

/** A repeatable generator (mulberry32), so a failing seed fails again. */
function randomFrom(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

/** Whether `step` succeeded. Only a lack of room may refuse it. */
async function accepted(step: Promise<unknown>): Promise<boolean> {
  try {
    await step
    return true
  } catch (error) {
    if (error instanceof VfsErrnoError && error.errno === Errno.ENOSPC) return false
    throw error
  }
}

const NAMES = ["a", "b", "c", "d", "e", "f"]
const MAX_BYTES = 20_000
const STEPS = 150
const SEEDS = Array.from({ length: 20 }, (_, seed) => seed + 1)

/** Random changes to a volume, each made to `files` too once the volume took it. */
class Changes {
  readonly files: Files = new Map()

  constructor(
    private readonly root: VfsRootedFilesystem,
    private readonly random: (below: number) => number,
  ) {}

  private name(): string {
    return NAMES[this.random(NAMES.length)]!
  }

  private existing(): string | undefined {
    return Array.from(this.files.keys())[this.random(Math.max(1, this.files.size))]
  }

  async write(): Promise<void> {
    const name = this.name()
    const created = await accepted(this.create(name))
    if (!created) return
    const before = this.files.get(name) ?? new Uint8Array()
    this.files.set(name, before)
    const offset = this.random(before.byteLength + 1)
    const bytes = new Uint8Array(1 + this.random(MAX_BYTES)).fill(1 + this.random(255))
    const file = await this.root.open(name, { access: "readwrite" })
    const written = await accepted(file.write(bytes, { offset: BigInt(offset) }))
    await file.close()
    if (!written) return
    const after = new Uint8Array(Math.max(before.byteLength, offset + bytes.byteLength))
    after.set(before)
    after.set(bytes, offset)
    this.files.set(name, after)
  }

  private async create(name: string): Promise<void> {
    await (await this.root.open(name, { access: "readwrite", create: true })).close()
  }

  async truncate(): Promise<void> {
    const name = this.existing()
    if (name === undefined) return
    const before = this.files.get(name)!
    const size = this.random(before.byteLength + 1)
    const file = await this.root.open(name, { access: "readwrite" })
    await file.truncate(BigInt(size))
    await file.close()
    this.files.set(name, before.slice(0, size))
  }

  async rename(): Promise<void> {
    const from = this.existing()
    const to = this.name()
    if (from === undefined || from === to) return
    await this.root.rename(from, to)
    this.files.set(to, this.files.get(from)!)
    this.files.delete(from)
  }

  async unlink(): Promise<void> {
    const name = this.existing()
    if (name === undefined) return
    await this.root.unlink(name)
    this.files.delete(name)
  }
}

test.each(SEEDS)(
  "random changes around failed commits all reach the disk: seed %d",
  async (seed) => {
    const random = randomFrom(seed)
    const disk = new FullDisk()
    const { root, close } = await open(disk)
    const changes = new Changes(root, random)
    let saved: Files = new Map()
    disk.onPublish = () => (saved = new Map(changes.files))
    const step = [
      () => changes.write(),
      () => changes.write(),
      () => changes.truncate(),
      () => changes.rename(),
      () => changes.unlink(),
      () => accepted(root.sync()),
      async () => void (disk.full = !disk.full),
    ]
    for (let taken = 0; taken < STEPS; taken++) {
      await step[random(step.length)]!()
      expect(await contents(root)).toEqual(changes.files)
      if (taken % 10 === 0) await expectReopened(disk, saved)
    }
    expect(disk.refusals).toBeGreaterThan(0)

    disk.full = false
    await root.sync()
    await expectReopened(disk, changes.files)
    await close()
    await expectReopened(disk, changes.files)
  },
)

async function expectReopened(disk: FullDisk, files: Files): Promise<void> {
  const again = await open(disk.cloneAfterCrash())
  expect(await contents(again.root)).toEqual(files)
  await again.close()
}

/** `a` was saved, and a commit of its next bytes found no room. */
async function failedCommit() {
  const disk = new FullDisk()
  const volume = await open(disk)
  const file = await volume.root.open("a", { access: "readwrite", create: true })
  await file.write(enc.encode("saved"), { offset: 0n })
  await volume.root.sync()
  disk.full = true
  await file.write(enc.encode("later"), { offset: 0n })
  expect(await accepted(volume.root.sync())).toBe(false)
  return { ...volume, disk, file }
}

test("a program that ignores the refusal does not repeat the commit for every write", async () => {
  const { root, disk, file, close } = await failedCommit()
  const refusals = disk.refusals
  const startedAt = performance.now()
  for (let write = 0; write < 200; write++)
    expect(await accepted(file.write(enc.encode("again"), { offset: 0n }))).toBe(false)
  // One commit a second at most, however slow the machine runs this.
  const seconds = Math.floor((performance.now() - startedAt) / 1_000)
  expect(disk.refusals - refusals).toBeLessThanOrEqual(seconds)

  const before = disk.refusals
  expect(await accepted(root.sync())).toBe(false)
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.refusals - before).toBe(2)
  disk.full = false
  await file.close()
  await close()
})

test("a filesystem that cannot be saved does not keep the others from it", async () => {
  const engine = new VfsEngine()
  const disks = [new FullDisk(), new FullDisk(), new FullDisk()]
  for (const [index, disk] of disks.entries()) {
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true })
    await engine.mount({ at: index === 0 ? "/" : `/${index}`, driver, createMountPoint: true })
    const root = await engine.openRoot(index === 0 ? "/" : `/${index}`)
    await (await root.open("a", { access: "readwrite", create: true })).close()
  }
  disks[0]!.full = true
  disks[1]!.full = true
  const failure = await engine.syncAll().catch((error: unknown) => error)
  expect(failure).toMatchObject({ errno: Errno.ENOSPC })
  expect(String(failure)).toContain(`${FULL}; ${FULL}`)
  const last = await open(disks[2]!.cloneAfterCrash())
  expect(Array.from((await contents(last.root)).keys())).toEqual(["a"])
  await last.close()
})

test("a write after something was deleted tries the commit at once", async () => {
  const { root, disk, file, close } = await failedCommit()
  await root.unlink("a")
  disk.full = false
  await (await root.open("b", { access: "readwrite", create: true })).close()
  await root.sync()
  await file.close()
  await close()
})
