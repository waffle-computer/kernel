/** What programs do with many names. Each act is a few calls, and others can have a turn whenever one of them waits for the disk. */
import { Errno, OpenFlag } from "../../../../kernel/tables/files.ts"
import { ALL_CHANGES } from "../../../../kernel/tables/watches.ts"
import type { CallsInRust, Listed } from "../../rust/volume-calls.ts"
import { NamesCheck, NamesWitness } from "./checks.ts"
import { NamesAct, pathOf, type PlainStep } from "./many-names-input.ts"
import {
  type Expected,
  FileNode,
  type FolderNode,
  isOwn,
  Listing,
  type Names,
  type Node,
  Place,
} from "./many-names-model.ts"
import { contentsOf, valueOf } from "./many-names-volume.ts"
import { fails } from "./referee.ts"
import type { Needs } from "./rows-needed.ts"

/** Each call is made until it has an answer, and that comes back. */
export type Doing = Generator<() => number, void, number>

const [FILE_MODE, FOLDER_MODE] = [0o644, 0o755] as const
/** Pages of a volume in memory. */
const MOUNT_PAGES = 64
/** In one step of a listing. */
const PARTS = [3, 20, 200] as const

interface Opened {
  readonly handle: number
  readonly node: Node
}
interface OpenListing {
  readonly handle: number
  readonly listing: Listing
}
/** One process, and all that it has. */
export class Program {
  isCalling = false
  /** An act that waits for the disk, and the call that it has to make again. */
  waiting: { readonly doing: Doing; readonly call: () => number } | undefined
  kept: Opened | undefined
  listing: OpenListing | undefined
  /** Open only until the act is over. */
  readonly brief = new Map<number, Node>()
  /** By the numbers of the watches. */
  readonly watched = new Map<number, Node>()
  /** What its call needs, as long as that has no answer. */
  needs: (() => Needs) | undefined
  /** There were too few rows for its call at some moment since that began. */
  hasLacked = false
  /** Files others held while its call waited. */
  readonly keptMeanwhile = new Set<Node>()
  constructor(
    readonly number: number,
    readonly calls: CallsInRust,
  ) {}
  /** What can't leave memory because of this program. */
  get uses(): readonly Node[] {
    return this.opened.concat(Array.from(this.watched.values()))
  }
  get opened(): readonly Node[] {
    const { brief, kept, listing } = this
    return Array.from(brief.values()).concat(
      kept ? [kept.node] : [],
      listing ? [listing.listing.folder] : [],
    )
  }
  /** Others call while this one does. Each may miss the rows that the other one has. */
  meets({ keptMeanwhile }: Program): void {
    for (const node of this.uses) keptMeanwhile.add(node)
  }
  /** Nothing that others have done so far matters to its next call. */
  forget(): void {
    this.hasLacked = false
    this.keptMeanwhile.clear()
  }
  /** It ends, also in the middle of an act. */
  end(): void {
    const { calls, kept, listing } = this
    if (this.waiting) calls.giveUp()
    this.waiting?.doing.return()
    this.waiting = undefined
    for (const handle of this.brief.keys()) calls.close(handle)
    for (const number of this.watched.keys()) calls.stopWatching(number)
    if (kept) calls.close(kept.handle)
    if (listing) calls.close(listing.handle)
    this.brief.clear()
    this.watched.clear()
    this.needs = undefined
    this.forget()
    this.kept = undefined
    this.listing = undefined
  }
}

/** Who knows what has to come out of a call. */
export interface Judge {
  /** Changes with every power cut. */
  readonly names: Names
  /** Whether a call has done what it should. It may also say that it can't be made now. Anything else is wrong. */
  agree(what: string, answer: number, expected: Expected): boolean
  /** What is on the disk from the next save on is different. */
  changed(what: readonly Node[]): void
  checked(check: string): void
  sometimes(witness: string): void
  /** Somebody uses a file of the volume in memory. */
  usesMount(): boolean
}

