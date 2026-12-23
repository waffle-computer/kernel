/**
 * The new file store behind today's `FilesystemDriver`, under the name of the driver it stands in for, so that main's
 * own filesystem tests run on it (`on-store.ts`). Only for that: it keeps in plain maps what the store does not have,
 * and each of those is marked "The store has no". What it cannot stand in for throws `ENOSYS`.
 */
import { BLOCK } from "../abi/calls.ts"
import { Files } from "../combined/files.ts"
import { kernelLayout, newMemory } from "../combined/kernel/memory.ts"
import { DentryField as D, DentryFlag, FIRST_VOLUME, Head, InodeField as I, type Layout, PAGE, PERMISSIONS } from "../files/src/shared/layout.ts"
import { TEXT_LIMIT } from "../files/src/shared/lookup.ts"
import { SharedStore } from "../files/src/shared/shared-store.ts"
import { Errno as StoreErrno, FileType, OpenFlag } from "../files/src/store.ts"
import { nsAt } from "../files/src/time.ts"
import { Waiter } from "../late/askings.ts"
import { hexOf } from "../late/source.ts"
import { NodeKinds } from "../../packages/waffle/core/node-kinds.js"
import { FileSeal, MEMFD_NAME_MAX } from "../../packages/waffle/core/wasi/memfd-seals.js"
import { bytesToKey, compareBytes, RetainedDirCursorTable, validateEntryName } from "../../packages/waffle/vfs/bytes.js"
import { allocateDeviceId } from "../../packages/waffle/vfs/device-ids.js"
import { Sha256Hasher } from "../../packages/waffle/vfs/diskfs/crc32.js"
import { Errno, VfsErrnoError } from "../../packages/waffle/vfs/errno.js"
import { FsMagic } from "../../packages/waffle/vfs/kernel/statfs.js"
import { assertUnsealedDirectory, assertUnsealedForContent } from "../../packages/waffle/vfs/permissions.js"
import { pendingBlocks, refusePending, verifyFill } from "../../packages/waffle/vfs/shared/pending.js"
import {
  applyNodeSeals, assertChmodAllowedBySeals, assertTmpfsPublishPreconditions, assertTruncateAllowedBySeals, assertWriteAllowedBySeals, getNodeSeals,
} from "../../packages/waffle/vfs/shared/tmpfs-shared.js"
import { assertValidRange, TmpfsBudget } from "../../packages/waffle/vfs/tmpfs-budget.js"
import {
  type AppliedMutation, type CallerContext, type ContentRoot, type DirectoryCursor, type DirectoryEntry, DriverKind, type EntryVersion,
  type FilesystemDriver, type InodeRecord, MutationKind, NAME_MAX, type NodeKind, type ParentLink, type PendingIdentity, type PreparedMutation,
} from "../../packages/waffle/vfs/types.js"

/** The disk has to answer within this time. */
const DISK_MS = 10_000
const PAUSE_MS = 1
const PAUSE = new Int32Array(new SharedArrayBuffer(4))
const SIZES = { rows: 8192, pages: 8192 }
/** Kinds the store has no number for yet. */
const SOCKET = 6
const KINDS: Record<number, NodeKind> = {
  [FileType.DIR]: NodeKinds.DIRECTORY, [FileType.FILE]: NodeKinds.FILE, [FileType.LINK]: NodeKinds.SYMLINK, [FileType.FIFO]: "fifo", [SOCKET]: "socket",
}
const TYPES: Record<string, number> = { directory: FileType.DIR, file: FileType.FILE, symlink: FileType.LINK, fifo: FileType.FIFO, socket: SOCKET }

/** The parts of the store that make up a change. */
interface Inside {
  readonly w: Int32Array
  readonly f: Float64Array
  begin(): void
  end(): number
  endAndDrop(ino: number): number
  abort(errno: number): number
  set(address: number, value: number): void
  setFloat(address: number, value: number): void
  /** The time of a change, and what follows it into the store. */
  takeTime(): void
  readonly latest: Int32Array
  setTime(address: number, time: Int32Array): void
  giveTime(address: number, ns: bigint | undefined): void
  /** The disk has to hear of it. */
  dirtyInode(ino: number): void
  dirtyDentry(d: number): void
  inode(ino: number): number
  openInode(record: number): void
  openNames(): void
  openMoved(): void
  touch(ino: number): void
  add(parent: number, type: number, mode: number): number
  attach(parent: number, ino: number): number
  detach(d: number): void
  unlinked(parent: number, ino: number): void
  newInode(type: number, mode: number, volume: number): number
  newHandle(ino: number, flags: number, owner: number): number
  slotOf(ino: number, index: number, make: boolean): number
  putSource(ino: number, source: Int32Array): boolean
}
/** What the store notes of a file beside its type and permissions, such as that it is a program of the system image. */
const NOTES = 0xffff & ~PERMISSIONS
/** What today's kernel keeps beside a file. The store has no versions, no identity that outlives a number, and no seals. */
interface Extra {
  readonly identity: string
  content: bigint
  metadata: bigint
  revision: bigint
  inodeSealed: boolean
  treeSealed: boolean
  readonly sealable: boolean
  fileSeals: number
  readonly memfdName: Uint8Array | undefined
  opens: number
  handle: number
}
interface Options {
  volumeId?: string; devId?: bigint; budget?: TmpfsBudget; rootMode?: number; uid?: number; gid?: number
  /** A volume that is all in memory already, instead of an empty file system. See `saved-volume.ts`. */
  saved?: Files | undefined
}
type Tx<K> = Extract<PreparedMutation, { kind: K }>
interface PublishOptions { mode?: number; uid?: number; gid?: number; exclusive?: boolean; expectEntry?: EntryVersion; ifSize?: bigint; ifSingleLink?: boolean; sealed?: boolean; fill?: PendingIdentity | undefined }

const text = (name: Uint8Array): string => {
  let out = ""
  for (const byte of name) out += String.fromCharCode(byte)
  return out
}
const bytesOf = (name: string): Uint8Array => Uint8Array.from(name, (char) => char.charCodeAt(0))
function fail(errno: number, message: string): never {
  throw new VfsErrnoError(errno as never, message)
}
/** The store answers with WASI's numbers, and today's drivers throw Linux's. */
const LINUX = new Map(Object.entries(StoreErrno).map(([name, number]) => [number as number, (Errno as Record<string, number>)[`E${name}`] ?? Errno.EIO]))
function emptyStore(): Files {
  const at = kernelLayout(SIZES)
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  return new Files(memory, at, 1)
}
const missing = (what: string) => (): never => fail(Errno.ENOSYS, `The new store has no ${what}`)

