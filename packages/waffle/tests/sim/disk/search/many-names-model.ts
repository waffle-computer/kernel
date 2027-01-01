/** What programs know of a volume: a tree of folders. It never asks the volume, and doesn't know which names are in memory. */
import { Errno } from "../../../../kernel/tables/files.ts"

/** What a file says that nobody has written to. */
export const EMPTY = 0
/** One volume is on the disk, and the other one in memory. */
export const Place = { DISK: "disk", MEMORY: "memory" } as const
export type Place = (typeof Place)[keyof typeof Place]

export class FileNode {
  value = EMPTY
  /** The folder of each of its names. */
  readonly homes: FolderNode[] = []
  constructor(readonly place: Place) {}
}
/** What somebody has heard of a folder so far that lists it in parts. */
export class Listing {
  /** Where the next name is found. */
  cookie = 0
  hasChanged = false
  readonly heard = new Map<string, number>()
  /** There from the beginning on, without a break. */
  readonly steady: Set<string>
  /** There at some time. */
  readonly ever: Set<string>
  constructor(readonly folder: FolderNode) {
    this.steady = new Set(folder.names.keys())
    this.ever = new Set(folder.names.keys())
    folder.listings.add(this)
  }
  hear(name: string): void {
    this.heard.set(name, (this.heard.get(name) ?? 0) + 1)
  }
}
export class FolderNode {
  readonly names = new Map<string, Node>()
  /** The top of a volume that hides this folder. */
  cover: FolderNode | undefined
  isRemoved = false
  readonly listings = new Set<Listing>()
  constructor(
    readonly place: Place,
    /** The one that it was made in, or is in now. The top folder has none. */
    public parent: FolderNode | undefined,
  ) {}
  put(name: string, node: Node): void {
    this.names.set(name, node)
    if (node instanceof FileNode) node.homes.push(this)
    for (const listing of this.listings) {
      listing.hasChanged = true
      listing.ever.add(name)
    }
  }
  take(name: string): void {
    const node = this.names.get(name)
    this.names.delete(name)
    if (node instanceof FileNode) node.homes.splice(node.homes.indexOf(this), 1)
    for (const listing of this.listings) {
      listing.hasChanged = true
      listing.steady.delete(name)
    }
  }
}
export type Node = FileNode | FolderNode

/** What a call has to answer, and what is different once it has answered 0. */
export interface Expected {
  readonly errno: number
  /** The folders whose names it needs. */
  readonly needs: readonly FolderNode[]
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
    if (parent.isRemoved) return refused(Errno.NOENT, expected.needs)
    const apply = (): void => parent.put(name, new FileNode(parent.place))
    return { errno: 0, needs: expected.needs, apply }
  }
  makeFolder(folder: string, name: string): Expected {
    const { node, expected } = this.nodeAt(folder, name)
    if (node) return refused(Errno.EXIST, expected.needs)
    const { folder: parent } = this.folderAt(folder)
    if (!parent) return expected
    const apply = (): void => parent.put(name, new FolderNode(parent.place, parent))
    return { errno: 0, needs: expected.needs, apply }
  }
  remove(folder: string, name: string): Expected {
    const { node, expected } = this.nodeAt(folder, name)
    if (!node) return expected
    if (node instanceof FolderNode) return refused(Errno.ISDIR, expected.needs)
    return { ...expected, apply: () => this.folderAt(folder).folder!.take(name) }
  }
  removeFolder(folder: string, name: string): Expected {
    const { node, expected } = this.nodeAt(folder, name)
    if (!node) return expected
    if (node instanceof FileNode) return refused(Errno.NOTDIR, expected.needs)
    if (node.cover) return refused(Errno.BUSY, expected.needs)
    if (node.names.size > 0) return refused(Errno.NOTEMPTY, expected.needs)
    const apply = (): void => {
      this.folderAt(folder).folder!.take(name)
      node.isRemoved = true
    }
    return { ...expected, apply }
  }
  link(folder: string, name: string, toFolder: string, toName: string): Expected {
    const from = this.nodeAt(folder, name)
    const to = this.nodeAt(toFolder, toName)
    const needs = from.expected.needs.concat(to.expected.needs)
    const { node } = from
    if (!node) return refused(-from.expected.errno, needs)
    const { folder: parent, errno } = this.folderAt(toFolder)
    if (!parent) return refused(errno, needs)
    if (to.node) return refused(Errno.EXIST, needs)
    if (node instanceof FolderNode) return refused(Errno.PERM, needs)
    if (parent.place !== node.place) return refused(Errno.XDEV, needs)
    return { errno: 0, needs, apply: () => parent.put(toName, node) }
  }
  rename(folder: string, name: string, toFolder: string, toName: string): Expected {
    const from = this.nodeAt(folder, name)
    const to = this.nodeAt(toFolder, toName)
    const needs = from.expected.needs.concat(to.expected.needs)
    const { node } = from
    const { folder: parent, errno } = this.folderAt(toFolder)
    const { folder: old } = this.folderAt(folder)
    if (!old) return refused(-from.expected.errno, needs)
    if (!parent) return refused(errno, needs)
    if (old.place !== parent.place) return refused(Errno.XDEV, needs)
    if (!node) return refused(-from.expected.errno, needs)
    const wrong = whyNotOver(node, to.node, parent)
    if (wrong !== 0) return refused(wrong, needs)
    const apply = (): void => {
      if (node === to.node) return
      if (to.node instanceof FolderNode) to.node.isRemoved = true
      old.take(name)
      if (to.node) parent.take(toName)
      parent.put(toName, node)
      if (node instanceof FolderNode) node.parent = parent
    }
    return { errno: 0, needs, apply }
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
    return { errno: 0, needs, apply }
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
      Array.from(everyNode(this.top, ""), ([path, node]) => [path, textOf(node)]),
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
function* everyNode(folder: FolderNode, path: string): Generator<readonly [string, Node]> {
  for (const [name, node] of folder.names) {
    const at = `${path}/${name}`
    yield [at, node]
    if (node instanceof FolderNode) yield* everyNode(node, at)
  }
}
export const storyOf = (entries: readonly (readonly [path: string, text: string])[]): string =>
  entries
    .map(([path, text]) => `${path}: ${text}`)
    .toSorted()
    .join("\n")

/** Why this can't get the name that `old` has in `parent`, or 0. */
function whyNotOver(node: Node, old: Node | undefined, parent: FolderNode): number {
  if (node instanceof FileNode) {
    if (old instanceof FolderNode) return Errno.ISDIR
    return 0
  }
  if (node.cover) return Errno.BUSY
  if (node === old) return 0
  if (above(parent).includes(node)) return Errno.INVAL
  if (old instanceof FileNode) return Errno.NOTDIR
  if (old?.cover) return Errno.BUSY
  return old && old.names.size > 0 ? Errno.NOTEMPTY : 0
}
