/**
 * The page gives a file other contents, and the old ones have more pages than one step takes away: it brings a program of the system
 * image up to date, or writes a text anew. Meanwhile somebody moves the file, or the page is cut off. The file is the one that the page
 * began with, and it is one version from its first byte to its last.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/long-renewals.ts [CASE...]`.
 */
import { PageFileRows } from "../../../kernel/core/page-file-rows.ts"
import { ListsInRust } from "../../../kernel/core/lists-in-rust.ts"
import { AS_ITSELF } from "../../../kernel/core/page.ts"
import { Making, type Order } from "../../../kernel/core/making.ts"
import { ModeFlag, Head, InodeField, PAGE, STEP_PAGES } from "../../../kernel/tables/store.ts"
import { LockTaken } from "../../../kernel/tables/lock.ts"
import { Access, Errno, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { copyInto, copyOf, restore, tablesOf } from "../compared-tables.ts"
import { LockKeeper } from "../lock-keeper.ts"
import {
  answering,
  AT_CWD,
  broken,
  clock,
  makeWorld,
  newWorker,
  OTHER,
  stopClock,
  type World,
} from "../world.ts"
import { auditAdded } from "./added.ts"
import { TimedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { Image, programOf } from "./image.ts"
import { OwnPage } from "./own-page.ts"
import { chooseCore } from "./version.ts"

const [TOOL, MOVED, NEXT] = ["/open/tool", "/open/moved", "/open/next"]
/** The numbers of the versions in the image. The old one takes three steps, and the third one is as long as what one step leaves. */
const [OLD, NEW, THIRD, EMPTY] = [0, 1, 2, 3]
const SIZES = [2 * STEP_PAGES * PAGE + 100, 7000, STEP_PAGES * PAGE + 1, 0]
const image = new Image(SIZES.map((size, seed) => programOf(size, seed + 1)))
const TEXT = new Uint8Array(20).fill(0x77)
/** What the page leaves of a file. Its map has no page of its own then. */
const PART = 3 * PAGE + 5
const LATER_MS = 1000

/** The page's file at `TOOL`, with its bytes in the store: somebody had it open to write, and wrote nothing. */
class Scene {
  readonly world = makeWorld(false, 4 * STEP_PAGES)
  /** A program in another Worker. */
  other: World
  readonly page: OwnPage
  readonly rows: PageFileRows
  readonly row: number
  /** How many pages were free without the file. */
  private readonly free: number
  constructor() {
    const { world } = this
    this.other = this.newOther()
    this.page = new OwnPage(world)
    // The process of the page is made with its first call.
    this.page.factsOf("/open")
    this.rows = new PageFileRows(world.kernel)
    image.giveTo(world)
    this.clock.readFrom(image)
    this.free = this.pagesLeft
    image.install(world, TOOL, OLD)
    this.row = world.rowOf(TOOL)
    this.open(TOOL)
    if (this.facts !== `${OLD}, here`) throw new Error(`no old version: ${this.facts}`)
    clock.now += LATER_MS
  }
  newOther(): World {
    const { kernel, at, tasks } = this.world
    const other = newWorker(kernel.memory, at, OTHER, tasks)
    image.giveTo(other)
    return other
  }
  /** That Worker is gone, and the next program has a new one. */
  loseOther(): void {
    answering.takeOver(this.world, OTHER)
    this.other = this.newOther()
  }
  get clock(): TimedCore {
    const { forNotes } = this.page.core
    if (forNotes instanceof TimedCore) return forNotes
    throw new Error("no clock for the page")
  }
  private get pagesLeft(): number {
    return this.world.store[Head.PAGES_LEFT]!
  }
  /** How many pages the file has, also for its map. */
  get pages(): number {
    return this.free - this.pagesLeft
  }
  private field(field: InodeField): number {
    return this.world.store[this.world.at.inode + this.row * InodeField.WORDS + field]!
  }
  /** Whoever looks without the lock waits while this is so. */
  get isChanging(): boolean {
    return (this.field(InodeField.SEQ) & 1) !== 0
  }
  /** Which version the first file is by its size, whether it says so itself, and where its bytes are. It takes no lock. */
  get facts(): string {
    const size = this.sizeOf(this.row)
    const version = SIZES.indexOf(size)
    const source = this.rows.candidate(this.row)
    if (!source) return `${version < 0 ? `${size} bytes` : version}, here`
    const said = image.find(source)
    return said === version ? `${version}, elsewhere` : `${size} bytes of ${said}`
  }
  private sizeOf(row: number): number {
    const { at, words } = this.world
    const place = at.base + at.inode + row * InodeField.WORDS + InodeField.SIZE
    return new Float64Array(words.buffer, words.byteOffset + place * words.BYTES_PER_ELEMENT, 1)[0]!
  }
  get isOfImage(): boolean {
    return (this.field(InodeField.MODE) & ModeFlag.OF_IMAGE) !== 0
  }
  /** A program opens it to write, which needs all of its bytes, and closes it. */
  open(path: string, flags = 0, { by, tasks } = this.other): void {
    const access = Access.Read | Access.Write
    const fd = by.open(tasks[0]!, AT_CWD, path, true, flags, access, 0, 0)
    if (fd < 0) throw new Error(`open ${path}: ${fd}`)
    const errno = by.close(tasks[0]!, fd)
    if (errno !== 0) throw new Error(`close ${path}: ${errno}`)
  }
  /** Whose bytes these are. */
  whoseAt(path: string): string {
    const { root } = this.world
    if (typeof root.stat(path) === "number") return "none"
    const bytes = root.read(path)
    if (Buffer.compare(bytes, TEXT) === 0) return "text"
    const version = image.programs.findIndex((each) => Buffer.compare(each, bytes) === 0)
    return version < 0 ? `${bytes.length} bytes of nobody` : String(version)
  }
  isWhole(f: Findings, when: string): void {
    const { kernel, store } = this.world
    const wrong = broken(this.world).concat(auditAdded(kernel)).slice(0, 3)
    f.equal(`${when}: the tables`, wrong.join("; "), "")
    f.equal(`${when}: the lock`, this.world.lockHolder, 0)
    f.equal(`${when}: files to be freed`, store[Head.DYING], 0)
    f.equal(`${when}: open`, this.field(InodeField.OPENS), 0)
  }
}
/** Its file is `OLD`, but not all of that is in the store: a program has brought more pages than one step takes away, and then it was gone. */
function partlyCopied(): Scene {
  const scene = new Scene()
  for (const version of [NEW, OLD]) image.install(scene.world, TOOL, version)
  const copy = (): void => {
    if (scene.pages > 1.5 * STEP_PAGES) throw new Ended()
    image.meanwhile = copy
  }
  image.meanwhile = copy
  if (!isEnded(() => scene.open(TOOL))) throw new Error("all of it is there")
  scene.loseOther()
  if (scene.facts !== `${OLD}, elsewhere` || scene.pages <= STEP_PAGES)
    throw new Error(`not a part: ${scene.facts}, ${scene.pages} pages`)
  return scene
}
const later = (version: number): Order => ({
  kind: Making.LATER,
  path: TOOL,
  mode: 0o755,
  size: SIZES[version]!,
  source: image.sourceOf(version),
  isOfImage: true,
})
/** How many pages this version has when nobody disturbs the page. */
function pagesOf(version: number): number {
  const scene = new Scene()
  image.install(scene.world, TOOL, version)
  scene.open(TOOL)
  return scene.pages
}
const text: Order = { kind: Making.TEXT, path: TOOL, mode: 0o644, bytes: TEXT, replaces: true }
/** The page makes this. `act` comes before step `at`, or when all are over. Answers how many steps it took. */
function make(
  f: Findings,
  { page, clock: time }: Scene,
  order: Order,
  at: number,
  act: () => void,
) {
  let step = 0
  time.beforeTime = () => {
    if (step++ === at) act()
  }
  f.equal("the page", new ListsInRust(page.core).now(order), 0)
  time.beforeTime = undefined
  if (at >= step) act()
  return step
}
/** Lets `act` come at every place where the page has no lock, each time with new files. */
function betweenSteps(
  f: Findings,
  order: Order,
  act: (scene: Scene) => void,
  look: (scene: Scene, when: string, isAfter: boolean, isBefore: boolean) => void,
): void {
  for (let at = 0, steps = 1; at <= steps; at++) {
    const scene = new Scene()
    steps = make(f, scene, order, at, () => act(scene))
    const when = `before step ${at} of ${steps}`
    look(scene, when, at >= steps, at === 0)
    scene.isWhole(f, when)
  }
}
/** Takes the first file away from its path. What has the path afterwards, when the page came before that? */
const MOVES: Readonly<
  Record<string, { readonly act: (scene: Scene) => void; readonly stays: string }>
> = {
  "renames it": { act: ({ other }) => ok(other.root.rename(TOOL, MOVED)), stays: "none" },
  "gives it a second name and takes the first": {
    act: ({ other }) => {
      ok(other.root.link(TOOL, MOVED))
      ok(other.root.unlink(TOOL))
    },
    stays: "none",
  },
  "puts another file over a second name of it": {
    act: ({ other }) => {
      ok(other.root.link(TOOL, MOVED))
      other.root.put(NEXT, TEXT, 0o644)
      ok(other.root.rename(NEXT, TOOL))
    },
    stays: "text",
  },
}
/** What the page's call answers, or nothing when it found the lock taken. */
function unlessTaken(call: () => number | undefined): number | undefined {
  try {
    return call()
  } catch (error) {
    if (error instanceof LockTaken) return undefined
    throw error
  }
}
function ok(errno: number): void {
  if (errno !== 0) throw new Error(`errno ${errno}`)
}

class Ended extends Error {}
const Fate = { GONE: "is gone", GOES_ON: "goes on" } as const
type Fate = (typeof Fate)[keyof typeof Fate]
/** Somebody makes a call and is ended in it. */
interface Doomed {
  readonly owner: number
  readonly call: (world: World) => void
}
const making = (order: Order): Doomed => ({
  owner: PAGE_OWNER,
  call: (page) => ok(page.tryMaking(order)),
})
/** The first stops are where the change begins. To look at everything after each of the later ones would take minutes. */
const [ALL_BELOW, EVERY] = [160, 97]
/**
 * Ends the call before one of its stores, a later one each time. `look` hears of these stops, and of the Worker that makes the next call
 * in that place. With a `glance` the call ends before each of its stores, and that hears of every one.
 */
function stopped(
  f: Findings,
  scene: Scene,
  { owner, call }: Doomed,
  fate: Fate,
  look: (next: World, when: string) => void,
  glance?: (when: string) => void,
): number {
  const { world, other } = scene
  const { kernel, at, tasks } = world
  const survivor = owner === PAGE_OWNER ? other : world
  const live = tablesOf(world)
  const [before, relic] = [copyOf(live), copyOf(live)]
  let stops = 0
  for (let stop = 0; ; stop += glance || stop < ALL_BELOW ? 1 : EVERY) {
    restore(live, before)
    let left = stop
    const doomed = newWorker(kernel.memory, at, owner, tasks, () => {
      if (left-- !== 0) return
      copyInto(relic, live)
      throw new Ended()
    })
    image.giveTo(doomed)
    if (!isEnded(() => call(doomed))) return stops
    stops++
    if (fate === Fate.GOES_ON) {
      doomed.kernel.core!.abandon()
    } else {
      // What the exception has tidied up on its way isn't tidied up for one that is gone.
      copyInto(live, relic)
      answering.takeOver(survivor, owner)
    }
    left = -1
    const when = `${fate} at store ${stop}`
    glance?.(when)
    if (glance && stop >= ALL_BELOW && stop % EVERY !== 0) continue
    scene.isWhole(f, `${when}, before the next call`)
    look(fate === Fate.GOES_ON ? doomed : world, when)
  }
}
/** The page makes `order`, and a trap ends it as soon as others can see the new version. */
function trap(scene: Scene, order: Order): void {
  const { kernel, at, tasks } = scene.world
  const before = scene.facts
  let isOver = false
  const page = newWorker(kernel.memory, at, PAGE_OWNER, tasks, () => {
    if (isOver || scene.isChanging || scene.facts === before) return
    isOver = true
    throw new Ended()
  })
  image.giveTo(page)
  if (!isEnded(() => ok(page.tryMaking(order)))) throw new Error("the page has come to its end")
  page.kernel.core!.abandon()
}
function isEnded(call: () => void): boolean {
  try {
    call()
    return false
  } catch (error) {
    if (error instanceof Ended) return true
    throw error
  }
}
/** What comes after a stop, and which version the first file is then. */
const NEXT_CALLS: Readonly<
  Record<string, { readonly act: (scene: Scene, page: World) => void; readonly has: string }>
> = {
  "the same order": { act: (_, page) => ok(page.tryMaking(later(NEW))), has: `${NEW}, elsewhere` },
  "an order for a third version": {
    act: (_, page) => ok(page.tryMaking(later(THIRD))),
    has: `${THIRD}, elsewhere`,
  },
  "a program empties it": {
    act: (scene) => scene.open(TOOL, OpenFlag.TRUNC),
    has: `${EMPTY}, here`,
  },
}

const cases: Cases = {
  ...Object.fromEntries(
    Object.entries(MOVES).map(([what, { act, stays }]) => [
      `somebody ${what} while the page brings it up to date`,
      (f: Findings) =>
        betweenSteps(f, later(NEW), act, (scene, when, isAfter) => {
          f.isTrue(
            `${when}, the first file: ${scene.facts}`,
            [`${OLD}, here`, `${NEW}, elsewhere`].includes(scene.facts),
          )
          f.equal(`${when}, its bytes`, scene.whoseAt(MOVED), scene.facts.slice(0, 1))
          // A file that somebody else has put there stays.
          const expected = isAfter || stays === "text" ? stays : String(NEW)
          f.equal(`${when}, at the path`, scene.whoseAt(TOOL), expected)
        }),
    ]),
  ),
  "somebody removes it while the page brings it up to date"(f) {
    const act = ({ other }: Scene): void => ok(other.root.unlink(TOOL))
    betweenSteps(f, later(NEW), act, (scene, when, isAfter) => {
      f.equal(`${when}, at the path`, scene.whoseAt(TOOL), isAfter ? "none" : String(NEW))
    })
  },
  "somebody installs a third version while the page brings it up to date"(f) {
    const act = ({ other }: Scene): void => image.install(other, TOOL, THIRD)
    betweenSteps(f, later(NEW), act, (scene, when, _, isBefore) => {
      // Whoever begins last has the file.
      const version = isBefore ? NEW : THIRD
      f.equal(`${when}, the file`, scene.facts, `${version}, elsewhere`)
      f.equal(`${when}, its bytes`, scene.whoseAt(TOOL), String(version))
    })
  },
  "the page empties a long file with an open, or leaves it as it is when somebody has the lock"(f) {
    const flags = OpenFlag.WRITE | OpenFlag.TRUNC
    // Its only look on the clock comes before it takes the lock.
    for (const [busy, expected] of [
      [1, OLD],
      [2, EMPTY],
    ] as const) {
      const scene = new Scene()
      const { page, world, clock: time } = scene
      const lock = new LockKeeper({ memory: world.kernel.memory, at: world.at }, OTHER)
      let looks = 0
      time.beforeTime = () => {
        if (++looks === busy) lock.take()
      }
      const handle = unlessTaken(() => page.rust.open(TOOL, flags, 0, AS_ITSELF))
      time.beforeTime = undefined
      if (looks >= busy) lock.drop()
      f.equal(`busy at look ${busy}: the file`, scene.facts, `${expected}, here`)
      f.equal(`busy at look ${busy}: it is open`, handle !== undefined, expected === EMPTY)
      if (handle !== undefined) f.equal("close", page.rust.close(handle), 0)
      scene.isWhole(f, `busy at look ${busy}`)
    }
  },
  "the page cuts a long file to a part of it, or leaves it as it is when somebody has the lock"(f) {
    for (const [busy, expected] of [
      [1, `${OLD}, here`],
      [2, `${PART} bytes, here`],
    ] as const) {
      const scene = new Scene()
      const { page, world, clock: time } = scene
      const handle = page.rust.open(TOOL, OpenFlag.WRITE, 0, AS_ITSELF)!
      const lock = new LockKeeper({ memory: world.kernel.memory, at: world.at }, OTHER)
      let looks = 0
      time.beforeTime = () => {
        if (++looks === busy) lock.take()
      }
      const errno = unlessTaken(() => page.rust.truncate(handle, PART))
      time.beforeTime = undefined
      if (looks >= busy) lock.drop()
      const when = `busy at look ${busy}`
      f.equal(`${when}: the file`, scene.facts, expected)
      f.equal(`${when}: the answer`, errno, busy === 1 ? undefined : 0)
      f.equal(`${when}: close`, page.rust.close(handle), 0)
      const bytes = world.root.read(TOOL)
      const isStart = Buffer.compare(bytes, image.programs[OLD]!.subarray(0, bytes.length)) === 0
      f.isTrue(`${when}: other bytes`, isStart)
      if (busy > 1) f.equal(`${when}: pages`, scene.pages, Math.ceil(PART / PAGE))
      scene.isWhole(f, when)
    }
  },
  "somebody renames a long file while the page writes a text there"(f) {
    const act = ({ other }: Scene): void => ok(other.root.rename(TOOL, MOVED))
    betweenSteps(f, text, act, (scene, when, isAfter) => {
      f.equal(`${when}, the first file`, scene.whoseAt(MOVED), isAfter ? "text" : String(OLD))
      f.equal(`${when}, at the path`, scene.whoseAt(TOOL), isAfter ? "none" : "text")
    })
  },
  "a file that is up to date has none of the old pages"(f) {
    for (const version of [NEW, THIRD, EMPTY]) {
      const scene = new Scene()
      make(f, scene, later(version), 0, () => {})
      f.equal(`${version}: the file`, scene.facts, `${version}, elsewhere`)
      f.isTrue(`${version}: it is of the image`, scene.isOfImage)
      f.equal(`${version}: its pages`, scene.pages, 0)
      scene.open(TOOL)
      f.equal(`${version}: its bytes`, scene.whoseAt(TOOL), String(version))
      scene.isWhole(f, String(version))
    }
  },
  "whoever looks without the lock sees one version"(f) {
    if (!answering.isStepped) return
    const scene = new Scene()
    const { kernel, at, tasks } = scene.world
    const seen: string[] = []
    const page = newWorker(kernel.memory, at, PAGE_OWNER, tasks, () => {
      if (!scene.isChanging && seen.at(-1) !== scene.facts) seen.push(scene.facts)
    })
    ok(page.tryMaking(later(NEW)))
    f.equal(
      "seen",
      seen.concat(scene.facts).join("; "),
      [`${OLD}, here`, `${NEW}, elsewhere`, `${NEW}, elsewhere`].join("; "),
    )
  },
  "whoever has it open reads nothing of the old version once it is another one"(f) {
    if (!answering.isStepped) return
    const scene = new Scene()
    const { kernel, at, tasks } = scene.world
    const { by } = scene.other
    const reader = by.open(tasks[1]!, AT_CWD, TOOL, true, 0, Access.Read, 0, 0)
    f.isTrue("open", reader >= 0)
    const got = new Set<string>()
    const into = new Uint8Array(100)
    let [isLooking, done] = [false, 0]
    const page = newWorker(kernel.memory, at, PAGE_OWNER, tasks, () => {
      if (isLooking || scene.isChanging) return
      isLooking = true
      const count = by.read(tasks[1]!, reader, into)
      const old = image.programs[OLD]!.subarray(done, done + into.length)
      got.add(
        `${scene.facts}: ${count > 0 && Buffer.compare(into, old) === 0 ? "old bytes" : count}`,
      )
      done += Math.max(count, 0)
      isLooking = false
    })
    ok(page.tryMaking(later(NEW)))
    f.equal(
      "read",
      Array.from(got).join("; "),
      [`${OLD}, here: old bytes`, `${NEW}, elsewhere: ${-Errno.IO}`].join("; "),
    )
    ok(by.close(tasks[1]!, reader))
  },
  ...Object.fromEntries(
    Object.values(Fate).flatMap((fate) =>
      Object.entries(NEXT_CALLS).map(([what, { act, has }]) => [
        `the page ${fate} in the middle of a renewal, and then ${what}`,
        (f: Findings) => {
          if (!answering.isStepped) return
          const scene = new Scene()
          const seen = new Set<string>()
          const stops = stopped(f, scene, making(later(NEW)), fate, (next, when) => {
            seen.add(scene.facts)
            act(scene, next)
            f.equal(`${when}, the file`, scene.facts, has)
            const pages = scene.pages
            f.equal(`${when}, its pages`, pages, 0)
            scene.isWhole(f, when)
          })
          f.isTrue(`only ${stops} stops`, stops > ALL_BELOW)
          f.equal(
            "seen",
            Array.from(seen).join("; "),
            [`${OLD}, here`, `${NEW}, elsewhere`].join("; "),
          )
        },
      ]),
    ),
  ),
  ...Object.fromEntries(
    // One of them is shorter than what each step leaves, one is about as long, and one has nothing to bring.
    [NEW, THIRD, EMPTY].map((version) => [
      `the page is gone in the middle of a renewal, and then somebody needs its bytes, ${SIZES[version]} of them`,
      (f: Findings) => {
        if (!answering.isStepped) return
        const pages = new Map([OLD, version].map((each) => [String(each), pagesOf(each)]))
        const scene = new Scene()
        stopped(f, scene, making(later(version)), Fate.GONE, (_, when) => {
          const is = scene.facts.slice(0, 1)
          scene.open(TOOL)
          f.equal(`${when}, the file`, scene.facts, `${is}, here`)
          f.equal(`${when}, its pages`, scene.pages, pages.get(is))
          f.equal(`${when}, the bytes`, scene.whoseAt(TOOL), is)
          scene.isWhole(f, when)
        })
      },
    ]),
  ),
  "the page is gone at any store of a renewal of a program that is only in part in the store"(f) {
    if (!answering.isStepped) return
    const scene = partlyCopied()
    const [old, renewed] = [OLD, NEW].map((version) => `${version}, elsewhere`)
    const pages = new Map([OLD, NEW].map((version) => [String(version), pagesOf(version)]))
    const seen = new Set<string>()
    const look = (_: World, when: string): void => {
      const is = scene.facts.slice(0, 1)
      scene.open(TOOL)
      f.equal(`${when}, the file`, scene.facts, `${is}, here`)
      f.equal(`${when}, its pages`, scene.pages, pages.get(is))
      f.equal(`${when}, the bytes`, scene.whoseAt(TOOL), is)
      scene.isWhole(f, when)
    }
    stopped(f, scene, making(later(NEW)), Fate.GONE, look, () => void seen.add(scene.facts))
    f.equal("seen", Array.from(seen).join("; "), [old, renewed].join("; "))
  },
  "a program is gone at any store while it takes the old pages away and brings the new bytes"(f) {
    if (!answering.isStepped) return
    const pages = pagesOf(NEW)
    const scene = new Scene()
    trap(scene, later(NEW))
    f.isTrue(`${scene.pages} old pages are left`, scene.pages > STEP_PAGES)
    const opening = { owner: OTHER, call: (world: World) => scene.open(TOOL, 0, world) }
    const seen = new Set<string>()
    const glance = (): void => {
      scene.open(TOOL)
      seen.add(`${scene.facts}, ${scene.pages} pages`)
    }
    const look = (_: World, when: string): void => {
      f.equal(`${when}, the bytes`, scene.whoseAt(TOOL), String(NEW))
      scene.isWhole(f, when)
    }
    stopped(f, scene, opening, Fate.GONE, look, glance)
    f.equal("seen after the next one", Array.from(seen).join("; "), `${NEW}, here, ${pages} pages`)
  },
  "its bytes come when it has been another version, and the page was cut off on its way back"(f) {
    if (!answering.isStepped) return
    const pages = pagesOf(NEW)
    const scene = new Scene()
    image.install(scene.world, TOOL, NEW)
    let left = 0
    image.meanwhile = () => {
      image.install(scene.world, TOOL, OLD)
      scene.open(TOOL, 0, scene.world)
      trap(scene, later(NEW))
      left = scene.pages
    }
    scene.open(TOOL)
    f.isTrue(`${left} pages of the other version were left`, left > pages)
    f.equal("the file", scene.facts, `${NEW}, here`)
    f.equal("its pages", scene.pages, pages)
    f.equal("its bytes", scene.whoseAt(TOOL), String(NEW))
    scene.isWhole(f, "then")
  },
  "the page is gone in the middle of a text, and then writes it again"(f) {
    if (!answering.isStepped) return
    const scene = new Scene()
    stopped(f, scene, making(text), Fate.GONE, (page, when) => {
      ok(page.tryMaking(text))
      f.equal(`${when}, the bytes`, scene.whoseAt(TOOL), "text")
      f.equal(`${when}, its pages`, scene.pages, 1)
      scene.isWhole(f, when)
    })
  },
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, () => false)
