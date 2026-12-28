/**
 * What the page learns about a file in one look: the core in Rust has to tell what `own/rooted/walk.ts` and the store in TypeScript
 * tell with many calls in one hold, for paths by chance in trees by chance. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/facts.ts [CASE...]`, with `SEED` for other trees.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { type Facts, factsAt, factsOfOpen } from "../../../kernel/core/facts-in-rust.ts"
import { FactsText } from "../../../kernel/core/facts.ts"
import { type AskedPath, PAGE_ITSELF } from "../../../kernel/core/page.ts"
import { ActsAs, Answer, PathHow } from "../../../kernel/core/shared-numbers.ts"
import { ModeFlag } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { PtyFlag } from "../../../kernel/core-ts/terminals/kernel/termios.ts"
import { CONSOLE } from "../../../kernel/devices/number.ts"
import { devices } from "../../../kernel/late/system-image.ts"
import { Rights } from "../../../kernel/page/own/files/rights.ts"
import { End, Links, type Start, Walk } from "../../../kernel/page/own/rooted/walk.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { NearDisk } from "../late/near-disk.ts"
import {
  DIRECT_PAGES,
  Errno,
  FileType,
  Head,
  InodeField,
  newStat,
  P,
  PAGE,
  ROOT_INO,
  StoreErrno,
  type StoreStat,
  USER,
  Waiter,
} from "../core.ts"
import { copyOf, differences, tablesOf } from "../compared-tables.ts"
import { AT_CWD, LONG, newWorker, OTHER, WORKER, type World, worldOn } from "../world.ts"
import { Dice } from "./dice.ts"
import { Core } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { bare } from "../../../kernel/page/own/files/paths.ts"
import { hasVolumes } from "../../../kernel/page/own/files/volumes.ts"
import { grow, type Growth, pathBy, TOP } from "./grown-tree.ts"
import { OwnPage } from "./own-page.ts"
import { makeForPage } from "./page-terminals.ts"
import { Program } from "./program.ts"
import { childOf } from "./relatives.ts"
import { howOf, mountIn, startAt } from "./rooted-starts.ts"
import { chooseCore } from "./version.ts"

/** Only Rust asks at `.` and `..` whether the directory may be searched, as Linux does. So no path comes to a closed one that way. */
const GROWTHS: readonly Growth[] = [
  { hasClosed: true, hasDots: false },
  { hasClosed: false, hasDots: true },
]
const [TREES, PATHS] = [40, 300] as const
/** Its place among `USERS`. */
const ROOT = 0
const MODE = 0o755
const TEXT = Uint8Array.of(1, 2, 3)
const MOST_TRIES = 20
const [CONSOLE_NAME, FIRST_SIDE, SECOND_SIDE] = [
  "/dev/console",
  "/dev/pts/0",
  "/dev/pts/1",
] as const
/** What a new terminal says of itself, besides whose it is. Its node in TypeScript belongs to root. */
const OF_TERMINALS = { gid: 5, mode: 0o620 } as const
const ALL_TEXTS = Object.values(FactsText)
/** Every kind of answer has to come up so often. */
const SELDOM = 3
/** Somebody comes between two steps of a call, which only the build for tests lets happen. */
const NEEDS_STEPS = new Set(["all that is told is of one moment"])

type Told = Facts | number | undefined
interface Asking {
  readonly start: Start
  readonly path: string
  readonly end: End
  readonly wants: FactsText
}
const isDirectory = (stat: StoreStat | undefined): stat is StoreStat => stat?.type === FileType.DIR
/** One line for each fact, so that two can be compared. */
const lineOf = (told: Told): string =>
  typeof told === "object"
    ? JSON.stringify(told, (_, value: unknown) =>
        value instanceof Int32Array ? Array.from(value).join(" ") : value,
      )
    : `${told}`

class Looks extends OwnPage {
  private readonly walk = new Walk(this.files)
  /** For the beginning of a path. */
  private readonly upTo = new Walk(this.files)
  private readonly rights = new Rights(this.files)

  inRust({ start, path, end, wants }: Asking, more: Pick<AskedPath, "rooted"> = {}): Told {
    const moved = this.files.w[Head.MOVED]!
    const takes = end === End.NAME ? PathHow.TAKES_NAME : 0
    const how = howOf(start, end) | takes | (start.keepsName ? PathHow.KEEPS_NAME : 0)
    const asked = { from: start.row, rooted: { how, moved }, ...more }
    return this.look(PAGE_ITSELF, asked, (core, caller) => factsAt(core, caller, path, wants))
  }
  open(slot: number, fd: number, wants: FactsText): Told {
    return this.look(slot, {}, (core, caller) => factsOfOpen(core, caller, fd, wants))
  }
  private look(
    slot: number,
    asked: AskedPath,
    call: (core: RustCore, caller: number) => Facts | number,
  ): Told {
    let told: Told
    const answer = this.core.make(
      slot,
      (_, core, process) => {
        told = call(core, core.caller(process))
        return told === Answer.NOT_HERE ? told : 0
      },
      { acts: ActsAs.Itself, ...asked },
    )
    return answer === 0 ? told : undefined
  }

