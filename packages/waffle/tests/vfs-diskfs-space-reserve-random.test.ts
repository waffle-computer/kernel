import { expect, jest, setDefaultTimeout, test } from "bun:test"
import { DiskfsDriver } from "../vfs/diskfs/index.js"
import { VfsEngine } from "../vfs/index.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import type { VfsOpenFile } from "../vfs/ofd.js"
import type { VfsRootedFilesystem } from "../vfs/rooted.js"
import { SiteDisk, accepted, randomFrom } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/**
 * Random programs on sites with little room left. Whatever came before, two things hold:
 *
 * 1. Deleting enough saved data makes the next sync succeed. Enough is as much as waits to be saved
 *    and what the volume writes for itself, if that fits in the reserve and the free blocks. If more
 *    waits, some of it has to be deleted too.
 * 2. Where freeing space works on a volume that holds nothing back, it works on one that does.
 *
 * A failure names its seed. To repeat it, leave only that one in `SEEDS`.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

/** The last ones each found blocks placed past the end of the files that had room inside them. */
const SEEDS = Array.from({ length: 24 }, (_, seed) => seed + 1).concat(77, 256, 311)
const STEPS = 60
/** What the volume may need for its own records in the commits that a check makes. */
const RECORDS = 300
/** Less room than this may not be enough for a single commit, with a reserve or without. */
const LEAST_ROOM = RECORDS
/** How much room a site has left when its volume is opened, by seed. */
const ROOMS = [0, 8, 16, 24, 33, 47, 64, 80, 128, 300, 1_000, 4_096, 5_000, 9_000]

interface Contents {
  readonly blocks: number
  /** Every byte of the file, so a mix-up shows. */
  readonly fill: number
}
/** More than any file here holds. */
const MOST_BYTES = 32 * 1024 * 1024

type Files = ReadonlyMap<string, Contents>

const dec = new TextDecoder()

class Program {
  private driver!: DiskfsDriver
  private root!: VfsRootedFilesystem
  files = new Map<string, Contents>()
  /** As the last commit to land had them. */
  saved: Files = new Map()
  /** Files that were deleted while open. */
  private readonly open: VfsOpenFile[] = []
  /** Blocks written since the last commit to land, at most. */
  private waiting = 0
  private created = 0
  /** The volume cannot be opened anymore. */
  ended = false

  constructor(
    private disk: SiteDisk,
    private readonly random: (below: number) => number,
  ) {}

  static async start(random: (below: number) => number, room: number): Promise<Program> {
    const program = new Program(new SiteDisk(true), random)
    await program.mount()
    for (let file = 0; file < 60; file++) await program.write(1 + random(4))
    for (let file = 0; file < 6; file++) await program.write(1 + random(1_500))
    await program.mustSync()
    // Some volumes hold their whole reserve by now, others find the site as full as it is.
    if (random(3) > 0) program.disk.reserved = 0
    program.disk.blocks = program.disk.used + room
    await program.crash()
    return program
  }

