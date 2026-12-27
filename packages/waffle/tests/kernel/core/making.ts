/**
 * What a system begins with: the core makes a list of files, and TypeScript does the same with one call after another, each on the
 * same tables. What is there before is random, and so are the lists. Then the same list again changes nothing, and one that is
 * stopped before any store is made again to its end. `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/making.ts [SEEDS]`.
 * A second number says with which seed it begins.
 */
import { dirname } from "node:path"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, tryAll } from "../../../../../lab/combined/core/stops.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { type Made, makePart } from "../../../kernel/core/making-in-rust.ts"
import { Making, ORDER, type Order, partsOf } from "../../../kernel/core/making.ts"
import {
  InodeField,
  MountField,
  PAGE,
  STEP_PAGES,
} from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { SIZE_MOST } from "../../../kernel/core-ts/files/src/shared/shared-store.ts"
import { Volumes } from "../../../kernel/core-ts/late/volumes.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { HOME } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { NearDisk } from "../late/near-disk.ts"
import { DEVICE_LINKS, installNow, SystemImage } from "../../../kernel/late/system-image.ts"
import { OPEN_DIRS, TEMPORARY } from "../../../kernel/late/start-names.ts"
import {
  Device,
  Head,
  isDirty,
  MAX_TERMINALS,
  mountRow,
  newStat,
  PAGE_OWNER,
  PTMX,
  PTY_MAJOR,
  ROOT_INO,
  SOURCE_WORDS,
  StoreErrno,
  USER,
} from "../core.ts"
import { copyOf, differences, restore, type Tables, tablesOf } from "../compared-tables.ts"
import { AT_CWD, broken, clock, LONG, makeWorld, stopClock, type World, worldOn } from "../world.ts"
import { areAtOdds } from "./at-odds.ts"
import { Dice } from "./dice.ts"
import { coreFile } from "./files.ts"
import { whenFull } from "./full-tables.ts"
import { InTypeScript } from "./made-in-typescript.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"
import { timesIn, treeOf, unlike } from "./whole-tree.ts"

const SEEDS = Number(process.argv[2] ?? 40)
const FIRST = Number(process.argv[3] ?? 1)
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
function makeInTypeScript(typescript: InTypeScript, orders: readonly Order[]): Made {
  for (const [at, order] of orders.entries()) {
    const answer = typescript.make(order)
    if (answer !== 0) return { answer, at }
  }
  return { answer: 0, at: orders.length }
}

const sourceOf = (first: number): Int32Array => new Int32Array(SOURCE_WORDS).fill(first)
const KINDS = Object.entries(Making)
const nameOf = (order: Order): string => KINDS.find(([, kind]) => kind === order.kind)![0]
/** Where both make one change of it, so that the tables are the same word for word. */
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
    // TypeScript opens the directory to see whether it is empty, which leaves its mark on the open files.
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

/**
 * How the two differ after a list. Rust gives a file a new page for its new bytes, and the old one is not free before the disk Worker
 * has seen that. So the free pages don't count when some were replaced.
 */
function unlikeAfter(
  orders: readonly Order[],
  want: readonly string[],
  got: readonly string[],
): readonly string[] {
  const replaces = orders.some((order) => order.kind === Making.TEXT && order.replaces)
  return unlike(want, got).filter((line) => !(replaces && /: pages left/.test(line)))
}