export class TmpfsDriver implements FilesystemDriver {
  readonly kind = DriverKind.TMPFS
  readonly volumeId: string
  readonly devId: bigint
  readonly rootInode = 1n
  readonly readOnlyDriver = false
  private readonly at: Layout
  private readonly store: Files
  private readonly in: Inside
  private readonly extras = new Map<number, Extra>()
  /** The store has no version of a name. */
  private readonly entries = new Map<string, bigint>()
  /** The store has no snapshot of a file: the bytes are copied. */
  private readonly revisions = new Map<bigint, { ino: number; bytes: Uint8Array }>()
  private readonly cursors = new RetainedDirCursorTable()
  private readonly prefix = crypto.randomUUID().replaceAll("-", "").slice(0, 16)
  private readonly budget: TmpfsBudget
  private generation = 1
  private entrySeq = 1n
  private token = 1n
  private seq = 0n
  private released = false

  constructor(options: Options = {}) {
    this.volumeId = options.volumeId ?? `tmpfs-${crypto.randomUUID()}`
    this.devId = options.devId ?? allocateDeviceId()
    this.budget = options.budget ?? new TmpfsBudget()
    this.store = options.saved ?? emptyStore()
    this.at = this.store.at
    this.in = this.store as unknown as Inside
    if (options.saved) {
      this.knowAll()
      return
    }
    const root = this.in.inode(1)
    this.in.w[root + I.MODE] = (FileType.DIR << 16) | ((options.rootMode ?? 0o755) & 0o7777)
    this.in.w[root + I.UID] = options.uid ?? 0
    this.in.w[root + I.GID] = options.gid ?? 0
    this.know(1)
  }

  // ---- Numbers, records and handles ----

  private knowAll(): void {
    this.know(1)
    // It gets longer while it is walked through.
    const directories = [1]
    for (const directory of directories) for (const { ino, kind } of this.list(directory)) {
      if (this.extras.has(Number(ino))) continue
      this.know(Number(ino))
      if (kind === NodeKinds.DIRECTORY) directories.push(Number(ino))
    }
  }
  private know(ino: number, more: Partial<Extra> = {}): Extra {
    const extra: Extra = {
      identity: `${this.volumeId}:${this.prefix}:${this.generation++}`, content: 1n, metadata: 1n, revision: 1n, inodeSealed: false, treeSealed: false,
      sealable: false, fileSeals: 0, memfdName: undefined, opens: 0, handle: 0, ...more,
    }
    this.extras.set(ino, extra)
    return extra
  }
  private field(ino: number, field: number): number {
    return this.in.w[this.in.inode(ino) + field]!
  }
  private real(ino: number, field: number): number {
    return this.in.f[(this.in.inode(ino) + field) >> 1]!
  }
  private typeOf(ino: number): number {
    return this.field(ino, I.MODE) >>> 16
  }
  private live(inode: bigint): number {
    const ino = Number(inode)
    if (this.released || !this.extras.has(ino)) fail(Errno.ENOENT, "Inode does not exist")
    return ino
  }
  private directory(inode: bigint): number {
    const ino = this.live(inode)
    if (this.typeOf(ino) !== FileType.DIR) fail(Errno.ENOTDIR, "Not a directory")
    return ino
  }
  /** A directory whose names may change. */
  private changeable(inode: bigint, forNew: boolean): number {
    const ino = this.directory(inode)
    if (forNew && this.field(ino, I.NLINK) === 0) fail(Errno.ENOENT, "Cannot modify an unlinked directory")
    assertUnsealedDirectory(this.record(ino))
    return ino
  }
  private time(ino: number, field: number): bigint {
    return nsAt(this.in.w, this.in.inode(ino) + field)
  }
  private record(ino: number): InodeRecord {
    const extra = this.extras.get(ino)!
    let pages = 0
    const size = this.real(ino, I.SIZE)
    // The store has no count of a file's pages. A file with more than 4,096 of them is taken as full.
    const span = Math.ceil(size / PAGE)
    const type = this.typeOf(ino)
    if (type === FileType.FILE && span <= 4096) for (let i = 0; i < span; i++) pages += this.pageAt(ino, i) !== 0 ? 1 : 0
    else if (type === FileType.FILE) pages = span
    const source = this.isLate(ino) ? this.store.sourceOf(ino) : undefined
    return {
      ino: BigInt(ino), dev: this.devId, kind: KINDS[type]!, mode: this.field(ino, I.MODE) & 0o7777, uid: this.field(ino, I.UID), gid: this.field(ino, I.GID),
      nlink: BigInt(this.field(ino, I.NLINK)), size: BigInt(size), blocks: source ? pendingBlocks(BigInt(size)) : BigInt(pages * (PAGE / 512)),
      ...(source && { pendingDigest: hexOf(source) }),
      atimeNs: this.time(ino, I.ATIME), mtimeNs: this.time(ino, I.MTIME), ctimeNs: this.time(ino, I.CTIME),
      fileIdentity: extra.identity, contentVersion: `${this.prefix}:c:${extra.content.toString(16)}`, metadataVersion: `${this.prefix}:m:${extra.metadata.toString(16)}`,
      dirRevision: extra.revision, inodeSealed: extra.inodeSealed, treeSealed: extra.treeSealed,
    }
  }
  /**
   * The store has only the size and the hash of this file, and today's kernel knows the same as a file that awaits its
   * content. So it finds what the new kernel has left like that, and brings the bytes before anybody reads them.
   */
  private isLate(ino: number): boolean {
    return this.typeOf(ino) === FileType.FILE && this.store.isElsewhere(ino)
  }
  private refuseLate(ino: number): void {
    if (this.isLate(ino)) refusePending()
  }
  private pageAt(ino: number, index: number): number {
    const slot = this.in.slotOf(ino, index, false)
    return slot === 0 ? 0 : this.in.w[slot]!
  }
  private openHandle(ino: number): number {
    this.in.begin()
    const handle = this.in.newHandle(ino, OpenFlag.READ | OpenFlag.WRITE, this.store.owner)
    if (handle === 0) return this.in.abort(0) || fail(Errno.ENFILE, "Too many open files")
    this.in.end()
    return handle
  }
  private using<T>(ino: number, body: (handle: number) => T): T {
    this.retain(ino)
    try {
      return body(this.extras.get(ino)!.handle)
    } finally {
      this.drop(ino)
    }
  }
  private retain(ino: number): void {
    const extra = this.extras.get(ino)!
    if (extra.opens === 0) extra.handle = this.openHandle(ino)
    extra.opens++
  }
  private drop(ino: number): void {
    const extra = this.extras.get(ino)
    if (!extra || extra.opens === 0 || --extra.opens > 0) return
    const gone = this.field(ino, I.NLINK) === 0
    this.store.close(extra.handle)
    extra.handle = 0
    if (gone) this.extras.delete(ino)
  }
  /** The store's answer to a call, or its error thrown. */
  private must(result: number): number {
    if (result < 0) fail(LINUX.get(-result) ?? Errno.EIO, `store: ${-result}`)
    return result
  }

