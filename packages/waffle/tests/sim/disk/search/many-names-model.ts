/** What programs know of a volume: a tree of folders. It never asks the volume, and doesn't know which names are in memory. */
import { Errno } from "../../../../kernel/tables/files.ts"

/** What a file says that nobody has written to. */
const EMPTY = 0
/** One volume is on the disk, and the other one in memory. */
export const Place = { DISK: "disk", MEMORY: "memory" } as const
export type Place = (typeof Place)[keyof typeof Place]

export class FileNode {
  value = EMPTY
  /** The folder of each of its names. */
  readonly homes: FolderNode[] = []
  constructor(readonly place: Place) {}
}
/** These come first in every folder, and no change of it has such a number. */
const DOTS = [
  [".", -1],
  ["..", 0],
] as const
/** Somebody lists a folder in parts. */
export class Listing {
  /** Where the next name is found, as the last answer says it. */
  cookie = 0
  /** The number of the last name that came. */
  private last = -Infinity
  private readonly begun: number
  constructor(readonly folder: FolderNode) {
    this.begun = folder.changes
  }
  get hasChanged(): boolean {
    return this.folder.changes !== this.begun
  }
  /** The disk can finish a part before another program changes the folder, but deliver it later. */
  part(
    most: number,
    before: ReadonlyMap<string, number>,
    actual: readonly string[],
  ): readonly string[] {
    const last = this.last
    const current = this.goOn(most)
    if (current.length === actual.length && current.every((name, i) => name === actual[i]))
      return current
    this.last = last
    return this.goOn(most, before)
  }
  /** What the next part has to be: at most so many of the names that are there now and came behind the last one. */
  goOn(
    most: number,
    numbers: ReadonlyMap<string, number> = this.folder.numbers,
  ): readonly string[] {
    const all: readonly (readonly [string, number])[] = [...DOTS, ...numbers]
    const part = all.filter(([, number]) => number > this.last).slice(0, most)
    this.last = part.at(-1)?.[1] ?? this.last
    return part.map(([name]) => name).filter(isOwn)
  }
}
/** Nobody has made these, and the model doesn't have them. */
export const isOwn = (name: string): boolean => name !== "." && name !== ".."

export class FolderNode {
  readonly names = new Map<string, Node>()
  /** How often a name has come or gone. */
  changes = 0
  /** The change with which each name came. A folder is listed in this order. */
  readonly numbers = new Map<string, number>()
  /** The top of a volume that hides this folder. */
  cover: FolderNode | undefined
  isRemoved = false
  constructor(
    readonly place: Place,
    /** The one that it was made in, or is in now. The top folder has none. */
    public parent: FolderNode | undefined,
  ) {}
  put(name: string, node: Node): void {
    this.names.set(name, node)
    this.numbers.set(name, ++this.changes)
    if (node instanceof FileNode) node.homes.push(this)
  }
  take(name: string): void {
    const node = this.names.get(name)
    this.names.delete(name)
    this.numbers.delete(name)
    this.changes++
    if (node instanceof FileNode) node.homes.splice(node.homes.indexOf(this), 1)
  }
}
export type Node = FileNode | FolderNode

/** What a call has to answer, and what is different once it has answered 0. */
export interface Expected {
  readonly errno: number
  /** The folders whose names it needs. */
  readonly needs: readonly FolderNode[]
  /** Where the file or folder is that it makes. That needs a row. */
  readonly makesIn?: Place | undefined
  /** It needs room on the disk. */
  readonly grows?: boolean
  /** What the disk does not have any more as it is then. */
  readonly changes?: readonly Node[]
  readonly apply: () => void
}
interface Found {
  /** 0 when there is such a folder. */
  readonly errno: number
  readonly folder: FolderNode | undefined
  readonly needs: readonly FolderNode[]
}
const nothing = (): void => {}
const refused = (errno: number, needs: readonly FolderNode[]): Expected => ({
  errno: -errno,
  needs,
  apply: nothing,
})

const partsOf = (path: string): readonly string[] => path.split("/").filter((part) => part !== "")
const shown = (folder: FolderNode): FolderNode => folder.cover ?? folder
/** From this folder up to the top one. */
export function above(folder: FolderNode): readonly FolderNode[] {
  const all: FolderNode[] = []
  for (let next: FolderNode | undefined = folder; next; next = next.parent) all.push(next)
  return all
}
const textOf = (node: Node): string =>
  node instanceof FileNode ? `says ${node.value}, ${node.homes.length} names` : "folder"
/** What a change of a folder needs on the disk. What is only in memory needs nothing there. */
const growsIn = ({ place }: FolderNode): boolean => place === Place.DISK

export class Names {
  private text: string | undefined
  constructor(readonly top = new FolderNode(Place.DISK, undefined)) {}

  // ---- Where something is ----