type Act = (program: Program, step: PlainStep) => Doing
export class Acts {
  private readonly acts: Readonly<Partial<Record<NamesAct, Act>>> = {
    [NamesAct.LOOK]: (program, step) => this.look(program, step),
    [NamesAct.WRITE]: (program, step) => this.write(program, step),
    [NamesAct.KEEP]: (program, step) => this.keep(program, step),
    [NamesAct.READ_KEPT]: (program) => this.readKept(program),
    [NamesAct.WATCH]: (program, step) => this.watch(program, step),
    [NamesAct.UNWATCH]: (program) => this.unwatch(program),
    [NamesAct.LIST]: (program, step) => this.list(program, step),
    [NamesAct.REMOVE]: (program, { act, folder, name }) => {
      const path = pathOf(folder, name)
      return this.change(
        program,
        `${act} ${path}`,
        () => program.calls.unlink(path),
        (names) => names.remove(folder, name),
      )
    },
    [NamesAct.RENAME]: (program, { act, folder, name, toFolder, toName }) => {
      const [path, to] = [pathOf(folder, name), pathOf(toFolder, toName)]
      return this.change(
        program,
        `${act} ${path} to ${to}`,
        () => program.calls.rename(path, to),
        (names) => names.rename(folder, name, toFolder, toName),
      )
    },
    [NamesAct.LINK]: (program, { act, folder, name, toFolder, toName }) => {
      const [path, to] = [pathOf(folder, name), pathOf(toFolder, toName)]
      return this.change(
        program,
        `${act} ${path} as ${to}`,
        () => program.calls.link(path, to),
        (names) => names.link(folder, name, toFolder, toName),
      )
    },
    [NamesAct.MAKE_FOLDER]: (program, { act, folder, name }) => {
      const path = pathOf(folder, name)
      return this.change(
        program,
        `${act} ${path}`,
        () => program.calls.mkdir(path, FOLDER_MODE),
        (names) => names.makeFolder(folder, name),
      )
    },
    [NamesAct.REMOVE_FOLDER]: (program, { act, folder, name }) => {
      const path = pathOf(folder, name)
      return this.change(
        program,
        `${act} ${path}`,
        () => program.calls.rmdir(path),
        (names) => names.removeFolder(folder, name),
      )
    },
    [NamesAct.MOUNT]: (program, { act, folder }) =>
      this.change(
        program,
        `${act} ${folder}`,
        () => program.calls.mount(folder, FOLDER_MODE, MOUNT_PAGES),
        (names) => names.mount(folder),
      ),
    [NamesAct.UNMOUNT]: (program, { act, folder }) =>
      this.change(
        program,
        `${act} ${folder}`,
        () => program.calls.unmount(folder),
        (names) => names.unmount(folder, () => this.judge.usesMount()),
      ),
  }
  constructor(private readonly judge: Judge) {}

  /** Nothing for an act of the disk. */
  of(program: Program, step: PlainStep): Doing | undefined {
    return this.acts[step.act]?.(program, step)
  }
  /** One call that changes names. */
  private *change(
    program: Program,
    what: string,
    call: () => number,
    expected: (names: Names) => Expected,
  ): Doing {
    const { judge } = this
    program.needs = () => expected(judge.names)
    const answer = yield call
    const wanted = expected(judge.names)
    if (judge.agree(what, answer, wanted)) judge.changed(wanted.changes ?? [])
  }

  private *look(program: Program, { folder, name }: PlainStep): Doing {
    const opened = yield* this.open(program, folder, name)
    if (!opened) return
    const { handle, node } = opened
    if (node instanceof FileNode) yield* this.read(program, opened)
    yield* this.close(program, handle)
  }
  private *write(program: Program, { folder, name, value }: PlainStep): Doing {
    const { judge } = this
    const { calls, brief } = program
    const path = pathOf(folder, name)
    program.needs = () => judge.names.make(folder, name)
    const handle = yield () => calls.open(path, OpenFlag.CREAT | OpenFlag.WRITE, FILE_MODE)
    const made = judge.names.make(folder, name)
    if (!judge.agree(`write ${path}`, handle, made)) return
    const { node } = judge.names.nodeAt(folder, name)
    if (!(node instanceof FileNode)) throw new Error(`${path} was opened and is no file`)
    brief.set(handle, node)
    judge.changed(made.changes ?? [])
    const bytes = contentsOf(value)
    const count = yield () => calls.write(handle, bytes, 0)
    const errno = count === bytes.length ? 0 : -Errno.IO
    const growing = { ...this.fine(), grows: node.place === Place.DISK }
    if (judge.agree(`write into ${path}`, count < 0 ? count : errno, growing)) {
      node.value = value
      judge.changed([node])
    }
    yield* this.close(program, handle)
  }
  /** A call that needs no names and no room, and has to work. */
  private fine(): Expected {
    return { errno: 0, needs: [], apply: () => {} }
  }

  private *open(
    program: Program,
    folder: string,
    name: string,
  ): Generator<() => number, Opened | undefined, number> {
    const { names } = this.judge
    const path = pathOf(folder, name)
    program.needs = () => this.judge.names.nodeAt(folder, name).expected
    const handle = yield () => program.calls.open(path, OpenFlag.READ, 0)
    const { expected } = names.nodeAt(folder, name)
    if (!this.judge.agree(`open ${path}`, handle, expected)) return undefined
    const node = names.shownAt(folder, name)!
    program.brief.set(handle, node)
    return { handle, node }
  }
  private *close({ calls, brief }: Program, handle: number): Doing {
    const errno = yield () => calls.close(handle)
    brief.delete(handle)
    this.judge.agree("close", errno, this.fine())
  }
  private *read({ calls }: Program, { handle, node }: Opened): Doing {
    if (!(node instanceof FileNode)) return
    const value = yield () => valueOf(calls, handle)
    if (!this.judge.agree("read", Math.min(value, 0), this.fine())) return
    if (value !== node.value)
      fails(
        NamesCheck.REPLIES,
        "a file says something else than was written",
        `${value}, not ${node.value}`,
      )
  }