  /** As the page's own files are looked at, where it is root only at the place that the path says word for word. */
  wordForWord(path: string, end: End): Told {
    const how = end === End.FILE ? PathHow.FOLLOWED : 0
    return this.inRust(this.everywhere(path, end), { rooted: { how, moved: 0 } })
  }
  /** What root's look says about the same path. */
  asRoot(path: string, end: End): number {
    this.files.actFor(0, 0)
    return this.files.stat(ROOT_INO, bare(path), end === End.FILE, newStat())
  }
  /** For whom `rights.ts` acts there: at the name, and for the file. */
  usersAt(path: string, end: End): readonly [user: number, owner: number] {
    const { files, rights } = this
    files.begin()
    try {
      files.actFor(0, 0)
      const own = newStat()
      const isLed =
        end === End.FILE &&
        files.stat(ROOT_INO, bare(path), false, own) === 0 &&
        own.type === FileType.LINK
      return [isLed ? USER : rights.at([path]), rights.toChange(path)]
    } finally {
      files.abort(0)
    }
  }

  /** The same from the store and the walk in TypeScript, all in one hold. */
  inTypeScript(asking: Asking): Facts | number {
    const { start, path, end, wants } = asking
    const { files, walk } = this
    files.begin()
    try {
      // The page asks nobody for a name that is missing.
      files.waiter = Waiter.OWN
      files.actFor(0, 0)
      const user = walk.to(start, path, end)
      const isShort = user === -Errno.NOENT && walk.name !== ""
      if (user < 0 && !isShort) return user
      if (this.isShut()) return -Errno.ACCES
      const [owner, mayChangeName] = [isShort ? walk.user : walk.owner(), walk.mayChangeNames()]
      files.actFor(0, 0)
      const { directory, directoryIno, hasSlash, isOwnName, isThere, name } = walk
      const stat = isThere ? this.plain(walk.found) : undefined
      const text = this.text(wants, stat)
      if (typeof text === "number") return text
      return {
        stat,
        isOfImage: stat !== undefined && this.hasFlag(stat.row, ModeFlag.OF_IMAGE),
        directory,
        directoryIno,
        name,
        nameAt: isOwnName ? this.placeOf(asking, isShort) : undefined,
        hasSlash,
        isShort,
        canComeLater: this.hasFlag(directory, ModeFlag.NAMES_COME),
        hasVolumes: wants === FactsText.VOLUMES && isDirectory(stat) && hasVolumes(files, stat.row),
        user: walk.user,
        owner: isThere ? owner : walk.user,
        mayChangeName,
        moved: files.w[Head.MOVED]!,
        text,
      }
    } finally {
      files.waiter = Waiter.NOBODY
      files.abort(0)
    }
  }
  /** Whether the walk has ended in a directory that its user may not search. Only Rust asks for that when the path has no name there. */
  private isShut(): boolean {
    const { files, walk } = this
    if (walk.user === 0 || walk.name !== "") return false
    files.actFor(walk.user, walk.user)
    return files.stat(walk.directory, "any", false, newStat()) === -Errno.ACCES
  }
  private text(wants: FactsText, stat: StoreStat | undefined): string | number {
    const { files, walk } = this
    const isDirectory = stat?.type === FileType.DIR
    if (wants === FactsText.PATH) return files.pathOf(isDirectory ? stat.row : walk.directory)
    if (wants === FactsText.PLACE && isDirectory) return files.pathOf(stat.row)
    return stat?.type === FileType.LINK ? files.readlink(walk.directory, walk.step) : ""
  }
  /** Where the last name that the walk has looked at begins. That is the first missing one, or else the last one of the path. */
  private placeOf({ start, path }: Asking, isShort: boolean): number {
    if (this.walk.name === "") return 0
    const steps = Array.from(path.matchAll(/[^/]+/g))
    const isMissing = ({ 0: step, index }: RegExpExecArray): boolean => {
      this.upTo.to(start, path.slice(0, index + step.length), End.FILE)
      return !this.upTo.isThere
    }
    return (isShort ? steps.find(isMissing) : steps.at(-1))?.index ?? -1
  }
  hasFlag(row: number, flag: ModeFlag): boolean {
    const { at, w } = this.files
    return (w[at.inode + row * InodeField.WORDS + InodeField.MODE]! & flag) !== 0
  }
  /** What stands for the contents is only right when they are elsewhere. */
  plain(stat: StoreStat): StoreStat {
    const isElsewhere = stat.type === FileType.FILE && stat.aux !== 0
    const source = isElsewhere ? stat.source.slice() : newStat().source
    return { ...stat, times: stat.times.slice(), source }
  }
  stat(path: string): StoreStat {
    return this.there(path, true)
  }
  link(path: string): StoreStat {
    return this.there(path, false)
  }
  private there(path: string, follow: boolean): StoreStat {
    const stat = newStat()
    this.files.actFor(0, 0)
    if (this.files.stat(ROOT_INO, path, follow, stat) !== 0) throw new Error(`${path} isn't there`)
    return stat
  }
  /** From the root of everything on, as a program follows a path. */
  everywhere(path: string, end: End = End.FILE, wants: FactsText = FactsText.LINK): Asking {
    const start = { row: ROOT_INO, ino: this.stat("/").ino, links: Links.FOLLOWED, user: 0 }
    return { start, path, end, wants }
  }
}
/** Both tell the same. */
function same(f: Findings, looks: Looks, what: string, asking: Asking): Facts | number {
  const [got, want] = [looks.inRust(asking), looks.inTypeScript(asking)]
  f.equal(what, unlike(got, want), "")
  return want
}
/** Only what differs. */
function unlike(got: Told, want: Told): string {
  if (typeof got !== "object" || typeof want !== "object")
    return lineOf(got) === lineOf(want) ? "" : `${lineOf(got)} and not ${lineOf(want)}`
  const facts = Object.keys(want) as (keyof Facts)[]
  return facts
    .map((fact) => [fact, JSON.stringify(got[fact]), JSON.stringify(want[fact])] as const)
    .filter(([, one, other]) => one !== other)
    .map(([fact, one, other]) => `${fact} ${one} and not ${other}`)
    .join("; ")
}