  // ---- Reading ----

  /** Inside a change. */
  private noRoom(): never {
    this.in.abort(0)
    return fail(Errno.ENOSPC, "No room")
  }
  private findIn(parent: number, name: Uint8Array): number {
    if (name.length === 0 || name.length > NAME_MAX) return 0
    const { paths } = this.store
    paths.parent(paths.text, TEXT_LIMIT, parent, 0, paths.put(text(name)))
    const d = paths.entry(parent)
    return d <= 0 ? 0 : d
  }
  private childOf(d: number): number {
    return this.in.w[this.at.dentry + d * D.WORDS + D.CHILD]!
  }
  private entryVersion(parent: number, name: Uint8Array): string {
    return `${this.prefix}:e:${parent.toString(16)}:${(this.entries.get(`${parent}:${bytesToKey(name)}`) ?? 0n).toString(16)}`
  }
  private named(parent: number, name: Uint8Array): number {
    this.entries.set(`${parent}:${bytesToKey(name)}`, this.entrySeq++)
    return parent
  }
  async lookup(_context: CallerContext, directory: bigint, name: Uint8Array) {
    const parent = this.directory(directory)
    const d = this.findIn(parent, name)
    return d === 0 ? undefined : { inode: this.record(this.childOf(d)), entryVersion: this.entryVersion(parent, name) }
  }
  async getattr(_context: CallerContext, inode: bigint): Promise<InodeRecord> {
    return this.record(this.live(inode))
  }
  async readlink(_context: CallerContext, inode: bigint) {
    const ino = this.live(inode)
    if (this.typeOf(ino) !== FileType.LINK) fail(Errno.EINVAL, "Not a symlink")
    return { target: this.targetOf(ino), magicLink: false }
  }
  private targetOf(link: number): Uint8Array {
    const { paths } = this.store
    const length = paths.readLink(link)
    return new Uint8Array(paths.text.buffer, paths.text.byteOffset, length).slice()
  }
  async readRange(_context: CallerContext, inode: bigint, offset: bigint, into: Uint8Array): Promise<number> {
    const ino = this.live(inode)
    this.refuseLate(ino)
    if (this.typeOf(ino) === FileType.DIR) fail(Errno.EISDIR, "Is a directory")
    if (offset < 0n) fail(Errno.EINVAL, "Negative read offset")
    return this.using(ino, (handle) => this.must(this.store.read(handle, into, Number(offset))))
  }
  /**
   * The kernel above knows a file by its row, and asks for it by that number. The store's own number of a file is another
   * one once the volume was closed. A real step 2 has to give that one to programs, since a file keeps it.
   */
  private list(ino: number): DirectoryEntry[] {
    const out: DirectoryEntry[] = []
    this.using(ino, (handle) => this.store.readdir(handle, 2, (text, _, type) => {
      const name = bytesOf(text)
      return out.push({ name, ino: BigInt(this.childOf(this.findIn(ino, name))), kind: KINDS[type]! }) > 0
    }))
    return out.sort((a, b) => compareBytes(a.name, b.name))
  }
  async readDirectory(_context: CallerContext, inode: bigint, cursor: DirectoryCursor, limit: number) {
    const ino = this.directory(inode)
    return this.cursors.readPage(inode, cursor, limit, () => ({ entries: this.list(ino) }))
  }
  peekDirectory(inode: bigint, limit: number): readonly DirectoryEntry[] {
    return this.list(this.directory(inode)).slice(-limit)
  }
  closeDirectoryCursor(cursor: DirectoryCursor): void {
    this.cursors.close(cursor)
  }
  retainOpen(inode: bigint): void {
    if (this.extras.has(Number(inode))) this.retain(Number(inode))
  }
  releaseOpen(inode: bigint): void {
    if (!this.released) this.drop(Number(inode))
  }

  // ---- Revisions ----

  async captureRevision(_context: CallerContext, inode: bigint): Promise<ContentRoot> {
    const ino = this.live(inode)
    this.refuseLate(ino)
    if (this.typeOf(ino) !== FileType.FILE) fail(Errno.EISDIR, "Not a regular file")
    const { size, fileIdentity, contentVersion, metadataVersion } = this.record(ino)
    const bytes = new Uint8Array(Number(size))
    this.using(ino, (handle) => this.store.read(handle, bytes, 0))
    this.retain(ino)
    const revisionToken = this.token++
    this.revisions.set(revisionToken, { ino, bytes })
    return { inode, fileIdentity, contentVersion, metadataVersion, size, revisionToken }
  }
  async readPages(revision: ContentRoot, startPage: bigint, pageCount: number): Promise<readonly Uint8Array[]> {
    const held = this.revisions.get(revision.revisionToken)
    if (!held || BigInt(held.ino) !== revision.inode) fail(Errno.ESTALE, "Revision lease is not active")
    if (startPage < 0n || pageCount < 0) fail(Errno.EINVAL, "Invalid page range")
    return Array.from({ length: pageCount }, (_, i) => {
      const page = new Uint8Array(PAGE)
      const from = (Number(startPage) + i) * PAGE
      page.set(held!.bytes.subarray(from, from + PAGE))
      return page
    })
  }
  releaseRevision(revision: ContentRoot): void {
    const held = this.revisions.get(revision.revisionToken)
    if (!held) return
    this.revisions.delete(revision.revisionToken)
    this.drop(held.ino)
  }

