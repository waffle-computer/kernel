/**
 * Files whose contents are elsewhere get them where there is little room. A step takes the pages that there are, and waits for the
 * disk when they are too few. In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/little-fills.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { Making } from "../../../kernel/core/making.ts"
import { ActsAs } from "../../../kernel/core/shared-numbers.ts"
import { PAGE, Durable, Head, MEMORY_PAGES } from "../../../kernel/tables/store.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { formatFiles } from "../core.ts"
import { NO_PROGRAM } from "../../../kernel/worker/task/unfinished.ts"
import { NearDisk } from "../late/near-disk.ts"
import { stopClock, worldOn } from "../world.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { programOf, standsFor } from "./image.ts"
import { OwnPage } from "./own-page.ts"
import { BUFFER, Program } from "./program.ts"
import { chooseCore } from "./version.ts"

const PATH = "/open/late"
const FILLER = "/open/filler"
/** With so many pages in all a step takes up to `MOST` of them, and `LEAST` when there are not enough for that. */
const [CACHE, MOST, LEAST] = [2048, 128, 64] as const
/** No copy waits so often. */
const MOST_WAITS = 1000
const READ_BYTES = 65_536

/** What is behind the files. */
const Behind = {
  NOTHING: "nothing",
  DISK: "a disk",
  MEMORY: "a disk Worker that saves nothing",
} as const
type Behind = (typeof Behind)[keyof typeof Behind]
interface Sizes {
  readonly behind?: Behind
  /** The file is in a volume in memory, which may have so many pages. */
  readonly limit?: number
  /** All files in memory may have so many. */
  readonly memory?: number
}
interface Copied {
  /** How many pages each step has brought. */
  readonly steps: readonly number[]
  readonly errno: number
}