/** One system in which lists are made, while programs use it. */
class Scene {
  private readonly h: Hand
  private readonly live: Tables
  private readonly typescript: InTypeScript
  private readonly orders: Orders
  constructor(
    private readonly dice: Dice,
    durable: boolean,
  ) {
    this.h = new Hand(durable)
    const { world } = this.h
    this.live = tablesOf(world)
    this.typescript = new InTypeScript(world.files, new Volumes(world.files))
    this.orders = new Orders(dice)
  }
  /** Both make it, each on the same tables. */
  both(what: string, orders: readonly Order[]): void {
    const { live, h, typescript } = this
    const { world } = h
    const say = (text: string): void => void wrong.push(`${what}: ${text}`)
    // What nobody can reach any more goes first. Rust leaves that to the next call of a program.
    world.files.reap()
    const old = timesIn(world)
    const before = copyOf(live)
    clock.now += LATER
    const want = makeInTypeScript(typescript, orders)
    const after = copyOf(live)
    const wanted = treeOf(world, old)
    restore(live, before)
    const got = makeAll(coreOf(world), orders)
    const made = copyOf(live)
    count(orders, got)
    if (got.answer !== want.answer || got.at !== want.at)
      say(`${got.answer} at ${got.at} instead of ${want.answer} at ${want.at}`)
    const parting = orders[Math.min(got.at, want.at)]
    if (parting && orders.length > 1 && got.at !== want.at) say(`they part at ${told(parting)}`)
    for (const text of unlikeAfter(orders, wanted, treeOf(world, old)).slice(0, 6)) say(text)
    if (orders.every(isOneChange))
      for (const text of differences(after, made, true).slice(0, 5)) say(text)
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
    if (areAtOdds(this.h.world.files, orders.slice(0, last.at + 1))) changed = this.onceMore(orders)
    for (const text of changed.slice(0, 5)) say(text)
  }
  /** How the files differ when the list is made once more, whatever times they have. */
  private onceMore(orders: readonly Order[]): readonly string[] {
    const { world } = this.h
    const now = (): readonly string[] => treeOf(world, timesIn(world))
    const before = now()
    clock.now += LATER
    makeAll(coreOf(world), orders)
    return unlikeAfter(orders, before, now()).map((text) => `once more, ${text}`)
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
    if (act === 5) return void new Volumes(h.world.files).unmount(dice.of(FOLDERS))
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
        this.both(`a list of ${list.length}`, list)
        continue
      }
      const order = orders.next()
      this.both(told(order), [order])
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
function seldom(): void {
  const scene = new Scene(new Dice(1), false)
  const make = (order: Order): void => scene.both(told(order), [order])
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
  scene.both("two texts for a link", [toZone("UTC"), toZone("Asia/Tokyo")])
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
/** The list of `installNow`. */
function startOf({ entries }: SystemImage): readonly Order[] {
  const directory = (path: string): Order => ({ kind: Making.DIRECTORY, path })
  const device = (path: string, number: number, mode = 0o666, gid?: number): Order => ({
    kind: Making.DEVICE,
    path,
    device: number,
    mode,
    ...(gid !== undefined && { owner: { uid: 0, gid } }),
  })
  const mount = (path: string, pages: number, isComputed: boolean): Order => ({
    kind: Making.MOUNT,
    path,
    mode: 0o755,
    pages,
    isComputed,
  })
  const { NULL, ZERO, FULL, RANDOM, URANDOM, TTY } = Device
  const usual = Object.entries({
    null: NULL,
    zero: ZERO,
    full: FULL,
    random: RANDOM,
    urandom: URANDOM,
  })
  const [TTY_GROUP, DEVICE_PAGES] = [5, 64]
  return [
    directory("/dev"),
    directory("/proc"),
    ...OPEN_DIRS.map((path): Order => ({
      kind: Making.DIRECTORY,
      path,
      isNeeded: true,
      owner: { uid: USER, gid: USER },
    })),
    { kind: Making.ATTRIBUTES, path: TEMPORARY.path, mode: TEMPORARY.mode },
    mount("/dev", DEVICE_PAGES, false),
    mount("/proc", 0, true),
    ...usual.map(([name, number]) => device(`/dev/${name}`, number)),
    ...Object.entries(DEVICE_LINKS).map(([name, target]): Order => ({
      kind: Making.LINK,
      path: `/dev/${name}`,
      target,
    })),
    device("/dev/ptmx", PTMX, 0o666, TTY_GROUP),
    device("/dev/tty", TTY, 0o666, TTY_GROUP),
    directory("/dev/pts"),
    device("/dev/pts/ptmx", PTMX, 0),
    ...Array.from({ length: MAX_TERMINALS }, (_, i) => device(`/dev/pts/${i}`, PTY_MAJOR + i)),
    ...entries.flatMap(({ paths, source, size }) =>
      paths.flatMap((path): Order[] => [
        { kind: Making.DIRECTORY, path: path.slice(0, path.lastIndexOf("/")), isNeeded: true },
        { kind: Making.LATER, path, mode: 0o755, size, source, isOfImage: true },
      ]),
    ),
  ]
}
/** A system as it begins, on an empty volume, with everything there, and with another image. */
/** What the page does itself: programs of an older image go that this one doesn't have. */
function dropFormer({ files }: World, orders: readonly Order[]): void {
  const paths = orders.flatMap((order) => (order.kind === Making.LATER ? [order.path] : []))
  for (const directory of new Set(paths.map((path) => dirname(path)))) {
    const names = files.namesIn(directory)
    if (typeof names === "number") throw new Error(`${directory}: ${names}`)
    const former = names
      .map((name) => `${directory}/${name}`)
      .filter((path) => !paths.includes(path))
    for (const path of former) files.dropImageFile(path, () => false)
  }
}
function starts(durable: boolean): void {
  const h = new Hand(durable)
  const { world } = h
  const live = tablesOf(world)
  for (const [what, programs] of Object.entries({
    "the first start": image(100, 7000),
    "the second start": image(100, 7000),
    "another image": image(200, 9000),
    "an image that begins with an empty program": image(300, 0),
  })) {
    const orders = startOf(programs)
    const old = timesIn(world)
    const before = copyOf(live)
    clock.now += LATER
    installNow(world.files, programs)
    const wanted = treeOf(world, old)
    restore(live, before)
    const { answer, at } = makeAll(coreOf(world), orders)
    if (answer !== 0) wrong.push(`${what}: ${answer} at ${told(orders[at]!)}`)
    dropFormer(world, orders)
    const isThere = what !== "the first start"
    // A device that is there keeps its owner and its mode, also when nobody has changed them. TypeScript gives them again.
    const isLeft = (line: string): boolean =>
      isThere && /: \/dev\/(tty|ptmx|pts\/ptmx): /.test(line)
    const all = unlike(wanted, treeOf(world, old)).filter((line) => !isLeft(line))
    for (const text of all.concat(broken(world)).slice(0, 8)) wrong.push(`${what}: ${text}`)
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
        broken(judge, judge.files.orphansOf(judge.kernel.worker)),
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
  const { w } = world.files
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
  const orders = startOf(image(100, 7000)).concat(STOPPED)
  /** What is in the tables beside the files is different with a disk, and so is what it has to save. */
  const filesOf = (of: World, old: ReturnType<typeof timesIn>, bring?: () => void): string[] =>
    treeOf(of, old, bring)
      .filter((line) => line.startsWith("/"))
      .map((line) => line.replace(/, (saved|to save)/, ""))
  const bring = (): void => void disk.serveLoads()
  filesOf(world, new Map(), bring)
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
    for (const text of unlike(filesOf(warm, oldWarm), filesOf(world, old, bring)).slice(0, 8))
      wrong.push(`${what}: ${text}`)
    wrong.push(...broken(world).map((text) => `${what}: ${text}`))
    if (waits < LEAST_WAITS) wrong.push(`${what}: it waited only ${waits} times`)
  }
  const start = startOf(image(100, 7000))
  // The other orders have changed some of it.
  for (const order of start) make(order)
  for (const order of start) {
    make(order)
    if (isDirty(world.files.w)) wrong.push(`${told(order)}, again: the disk has something to save`)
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
    if (isDirty(world.files.w)) wrong.push(`${told(order)} was not there any more`)
  }
  wrong.push(...broken(world).map((text) => `more files than rows: ${text}`))
  near.end()
}

const LARGE_PAGES = STEP_PAGES + 44
/** A program whose bytes are here has more pages than one step takes away. The new one may be as long as what that leaves. */
function largeProgram(size: number): void {
  const what = `${LARGE_PAGES} pages, and then ${size} bytes`
  const world = makeWorld(true, 2 * LARGE_PAGES)
  const { files } = world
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
  const filled = files.fillContents(world.rowOf("/bin/large"), sourceOf(1), bytes)
  if (filled !== 0) wrong.push(`${what}: ${filled} for its bytes`)
  const live = tablesOf(world)
  const [old, before] = [timesIn(world), copyOf(live)]
  clock.now += LATER
  makeInTypeScript(new InTypeScript(files, new Volumes(files)), [program(2, size)])
  const wanted = treeOf(world, old)
  restore(live, before)
  const { answer } = makeAll(coreOf(world), [program(2, size)])
  if (answer !== 0) wrong.push(`${what}: ${answer}`)
  const other = unlike(wanted, treeOf(world, old)).concat(broken(world))
  wrong.push(...other.slice(0, 8).map((text) => `${what}: ${text}`))
}

/** A text over another one in a volume in memory. The file has one page before and after it. */
function textOverText(): void {
  const { world } = new Hand(false)
  const volume = new Volumes(world.files).mount("/open", { pages: 8 })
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
  const names = String(world.files.namesIn("/none"))
  if (answer !== -StoreErrno.NOENT || at !== 1 || names !== ".,..,x")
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
    const isFirstThere = world.files.stat(ROOT_INO, "/open/first", true, newStat()) === 0
    if (made.answer !== -errno || made.at !== at || !isFirstThere)
      wrong.push(`${what}: ${made.answer} at ${made.at} and not ${-errno} at ${at}`)
    wrong.push(...broken(world).map((text) => `${what}: ${text}`))
  }
}
type Change = (head: Int32Array) => void

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await checkStores(process.env.LAB_CORE)
const begun = performance.now()
for (const durable of [false, true]) starts(durable)
cold()
wrong.push(...whenFull())
fullTables()
brokenLists()
brokenLink()
seldom()
textOverText()
for (const size of [9, (LARGE_PAGES - STEP_PAGES) * PAGE]) largeProgram(size)
for (let seed = FIRST; seed < FIRST + SEEDS && wrong.length < MOST_WRONG; seed++) {
  clock.now += seed
  const before = wrong.length
  new Scene(new Dice(seed), seed % 2 === 0).play()
  if (wrong.length > before) wrong.push(`(seed ${seed})`)
}
if (process.env.LAB_CORE === "rust-checked")
  for (const fate of Object.values(Fate)) for (const durable of [false, true]) stops(durable, fate)
await saveReached()
const bad = wrong.concat(Array.from(strayStores))
const kinds = Array.from(seen, ([kind, times]) => `${kind}: ${times}`)
  .toSorted()
  .join(", ")
const took = Math.round(performance.now() - begun)
console.log(
  bad.length === 0
    ? `ok: ${SEEDS} systems, ${took} ms. ${kinds}`
    : `WRONG\n${bad.slice(0, 40).join("\n")}\n${kinds}`,
)
process.exit(bad.length === 0 ? 0 : 1)