  // ---- Where a file is ----

  private names(ino: number): ParentLink[] {
    const w = this.in.w
    const out: ParentLink[] = []
    for (let d = 1; d < w[Head.DENTRY_HIGH]!; d++) {
      const r = this.at.dentry + d * D.WORDS
      if (w[r + D.PARENT] === 0 || w[r + D.CHILD] !== ino || (w[r + D.LENGTH]! & DentryFlag.GONE) !== 0) continue
      out.push({ parent: BigInt(w[r + D.PARENT]!), name: bytesOf(this.store.nameOf(d)) })
    }
    return out
  }
  async getDirectoryParent(inode: bigint): Promise<ParentLink | undefined> {
    const ino = Number(inode)
    if (ino === 1 || !this.extras.has(ino) || this.typeOf(ino) !== FileType.DIR || this.field(ino, I.NLINK) === 0) return undefined
    return this.names(ino)[0]
  }
  getRemovedDirectoryParent(inode: bigint): bigint | undefined {
    const ino = Number(inode)
    const isGone = this.extras.has(ino) && this.typeOf(ino) === FileType.DIR && this.field(ino, I.NLINK) === 0
    return isGone ? BigInt(this.field(ino, I.PARENT)) : undefined
  }
  async getParentLinks(inode: bigint, limit = 1024) {
    const links = this.extras.has(Number(inode)) ? this.names(Number(inode)) : []
    return { links: links.slice(0, Math.max(1, limit)), truncated: links.length > Math.max(1, limit) }
  }

  // ---- Changes ----