/** A page that has the contents of a file, and a file that waits for them. */
class Scene {
  readonly h: Hand
  /** How often the last copy waited for the disk. */
  waits = 0
  private readonly near: NearDisk | undefined
  private readonly page: OwnPage
  private readonly contents: Uint8Array
  constructor(
    private readonly f: Findings,
    private readonly pages: number,
    { behind = Behind.NOTHING, limit, memory = MEMORY_PAGES }: Sizes = {},
  ) {
    const disks: NearDisk[] = []
    const world = worldOn(
      (tables, at) => {
        if (behind === Behind.NOTHING) formatFiles(tables, at, Durable.NO)
        else
          disks.push(
            new NearDisk(tables, at, false, new MemoryFile(), memory, behind === Behind.MEMORY),
          )
      },
      { pages: CACHE },
    )
    this.near = disks[0]
    this.h = new Hand(false).with(world)
    this.page = new OwnPage(world)
    if (limit !== undefined) world.root.mount("/open", limit, 0o777)
    // The last page has only some bytes.
    this.contents = programOf((pages - 1) * PAGE + 7, 3)
    const [size, source] = [this.contents.length, standsFor(0)]
    world.make([{ kind: Making.LATER, path: PATH, mode: 0o666, size, source }])
  }
  get left(): number {
    return this.h.head(Head.PAGES_LEFT)
  }
  get isElsewhere(): boolean {
    const { world } = this.h
    return this.page.rust.rows.sourceSlot(world.rowOf(PATH)) !== 0
  }
  /** Another file takes all pages but so many, which are enough for it to go on without a wait. */
  leaves(pages: number): void {
    const program = this.programWith(PAGE)
    const fd = this.h.open(FILLER, { flags: Open.CREAT, write: true })
    this.waits = 0
    while (this.left > pages && this.waits === 0 && program.write(fd) === 0);
    this.f.equal("pages that are left", this.left, pages)
    this.f.equal("waits before the copy", this.waits, 0)
  }
  /** It reads or writes so many bytes with one call. */
  private programWith(bytes: number): Program {
    const program = new Program(this.h, 1 + READ_BYTES / PAGE)
    program.onPark = () => this.serve()
    program.list([BUFFER, bytes])
    return program
  }
  /** Whether so many pages can take the place of its contents. The page asks that with the file open. */
  hasRoom(pages: number): number | undefined {
    const { rust } = this.page
    const handle = rust.sure(rust.open(PATH, OpenFlag.WRITE, 0, { acts: ActsAs.Itself }))
    if (!(handle > 0)) throw new Error(`could not open it: ${handle}`)
    const answer = rust.hasRoom(handle, pages * PAGE)
    this.f.equal("close", rust.close(handle), 0)
    return answer
  }
  serve(): void {
    const { h, near } = this
    if (!near) throw new Error("nobody makes room here")
    if (++this.waits > MOST_WAITS) throw new Error("it waits for ever")
    near.disk.serveLoads()
    if (h.head(Head.SYNC_WANT) !== h.head(Head.SYNC_DONE)) near.disk.commit()
  }
  /** Copies the contents into the file, or only the first `most` steps. */
  copy(most = Infinity): Copied {
    const { world } = this.h
    const { rust } = this.page
    const row = world.rowOf(PATH)
    const what = { bytes: this.contents, source: standsFor(0) }
    const steps: number[] = []
    let first = 0
    this.waits = 0
    while (steps.length < most) {
      const filling = { row, file: rust.rows.identityOf(row), program: NO_PROGRAM, first }
      const next = rust.fill(filling, what)
      if (next === undefined) throw new Error("the page has no process for it")
      if (next === BLOCK) {
        this.serve()
        continue
      }
      rust.over()
      if (next < 0) return { steps, errno: next }
      if (next === 0 && this.isElsewhere) throw new Error("the file still waits after the copy")
      if (next !== 0 && !(first < next && next < this.pages))
        throw new Error(`invalid next page: ${next}`)
      steps.push((next || this.pages) - first)
      if (next === 0) break
      first = next
    }
    return { steps, errno: 0 }
  }
  /** That the file has all of its contents, and nothing else was changed for them. */
  isThere(what: string): void {
    const { f, h, contents } = this
    const program = this.programWith(READ_BYTES)
    f.equal(`${what}: its contents are elsewhere`, this.isElsewhere, false)
    const fd = h.open(PATH)
    const got = new Uint8Array(contents.length + 1)
    let done = 0
    for (let count = 1; count > 0; done += count) {
      f.equal(`${what}: a read at ${done}`, program.readAt(fd, done), 0)
      count = program.moved!
      got.set(program.bytes.subarray(BUFFER, BUFFER + count), done)
    }
    f.equal(`${what}: the size`, done, contents.length)
    const wrong = contents.findIndex((byte, at) => byte !== got[at])
    f.equal(`${what}: the first wrong byte`, wrong, -1)
    f.isWhole(h)
  }
  end(): void {
    this.near?.end()
  }
}

