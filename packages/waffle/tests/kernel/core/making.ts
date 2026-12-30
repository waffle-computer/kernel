/**
 * The file trees made by lists of orders on disk and in memory. Check the answers recorded from the
 * one-at-a-time implementation, then make the list again and check for changes. A list that is
 * stopped before any store is made again to its end. `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/making.ts [SEEDS]`.
 * A second number says which seed to begin with. Seeds after the recorded ones still check
 * batches against individual orders, invariants, and the effect of repeating each batch.
 */
import { coreNamed } from "./builds.ts"
import { EXAMPLES, makingBlocks, RECORDED } from "./making-parts.ts"
import { dirname } from "node:path"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, tryAll } from "../../../../../lab/combined/core/stops.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { listOf } from "../../../kernel/core/install/image-in-rust.ts"
import { type Made, makePart } from "../../../kernel/core/making-in-rust.ts"
import { Making, ORDER, type Order, partsOf } from "../../../kernel/core/making.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { NearDisk } from "../late/near-disk.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import { Device } from "../../../kernel/abi/file-calls.ts"
import { HandleField, MAX_FILES, type PageLoader, type RustCore, SIZE_MOST } from "../core.ts"
import {
  Head,
  InodeField,
  ModeFlag,
  MountField,
  PAGE,
  STEP_PAGES,
} from "../../../kernel/tables/store.ts"
import { HOME, PAGE_OWNER, USER } from "../../../kernel/tables/layout.ts"
import { isDirty } from "../../../kernel/tables/disk.ts"
import { mountRow } from "../../../kernel/tables/mounts.ts"
import { NO_PROGRAM, Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { SOURCE_WORDS, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { copyOf, differences, restore, type Tables, tablesOf } from "../compared-tables.ts"
import { AT_CWD, broken, clock, LONG, makeWorld, stopClock, type World, worldOn } from "../world.ts"
import { areAtOdds } from "./at-odds.ts"
import { Dice } from "./dice.ts"
import { coreFile } from "./files.ts"
import { whenFull } from "./full-tables.ts"
import { changes, OrderAnswers, type OrderWriter } from "./order-answers.ts"
import { PathRows } from "./path-rows.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"
import { unmount } from "./volume-calls.ts"
import { timesIn, treeOf, unlike } from "./whole-tree.ts"

const STEPS = 60
const LATER = 1000
/** So often a list with a mount is made again until it changes nothing. */
const MOST_AGAIN = 5
/** With so much that is wrong no other system is made. */
const MOST_WRONG = 25
const wrong: string[] = []
const seen = new Map<string, number>()
const coreOf = ({ kernel }: World): RustCore => kernel.core as RustCore

/** All parts, as far as it goes. `at` says which order could not be made. */
function makeAll(core: RustCore, orders: readonly Order[]): Made {
  let before = 0
  for (const part of partsOf(orders)) {
    const { answer, at } = makePart(core, part)
    const done = Array.from(part.orders.keys()).filter((from) => from < at).length
    if (answer !== 0) return { answer, at: before + done }
    before += part.orders.size
  }
  return { answer: 0, at: before }
}
/** A list can span parts. Compare with one order per call on the same starting tables. */
function separately(world: World, orders: readonly Order[]): Made {
  for (const [at, order] of orders.entries()) {
    const answer = world.tryMaking(order)
    if (answer !== 0) return { answer, at }
  }
  return { answer: 0, at: orders.length }
}

const sourceOf = (first: number): Int32Array => new Int32Array(SOURCE_WORDS).fill(first)
const KINDS = Object.entries(Making)
const nameOf = (order: Order): string => KINDS.find(([, kind]) => kind === order.kind)![0]
/** Orders made as one change by both cores also have a written digest of their table changes. */
function isOneChange(order: Order): boolean {
  switch (order.kind) {
    case Making.DIRECTORY:
      return !order.owner && order.mode === undefined && !order.namesCome
    case Making.DEVICE:
      return !order.owner && order.mode === 0o666
    case Making.LINK:
      return !order.isOurs
    case Making.LATER:
      return !order.isOfImage
    // The reference opened the directory to check whether it was empty.
    case Making.MOUNT:
      return !order.namesCome && !order.ifEmpty
    case Making.ATTRIBUTES:
    case Making.TEXT:
      return false
  }
}

const FOLDERS = [
  "/usr/bin",
  "/usr/share/zoneinfo",
  "/opt/a/b/c",
  "/tmp",
  "/var/tmp",
  "/home/u/pub",
  "/homel/pub/deep",
  "/etc",
  "/dev",
  "/dev/pts",
  "/proc",
  "/open/d",
  "/open/new/x",
  "/nowhere",
  "/nowhere/inner",
  `/open/d/${LONG}/in`,
]
/** Where something else is in the way, or nothing can be. */
const ODD = [
  "/",
  "/etc/passwd",
  "/etc/passwd/x",
  "/loop1",
  "/loop1/x",
  "/open/self",
  "/proc/self",
  "/proc/none",
  "/open/d/.",
  "/open/d/..",
  "/open//d",
  "/open/d/",
  "/up",
  "/chain44",
  `/open/${"x".repeat(300)}`,
  `/${"y/".repeat(900)}z`,
]
const NAMES = ["a", "b", LONG, `${LONG}2`, "tool", "localtime", "0", "sub"]
const TARGETS = ["/etc/passwd", "a", "/not/there", LONG, `${LONG}/${LONG}`, "../sub"]
const OWNERS = [
  { uid: 0, gid: 0 },
  { uid: 0, gid: 5 },
  { uid: 1000, gid: 1000 },
]
/** The longest fits into a part of the list together with the longest path. */
const TEXTS = [0, 1, 33, 2200].map((length) => new Uint8Array(length).fill(length + 7))

/** Random orders, about few enough places that they often meet. */
class Orders {
  constructor(private readonly dice: Dice) {}
  private folder(): string {
    const { dice } = this
    return dice.rarely(8) ? dice.of(ODD) : dice.of(FOLDERS)
  }
  private file(): string {
    const { dice } = this
    return dice.rarely(12) ? dice.of(ODD) : `${dice.of(FOLDERS)}/${dice.of(NAMES)}`
  }
  private attributes(): { path: string; owner?: { uid: number; gid: number }; mode?: number } {
    const { dice } = this
    return {
      path: this.folder(),
      ...(dice.rarely(3) && { owner: dice.of(OWNERS) }),
      ...(dice.rarely(3) && { mode: dice.of([0o755, 0o777, 0o1777]) }),
      ...(dice.rarely(5) && { namesCome: true }),
    }
  }
  next(): Order {
    const { dice } = this
    const kind = dice.of(KINDS.map(([, kind]) => kind))
    switch (kind) {
      case Making.DIRECTORY:
        return { kind, ...this.attributes(), isNeeded: dice.rarely(2) }
      case Making.ATTRIBUTES:
        return { kind, ...this.attributes() }
      case Making.DEVICE: {
        const owner = dice.rarely(3) ? { owner: dice.of(OWNERS) } : {}
        return { kind, path: this.file(), device: 9, mode: dice.of([0o666, 0o666, 0]), ...owner }
      }
      case Making.LINK:
        return { kind, path: this.file(), target: dice.of(TARGETS), isOurs: dice.rarely(2) }
      case Making.LATER: {
        const isOfImage = dice.rarely(2)
        const [size, source] = [
          dice.of([1, 5000, SIZE_MOST, SIZE_MOST + 1]),
          sourceOf(1 + dice.below(3)),
        ]
        return { kind, path: this.file(), mode: isOfImage ? 0o755 : 0o444, size, source, isOfImage }
      }
      case Making.TEXT: {
        const [mode, bytes] = [dice.of([0o644, 0o600]), dice.of(TEXTS)]
        return { kind, path: this.file(), mode, bytes, replaces: dice.rarely(2) }
      }
      case Making.MOUNT: {
        const path = this.folder()
        const isComputed = path === "/proc"
        const [namesCome, ifEmpty] = [!isComputed && dice.rarely(2), dice.rarely(2)]
        const pages = isComputed ? 0 : 20
        const hasOwnRoom = namesCome !== ifEmpty
        return { kind, path, mode: 0o755, pages, hasOwnRoom, isComputed, namesCome, ifEmpty }
      }
    }
  }
}

/** A replacement may keep the old page until the next disk commit. */
function comparableTree(orders: readonly Order[], tree: readonly string[]): readonly string[] {
  const replaces = orders.some((order) => order.kind === Making.TEXT && order.replaces)
  return replaces ? tree.filter((line) => !line.startsWith("pages left:")) : tree
}

/** One system in which lists are made, while programs use it. */
class Scene {
  private readonly h: Hand
  private readonly live: Tables
  private readonly orders: Orders
  constructor(
    private readonly dice: Dice,
    durable: boolean,
    private readonly answers: OrderAnswers,
  ) {
    this.h = new Hand(durable)
    const { world } = this.h
    this.live = tablesOf(world)
    this.orders = new Orders(dice)
  }
  /** Check where the list stopped and everything made up to that point. */
  check(what: string, orders: readonly Order[]): void {
    const { live, h, answers } = this
    const { world } = h
    const core = coreOf(world)
    const say = (text: string): void => void wrong.push(`${what}: ${text}`)
    core.reap()
    const old = timesIn(world)
    const before = copyOf(live)
    clock.now += LATER
    const kind = orders.length === 1 ? nameOf(orders[0]!) : "LIST"
    const observe = ({ answer, at }: Made) => ({
      result: `${kind} ${answer} ${at}`,
      words: orders.every(isOneChange) ? changes(before, live) : undefined,
      tree: comparableTree(orders, treeOf(world, old)),
    })
    answers.compare(live, (other) => observe(other.make(world, orders)), before)
    const individual =
      orders.length > 1 ? { made: separately(world, orders), state: copyOf(live) } : undefined
    if (individual) restore(live, before)
    const got = makeAll(core, orders)
    if (individual) {
      const { made: single, state } = individual
      if (single.answer !== got.answer || single.at !== got.at)
        say(`${got.answer} at ${got.at} as a list, ${single.answer} at ${single.at} separately`)
      for (const text of differences(state, live, true)) say(text)
    }
    answers.check(what, observe(got))
    count(orders, got)
    for (const text of broken(world)) say(text)
    this.again(say, orders, got)
  }
  /**
   * Everything is there now. So nothing changes, not even a time. A mount may hide what the orders before it have made. Then that
   * is made once more in there. And a list that contradicts itself goes on changing files, but they always end the same.
   */
  private again(say: (text: string) => void, orders: readonly Order[], first: Made): void {
    const most = orders.some(({ kind }) => kind === Making.MOUNT) ? MOST_AGAIN : 1
    let last = first
    let changed: readonly string[] = []
    for (let i = 0; i < most; i++) {
      const before = copyOf(this.live)
      clock.now += LATER
      const made = makeAll(coreOf(this.h.world), orders)
      const isSame = made.answer === last.answer && made.at === last.at
      changed = (isSame ? [] : [`then ${made.answer} at ${made.at}`]).concat(
        differences(before, copyOf(this.live), true).map((text) => `again, ${text}`),
      )
      if (changed.length === 0) return
      last = made
    }
    if (areAtOdds(this.h.world, orders.slice(0, last.at + 1))) changed = this.onceMore(orders)
    for (const text of changed.slice(0, 5)) say(text)
  }
  /** How the files differ when the list is made once more, whatever times they have. */
  private onceMore(orders: readonly Order[]): readonly string[] {
    const { world } = this.h
    const now = (): readonly string[] => comparableTree(orders, treeOf(world, timesIn(world)))
    const before = now()
    clock.now += LATER
    makeAll(coreOf(world), orders)
    return unlike(before, now()).map((text) => `once more, ${text}`)
  }
  /** What programs do meanwhile. */
  private use(): void {
    const { dice, h } = this
    const { by } = h.world
    const path = `${dice.of(FOLDERS)}/${dice.of(NAMES)}`
    const act = dice.below(8)
    if (act === 0) return void by.mkdir(h.task, AT_CWD, path, 0o755)
    if (act === 1) return void by.symlink(h.task, dice.of(TARGETS), AT_CWD, path)
    if (act === 2) return void by.unlink(h.task, AT_CWD, path)
    if (act === 3) return void by.rmdir(h.task, AT_CWD, dice.of(FOLDERS))
    if (act === 4) return void by.unlink(h.task, AT_CWD, dice.of(FOLDERS))
    if (act === 5) return void unmount(coreOf(h.world), dice.of(FOLDERS))
    const fd = h.open(path, { flags: Open.CREAT, write: true })
    if (fd < 0) return
    by.write(h.task, fd, new Uint8Array(dice.below(3) * 5000).fill(7))
    by.close(h.task, fd)
  }
  play(): void {
    const { dice, orders } = this
    for (let step = 0; step < STEPS; step++) {
      this.use()
      if (dice.rarely(6)) {
        const list = Array.from({ length: 2 + dice.below(70) }, () => orders.next())
        // One that can't be made ends the list.
        this.check(`a list of ${list.length}`, list)
        continue
      }
      const order = orders.next()
      this.check(told(order), [order])
    }
  }
}
function count(orders: readonly Order[], { answer }: Made): void {
  const kind = orders.length === 1 ? nameOf(orders[0]!) : "list"
  const text = `${kind} ${answer === 0 ? "done" : answer}`
  seen.set(text, (seen.get(text) ?? 0) + 1)
}
const told = (order: Order): string =>
  JSON.stringify({ ...order, kind: nameOf(order), bytes: undefined }).slice(0, 200)

/** What random lists seldom come to, one after the other in the same system. */
function seldom(answers: OrderAnswers): void {
  const scene = new Scene(new Dice(1), false, answers)
  const make = (order: Order): void => scene.check(told(order), [order])
  // The page is no process.
  const own = "/proc/self"
  make({ kind: Making.DIRECTORY, path: "/proc" })
  make({ kind: Making.MOUNT, path: "/proc", mode: 0o755, pages: 0, isComputed: true })
  make({ kind: Making.DIRECTORY, path: own })
  make({ kind: Making.ATTRIBUTES, path: `${own}/fd`, mode: 0o755 })
  make({ kind: Making.MOUNT, path: `${own}/cwd`, mode: 0o755, pages: 20 })
  make({ kind: Making.TEXT, path: `${own}/new`, mode: 0o644, bytes: TEXTS[1]! })
  make({ kind: Making.LINK, path: own, target: "elsewhere" })
  // A slash at the end asks for a directory.
  const [source, bytes] = [sourceOf(1), TEXTS[1]!]
  make({ kind: Making.DIRECTORY, path: "/srv" })
  make({ kind: Making.DEVICE, path: "/srv/a/", device: 9, mode: 0o666 })
  make({ kind: Making.LINK, path: "/srv/a/", target: "b" })
  make({ kind: Making.LATER, path: "/srv/a/", mode: 0o755, size: 1, source, isOfImage: true })
  make({ kind: Making.TEXT, path: "/srv/a/", mode: 0o644, bytes })
  make({ kind: Making.DIRECTORY, path: "/srv/a/" })
  make({ kind: Making.TEXT, path: "/srv/a/", mode: 0o644, bytes, replaces: true })
  make({ kind: Making.DEVICE, path: "/srv/a/", device: 9, mode: 0o666 })
  make({ kind: Making.DEVICE, path: "/srv/b", device: 9, mode: 0o666 })
  make({ kind: Making.TEXT, path: "/srv/b/", mode: 0o644, bytes, replaces: true })
  // The path leads through the directory that is hidden then.
  make({ kind: Making.MOUNT, path: "/srv/a/..", mode: 0o755, pages: 20, namesCome: true })
  make({ kind: Making.MOUNT, path: "/open/d", mode: 0o755, pages: 20, ifEmpty: true })
  // The page's own link leads elsewhere, and then two orders don't agree about it.
  const toZone = (zone: string): Order => ({
    kind: Making.LINK,
    path: "/etc/localtime",
    target: `/usr/share/zoneinfo/${zone}`,
    isOurs: true,
  })
  make(toZone("UTC"))
  make(toZone("Asia/Jerusalem"))
  scene.check("two texts for a link", [toZone("UTC"), toZone("Asia/Tokyo")])
  // What is new right below `/` is root's all the same.
  make({ kind: Making.ATTRIBUTES, path: "/", owner: { uid: USER, gid: USER } })
  make({ kind: Making.DIRECTORY, path: "/run/inner" })
}

const PROGRAMS = ["sh", "cat", "ls", "node", LONG]
const image = (first: number, size: number): SystemImage =>
  new SystemImage({
    entries: PROGRAMS.map((name, i) => ({
      name,
      source: sourceOf(first + i),
      paths: [`/usr/bin/${name}`, `/bin/${name}`],
      at: 0,
      size: size + i,
    })),
    bytes: new SharedArrayBuffer(size + PROGRAMS.length),
  })
/** The test image replaces every program that used to be under these names. */
function dropFormer(world: World, orders: readonly Order[]): void {
  const rows = new PathRows(world)
  const paths = new Set(
    orders.flatMap((order) => (order.kind === Making.LATER ? [order.path] : [])),
  )
  for (const directory of new Set(Array.from(paths, (path) => dirname(path)))) {
    for (const { name } of world.root.names(directory)) {
      const path = `${directory}/${name}`
      if (paths.has(path)) continue
      const { row, aux } = rows.look(path, false)
      if (aux && rows.hasFlag(row, ModeFlag.OF_IMAGE) && world.root.unlink(path) !== 0)
        wrong.push(`could not drop ${path}`)
    }
  }
}
/** A system as it begins, on an empty volume, with everything there, and with another image. */
function starts(durable: boolean, answers: OrderAnswers): void {
  const { world } = new Hand(durable)
  for (const [what, programs] of Object.entries({
    "the first start": image(100, 7000),
    "the second start": image(100, 7000),
    "another image": image(200, 9000),
    "an image that begins with an empty program": image(300, 0),
  })) {
    const orders = listOf(programs)
    const old = timesIn(world)
    clock.now += LATER
    // Reinstalling a device used to set its mode and owner again, changing its times.
    const observe = (answer: number, at: number) => ({
      result: `IMAGE ${answer} ${at}`,
      tree: treeOf(world, old).filter(
        (line) => what === "the first start" || !/^\/dev\/(tty|ptmx|pts\/ptmx): /.test(line),
      ),
    })
    answers.compare(tablesOf(world), (other) => {
      other.install(world, programs)
      return observe(0, orders.length)
    })
    const { answer, at } = makeAll(coreOf(world), orders)
    if (answer !== 0) wrong.push(`${what}: ${answer} at ${told(orders[at]!)}`)
    dropFormer(world, orders)
    answers.check(what, observe(answer, at))
    for (const text of broken(world)) wrong.push(`${what}: ${text}`)
  }
}

/** With every kind of order, and with something there for each. */
const STOPPED: readonly Order[] = [
  { kind: Making.DIRECTORY, path: "/usr/local/bin", owner: OWNERS[2]!, mode: 0o1777 },
  { kind: Making.DIRECTORY, path: "/nowhere", isNeeded: true, namesCome: true },
  { kind: Making.ATTRIBUTES, path: "/open/d", owner: OWNERS[2]!, mode: 0o700 },
  { kind: Making.MOUNT, path: "/dev", mode: 0o755, pages: 20, namesCome: true },
  { kind: Making.DEVICE, path: "/dev/tty", device: Device.TTY, mode: 0o620, owner: OWNERS[1]! },
  { kind: Making.LINK, path: "/dev/fd", target: `/proc/self/fd/${LONG}` },
  { kind: Making.LINK, path: "/open/zone", target: `/usr/share/${LONG}`, isOurs: true },
  { kind: Making.LINK, path: "/open/zone", target: "/usr/share/UTC", isOurs: true },
  { kind: Making.LATER, path: "/open/later", mode: 0o444, size: 70_000, source: sourceOf(5) },
  {
    kind: Making.LATER,
    path: "/bin/tool",
    mode: 0o755,
    size: 9,
    source: sourceOf(9),
    isOfImage: true,
  },
  { kind: Making.TEXT, path: "/etc/machine-id", mode: 0o644, bytes: TEXTS[2]! },
  { kind: Making.TEXT, path: "/etc/passwd", mode: 0o644, bytes: TEXTS[2]!, replaces: true },
  { kind: Making.TEXT, path: "/home/u/file", mode: 0o644, bytes: TEXTS[2]!, replaces: true },
  { kind: Making.TEXT, path: "/l1", mode: 0o644, bytes: TEXTS[1]!, replaces: true },
]
/** What each file and link says, by its path. */
function contentsIn(tree: readonly string[]): ReadonlyMap<string, string> {
  const said = /^(\/[^:]*): (?:10|12)\d*, \S+ \d+, (\d+), .*(?:saved|to save)(.*)$/
  const found = tree.flatMap((line) => {
    const [, path, size, contents] = said.exec(line) ?? []
    return path === undefined ? [] : ([[path, `${size} bytes${contents}`]] as const)
  })
  return new Map(found)
}
/** How often somebody has a file open is not for the list. */
const treeWithoutOpens = (world: World, old: ReturnType<typeof timesIn>): readonly string[] =>
  treeOf(world, old).map((line) => line.replace(/, opens \d+/, ""))

/** After a stop a Worker may have a handle without a descriptor. */
function keptByWorker({ store, at, kernel }: World): number[] {
  const kept: number[] = []
  for (let handle = 1; handle < store[Head.HANDLE_HIGH]!; handle++) {
    const row = at.handle + handle * HandleField.WORDS
    if (
      store[row + HandleField.INODE] &&
      store[row + HandleField.OWNER] === MAX_FILES + kernel.worker + 1
    )
      kept.push(handle)
  }
  return kept
}

function stops(durable: boolean, fate: Fate): void {
  let old: ReturnType<typeof timesIn> = new Map()
  let unstopped: Unstopped | undefined
  const { steps, bad } = tryAll(
    "a list",
    {
      prepare: ({ world }) => void (old = timesIn(world)),
      call: ({ world }) => makeAll(coreOf(world), STOPPED),
      several: true,
      worker: PAGE_OWNER,
    },
    durable,
    fate,
    (judge) => {
      const { tree, contents } = (unstopped ??= withoutStop(durable))
      const torn = Array.from(contentsIn(treeOf(judge, old)))
        .filter(([path, said]) => !contents.has(`${path}: ${said}`))
        .map(([path, said]) => `${path} says what it never did: ${said}`)
      const { answer, at } = makeAll(coreOf(judge), STOPPED)
      const more = answer === 0 ? [] : [`then ${answer} at ${at}`]
      return torn.concat(
        more,
        unlike(tree, treeWithoutOpens(judge, old)),
        broken(judge, keptByWorker(judge)),
      )
    },
  )
  if (steps < STOPPED.length) wrong.push(`only ${steps} steps`)
  console.log(`stopped at ${steps} steps${durable ? " (on disk)" : ""}, and it ${fate}`)
  wrong.push(...bad.slice(0, 10))
}
interface Unstopped {
  readonly tree: readonly string[]
  /** All that any file says before the list, after it or between two orders. */
  readonly contents: ReadonlySet<string>
}
/** What there is when nothing stops it. */
function withoutStop(durable: boolean): Unstopped {
  const { now } = clock
  const { world } = new Hand(durable)
  const old = timesIn(world)
  const contents = new Set<string>()
  const see = (): void => {
    for (const [path, said] of contentsIn(treeOf(world, old))) contents.add(`${path}: ${said}`)
  }
  see()
  // One of more than a page is emptied before it gets its bytes.
  contents.add(`/home/u/file: 0 bytes, ${Bun.hash(new Uint8Array(0))}`)
  for (const order of STOPPED) {
    const { answer } = makeAll(coreOf(world), [order])
    if (answer !== 0) wrong.push(`${told(order)}, which is to be stopped: ${answer}`)
    see()
  }
  clock.now = now
  return { tree: treeWithoutOpens(world, old), contents }
}

const LEAST_WAITS = 5
/** Makes the order as a page does that has a disk, and answers how often it has waited for that. */
function makeBeside({ disk }: NearDisk, world: World, order: Order): number {
  const core = coreOf(world)
  const { ask_disk: ask } = core.kernel as unknown as AsksDisk
  const w = world.store
  for (let waits = 0; ; waits++) {
    const { answer } = makePart(core, partsOf([order])[0]!)
    if (answer === 0) return waits
    // The core says when it has asked often enough.
    const errno = answer === Answer.NEEDS ? Number(ask(core.caller(HOME), waits)) : answer
    if (errno < 0) {
      wrong.push(`${told(order)} with a disk: ${errno}`)
      return waits
    }
    disk.serveLoads()
    if (w[Head.SYNC_WANT] !== w[Head.SYNC_DONE]) disk.commit()
  }
}
/** The disk has to bring names and bytes for many orders, and the same list again finds everything as it is. */
function cold(): void {
  const disks: NearDisk[] = []
  const world = worldOn(
    (memory, at) => void disks.push(new NearDisk(memory, at, false, new MemoryFile())),
  )
  const near = disks[0]!
  const { disk } = near
  const warm = new Hand(true).world
  const orders = listOf(image(100, 7000)).concat(STOPPED)
  /** What is in the tables beside the files is different with a disk, and so is what it has to save. */
  const filesOf = (of: World, old: ReturnType<typeof timesIn>, bring?: PageLoader): string[] =>
    treeOf(of, old, bring)
      .filter((line) => line.startsWith("/"))
      .map((line) => line.replace(/, (saved|to save)/, ""))
  const loader = disk.loader
  filesOf(world, new Map(), loader)
  const [old, oldWarm] = [timesIn(world), timesIn(warm)]
  clock.now += LATER
  makeAll(coreOf(warm), orders)
  let waits = 0
  const make = (order: Order): void => {
    near.forget()
    waits += makeBeside(near, world, order)
  }
  for (const what of ["with a disk", "with a disk, again"]) {
    waits = 0
    for (const order of orders) make(order)
    for (const text of unlike(filesOf(warm, oldWarm), filesOf(world, old, loader)).slice(0, 8))
      wrong.push(`${what}: ${text}`)
    wrong.push(...broken(world).map((text) => `${what}: ${text}`))
    if (waits < LEAST_WAITS) wrong.push(`${what}: it waited only ${waits} times`)
  }
  const start = listOf(image(100, 7000))
  // The other orders have changed some of it.
  for (const order of start) make(order)
  for (const order of start) {
    make(order)
    if (isDirty(world.store)) wrong.push(`${told(order)}, again: the disk has something to save`)
  }
  near.end()
}
interface AsksDisk {
  ask_disk(caller: number, asked: number): bigint
}

/** More files than there are rows in memory. A list waits until the disk has taken some of them, and none is missing then. */
function fullTables(): void {
  const [ROWS, PAGES, TOGETHER] = [256, 128, 32]
  // All names of a directory leave memory together, so there have to be several.
  const paths = Array.from({ length: 2 * ROWS }, (_, i) => `/many/${Math.floor(i / TOGETHER)}/${i}`)
  const lists: Readonly<Record<string, readonly Order[]>> = {
    directories: paths.map((path) => ({ kind: Making.DIRECTORY, path })),
    links: paths.map((path) => ({ kind: Making.LINK, path: `${path}.link`, target: path })),
  }
  const disks: NearDisk[] = []
  const world = worldOn(
    (memory, at) => void disks.push(new NearDisk(memory, at, false, new MemoryFile())),
    { rows: ROWS, pages: PAGES },
  )
  const near = disks[0]!
  for (const [what, orders] of Object.entries(lists)) {
    let waits = 0
    for (const order of orders) waits += makeBeside(near, world, order)
    if (waits < LEAST_WAITS) wrong.push(`more ${what} than rows: it waited only ${waits} times`)
  }
  near.disk.commit()
  for (const order of Object.values(lists).flat()) {
    makeBeside(near, world, order)
    if (isDirty(world.store)) wrong.push(`${told(order)} was not there any more`)
  }
  wrong.push(...broken(world).map((text) => `more files than rows: ${text}`))
  near.end()
}

const LARGE_PAGES = STEP_PAGES + 44
/** A program whose bytes are here has more pages than one step takes away. The new one may be as long as what that leaves. */
function largeProgram(size: number, answers: OrderAnswers): void {
  const what = `${LARGE_PAGES} pages, and then ${size} bytes`
  const world = makeWorld(true, 2 * LARGE_PAGES)
  const program = (first: number, bytes: number): Order => ({
    kind: Making.LATER,
    path: "/bin/large",
    mode: 0o755,
    size: bytes,
    source: sourceOf(first),
    isOfImage: true,
  })
  const bytes = new Uint8Array(LARGE_PAGES * PAGE).fill(7)
  makeAll(coreOf(world), [program(1, bytes.length)])
  const file = world.root.look("/bin/large")
  const by = new Unfinished(world.tasks[0]!.slot)
  by.filling = { row: world.rowOf(file), file: file.ino, program: NO_PROGRAM, first: 0 }
  const filled = coreOf(world).bring(by, { source: sourceOf(1), bytes })
  // A stale request also returns success. The replacement must start with every page present.
  const installed = treeOf(world, new Map()).find((line) => line.startsWith("/bin/large: "))
  if (filled !== 0 || !installed?.endsWith(`, ${Bun.hash(bytes)}`))
    wrong.push(`${what}: filling returned ${filled} and left ${installed}`)
  const old = timesIn(world)
  clock.now += LATER
  const orders = [program(2, size)]
  const observe = ({ answer, at }: Made) => ({
    result: `LARGE ${answer} ${at}`,
    tree: treeOf(world, old),
  })
  answers.compare(tablesOf(world), (other) => observe(other.make(world, orders)))
  const made = makeAll(coreOf(world), orders)
  if (made.answer !== 0) wrong.push(`${what}: ${made.answer}`)
  answers.check(what, observe(made))
  const other = broken(world)
  wrong.push(...other.slice(0, 8).map((text) => `${what}: ${text}`))
}

/** A text over another one in a volume in memory. The file has one page before and after it. */
function textOverText(): void {
  const { world } = new Hand(false)
  const volume = coreOf(world).tryMount("/open", 0o755, 8)
  for (const byte of [1, 2]) {
    const bytes = new Uint8Array(100).fill(byte)
    const order = { kind: Making.TEXT, path: "/open/text", mode: 0o644, bytes, replaces: true }
    const { answer } = makeAll(coreOf(world), [order])
    const pages = world.store[mountRow(volume) + MountField.PAGES]!
    if (answer !== 0 || pages !== 1) wrong.push(`text ${byte}: ${answer}, and ${pages} pages`)
  }
  wrong.push(...broken(world).map((text) => `a text over a text: ${text}`))
}

/** A link that says nothing misses no name. The one that the order before it has missed is none of this order. */
function brokenLink(): void {
  const { world } = new Hand(false)
  world.root.symlink("/etc", "/broken")
  // Its size is no number then.
  const row = world.rowOf(world.root.look("/broken", false))
  world.store[world.at.inode + row * InodeField.WORDS + InodeField.SIZE + 1] = -1
  const { answer, at } = makeAll(coreOf(world), [
    { kind: Making.DIRECTORY, path: "/none/x" },
    { kind: Making.DIRECTORY, path: "/broken/x", isNeeded: true },
  ])
  const names = world.root
    .names("/none")
    .map(({ name }) => name)
    .join()
  if (answer !== -StoreErrno.NOENT || at !== 1 || names !== "x")
    wrong.push(`behind a broken link: ${answer} at ${at}, and /none has ${names}`)
}

/** Only a page that is wrong makes such a list. The core reads nothing outside of it, and all before the wrong order is done. */
function brokenLists(): void {
  const { FBIG, INVAL, NAMETOOLONG, NOENT } = StoreErrno
  const good: Order = { kind: Making.DIRECTORY, path: "/open/first" }
  const link: Order = { kind: Making.LINK, path: "/open/second", target: "a" }
  const size = 7000
  const later: Order = { kind: Making.LATER, path: "/open/f", mode: 0, size, source: sourceOf(1) }
  const large: Order = { ...later, size: SIZE_MOST + 1 }
  const wrongs: readonly (readonly [what: string, errno: number, order: Order, change: Change])[] =
    [
      ["another kind", INVAL, good, (head) => (head[ORDER.KIND] = 99)],
      ["no path", NOENT, good, (head) => (head[ORDER.PATH_LENGTH] = 0)],
      ["a path that is too long", NAMETOOLONG, good, (head) => (head[ORDER.PATH_LENGTH] = 4096)],
      ["a path that goes on behind it", INVAL, good, (head) => (head[ORDER.PATH_LENGTH] = 200)],
      ["a text that goes on behind it", INVAL, link, (head) => (head[ORDER.TEXT_LENGTH] = 200)],
      ["a text without an end", INVAL, link, (head) => (head[ORDER.TEXT_LENGTH] = -1)],
      ["a link without a text", INVAL, link, (head) => (head[ORDER.TEXT_LENGTH] = 0)],
      ["a directory with a text", INVAL, good, (head) => (head[ORDER.TEXT_LENGTH] = 1)],
      ["a source of another length", INVAL, later, (head) => (head[ORDER.TEXT_LENGTH] = 31)],
      ["a file that is too large", FBIG, large, () => {}],
      ["a size below 0", INVAL, later, (head) => (head[ORDER.FILE_SIZE + 1] = -1)],
    ]
  for (const [what, errno, order, change] of wrongs) {
    const { world } = new Hand(false)
    const [part] = partsOf([good, order])
    const { bytes, orders } = part!
    const at = Array.from(orders.keys())[1]!
    change(new Int32Array(bytes.buffer, at, ORDER.WORDS))
    const made = makePart(coreOf(world), part!)
    const isFirstThere = world.root.isThere("/open/first")
    if (made.answer !== -errno || made.at !== at || !isFirstThere)
      wrong.push(`${what}: ${made.answer} at ${made.at} and not ${-errno} at ${at}`)
    wrong.push(...broken(world).map((text) => `${what}: ${text}`))
  }
}
type Change = (head: Int32Array) => void

function examples(answers: OrderAnswers): void {
  answers.begin(EXAMPLES)
  for (const durable of [false, true]) starts(durable, answers)
  cold()
  wrong.push(...whenFull())
  fullTables()
  brokenLists()
  brokenLink()
  seldom(answers)
  textOverText()
  for (const size of [9, (LARGE_PAGES - STEP_PAGES) * PAGE]) largeProgram(size, answers)
}

function playSeeds(answers: OrderAnswers, beginning: number, first: number, count: number): void {
  for (let seed = first; seed < first + count && wrong.length < MOST_WRONG; seed++) {
    clock.now = beginning + seed
    const before = wrong.length
    answers.begin(seed)
    new Scene(new Dice(seed), seed % 2 === 0, answers).play()
    if (wrong.length > before) wrong.push(`(seed ${seed})`)
  }
}

export async function runMaking(writer?: OrderWriter): Promise<void> {
  const blocks = makingBlocks(process.argv.slice(2), coreNamed(process.env.LAB_CORE))
  const answers = new OrderAnswers(
    new URL("./answers/making.txt", import.meta.url),
    wrong,
    RECORDED,
    writer,
  )
  stopClock()
  // Table changes include inode times. A seed must start at the same instant when replayed alone.
  const beginning = clock.now
  await chooseCore(process.env.LAB_CORE, coreFile)
  await checkStores(process.env.LAB_CORE)
  const begun = performance.now()
  for (const block of blocks) {
    if (block === EXAMPLES) examples(answers)
    else if ("first" in block) playSeeds(answers, beginning, block.first, block.count)
    else stops(block.durable, block.continues ? Fate.GOES_ON : Fate.ENDS)
  }
  answers.end()
  await saveReached()
  const bad = wrong.concat(Array.from(strayStores))
  const kinds = Array.from(seen, ([kind, times]) => `${kind}: ${times}`)
    .toSorted()
    .join(", ")
  const selection = process.argv.slice(2).join(" ") || "all cases"
  const took = Math.round(performance.now() - begun)
  console.log(
    bad.length === 0
      ? `ok: ${selection}, ${took} ms. ${kinds}`
      : `WRONG\n${bad.slice(0, 40).join("\n")}\n${kinds}`,
  )
  if (bad.length) throw new Error("making failed")
}
if (import.meta.main) await runMaking()