  async mount(): Promise<void> {
    this.disk.onPublished = () => {
      this.saved = new Map(this.files)
      this.waiting = 0
    }
    this.driver = await DiskfsDriver.open(this.disk, { formatIfEmpty: true })
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver: this.driver })
    this.root = await engine.openRoot("/")
  }

  private pick(files: Files = this.files): string | undefined {
    return Array.from(files.keys())[this.random(Math.max(1, files.size))]
  }

  async write(blocks: number, name = `f${this.created++}`): Promise<boolean> {
    const fill = 1 + this.random(255)
    const temporary = `${name}.new`
    const written = await accepted(this.writeBytes(temporary, blocks, fill))
    if (!written) {
      await accepted(this.root.unlink(temporary).catch(() => undefined))
      return false
    }
    this.waiting += blocks
    await this.root.rename(temporary, name)
    this.files.set(name, { blocks, fill })
    return true
  }

  private async writeBytes(name: string, blocks: number, fill: number): Promise<void> {
    const file = await this.root.open(name, { access: "readwrite", create: true })
    try {
      await file.write(new Uint8Array(blocks * BLOCK_SIZE).fill(fill), { offset: 0n })
    } finally {
      await file.close()
    }
  }

  async replace(): Promise<void> {
    await this.write(1 + this.random(40), this.pick())
  }

  async rename(): Promise<void> {
    const from = this.pick()
    if (from === undefined) return
    const to = this.random(2) === 0 ? this.pick()! : `f${this.created++}`
    if (from === to) return
    await this.root.rename(from, to)
    this.files.set(to, this.files.get(from)!)
    this.files.delete(from)
  }

  async truncate(): Promise<void> {
    const name = this.pick()
    if (name === undefined) return
    const { blocks, fill } = this.files.get(name)!
    const left = 1 + this.random(blocks)
    const file = await this.root.open(name, { access: "readwrite" })
    await file.truncate(BigInt(left * BLOCK_SIZE))
    await file.close()
    this.files.set(name, { blocks: left, fill })
  }

  async unlink(name = this.pick()): Promise<number> {
    if (name === undefined) return 0
    await this.root.unlink(name)
    const { blocks } = this.files.get(name)!
    this.files.delete(name)
    return blocks
  }

  async unlinkOpen(): Promise<void> {
    const name = this.pick()
    if (name === undefined) return
    this.open.push(await this.root.open(name, { access: "read" }))
    await this.unlink(name)
  }

  async closeOpen(): Promise<void> {
    for (const file of this.open.splice(0)) await file.close()
  }

  /** Many deletes that each leave a hole, with writes that may fill it. */
  async scatter(): Promise<void> {
    for (let step = 0; step < 30; step++) {
      await this.unlink()
      if (this.random(3) === 0) await this.write(1)
      await this.sync()
    }
  }

  sync(): Promise<boolean> {
    return accepted(this.root.sync())
  }

  private async mustSync(): Promise<void> {
    await this.root.sync()
  }

  /** Long enough for the volume's timers. */
  async pause(): Promise<void> {
    jest.advanceTimersByTime(1_000)
  }

  async crash(): Promise<void> {
    this.driver.relinquish()
    await this.reopen()
  }

  async close(): Promise<void> {
    await this.closeOpen()
    await this.root.close()
    await accepted(this.driver.release())
    await this.reopen()
  }

  /** Opening saves that deleted files are gone, for which a site may have no room at all. */
  private async reopen(): Promise<void> {
    const before = this.disk
    this.open.length = 0
    this.files = new Map(this.saved)
    this.disk = before.cloneAfterCrash()
    if (await accepted(this.mount())) return expectContents(this.root, this.saved)
    expect(await accepted(DiskfsDriver.open(before.cloneAfterCrash(false)))).toBe(false)
    this.ended = true
  }

  /** What a commit that may use the reserve finds at least. */
  private get room(): number {
    const { disk, driver } = this
    // Some of the free blocks may be among those that no disk holds yet.
    const unwritten = Number(driver.currentAllocatedBlocks) - (disk.used - disk.reserved)
    const free = Number(driver.freeBlockCount) - unwritten
    return disk.free + disk.reserved + Math.max(0, free)
  }

  /** Everything that was accepted is still there, saved or not. */
  expectKept(): Promise<void> {
    return expectContents(this.root, this.files)
  }

  /** The first of the two properties. */
  async expectDeletingHelps(): Promise<void> {
    // A deleted file that is still open holds its blocks.
    await this.closeOpen()
    if (await this.sync()) return
    const needed = this.waiting + RECORDS
    let freed = 0
    if (this.room >= needed) freed = await this.deleteSaved(needed)
    if (freed >= needed) return this.mustSync()
    const { room } = this
    while (this.files.size > 0) {
      await this.unlink()
      if (await this.sync()) return
    }
    if (room >= LEAST_ROOM) await this.mustSync()
  }

  private async deleteSaved(blocks: number): Promise<number> {
    let freed = 0
    for (const [name, saved] of this.saved) {
      if (freed >= blocks) break
      if (this.files.get(name) === saved) freed += await this.unlink(name)
    }
    return freed
  }

  /** The second one: both volumes start from what is on this disk now. */
  async expectNoWorseThanWithout(): Promise<void> {
    const without = await Deletes.on(this.disk.cloneAfterCrash(false), this.saved)
    const held = await Deletes.on(this.disk.cloneAfterCrash(), this.saved)
    const steps = Array.from({ length: 12 }, () => ({
      name: this.pick(this.saved),
      how: this.random(FREEING.length),
    }))
    for (const { name, how } of steps) {
      if (name === undefined) break
      if (!(await without.free(name, how))) break
      expect(await held.free(name, how)).toBe(true)
    }
    without.stop()
    held.stop()
  }
}