const cases: Readonly<Record<string, Case>> = {
  "without a disk a copy takes the pages that there are, up to the last one"(f) {
    // And one for the map of the file.
    const PAGES = 101
    const scene = new Scene(f, PAGES)
    scene.leaves(PAGES + 1)
    const { steps, errno } = scene.copy()
    f.equal("the copy", errno, 0)
    // The first one leaves some for the map, of which one is needed.
    f.equal("pages of its steps", steps.join(), "99,2")
    f.equal("pages that are left", scene.left, 0)
    scene.isThere("afterwards")
  },
  "a copy that finds too few pages keeps the file waiting, and takes none of the last ones"(f) {
    const PAGES = 101
    for (const [left, brought] of [
      [PAGES, "98"],
      [LEAST - 1, ""],
    ] as const) {
      const scene = new Scene(f, PAGES)
      scene.leaves(left)
      const what = `${left} pages are left`
      const { steps, errno } = scene.copy()
      f.equal(`${what}: the copy`, errno, -Errno.NOSPC)
      f.equal(`${what}: pages of its steps`, steps.join(), brought)
      f.equal(`${what}: its contents are elsewhere`, scene.isElsewhere, true)
      if (brought === "") f.equal(`${what}: pages afterwards`, scene.left, left)
      f.equal(`${what}: unlink`, scene.h.world.root.unlink(PATH), 0)
      f.equal(`${what}: pages without the file`, scene.left, left)
      f.isWhole(scene.h)
    }
  },
  // In a volume it needs no more room than the file. But its new pages have to be there before it gives the old ones back.
  "a copy over the pages of one that was cut off needs room for one step more at most"(f) {
    const PAGES = 2 * MOST + 44
    for (const cutAfter of [1, 2])
      for (const isLimited of [false, true]) {
        const scene = new Scene(f, PAGES, isLimited ? { limit: PAGES + 1 } : {})
        if (!isLimited) scene.leaves(PAGES + 1 + LEAST)
        const what = `cut off after ${cutAfter} steps, ${isLimited ? "a volume" : "the memory"} is full`
        const partial = scene.copy(cutAfter)
        if (partial.errno !== 0 || partial.steps.length !== cutAfter || !scene.isElsewhere)
          throw new Error(`${what}: no partial copy`)
        const { steps, errno } = scene.copy()
        f.equal(`${what}: the copy`, errno, 0)
        f.equal(
          `${what}: its pages`,
          steps.reduce((sum, pages) => sum + pages, 0),
          PAGES,
        )
        scene.isThere(what)
      }
  },
  "a copy waits for the disk until there is room for a step of it"(f) {
    const PAGES = 300
    let short = 0
    // About 230 always stay for others.
    for (const left of [250, 290, 300, 320, 360]) {
      const scene = new Scene(f, PAGES, { behind: Behind.DISK })
      scene.leaves(left)
      const { steps, errno } = scene.copy()
      const what = `${left} pages are left`
      f.equal(`${what}: the copy`, errno, 0)
      f.isTrue(`${what}: nobody waited`, scene.waits > 0)
      const others = steps.slice(0, -1)
      f.isTrue(
        `${what}: steps of ${steps.join()}`,
        others.every((pages) => pages >= LEAST),
      )
      short += others.filter((pages) => pages < MOST).length
      scene.isThere(what)
      scene.end()
    }
    f.isTrue("no step was shorter than another", short > 0)
  },
  // Nobody sees what there is of them, so it would count twice.
  "a part of its contents takes no room from others that replace them"(f) {
    const [PAGES, LIMIT] = [300, 200]
    for (const most of [0, 1, Infinity]) {
      const scene = new Scene(f, PAGES, { limit: LIMIT })
      const before = scene.left
      const { steps, errno } = scene.copy(most)
      const what = `after ${steps.length} steps`
      f.equal(`${what}: the copy`, errno, most === Infinity ? -Errno.NOSPC : 0)
      f.equal(`${what}: it has brought something`, scene.left < before, most > 0)
      // One is for the map.
      f.equal(`${what}: as much as there is`, scene.hasRoom(LIMIT - 1), 0)
      f.equal(`${what}: pages that are left`, scene.left, before)
      f.equal(`${what}: a page more`, scene.hasRoom(LIMIT), -Errno.NOSPC)
      f.equal(`${what}: its contents are elsewhere`, scene.isElsewhere, true)
      f.isWhole(scene.h)
    }
  },
  "a save shows the room that such a part had, and the file can still get all of its contents"(f) {
    const PAGES = 300
    const scene = new Scene(f, PAGES, { behind: Behind.MEMORY, memory: PAGES + LEAST })
    scene.serve()
    f.equal("one step", scene.copy(1).errno, 0)
    f.equal("before the save", scene.hasRoom(PAGES), BLOCK)
    scene.serve()
    f.equal("after it", scene.hasRoom(PAGES), 0)
    f.equal("the copy", scene.copy().errno, 0)
    scene.isThere("afterwards")
    scene.end()
  },
  "a copy into a volume in memory waits for a save, which shows the room of deleted files"(f) {
    const [PAGES, OLD_PAGES, OLD] = [300, 100, "/home/old"]
    for (const isDeleted of [true, false]) {
      const scene = new Scene(f, PAGES, {
        behind: Behind.MEMORY,
        limit: 2 * PAGES,
        // Not for both files.
        memory: PAGES + OLD_PAGES / 2,
      })
      const { root } = scene.h.world
      root.put(OLD, programOf(OLD_PAGES * PAGE, 9))
      scene.serve()
      const what = isDeleted ? "without the old file" : "with the old file"
      if (isDeleted) f.equal("unlink", root.unlink(OLD), 0)
      const { errno } = scene.copy()
      f.equal(`${what}: the copy`, errno, isDeleted ? 0 : -Errno.NOSPC)
      if (isDeleted) scene.isThere(what)
      f.isWhole(scene.h)
      scene.end()
    }
  },
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, () => false)