  async apply(_context: CallerContext, tx: PreparedMutation): Promise<AppliedMutation> {
    if (this.released) fail(Errno.EIO, "Filesystem released")
    switch (tx.kind) {
      case MutationKind.CREATE: return this.create(tx)
      case MutationKind.SYMLINK: return this.makeLink(tx, false)
      case MutationKind.REPLACE_SYMLINK: return this.makeLink(tx, true)
      case MutationKind.LINK: return this.link(tx)
      case MutationKind.UNLINK: return this.unlink(tx)
      case MutationKind.RMDIR: return this.rmdir(tx)
      case MutationKind.RENAME: return this.rename(tx)
      case MutationKind.WRITE: return this.write(tx)
      case MutationKind.TRUNCATE: return this.truncate(tx)
      case MutationKind.CHMOD: return this.chmod(tx)
      case MutationKind.SET_TIMES: return this.setTimes(tx)
    }
  }
  private done(ino: number, more: Partial<AppliedMutation> = {}): AppliedMutation {
    return { mutationSeq: ++this.seq, inode: this.record(ino), ...more }
  }
  private same(ino: number, more: Partial<AppliedMutation> = {}): AppliedMutation {
    return { mutationSeq: this.seq, inode: this.record(ino), noMutation: true, ...more }
  }
  private namesChanged(parent: number): void {
    const extra = this.extras.get(parent)!
    extra.revision++
    extra.metadata++
  }
  private contentChanged(ino: number): void {
    const extra = this.extras.get(ino)!
    extra.content++
    extra.metadata++
  }
  private expectParent(parent: number, revision: bigint | undefined): void {
    if (revision !== undefined && this.extras.get(parent)!.revision !== revision) fail(Errno.ESTALE, "Parent directory changed concurrently")
  }
  private expectEntry(parent: number, name: Uint8Array, d: number, expected: EntryVersion): void {
    if (d === 0) fail(Errno.ESTALE, "Expected entry missing")
    const is = this.record(this.childOf(d))
    const isSame = is.fileIdentity === expected.file && is.contentVersion === expected.content && is.metadataVersion === expected.metadata && this.entryVersion(parent, name) === expected.entry
    if (!isSame) fail(Errno.ESTALE, "Entry version mismatch")
  }
  /** Make a file, directory, pipe or socket, in place of `d` when there is one. */
  private make(parent: number, name: Uint8Array, type: number, mode: number, uid: number, gid: number, fill: (ino: number) => boolean = () => true): number {
    this.in.begin()
    const d = this.findIn(parent, name)
    const old = d === 0 ? 0 : this.childOf(d)
    if (old !== 0) {
      this.in.openNames()
      this.in.openMoved()
      this.in.detach(d)
      this.findIn(parent, name)
    }
    const ino = this.in.add(parent, type, mode & 0o7777)
    const errno = this.madeOr(ino, fill)
    if (errno !== 0) {
      this.in.abort(-errno)
      return fail(LINUX.get(errno)!, "No room")
    }
    this.in.set(this.in.inode(ino) + I.UID, uid)
    this.in.set(this.in.inode(ino) + I.GID, gid)
    if (old !== 0) this.in.unlinked(parent, old)
    this.know(ino)
    this.finishRemoval(old)
    this.named(parent, name)
    this.namesChanged(parent)
    return ino
  }
  /** 0 when the new file is as it should be, or why not. */
  private madeOr(ino: number, fill: (ino: number) => boolean): number {
    if (ino < 0) return -ino
    return fill(ino) ? 0 : StoreErrno.NOSPC
  }
  /** End the change, and free `old` when nobody names or holds it any more. */
  private finishRemoval(old: number): void {
    if (old === 0) return void this.in.end()
    const extra = this.extras.get(old)!
    extra.metadata++
    if (this.field(old, I.NLINK) !== 0 || this.field(old, I.OPENS) !== 0) return void this.in.end()
    this.in.endAndDrop(old)
    this.extras.delete(old)
  }
  private create(tx: Tx<"create">): AppliedMutation {
    validateEntryName(tx.name)
    const parent = this.changeable(tx.parent, true)
    this.expectParent(parent, tx.expectParentRevision)
    const d = this.findIn(parent, tx.name)
    if (d !== 0 && tx.exclusive) fail(Errno.EEXIST, "Entry already exists")
    if (d !== 0) return this.same(this.childOf(d), { entryVersion: this.entryVersion(parent, tx.name) })
    const { pending } = tx
    const ino = this.make(parent, tx.name, TYPES[tx.nodeKind]!, tx.mode, tx.uid, tx.gid, (made) => !pending || this.awaitBytes(made, pending.size, pending.sha256))
    return this.done(ino, { entryVersion: this.entryVersion(parent, tx.name) })
  }
  /** Inside a change: a new file gets the size and the hash of contents that come later. False without room for that. */
  private awaitBytes(ino: number, size: bigint, sha256: string): boolean {
    this.in.setFloat(this.in.inode(ino) + I.SIZE, Number(size))
    return this.in.putSource(ino, new Int32Array(Uint8Array.fromHex(sha256).buffer))
  }
  private makeLink(tx: Tx<"symlink"> | Tx<"replaceSymlink">, replace: boolean): AppliedMutation {
    validateEntryName(tx.name)
    const parent = this.changeable(tx.parent, true)
    if (tx.kind === MutationKind.SYMLINK) this.expectParent(parent, tx.expectParentRevision)
    const d = this.findIn(parent, tx.name)
    if (tx.kind === MutationKind.REPLACE_SYMLINK) {
      const is = d === 0 ? null : BigInt(this.childOf(d))
      if (tx.expectTargetIno !== undefined && tx.expectTargetIno !== is) fail(Errno.ESTALE, "Target entry changed concurrently")
      if (tx.exclusive && d !== 0) fail(Errno.EEXIST, "Entry already exists")
      if (tx.expectEntry) this.expectEntry(parent, tx.name, d, tx.expectEntry)
      if (d !== 0 && this.typeOf(this.childOf(d)) === FileType.DIR) fail(Errno.EISDIR, "Cannot replace directory with symlink")
    }
    if (!replace && d !== 0) fail(Errno.EEXIST, "Entry already exists")
    const replacedInode = d === 0 ? undefined : this.record(this.childOf(d))
    if (d !== 0) this.in.begin(), this.removeEntry(parent, tx.name, d)
    this.must(this.store.symlink(text(tx.target), parent, text(tx.name)))
    const ino = this.childOf(this.findIn(parent, tx.name))
    this.know(ino)
    this.inChange(ino, (r) => {
      this.in.set(r + I.UID, tx.uid)
      this.in.set(r + I.GID, tx.gid)
    })
    this.named(parent, tx.name)
    this.namesChanged(parent)
    return this.done(ino, { entryVersion: this.entryVersion(parent, tx.name), ...(replace ? { replacedInode } : {}) })
  }
  private link(tx: Tx<"link">): AppliedMutation {
    validateEntryName(tx.name)
    const parent = this.changeable(tx.parent, true)
    this.expectParent(parent, tx.expectParentRevision)
    const ino = this.live(tx.targetIno)
    if (this.typeOf(ino) === FileType.DIR) fail(Errno.EPERM, "Directory hardlinks are forbidden")
    if (this.findIn(parent, tx.name) !== 0) fail(Errno.EEXIST, "Target already exists")
    this.in.begin()
    this.in.takeTime()
    this.findIn(parent, tx.name)
    this.in.openNames()
    if (this.in.attach(parent, ino) === 0) return this.noRoom()
    const r = this.in.inode(ino)
    this.in.openInode(r)
    this.in.set(r + I.NLINK, this.in.w[r + I.NLINK]! + 1)
    this.in.setTime(r + I.CTIME, this.in.latest)
    this.in.dirtyInode(ino)
    this.in.touch(parent)
    this.in.end()
    this.extras.get(ino)!.metadata++
    this.named(parent, tx.name)
    this.namesChanged(parent)
    return this.done(ino, { entryVersion: this.entryVersion(parent, tx.name) })
  }
  /** Take a name away. Inside a change, which it ends. */
  private removeEntry(parent: number, name: Uint8Array, d: number): void {
    const ino = this.childOf(d)
    this.in.takeTime()
    this.in.openNames()
    this.in.openMoved()
    this.in.detach(d)
    this.in.unlinked(parent, ino)
    this.in.touch(parent)
    this.finishRemoval(ino)
    this.entries.delete(`${parent}:${bytesToKey(name)}`)
    this.namesChanged(parent)
  }
  private remove(parent: number, name: Uint8Array, d: number): AppliedMutation {
    const ino = this.childOf(d)
    return this.using(ino, () => {
      this.in.begin()
      this.removeEntry(parent, name, d)
      return this.done(ino, { removed: true })
    })
  }
  private unlink(tx: Tx<"unlink">): AppliedMutation {
    validateEntryName(tx.name)
    const parent = this.changeable(tx.parent, false)
    const d = this.findIn(parent, tx.name)
    if (d === 0 && (tx.expectEntry || tx.expectTargetIno !== undefined)) fail(Errno.ESTALE, "Expected entry disappeared")
    if (d === 0) return { mutationSeq: this.seq, removed: false, noMutation: true }
    if (tx.expectTargetIno !== undefined && BigInt(this.childOf(d)) !== tx.expectTargetIno) fail(Errno.ESTALE, "Target entry replaced concurrently")
    if (this.typeOf(this.childOf(d)) === FileType.DIR) fail(Errno.EISDIR, "Cannot unlink a directory")
    if (tx.expectEntry) this.expectEntry(parent, tx.name, d, tx.expectEntry)
    return this.remove(parent, tx.name, d)
  }
  private rmdir(tx: Tx<"rmdir">): AppliedMutation {
    validateEntryName(tx.name)
    const parent = this.changeable(tx.parent, false)
    const d = this.findIn(parent, tx.name)
    if (d === 0) fail(Errno.ENOENT, "Directory does not exist")
    const ino = this.childOf(d)
    if (tx.expectTargetIno !== undefined && BigInt(ino) !== tx.expectTargetIno) fail(Errno.ESTALE, "Target entry replaced concurrently")
    if (this.typeOf(ino) !== FileType.DIR) fail(Errno.ENOTDIR, "Not a directory")
    if (this.field(ino, I.COUNT) > 0) fail(Errno.ENOTEMPTY, "Directory not empty")
    return this.remove(parent, tx.name, d)
  }
  private rename(tx: Tx<"rename">): AppliedMutation {
    validateEntryName(tx.fromName)
    validateEntryName(tx.toName)
    const from = this.changeable(tx.fromParent, false)
    const to = this.changeable(tx.toParent, true)
    const d = this.findIn(from, tx.fromName)
    if (d === 0) fail(Errno.ENOENT, "Source entry does not exist")
    const over = this.findIn(to, tx.toName)
    const ino = this.childOf(d)
    const old = over === 0 ? 0 : this.childOf(over)
    if (tx.expectSrcIno !== undefined && BigInt(ino) !== tx.expectSrcIno) fail(Errno.ESTALE, "Rename source changed concurrently")
    if (tx.expectDstIno !== undefined && (old === 0 ? null : BigInt(old)) !== tx.expectDstIno) fail(Errno.ESTALE, "Rename destination changed concurrently")
    if (tx.exchange) return this.exchange(tx, from, to, d, over)
    if (old !== 0 && tx.noReplace) fail(Errno.EEXIST, "Destination exists")
    if (old === ino) return this.same(ino)
    const replacedInode = old === 0 ? undefined : this.record(old)
    this.must(this.store.rename(from, text(tx.fromName), to, text(tx.toName)))
    if (old !== 0) this.extras.get(old)!.metadata++
    if (old !== 0 && replacedInode!.nlink <= (replacedInode!.kind === NodeKinds.DIRECTORY ? 2n : 1n) && this.extras.get(old)!.opens === 0) this.extras.delete(old)
    this.entries.delete(`${from}:${bytesToKey(tx.fromName)}`)
    this.moved(ino, from, to, tx.toName)
    return this.done(ino, { ...(replacedInode ? { replacedInode } : {}) })
  }
  private moved(ino: number, from: number, to: number, name: Uint8Array): void {
    this.extras.get(ino)!.metadata++
    this.named(to, name)
    this.namesChanged(from)
    if (from !== to) this.namesChanged(to)
  }
  /** The store has no exchange. This one is made of its own steps, in one change. */
  private exchange(tx: Tx<"rename">, from: number, to: number, d: number, over: number): AppliedMutation {
    if (over === 0) fail(Errno.ENOENT, "Exchange requires both entries to exist")
    const [a, b] = [this.childOf(d), this.childOf(over)]
    if (d === over) return this.same(a)
    if (this.isAbove(a, to) || this.isAbove(b, from)) fail(Errno.EINVAL, "Cannot move directory into itself")
    this.in.begin()
    this.in.takeTime()
    this.in.openNames()
    this.in.openMoved()
    for (const [entry, ino, home] of [[d, b, from], [over, a, to]] as const) {
      this.in.set(this.at.dentry + entry * D.WORDS + D.CHILD, ino)
      this.in.dirtyDentry(entry)
      const r = this.in.inode(ino)
      this.in.openInode(r)
      this.in.setTime(r + I.CTIME, this.in.latest)
      this.in.dirtyInode(ino)
      if (this.typeOf(ino) !== FileType.DIR) continue
      const left = this.field(ino, I.PARENT)
      this.in.set(r + I.PARENT, home)
      this.in.set(this.in.inode(left) + I.NLINK, this.field(left, I.NLINK) - 1)
      this.in.set(this.in.inode(home) + I.NLINK, this.field(home, I.NLINK) + 1)
      this.in.dirtyInode(left)
    }
    this.in.touch(from)
    if (to !== from) this.in.touch(to)
    this.in.end()
    this.moved(b, from, to, tx.toName)
    this.extras.get(a)!.metadata++
    this.named(from, tx.fromName)
    return this.done(a, { exchangedInode: this.record(b) })
  }
  private isAbove(ino: number, below: number): boolean {
    if (this.typeOf(ino) !== FileType.DIR) return false
    for (let at = below; ; at = this.field(at, I.PARENT)) {
      if (at === ino) return true
      if (at === 1) return false
    }
  }
  private write(tx: Tx<"write">): AppliedMutation {
    const ino = this.live(tx.inode)
    this.refuseLate(ino)
    if (this.typeOf(ino) === FileType.DIR) fail(Errno.EISDIR, "Is a directory")
    const record = this.record(ino)
    const extra = this.extras.get(ino)!
    assertUnsealedForContent(record)
    assertWriteAllowedBySeals(extra as never)
    const start = tx.append ? record.size : tx.offset
    const end = assertValidRange(start, BigInt(tx.bytes.length))
    if (tx.bytes.length > 0 && end > record.size && (extra.fileSeals & FileSeal.GROW) !== 0) fail(Errno.EPERM, "File is sealed against growing")
    if (tx.bytes.length === 0) return this.same(ino, { bytesWritten: 0 })
    const n = this.using(ino, (handle) => this.must(this.store.write(handle, tx.bytes, Number(start))))
    this.contentChanged(ino)
    return this.done(ino, { bytesWritten: n, newOffset: start + BigInt(n) })
  }
  private truncate(tx: Tx<"truncate">): AppliedMutation {
    const ino = this.live(tx.inode)
    if (this.typeOf(ino) !== FileType.FILE) fail(Errno.EINVAL, "Not a regular file")
    const record = this.record(ino)
    assertUnsealedForContent(record)
    const node = { ...this.extras.get(ino)!, size: record.size }
    assertWriteAllowedBySeals(node as never)
    assertValidRange(tx.size, 0n)
    if (tx.size !== 0n) this.refuseLate(ino)
    assertTruncateAllowedBySeals(node as never, tx.size)
    this.using(ino, (handle) => this.must(this.store.truncate(handle, Number(tx.size))))
    this.contentChanged(ino)
    return this.done(ino)
  }
  private chmod(tx: Tx<"chmod">): AppliedMutation {
    const ino = this.live(tx.inode)
    const record = this.record(ino)
    const extra = this.extras.get(ino)!
    assertUnsealedForContent(record)
    assertChmodAllowedBySeals({ mode: record.mode, fileSeals: extra.fileSeals }, tx.mode)
    if (tx.expectMetadata && tx.expectMetadata !== record.metadataVersion) fail(Errno.ESTALE, "Metadata version mismatch")
    if (tx.expectContent && tx.expectContent !== record.contentVersion) fail(Errno.ESTALE, "Content version mismatch")
    this.change(ino, (r) => this.in.set(r + I.MODE, this.modeWith(ino, tx.mode)))
    return this.done(ino)
  }
  private setTimes(tx: Tx<"setTimes">): AppliedMutation {
    const ino = this.live(tx.inode)
    assertUnsealedForContent(this.record(ino))
    this.change(ino, (r) => {
      this.in.giveTime(r + I.ATIME, tx.atimeNs)
      this.in.giveTime(r + I.MTIME, tx.mtimeNs)
    })
    return this.done(ino)
  }
  private modeWith(ino: number, permissions: number): number {
    return (this.typeOf(ino) << 16) | (this.field(ino, I.MODE) & NOTES) | (permissions & PERMISSIONS)
  }
  /** Change what the inode says of the file, not its bytes. */
  private change(ino: number, body: (record: number) => void): void {
    this.inChange(ino, (r) => {
      body(r)
      this.in.takeTime()
      this.in.setTime(r + I.CTIME, this.in.latest)
    })
    this.extras.get(ino)!.metadata++
  }
  private inChange(ino: number, body: (record: number) => void): void {
    const r = this.in.inode(ino)
    this.in.begin()
    this.in.openInode(r)
    body(r)
    this.in.dirtyInode(ino)
    this.in.end()
  }