function compare(
  f: Findings,
  looks: Looks,
  dice: Dice,
  growth: Growth,
  said: Map<string, number>,
): void {
  const count = (what: string): void => void said.set(what, (said.get(what) ?? 0) + 1)
  const { files } = looks
  for (let i = 0; i < PATHS && f.wrong.length < 10; i++) {
    const top = newStat()
    files.actFor(0, 0)
    files.stat(ROOT_INO, dice.below(3) === 0 ? `${TOP}/${pathBy(dice, 2)}` : TOP, true, top)
    if (top.type !== FileType.DIR) continue
    const links = dice.of([Links.FOLLOWED, Links.FOLLOWED, Links.RELATIVE, Links.NONE])
    const user = dice.of([0, 0, 0, USER])
    // Without a volume, a path may lead into every one.
    const isInside = dice.below(4) !== 0
    const start = isInside
      ? { ...startAt(top, links), user }
      : { row: top.row, ino: top.ino, links, user }
    const end = dice.of([End.FILE, End.ITSELF, End.NAME])
    const wants = dice.of(ALL_TEXTS)
    const path = `${dice.of(["", "", "/"])}${pathBy(dice, 7, growth)}`
    const what = `${path} from ${files.pathOf(top.row)}, ${links}, ${end}, ${start.user}, ${wants}`
    const told = same(f, looks, what, { start, path, end, wants })
    for (const kind of kindsOf(told)) count(kind)
    const strict = sameUsers(f, looks, `${TOP}/${path}`, end)
    if (strict) count(`word for word: ${strict}`)
  }
}
/** What `stat` answers about it. The facts leave it to the page what a slash behind a file means, also one that a link says. */
function foundBy(told: Told): number | undefined {
  if (typeof told !== "object") return told
  const { hasSlash, stat } = told
  if (!stat) return -Errno.NOENT
  return hasSlash && stat.type !== FileType.DIR ? -Errno.NOTDIR : 0
}
/**
 * Without `IS_ROOTED` a path leads where it leads root, and the page acts for whom `rights.ts` says. When an earlier name is
 * missing, all of that is about this one.
 */