  folderAt(path: string): Found {
    let folder = this.top
    const needs: FolderNode[] = []
    for (const part of partsOf(path)) {
      needs.push(folder)
      const next = folder.names.get(part)
      if (!next) return { errno: Errno.NOENT, folder: undefined, needs }
      if (next instanceof FileNode) return { errno: Errno.NOTDIR, folder: undefined, needs }
      folder = shown(next)
    }
    return { errno: 0, folder, needs }
  }
  /** The file or folder itself, also one that is hidden. */
  nodeAt(folder: string, name: string): { node: Node | undefined; expected: Expected } {
    const at = this.folderAt(folder)
    if (!at.folder) return { node: undefined, expected: refused(at.errno, at.needs) }
    const needs = at.needs.concat(at.folder)
    const node = at.folder.names.get(name)
    if (!node) return { node, expected: refused(Errno.NOENT, needs) }
    return { node, expected: { errno: 0, needs, apply: nothing } }
  }

  /** What whoever opens it gets. That is the top of a volume where one is mounted. */
  shownAt(folder: string, name: string): Node | undefined {
    const { node } = this.nodeAt(folder, name)
    return node instanceof FolderNode ? shown(node) : node
  }

  // ---- What a call does ----

  /** A file is opened to write, and made when there is none. */
  make(folder: string, name: string): Expected {
    const { node, expected } = this.nodeAt(folder, name)
    if (node instanceof FolderNode) return refused(Errno.ISDIR, expected.needs)
    const { folder: parent } = this.folderAt(folder)
    if (node || !parent) return expected
    const file = new FileNode(parent.place)
    const apply = (): void => parent.put(name, file)
    return { ...madeIn(parent, expected.needs, file), apply }
  }
  makeFolder(folder: string, name: string): Expected {
    const { node, expected } = this.nodeAt(folder, name)
    if (node) return refused(Errno.EXIST, expected.needs)
    const { folder: parent } = this.folderAt(folder)
    if (!parent) return expected
    const child = new FolderNode(parent.place, parent)
    const apply = (): void => parent.put(name, child)
    return { ...madeIn(parent, expected.needs, child), apply }
  }
  remove(folder: string, name: string): Expected {
    const { node, expected } = this.nodeAt(folder, name)
    if (!node) return expected
    if (node instanceof FolderNode) return refused(Errno.ISDIR, expected.needs)
    const parent = this.folderAt(folder).folder!
    return { ...expected, changes: [parent, node], apply: () => parent.take(name) }
  }
  removeFolder(folder: string, name: string): Expected {
    const { node, expected } = this.nodeAt(folder, name)
    if (!node) return expected
    if (node instanceof FileNode) return refused(Errno.NOTDIR, expected.needs)
    if (node.cover) return refused(Errno.BUSY, expected.needs)
    if (node.names.size > 0) return refused(Errno.NOTEMPTY, expected.needs)
    const parent = this.folderAt(folder).folder!
    const apply = (): void => {
      parent.take(name)
      node.isRemoved = true
    }
    return { ...expected, changes: [parent, node], apply }
  }
  link(folder: string, name: string, toFolder: string, toName: string): Expected {
    const from = this.nodeAt(folder, name)
    if (!from.node) return from.expected
    // What is mounted there, and not what that hides.
    const node = this.shownAt(folder, name)!
    const to = this.nodeAt(toFolder, toName)
    const needs = from.expected.needs.concat(to.expected.needs)
    const { folder: parent, errno } = this.folderAt(toFolder)
    if (!parent) return refused(errno, needs)
    if (to.node) return refused(Errno.EXIST, needs)
    if (parent.place !== node.place) return refused(Errno.XDEV, needs)
    if (node instanceof FolderNode) return refused(Errno.PERM, needs)
    const apply = (): void => parent.put(toName, node)
    return { errno: 0, needs, grows: growsIn(parent), changes: [parent, node], apply }
  }
  rename(folder: string, name: string, toFolder: string, toName: string): Expected {
    const from = this.nodeAt(folder, name)
    const { folder: old } = this.folderAt(folder)
    if (!old) return from.expected
    const { node } = from
    const { folder: parent, errno, needs: way } = this.folderAt(toFolder)
    const first = from.expected.needs.concat(way)
    if (!parent) return refused(errno, first)
    if (old.place !== parent.place) return refused(Errno.XDEV, first)
    if (!node) return refused(-from.expected.errno, first)
    const to = this.nodeAt(toFolder, toName)
    const needs = first.concat(parent)
    const wrong = whyNotOver(node, old, to.node, parent)
    if (wrong !== 0) return refused(wrong, needs)
    const apply = (): void => {
      if (node === to.node) return
      if (to.node instanceof FolderNode) to.node.isRemoved = true
      old.take(name)
      if (to.node) parent.take(toName)
      parent.put(toName, node)
      if (node instanceof FolderNode) node.parent = parent
    }
    const changes = [old, parent, node].concat(to.node ?? [])
    return { errno: 0, needs, changes, apply }
  }
  /** Everything in the volume in memory counts as one thing that is there or not. */
  mount(path: string): Expected {
    const { folder, errno, needs } = this.folderAt(path)
    if (!folder) return refused(errno, needs)
    // What is mounted there stays.
    if (this.coveredBy(folder)) return { errno: 0, needs, apply: nothing }
    const apply = (): void => {
      folder.cover = new FolderNode(Place.MEMORY, folder.parent)
    }
    return { errno: 0, needs, makesIn: Place.MEMORY, apply }
  }
  unmount(path: string, isBusy: (top: FolderNode) => boolean): Expected {
    const { folder, errno, needs } = this.folderAt(path)
    if (!folder) return refused(errno, needs)
    const covered = this.coveredBy(folder)
    if (!covered) return refused(Errno.INVAL, needs)
    if (isBusy(folder)) return refused(Errno.BUSY, needs)
    const apply = (): void => {
      covered.cover = undefined
    }
    return { errno: 0, needs, apply }
  }
  private coveredBy(top: FolderNode): FolderNode | undefined {
    const above = Array.from(top.parent?.names.values() ?? [])
    return above.find((node) => node instanceof FolderNode && node.cover === top) as
      | FolderNode
      | undefined
  }