  // ---- What only the memory driver has today ----

  createAnonymousFile(caller: CallerContext, allowSealing: boolean, name?: Uint8Array, noexecSeal = false): InodeRecord {
    const memfdName = name ? new Uint8Array(name) : new Uint8Array(0)
    if (memfdName.length > MEMFD_NAME_MAX || memfdName.includes(0)) fail(Errno.EINVAL, "Invalid memfd name")
    this.in.begin()
    this.in.takeTime()
    const ino = this.in.newInode(FileType.FILE, noexecSeal ? 0o666 : 0o777, FIRST_VOLUME)
    if (ino === 0) return this.noRoom()
    const r = this.in.inode(ino)
    this.in.set(r + I.NLINK, 0)
    this.in.set(r + I.UID, caller.uid)
    this.in.set(r + I.GID, caller.gid)
    this.in.end()
    this.know(ino, { sealable: true, memfdName, fileSeals: noexecSeal ? FileSeal.EXEC : allowSealing ? 0 : FileSeal.SEAL })
    this.seq++
    return this.record(ino)
  }
  getMemfdName(inode: bigint): Uint8Array | undefined {
    return this.extras.get(Number(inode))?.memfdName
  }
  getSeals(inode: bigint): number {
    return getNodeSeals(this.extras.get(this.live(inode)) as never)
  }
  addSeals(inode: bigint, seals: number): void {
    const ino = this.live(inode)
    const extra = this.extras.get(ino)!
    const node = { ...extra, mode: this.field(ino, I.MODE) & 0o7777 }
    applyNodeSeals(node as never, seals)
    extra.fileSeals = node.fileSeals
    this.change(ino, () => {})
  }
  assertWriteUnsealed(inode: bigint): void {
    const extra = this.extras.get(Number(inode))
    if (extra) assertWriteAllowedBySeals(extra as never)
  }
  getBudget(): TmpfsBudget {
    return this.budget
  }
  async statfs() {
    const w = this.in.w
    const free = BigInt(w[Head.PAGES_LEFT]!)
    const files = BigInt(this.at.inodes)
    return {
      type: FsMagic.TMPFS, blockSize: PAGE, blocks: BigInt(this.at.pages), freeBlocks: free, availableBlocks: free,
      files, freeFiles: files - BigInt(this.extras.size), nameMax: NAME_MAX,
    }
  }
  inspectSharedMapping(inode: bigint) {
    const ino = this.live(inode)
    return { record: this.record(ino), fileSeals: this.extras.get(ino)!.fileSeals, activeMapping: undefined, semaphore: undefined }
  }
  tryInspectSharedMapping(inode: bigint) {
    return this.extras.has(Number(inode)) ? this.inspectSharedMapping(inode) : undefined
  }
  readonly copyInitialToMapping = missing("shared mapping of a file")
  readonly copyRangeFromPages = missing("shared mapping of a file")
  readonly setActiveMapping = missing("shared mapping of a file")
  readonly dropMappedPages = missing("shared mapping of a file")
  readonly copyInFromMapping = missing("shared mapping of a file")
  readonly semaphores = new Proxy({}, { get: () => missing("named semaphore") })