function sameUsers(f: Findings, looks: Looks, path: string, end: End): string | undefined {
  const found = foundBy(looks.wordForWord(bare(path), end))
  f.equal(`${path}, ${end}: what root finds`, found, looks.asRoot(path, end))
  const told = looks.wordForWord(path, end)
  if (typeof told !== "object") return undefined
  const { isShort, name, nameAt, owner, user } = told
  const upTo = isShort && nameAt !== undefined ? nameAt + name.length : path.length
  const want = looks.usersAt(path.slice(0, upTo), end).join(" ")
  f.equal(`${path}, ${end}: the users`, `${user} ${owner}`, want)
  return want
}
const KINDS: Readonly<Record<string, (told: Facts) => boolean>> = {
  "a file": ({ stat }) => stat !== undefined,
  "the last name is missing": ({ isShort, stat }) => stat === undefined && !isShort,
  "an earlier name is missing": ({ isShort }) => isShort,
  "a link says the name": ({ nameAt }) => nameAt === undefined,
  "a user, and root for the file": ({ owner, user }) => user !== owner,
  "a user": ({ user }) => user !== 0,
  "the name can't be changed": ({ mayChangeName }) => mayChangeName !== 0,
  "a text": ({ text }) => text !== "",
  "a volume in it": ({ hasVolumes }) => hasVolumes,
}
/** Root, root but not for the file, and a program. */
const USERS_TOLD = ["0 0", `0 ${USER}`, `${USER} ${USER}`]
const ERRNOS = [Errno.LOOP, Errno.ACCES, StoreErrno.XDEV, Errno.NOTDIR, Errno.BUSY]
function kindsOf(told: Facts | number): readonly string[] {
  if (typeof told === "number") return [`errno ${-told}`]
  return Object.keys(KINDS).filter((kind) => KINDS[kind]!(told))
}