  // ---- As it was at some time ----

  /** What is on the disk of it. Nobody has anything open there. */
  copy(): Names {
    const files = new Map<FileNode, FileNode>()
    const copyOf = (folder: FolderNode, parent: FolderNode | undefined): FolderNode => {
      const copy = new FolderNode(Place.DISK, parent)
      for (const [name, node] of folder.names)
        copy.put(name, node instanceof FolderNode ? copyOf(node, copy) : fileIn(files, node))
      return copy
    }
    return new Names(copyOf(this.top, undefined))
  }
  /** Every path on the disk with what is there, in order. Two volumes with the same text are the same. Only for one that changes no more. */
  get story(): string {
    this.text ??= storyOf(
      Array.from(everyNode(this.top, ""), ([path, place, node]) => ({
        path,
        place,
        text: textOf(node),
        file: node,
      })),
    )
    return this.text
  }
}
/** A file with several names is one file in the copy too. */
function fileIn(files: Map<FileNode, FileNode>, node: FileNode): FileNode {
  const known = files.get(node)
  if (known) return known
  const copy = new FileNode(Place.DISK)
  copy.value = node.value
  files.set(node, copy)
  return copy
}
function* everyNode(
  folder: FolderNode,
  path: string,
): Generator<readonly [path: string, place: number, node: Node]> {
  for (const [place, [name, node]] of Array.from(folder.names).entries()) {
    const at = `${path}/${name}`
    yield [at, place, node]
    if (node instanceof FolderNode) yield* everyNode(node, at)
  }
}
export interface Told {
  readonly path: string
  /** How many names come before it when somebody lists its folder. */
  readonly place: number
  readonly text: string
  /** The same for each name of a file, whatever stands for it. */
  readonly file: unknown
}
/** Each path in the order of the alphabet, with its place in its folder and the first path that leads to the same file. */
export function storyOf(entries: readonly Told[]): string {
  const firsts = new Map<unknown, string>()
  const lines: string[] = []
  for (const { path, place, text, file } of entries.toSorted((a, b) =>
    a.path < b.path ? -1 : 1,
  )) {
    const first = firsts.get(file) ?? path
    firsts.set(file, first)
    lines.push(`${path}: number ${place}, ${text}, first ${first}`)
  }
  return lines.join("\n")
}

/** What a call expects that makes something here. */
const madeIn = (parent: FolderNode, needs: readonly FolderNode[], child: Node) => ({
  errno: 0,
  needs,
  makesIn: parent.place,
  grows: growsIn(parent),
  changes: [parent, child],
})
/** Why `node` in `from` can't get the name that `old` has in `parent`, or 0. The core asks in the same order, which is that of Linux. */
function whyNotOver(
  node: Node,
  from: FolderNode,
  old: Node | undefined,
  parent: FolderNode,
): number {
  if (above(parent).some((folder) => folder === node)) return Errno.INVAL
  if (above(from).some((folder) => folder === old)) return Errno.NOTEMPTY
  if (node === old) return 0
  const isFolder = node instanceof FolderNode
  if (old instanceof FolderNode && !isFolder) return Errno.ISDIR
  if (old instanceof FileNode && isFolder) return Errno.NOTDIR
  if (isCovered(node) || isCovered(old)) return Errno.BUSY
  return old instanceof FolderNode && old.names.size > 0 ? Errno.NOTEMPTY : 0
}
const isCovered = (node: Node | undefined): boolean =>
  node instanceof FolderNode && node.cover !== undefined