type Free = (root: VfsRootedFilesystem, name: string) => Promise<unknown>

const FREEING: readonly Free[] = [
  (root, name) => root.unlink(name),
  async (root, name) => {
    const file = await root.open(name, { access: "readwrite" })
    await file.truncate(0n)
    await file.close()
  },
  async (root, name) => {
    const file = await root.open(name, { access: "readwrite" })
    await file.truncate(BigInt(BLOCK_SIZE / 2))
    await file.close()
  },
  async (root, name) => {
    const file = await root.open(name, { access: "read" })
    await root.unlink(name)
    await file.close()
  },
]

/** A volume that only gives space back. */
class Deletes {
  private constructor(
    private readonly driver: DiskfsDriver | undefined,
    private readonly root: VfsRootedFilesystem | undefined,
    private readonly names: Set<string>,
  ) {}

  static async on(disk: SiteDisk, files: Files): Promise<Deletes> {
    let driver: DiskfsDriver | undefined
    const opened = await accepted(DiskfsDriver.open(disk).then((found) => (driver = found)))
    if (!opened || !driver) return new Deletes(undefined, undefined, new Set())
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver })
    return new Deletes(driver, await engine.openRoot("/"), new Set(files.keys()))
  }

  async free(name: string, how: number): Promise<boolean> {
    const { root } = this
    if (!root) return false
    if (this.names.delete(name)) await FREEING[how]!(root, name)
    return accepted(root.sync())
  }

  stop(): void {
    this.driver?.relinquish()
  }
}

async function expectContents(root: VfsRootedFilesystem, files: Files): Promise<void> {
  const found = new Map<string, Contents>()
  for await (const page of root.readdir("."))
    for (const entry of page) {
      const name = dec.decode(entry.name)
      const { bytes } = await root.readFile(name, { maxBytes: MOST_BYTES })
      const fill = bytes[0] ?? 0
      for (let at = 0; at < bytes.byteLength; at += BLOCK_SIZE) expect(bytes[at]).toBe(fill)
      found.set(name, { blocks: bytes.byteLength / BLOCK_SIZE, fill })
    }
  // A write that was refused may have left its empty or temporary file.
  for (const name of found.keys()) if (name.endsWith(".new")) found.delete(name)
  expect(found).toEqual(new Map(files))
}

test.each(SEEDS)(
  "freeing space works on a full site, whatever came before: seed %d",
  async (seed) => {
    jest.useFakeTimers()
    try {
      const random = randomFrom(seed)
      const program = await Program.start(random, ROOMS[seed % ROOMS.length]!)
      const steps = [
        () => program.write(1 + random(8)),
        () => program.write(1 + random(600)),
        () => program.write(1 + random(5_000)),
        () => program.replace(),
        () => program.rename(),
        () => program.truncate(),
        () => program.unlink().then(() => undefined),
        () => program.unlinkOpen(),
        () => program.closeOpen(),
        () => program.scatter(),
        () => program.sync().then(() => undefined),
        () => program.sync().then(() => undefined),
        () => program.pause(),
        () => program.crash(),
        () => program.close(),
        () => program.expectDeletingHelps(),
        () => program.expectNoWorseThanWithout(),
      ]
      for (let taken = 0; taken < STEPS && !program.ended; taken++)
        await steps[random(steps.length)]!()
      if (program.ended) return
      await program.expectKept()
      await program.expectNoWorseThanWithout()
      await program.expectDeletingHelps()
    } finally {
      jest.useRealTimers()
    }
  },
)