const cases: Cases = {
  "Rust tells what TypeScript tells, wherever a path leads"(f) {
    const dice = new Dice(Number(process.env.SEED ?? 1))
    const said = new Map<string, number>()
    for (let i = 0; i < TREES; i++) {
      const h = new Hand(false)
      const looks = new Looks(h.world)
      const growth = GROWTHS[i % GROWTHS.length]!
      grow(h.world, dice, growth)
      mountIn(h.world, dice)
      plantIn(h.world, dice)
      // The first look makes the process that stands for the page.
      looks.inRust(looks.everywhere("/"))
      const before = copyOf(tablesOf(h.world))
      compare(f, looks, dice, growth, said)
      f.equal("changes", differences(before, copyOf(tablesOf(h.world)), true).join("; "), "")
      f.isWhole(h)
    }
    const counts = Array.from(said, ([what, times]) => `${what} ${times}`).toSorted()
    console.log(`   ${counts.join(", ")}`)
    const often = Object.keys(KINDS).concat(
      ERRNOS.map((errno) => `errno ${errno}`),
      USERS_TOLD.map((users) => `word for word: ${users}`),
    )
    for (const what of often) f.isTrue(`hardly ever: ${what}`, (said.get(what) ?? 0) >= SELDOM)
  },
  "every kind of file is told"(f) {
    const h = new Hand(false)
    const looks = new Looks(h.world)
    const { root } = h.world
    const mapped = "/open/mapped"
    root.put(mapped, new Uint8Array(DIRECT_PAGES * PAGE + 1), MODE)
    root.link("/etc/passwd", "/open/planted")
    for (const path of [
      "/",
      "",
      "/etc",
      "/etc/passwd",
      "/open/planted",
      mapped,
      "/bin/tool",
      "/dev/null",
      "/home/u/file",
      "/l2",
      `/open/${LONG}`,
      "/none",
      "/none/such",
      "/none/such/..",
      "/etc/passwd/x",
      "/open/new",
      `/open/${"x".repeat(256)}`,
      `/${"x".repeat(256)}/y`,
    ])
      for (const end of [End.FILE, End.ITSELF, End.NAME])
        for (const wants of ALL_TEXTS)
          same(
            f,
            looks,
            `${path.slice(0, 40)}, ${end}, ${wants}`,
            looks.everywhere(path, end, wants),
          )
    const local = looks.inRust(looks.everywhere(mapped))
    f.isTrue("a mapped file stays local", typeof local === "object" && local.stat?.aux === 0)
    const tool = looks.inRust(looks.everywhere("/bin/tool"))
    f.isTrue("a program of the system", typeof tool === "object" && tool.isOfImage)
    f.isTrue("what stands for it", typeof tool === "object" && tool.stat?.aux === 1)
    f.isWhole(h)
  },
  "a terminal says itself whose it is, and is found again by the number of its node"(f) {
    const h = new Hand(false)
    const looks = new Looks(h.world)
    const program = withTerminals(f, h)
    const { slot } = program.by!
    for (const path of [CONSOLE_NAME, "/dev/tty", "/dev/ptmx", "/dev/pts/ptmx"])
      same(f, looks, `${path} without a terminal`, looks.everywhere(path))
    const [first, second] = [looks.everywhere(FIRST_SIDE), looks.everywhere(SECOND_SIDE)]
    f.equal("no terminal", looks.inRust(first), -Errno.NOENT)
    f.isTrue("the page's terminal", makeForPage(h.world.kernel, slot) >= 0)
    h.world.kernel.beFirst(slot)
    h.world.kernel.setProc(slot, P.Uid, USER)
    const [master, side] = program.terminal(PtyFlag.NOCTTY)
    const byName = program.open(SECOND_SIDE, 0, 0, Open.PATH)
    f.equal("only its name is open", byName, 0)
    const name = program.opened!
    for (const [asking, uid] of [
      [looks.everywhere(CONSOLE_NAME), 0],
      [first, 0],
      [second, USER],
    ] as const) {
      const { path } = asking
      const node = looks.inTypeScript(asking)
      if (typeof node === "number" || !node.stat) return f.equal(path, node, "a file")
      const stat = { ...node.stat, ...OF_TERMINALS, uid }
      const told = looks.inRust(asking)
      f.equal(path, unlike(told, { ...node, stat }), "")
    }
    const [found, held] = [looks.inRust(second), looks.open(slot, name, FactsText.LINK)]
    const statOf = (told: Told): string => JSON.stringify(typeof told === "object" && told.stat)
    f.equal("the name that is open", statOf(held), statOf(found))
    for (const [what, fd] of Object.entries({ "a side": side, "a master": master }))
      f.equal(what, looks.open(slot, fd, FactsText.LINK), -StoreErrno.XDEV)
    f.equal("close the master", program.close(master), 0)
    f.equal("without its master", looks.inRust(second), -Errno.NOENT)
    f.equal("the open name of it", looks.open(slot, name, FactsText.LINK), -Errno.NOENT)
    f.isWhole(h)
  },
  "without a rooted folder the page is root only where the path leads word for word"(f) {
    const h = new Hand(false)
    const looks = new Looks(h.world)
    const { files } = looks
    files.actFor(0, 0)
    f.equal("a link of root", files.symlink("/etc", ROOT_INO, "/x"), 0)
    files.link(ROOT_INO, "/etc/passwd", ROOT_INO, "/open/planted")
    for (const [path, users] of Object.entries({
      "/etc/passwd": "0 0",
      "/etc/none": "0 0",
      "/etc/../etc/./passwd": "0 0",
      "/open/planted": `0 ${USER}`,
      "/x": `0 ${USER}`,
      "/x/passwd": `${USER} ${USER}`,
      "/x/none": `${USER} ${USER}`,
      "/x/..": `${USER} ${USER}`,
      "/none/such": "0 0",
      "/etc/none/such": "0 0",
      "/x/none/such": `${USER} ${USER}`,
      "/home/u/file": "0 0",
      "/": "0 0",
    }))
      for (const end of [End.ITSELF, End.NAME])
        f.equal(`${path}, ${end}`, sameUsers(f, looks, path, end), users)
    f.equal("behind it", sameUsers(f, looks, "/x", End.FILE), `${USER} ${USER}`)
    f.isWhole(h)
  },
  "links lead the page where they lead root, also to what no program may see"(f) {
    const h = new Hand(false)
    const looks = new Looks(h.world)
    const { files } = looks
    files.actFor(0, 0)
    files.mkdir(ROOT_INO, "/closed", 0o700)
    files.putNow("/closed/file", TEXT, 0o600)
    for (const [path, target] of Object.entries({
      "/way": "/closed",
      "/last": "/closed/file",
      "/last-of-two": "/last",
      "/top": "/",
      "/to-none": "/closed/none",
      "/short": "/closed/none/x",
      "/slash": "/closed/file/",
    }))
      f.equal(path, files.symlink(target, ROOT_INO, path), 0)
    const paths = [
      "/way/file",
      "/last",
      "/last-of-two",
      "/top/last",
      "/to-none",
      "/short",
      "/slash",
    ]
    for (const path of paths) f.equal(path, sameUsers(f, looks, path, End.FILE), `${USER} ${USER}`)
    f.equal("a file", looks.asRoot("/last-of-two", End.FILE), 0)
    f.isWhole(h)
  },
  "a link's text and a path may be as long as they can be"(f) {
    const h = new Hand(false)
    const looks = new Looks(h.world)
    const { by } = h.world
    const { task } = h.as(ROOT)
    const long = `${"y".repeat(200)}/`.repeat(21).slice(0, AREA.LONGEST_PATH)
    f.equal("the link", by.symlink(task, long, AT_CWD, "/long"), 0)
    const told = same(f, looks, "the longest link", looks.everywhere("/long", End.ITSELF))
    f.equal("its text", typeof told === "object" && told.text, long)
    same(f, looks, "where it leads", looks.everywhere("/long"))
    const dots = "./".repeat(AREA.LONGEST_PATH / 2)
    same(f, looks, "the longest path", looks.everywhere(`${dots}l`))
    // Deeper than any path can name it at once.
    let above = h.open("/")
    const name = "z".repeat(255)
    for (let depth = 0; depth < 34; depth++) {
      f.equal("a directory", by.mkdir(task, above, name, MODE), 0)
      const fd = h.open(name, { dir: above })
      by.close(task, above)
      above = fd
    }
    const deepest = by.fstat(task, above)
    if (typeof deepest === "number") throw new Error(`the deepest directory: ${deepest}`)
    const row = h.world.rowOf(deepest)
    by.close(task, above)
    const deep = { row, ino: 0, links: Links.FOLLOWED, user: 0 }
    const asking = { start: deep, path: "", end: End.FILE, wants: FactsText.PATH }
    f.equal("a path that is too long", looks.inRust(asking), -StoreErrno.NAMETOOLONG)
    const longer = looks.everywhere("x".repeat(AREA.LONGEST_PATH + 1))
    f.equal("one that no call can take", looks.inRust(longer), -StoreErrno.NAMETOOLONG)
    f.equal(
      "its place",
      looks.inRust({ ...asking, wants: FactsText.PLACE }),
      -StoreErrno.NAMETOOLONG,
    )
    for (const wants of [FactsText.LINK, FactsText.VOLUMES])
      same(f, looks, `without it, ${wants}`, { ...asking, wants })
    // Only of a directory the page wants to know where it is.
    same(f, looks, "nothing in it", { ...asking, path: "file", wants: FactsText.PLACE })
    f.isWhole(h)
  },
  "a volume that is ending is in no directory any more"(f) {
    const h = new Hand(false)
    const looks = new Looks(h.world)
    const { root } = h.world
    const [ABOVE, PLACE] = ["/above", "/above/place"] as const
    for (const path of [ABOVE, PLACE]) root.mkdir(path)
    const both = { ABOVE, PLACE }
    const isSeen = (when: string, wanted: boolean): void => {
      for (const [name, path] of Object.entries(both)) {
        const what = `${name} ${when}`
        const told = same(f, looks, what, looks.everywhere(path, End.FILE, FactsText.VOLUMES))
        f.equal(what, typeof told === "object" && told.hasVolumes, wanted)
      }
      const fd = h.open(ABOVE)
      const open = looks.open(h.task.slot, fd, FactsText.VOLUMES)
      f.equal(`open ${when}`, typeof open === "object" && open.hasVolumes, wanted)
      f.equal(`closed ${when}`, h.world.by.close(h.task, fd), 0)
    }
    const beside = { acts: ActsAs.Itself }
    isSeen("before", false)
    const volume = looks.core.needing(beside, (rust) => rust.tryMount(PLACE, 0o755, 10))
    f.isTrue("a volume", volume > 0)
    isSeen("with it", true)
    // Its files are still there, and its top says where it was. Only a call of its own frees them.
    f.equal(
      "the end",
      looks.core.needing(beside, (rust) => rust.tryUnmount(PLACE)),
      0,
    )
    isSeen("after it", false)
    f.equal("the directory goes", root.rmdir(PLACE), 0)
    isSeen("without the directory", false)
    f.isWhole(h)
  },
  "an open link reports its own text without following it"(f) {
    const h = new Hand(false)
    const looks = new Looks(h.world)
    const fd = h.open("/l2", { nofollow: true, flags: Open.PATH })
    const told = looks.open(h.task.slot, fd, FactsText.LINK)
    f.equal("the relative target", typeof told === "object" ? told.text : told, "l1")
    f.equal("close the link", h.world.by.close(h.task, fd), 0)
    f.isWhole(h)
  },
  "an open file is told of without a name"(f) {
    const h = new Hand(false)
    h.addProc()
    const looks = new Looks(h.world)
    const { slot } = h.task
    const { by } = h.world
    for (const path of ["/etc/passwd", "/etc", "/bin/tool", "/dev/null", "/home/u/file"]) {
      const fd = h.open(path)
      const stat = newStat()
      f.equal(`${path} is open`, looks.files.fstat(looks.core.handleOf(slot, fd), stat), 0)
      const want: Facts = {
        stat: looks.plain(stat),
        isOfImage: path === "/bin/tool",
        directory: 0,
        directoryIno: 0,
        name: "",
        nameAt: undefined,
        hasSlash: false,
        isShort: false,
        canComeLater: false,
        hasVolumes: false,
        user: 0,
        owner: 0,
        mayChangeName: 0,
        moved: looks.files.w[Head.MOVED]!,
        text: "",
      }
      f.equal(path, lineOf(looks.open(slot, fd, FactsText.LINK)), lineOf(want))
      const isDirectory = stat.type === FileType.DIR
      const withPath = isDirectory ? { ...want, text: path } : -Errno.NOTDIR
      f.equal(`the path of ${path}`, lineOf(looks.open(slot, fd, FactsText.PATH)), lineOf(withPath))
      by.close(h.task, fd)
    }
    f.equal("nothing open", looks.open(slot, 99, FactsText.LINK), -Errno.BADF)
    const computed = h.open("/proc/uptime")
    f.equal("a file of /proc", looks.open(slot, computed, FactsText.LINK), -StoreErrno.XDEV)
    by.close(h.task, computed)
    const own = `/proc/${h.world.kernel.proc(slot, P.Pid)}`
    for (const [path, want] of Object.entries({
      "/proc": "/proc",
      "/proc/self": own,
      "/proc/self/fd": `${own}/fd`,
      "/proc/uptime": "/proc/uptime",
    })) {
      const fd = h.open(path)
      const told = looks.open(slot, fd, FactsText.PATH)
      f.equal(`the path of ${path}`, typeof told === "object" ? told.text : told, want)
      by.close(h.task, fd)
    }
    by.pipe(h.task, 0)
    f.equal("a pipe", looks.open(slot, 0, FactsText.LINK), -StoreErrno.XDEV)
    f.isWhole(h)
  },
  "no path leads into /proc, and a removed directory has none"(f) {
    const h = new Hand(false)
    h.addProc()
    const looks = new Looks(h.world)
    const own: ReadonlySet<string> = new Set(["/proc", "/proc/", "/proc/."])
    for (const path of [...own, "/proc/uptime", "/proc/self/exe", "/proc/.."])
      for (const end of [End.FILE, End.ITSELF])
        f.equal(
          `${path}, ${end}`,
          typeof looks.inRust(looks.everywhere(path, end)) === "object",
          own.has(path),
        )
    const here = {
      start: startAt(looks.stat("/proc")),
      path: ".",
      end: End.FILE,
      wants: FactsText.PATH,
    }
    const place = looks.inRust(here)
    f.equal("where /proc itself is", typeof place === "object" && place.text, "/proc")
    f.equal("a file in it", looks.inRust(looks.everywhere("/proc/uptime")), -StoreErrno.XDEV)
    const { root } = h.world
    root.mkdir("/gone")
    const fd = h.open("/gone")
    const { ino, row, volume } = looks.stat("/gone")
    root.rmdir("/gone")
    const start = { row, ino, volume, links: Links.FOLLOWED, user: 0 }
    const asking = { start, path: "", end: End.FILE, wants: FactsText.PATH }
    f.equal("its path", looks.inRust(asking), -Errno.NOENT)
    for (const path of ["", "x", "x/y"])
      for (const wants of ALL_TEXTS)
        same(f, looks, `"${path}" in it, ${wants}`, { ...asking, path, wants })
    h.world.by.close(h.task, fd)
    f.isWhole(h)
  },
  "the page has to look again when a name has moved"(f) {
    const h = new Hand(false)
    const looks = new Looks(h.world)
    const { root, store } = h.world
    for (const path of [TOP, "/elsewhere"]) root.mkdir(path)
    root.put(`${TOP}/file`, TEXT, MODE)
    const start = { ...startAt(looks.stat(TOP)), keepsName: true }
    const asking = { start, path: "file", end: End.FILE, wants: FactsText.LINK }
    const how = howOf(start, End.FILE) | PathHow.KEEPS_NAME
    const moved = store[Head.MOVED]!
    const asked = { rooted: { how, moved } }
    f.equal("as before", typeof looks.inRust(asking, asked), "object")
    root.rename("/elsewhere", "/there")
    f.equal("something has moved", looks.inRust(asking, asked), -Errno.AGAIN)
    f.equal("since a new look", typeof looks.inRust(asking), "object")
    f.isWhole(h)
  },
  "a name that the page can bring is missing, and nobody is asked for it"(f) {
    const h = new Hand(false)
    const looks = new Looks(h.world)
    h.world.root.awaitNames("/open")
    for (const path of ["/open/later", "/open/later/x", "/open/a"]) {
      const told = looks.inRust(looks.everywhere(path))
      f.isTrue(`${path}: it can come`, typeof told === "object" && told.canComeLater)
      f.equal(path, typeof told === "object" && told.name, path.split("/")[2])
      same(f, looks, `${path} in both`, looks.everywhere(path))
    }
    f.isWhole(h)
  },
  "a link that is broken tells no name that an earlier path has missed"(f) {
    const looks = new Looks(new Hand(false).world)
    const { files } = looks
    files.actFor(0, 0)
    files.symlink("/etc", ROOT_INO, "/broken")
    const { row } = looks.link("/broken")
    const missed = looks.inRust(looks.everywhere("/none/x"))
    f.isTrue("a name is missing", typeof missed === "object" && missed.isShort)
    // Its size is no number then.
    files.w[files.at.inode + row * InodeField.WORDS + InodeField.SIZE + 1] = -1
    f.equal("the link", looks.inRust(looks.everywhere("/broken/x")), -Errno.NOENT)
  },
  "what only the disk has is asked for first"(f) {
    const disks: NearDisk[] = []
    const world = worldOn(
      (memory, at) => void disks.push(new NearDisk(memory, at, false, new MemoryFile())),
    )
    const near = disks[0]!
    const looks = new Looks(world)
    let waits = 0
    const patient = (asking: Asking): Told => {
      for (let tries = 0; tries < MOST_TRIES; tries++) {
        const told = looks.inRust(asking)
        if (told !== Answer.NEEDS) return told
        askDisk(looks, tries)
        near.disk.serveLoads()
        waits++
      }
      return Answer.NEEDS
    }
    for (const path of ["/home/u/pub/deep/er", "/homel/file", "/open/none", "/home/u/none/x"]) {
      near.forget()
      const asking = looks.everywhere(path, End.FILE, FactsText.PATH)
      const told = patient(asking)
      f.equal(path, lineOf(told), lineOf(looks.inTypeScript(asking)))
    }
    f.isTrue(`it waited ${waits} times`, waits > 4)
    near.end()
  },
  "all that is told is of one moment"(f) {
    for (let at = 0; ; at++) {
      const h = new Hand(false)
      const { world } = h
      const others = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
      let left = Infinity
      const looks = new Looks(world, () => {
        if (left === Infinity || left < 0 || others.lockHolder !== 0 || left-- > 0) return
        replace(others)
      })
      prepare(others)
      const asking = looks.everywhere("/turn/it", End.ITSELF)
      const before = lineOf(looks.inTypeScript(asking))
      left = at
      const told = lineOf(looks.inRust(asking))
      const isDisturbed = left < 0
      left = Infinity
      const after = lineOf(looks.inTypeScript(asking))
      f.isTrue(`at ${at}: ${told}`, told === before || told === after)
      if (!isDisturbed) return void f.isTrue(`only ${at} moments`, at > 1)
      f.isTrue("somebody has replaced it", before !== after)
    }
  },
}
/** A program, and the names that a system has in `/dev`. */
function withTerminals(f: Findings, h: Hand): Program {
  h.addProc()
  const { files } = h.world
  for (const [what, make] of devices(files)) f.equal(`make ${what}`, make(), 0)
  f.equal(`make ${CONSOLE_NAME}`, files.device(CONSOLE_NAME, CONSOLE), 0)
  const program = new Program(h)
  program.by = childOf(h, h.task, WORKER)
  return program
}
/** As a program does that puts a file of the system where the page looks for one of its own. */
function plantIn({ root }: World, dice: Dice): void {
  for (let i = 0; i < 5; i++) root.link("/etc/passwd", `${TOP}/${pathBy(dice, 2)}`)
}
/** The page makes such a file, and somebody replaces it with one of which nothing is the same. */
function prepare({ root }: World): void {
  root.mkdir("/turn")
  root.put("/turn/it", TEXT, MODE)
  root.symlink("/where/it/leads", "/turn/next")
}
function replace({ root }: World): void {
  root.rename("/turn/next", "/turn/it")
  root.chmod("/turn", 0o777)
}
function askDisk({ core }: Looks, asked: number): void {
  core.make(PAGE_ITSELF, (_, rust, process) => {
    const { ask_disk: ask } = rust.kernel as unknown as AsksDisk
    ask(rust.caller(process), asked)
    return 0
  })
}
interface AsksDisk {
  ask_disk(caller: number, asked: number): bigint
}

const isChecked = process.env.LAB_CORE === Core.CHECKED
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, (name) => NEEDS_STEPS.has(name) && !isChecked)