  sealInode(inode: bigint): void {
    const ino = this.live(inode)
    this.extras.get(ino)!.inodeSealed = true
    this.change(ino, () => {})
  }
  sealAllInodes(): void {
    for (const [ino, extra] of this.extras) {
      extra.inodeSealed = true
      extra.treeSealed ||= this.typeOf(ino) === FileType.DIR
      extra.metadata++
    }
  }
  restoreArchiveMetadata(inode: bigint, meta: { mode: number; uid: number; gid: number; atimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint; inodeSeal: boolean; treeSeal: boolean }): void {
    const ino = this.live(inode)
    const extra = this.extras.get(ino)!
    this.change(ino, (r) => {
      this.in.set(r + I.MODE, this.modeWith(ino, meta.mode))
      this.in.set(r + I.UID, meta.uid)
      this.in.set(r + I.GID, meta.gid)
      this.in.giveTime(r + I.ATIME, meta.atimeNs)
      this.in.giveTime(r + I.MTIME, meta.mtimeNs)
    })
    this.inChange(ino, (r) => this.in.giveTime(r + I.CTIME, meta.ctimeNs))
    extra.inodeSealed = meta.inodeSeal
    extra.treeSealed = this.typeOf(ino) === FileType.DIR && meta.treeSeal
  }
  private published(parent: number, name: Uint8Array, ino: number) {
    const inode = this.record(ino)
    return {
      mutationSeq: ++this.seq, inode,
      entryVersion: { file: inode.fileIdentity, content: inode.contentVersion, metadata: inode.metadataVersion, entry: this.entryVersion(parent, name) },
    }
  }
  private checkPublish(parent: number, name: Uint8Array, options: PublishOptions): number {
    const d = this.findIn(parent, name)
    const inode = d === 0 ? undefined : this.record(this.childOf(d))
    assertTmpfsPublishPreconditions(inode && { inode }, options as never, (expected) => this.expectEntry(parent, name, d, expected))
    return d === 0 ? 0 : this.childOf(d)
  }
  /** Bytes for a file that nobody can name yet, or whose change is still open. */
  private fillFile(ino: number, bytes: Uint8Array): void {
    this.using(ino, (handle) => {
      this.must(this.store.truncate(handle, 0))
      if (bytes.length > 0) this.must(this.store.write(handle, bytes, 0))
    })
  }
  publishStagedFile(parentIno: bigint, name: Uint8Array, bytes: Uint8Array, options: PublishOptions) {
    validateEntryName(name)
    const parent = this.changeable(parentIno, true)
    const old = this.checkPublish(parent, name, options)
    if (old !== 0 && this.typeOf(old) === FileType.DIR) fail(Errno.EISDIR, "Cannot replace a directory with a regular file")
    // Fill a file without a name first, then give it the name in one change.
    this.in.begin()
    this.in.takeTime()
    const ino = this.in.newInode(FileType.FILE, (options.mode ?? 0o644) & 0o7777, FIRST_VOLUME)
    if (ino === 0) return this.noRoom()
    const r = this.in.inode(ino)
    this.in.set(r + I.NLINK, 0)
    this.in.set(r + I.UID, options.uid ?? 0)
    this.in.set(r + I.GID, options.gid ?? 0)
    this.in.end()
    this.know(ino, { inodeSealed: false })
    this.retain(ino)
    try {
      this.fillFile(ino, bytes)
      this.in.begin()
      this.in.takeTime()
      this.in.openNames()
      if (old !== 0) this.in.openMoved(), this.in.detach(this.findIn(parent, name)), this.in.unlinked(parent, old)
      this.findIn(parent, name)
      if (this.in.attach(parent, ino) === 0) return this.noRoom()
      this.in.openInode(r)
      this.in.set(r + I.NLINK, 1)
      this.in.dirtyInode(ino)
      this.in.touch(parent)
      this.finishRemoval(old)
    } finally {
      this.drop(ino)
    }
    this.extras.get(ino)!.inodeSealed = Boolean(options.sealed)
    this.named(parent, name)
    this.namesChanged(parent)
    return this.published(parent, name, ino)
  }
  replaceFileContent(parentIno: bigint, name: Uint8Array, bytes: Uint8Array, options: PublishOptions) {
    validateEntryName(name)
    const parent = this.directory(parentIno)
    const d = this.findIn(parent, name)
    if (d === 0) fail(Errno.ENOENT, "replaceContent target does not exist")
    const ino = this.childOf(d)
    if (this.typeOf(ino) !== FileType.FILE) fail(Errno.EISDIR, "replaceContent requires a regular file")
    this.checkPublish(parent, name, options)
    assertUnsealedForContent(this.record(ino))
    assertWriteAllowedBySeals(this.extras.get(ino) as never)
    if (options.fill !== undefined) {
      this.fillLate(ino, bytes, options.fill)
      return this.published(parent, name, ino)
    }
    // Not in one change: a Worker that looks in between sees a shorter file. One thread cannot.
    this.fillFile(ino, bytes)
    this.contentChanged(ino)
    return this.published(parent, name, ino)
  }
  /** The contents that a file awaits. It counts as the same version, and until all of them are there the store says that they come later. */
  private fillLate(ino: number, bytes: Uint8Array, awaited: PendingIdentity): void {
    const digest = new Sha256Hasher().update(bytes).digest()
    verifyFill(this.record(ino), awaited, BigInt(bytes.length), digest.toHex())
    const source = new Int32Array(digest.slice().buffer)
    this.afterDisk(() => this.store.fillContents(ino, source, bytes))
  }
  /**
   * The store answers `BLOCK` when something is still on the disk, as it is for a file that came with a saved volume. The disk
   * is another Worker's, so this one can wait in place. A real step 2 lets other calls go on meanwhile.
   */
  private afterDisk(work: () => number): number {
    const { store } = this
    const end = performance.now() + DISK_MS
    for (;;) {
      store.waiter = Waiter.OWN
      const result = store.waited(work())
      if (result !== BLOCK || performance.now() > end) return this.must(result)
      Atomics.wait(PAUSE, 0, 0, PAUSE_MS)
    }
  }
  publishSealedTree(parentIno: bigint, name: Uint8Array, source: TmpfsDriver, exclusive: boolean, external?: ReadonlyMap<bigint, { targetIno: bigint; fileIdentity: string }>) {
    validateEntryName(name)
    if (!exclusive) fail(Errno.EINVAL, "publishTree requires exclusive: true")
    const parent = this.changeable(parentIno, true)
    if (this.findIn(parent, name) !== 0) fail(Errno.EEXIST, "publishTree destination already exists")
    for (const { targetIno, fileIdentity } of external?.values() ?? []) {
      const extra = this.extras.get(Number(targetIno))
      if (extra?.identity !== fileIdentity) fail(Errno.ESTALE, "Linked sealed store inode no longer exists")
      if (!extra!.inodeSealed) fail(Errno.EPERM, "TreeStage linkFrom requires an inode-sealed file")
    }
    // The store has no way to add a whole tree at once: the names appear one after the other. One thread cannot see that.
    const root = this.copyTree(source, 1, parent, name, new Map(), external)
    return this.published(parent, name, root)
  }
  private copyTree(source: TmpfsDriver, from: number, parent: number, name: Uint8Array, copied: Map<number, number>, external?: ReadonlyMap<bigint, { targetIno: bigint }>): number {
    const linked = copied.get(from) ?? Number(external?.get(BigInt(from))?.targetIno ?? 0)
    if (linked !== 0) {
      this.link({ kind: "link", parent: BigInt(parent), name, targetIno: BigInt(linked) })
      return linked
    }
    source.refuseLate(from)
    const is = source.record(from)
    const type = TYPES[is.kind]!
    let ino: number
    if (type === FileType.LINK) ino = Number(this.makeLink({ kind: "symlink", parent: BigInt(parent), name, target: source.targetOf(from), uid: is.uid, gid: is.gid }, false).inode!.ino)
    else ino = this.make(parent, name, type, is.mode, is.uid, is.gid)
    copied.set(from, ino)
    if (type === FileType.FILE) {
      const bytes = new Uint8Array(Number(is.size))
      source.using(from, (handle) => source.store.read(handle, bytes, 0))
      this.fillFile(ino, bytes)
    }
    if (type === FileType.DIR) for (const entry of source.list(from)) this.copyTree(source, Number(entry.ino), ino, entry.name, copied, external)
    const extra = this.extras.get(ino)!
    extra.inodeSealed = true
    extra.treeSealed = type === FileType.DIR
    return ino
  }
  async sync(throughMutation: bigint) {
    return { kind: "volatile" as const, throughMutation: throughMutation > this.seq ? this.seq : throughMutation }
  }
  async release(): Promise<void> {
    this.released = true
    this.cursors.clear()
    this.revisions.clear()
    this.extras.clear()
  }
}
export { TmpfsBudget }