  private *keep(program: Program, { folder, name }: PlainStep): Doing {
    const { kept } = program
    program.kept = undefined
    if (kept) {
      program.brief.set(kept.handle, kept.node)
      yield* this.close(program, kept.handle)
    }
    const opened = yield* this.open(program, folder, name)
    if (!opened) return
    program.brief.delete(opened.handle)
    program.kept = opened
  }
  private *readKept(program: Program): Doing {
    const { kept, calls } = program
    if (!kept) return
    const { node, handle } = kept
    if (node instanceof FileNode) return yield* this.read(program, kept)
    let found: readonly string[] = []
    program.needs = () => this.needing(node)
    const errno = yield () => {
      const names = calls.names(handle)
      if (typeof names === "number") return names
      found = names
      return 0
    }
    if (!this.judge.agree("list all", errno, this.needing(node))) return
    this.judge.checked(NamesCheck.LISTS)
    this.mustList(found, Array.from(node.names.keys()))
  }
  /** The names that are there, in the order in which they came. */
  private mustList(found: readonly string[], names: readonly string[]): void {
    const [listed, now] = [found.filter(isOwn), names].map((all) => all.join(" "))
    if (now !== listed)
      fails(NamesCheck.LISTS, "a folder lists other names than it has", `${listed}, not ${now}`)
  }
  private needing(folder: FolderNode): Expected {
    return { errno: 0, needs: [folder], apply: () => {} }
  }

  private *watch(program: Program, { folder, name }: PlainStep): Doing {
    const { calls, watched } = program
    const { names } = this.judge
    const path = pathOf(folder, name)
    program.needs = () => this.judge.names.nodeAt(folder, name).expected
    const number = yield () => calls.beginToWatch(path, ALL_CHANGES)
    if (!this.judge.agree(`watch ${path}`, number, names.nodeAt(folder, name).expected)) return
    watched.set(number, names.shownAt(folder, name)!)
  }
  private *unwatch({ calls, watched }: Program): Doing {
    for (const [number, node] of Array.from(watched)) {
      const errno = yield () => calls.stopWatching(number)
      watched.delete(number)
      // Nothing is left to watch of a file that is gone.
      const isGone = node instanceof FileNode ? node.homes.length === 0 : node.isRemoved
      const isOver = isGone || node.place === Place.MEMORY
      if (!isOver) this.judge.agree("stop watching", -Math.abs(errno), this.fine())
    }
  }

  private *list(program: Program, { folder, value }: PlainStep): Doing {
    program.listing ??= yield* this.beginToList(program, folder)
    const { listing: open, calls } = program
    if (!open) return
    const { handle, listing } = open
    const most = PARTS[value % PARTS.length]!
    const before = new Map(listing.folder.numbers)
    let part: readonly Listed[] = []
    let more = false
    program.needs = () => this.needing(listing.folder)
    const errno = yield () => {
      const names = calls.namesBehind(handle, listing.cookie, most)
      if (typeof names === "number") return names
      part = names.entries
      more = names.more
      return 0
    }
    if (!this.judge.agree("list some", errno, this.needing(listing.folder))) return
    listing.cookie = part.at(-1)?.cookie ?? listing.cookie
    this.judge.checked(NamesCheck.LISTS)
    const actual = part.map(({ name }) => name)
    // A full stage can contain fewer than `most` long names. A short final answer has to
    // account for everything that was there throughout the request.
    const expected = listing.part(more ? part.length : most, before, actual.filter(isOwn))
    this.mustList(actual, expected)
    if (more || part.length === most) return
    if (listing.hasChanged) this.judge.sometimes(NamesWitness.LISTED_CHANGES)
    program.listing = undefined
    program.brief.set(handle, listing.folder)
    yield* this.close(program, handle)
  }
  private *beginToList(
    program: Program,
    folder: string,
  ): Generator<() => number, OpenListing | undefined, number> {
    const { calls } = program
    program.needs = () => this.judge.names.folderAt(folder)
    const handle = yield () => calls.open(folder, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
    const found = this.judge.names.folderAt(folder)
    const expected = { ...this.fine(), errno: 0 - found.errno, needs: found.needs }
    if (!this.judge.agree(`open ${folder}`, handle, expected)) return undefined
    return { handle, listing: new Listing(found.folder!) }
  }
}
