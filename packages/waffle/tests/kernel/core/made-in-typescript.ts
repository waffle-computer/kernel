/**
 * Does what an order of `kernel/core/making.ts` says with calls in TypeScript, one after another, so that a test can compare what
 * the core makes of it.
 */
import { InodeField as I, MountField, ModeFlag } from "../../../kernel/tables/store.ts"
import { mountRow } from "../../../kernel/tables/mounts.ts"
import { SIZE_MOST } from "../../../kernel/core-ts/files/src/shared/shared-store.ts"
import type { Volumes } from "../../../kernel/core-ts/late/volumes.ts"
import { Making, type Order, type Owner } from "../../../kernel/core/making.ts"
import type { Files } from "../core.ts"
import { FileType, newStat, OpenFlag, ROOT_INO, Errno } from "../../../kernel/tables/files.ts"
import { Waiter } from "../../../kernel/worker/task/unfinished.ts"

type Of<Kind extends Order["kind"]> = Extract<Order, { kind: Kind }>
type Directory = Of<typeof Making.DIRECTORY>
/** What the page has made itself has no time. */
const OURS = 0n
const FILES: ReadonlySet<Order["kind"]> = new Set([
  Making.DEVICE,
  Making.LINK,
  Making.LATER,
  Making.TEXT,
])
const isFile = ({ kind }: Order): boolean => FILES.has(kind)
const TIME_WORDS = 2
const directoryOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/"
const orThere = (result: number, there: number): number => (result === -there ? 0 : result)

export class InTypeScript {
  private readonly found = newStat()
  constructor(
    private readonly files: Files,
    private readonly volumes: Volumes,
  ) {}

  /** 0 or a negative errno. The page brings no names here, so one that it could still bring is missing. */
  make(order: Order): number {
    this.files.waiter = Waiter.OWN
    const made = this.made(order)
    this.files.waiter = Waiter.NOBODY
    return Math.min(0, made)
  }
  private made(order: Order): number {
    // TypeScript makes such a file, and then nobody can read it.
    if (order.kind === Making.LATER && order.size > SIZE_MOST) return -Errno.FBIG
    // A slash at the end asks for a directory, as on Linux. Some of these calls would make a file.
    if (isFile(order) && order.path.endsWith("/")) return this.look(order.path, false)
    switch (order.kind) {
      case Making.DIRECTORY:
        return this.files.makeDirs(order.path, order.isNeeded) || this.settle(order)
      case Making.ATTRIBUTES:
        return this.settle(order)
      case Making.DEVICE:
        return this.device(order)
      case Making.LINK:
        return this.link(order)
      case Making.LATER:
        return this.later(order)
      case Making.TEXT:
        return this.text(order)
      case Making.MOUNT:
        return this.mount(order)
    }
  }
  /** Each call of the store acts for whoever the last one has acted for. */
  private get root(): Files {
    const { files } = this
    files.actFor(0, 0)
    return files
  }
  private look(path: string, follow: boolean): number {
    return this.root.stat(ROOT_INO, path, follow, this.found)
  }
  private give(path: string, { uid, gid }: Owner): number {
    return this.root.chown(ROOT_INO, path, uid, gid)
  }

  private settle({ path, owner, mode, namesCome }: Omit<Directory, "kind">): number {
    const { found } = this
    const errno = this.look(path, true)
    if (errno < 0) return errno
    // An order is done as a whole or not at all.
    if (namesCome && found.type !== FileType.DIR) return -Errno.NOTDIR
    const isOther = owner !== undefined && found.uid !== owner.uid
    const given = isOther ? this.give(path, owner) : 0
    if (given < 0) return given
    const changed = mode === undefined ? 0 : this.root.giveMode(path, mode)
    if (changed < 0 || !namesCome) return changed
    return this.hasFlag(path, ModeFlag.NAMES_COME) ? 0 : this.files.awaitNames(path)
  }
  private hasFlag(path: string, flag: ModeFlag): boolean {
    if (this.look(path, true) < 0) return false
    const { w, at } = this.files
    return (w[at.inode + this.found.row * I.WORDS + I.MODE]! & flag) !== 0
  }

  private device({ path, device, mode, owner }: Of<typeof Making.DEVICE>): number {
    const errno = this.look(path, false)
    if (errno !== -Errno.NOENT) return errno
    const made = this.files.device(path, device)
    if (made < 0) return made
    if (owner) this.give(path, owner)
    this.look(path, false)
    return this.found.mode === mode ? 0 : this.root.chmod(ROOT_INO, path, mode)
  }

  private link({ path, target, isOurs = false }: Of<typeof Making.LINK>): number {
    const errno = this.look(path, false)
    if (errno === 0 && !(isOurs && this.isOurs())) return 0
    if (errno === 0) return this.leadElsewhere(path, target)
    if (errno !== -Errno.NOENT) return errno
    const owner = this.ownerAbove(path)
    const made = this.root.symlink(target, ROOT_INO, path)
    if (made < 0) return made
    this.giveNew(path, owner)
    return isOurs ? this.takeTime(path) : 0
  }
  /** Whoever has the directory has what is new in it. */
  private ownerAbove(path: string): Owner {
    this.look(directoryOf(path), true)
    const { uid, gid } = this.found
    return { uid, gid }
  }
  /** No call changes the owner of a link. */
  private giveNew(path: string, { uid, gid }: Owner): void {
    if (this.look(path, false) < 0) throw new Error(`${path} was made and isn't there`)
    const { w, at } = this.files
    const row = at.inode + this.found.row * I.WORDS
    w[row + I.UID] = uid
    w[row + I.GID] = gid
  }
  /** Whether what was found is a link without a time. */
  private isOurs(): boolean {
    const { type, times } = this.found
    return type === FileType.LINK && times[2] === 0 && times[3] === 0
  }
  /** The link that was found. Rust changes it in its place: it stays whose it is, and its directory has no other time. */
  private leadElsewhere(path: string, target: string): number {
    const { uid, gid } = this.found
    if (this.root.readlink(ROOT_INO, path) === target) return 0
    const { w, at } = this.files
    this.look(directoryOf(path), true)
    const times = at.inode + this.found.row * I.WORDS + I.ATIME
    const before = w.slice(times, times + I.CTIME + TIME_WORDS - I.ATIME)
    this.root.unlink(ROOT_INO, path)
    this.root.symlink(target, ROOT_INO, path)
    w.set(before, times)
    this.giveNew(path, { uid, gid })
    return this.takeTime(path)
  }
  private takeTime(path: string): number {
    const handle = this.root.open(ROOT_INO, path, OpenFlag.PATH | OpenFlag.NOFOLLOW, 0)
    this.root.utimes(handle, OURS, OURS)
    return this.files.close(handle)
  }

  private later({ path, mode, size, source, isOfImage }: Of<typeof Making.LATER>): number {
    if (!isOfImage) return orThere(this.files.pend(path, source, size, mode), Errno.EXIST)
    const { found } = this
    const errno = this.look(path, false)
    const isSame =
      errno === 0 &&
      found.type === FileType.FILE &&
      found.aux !== 0 &&
      found.size === size &&
      found.source.every((word, at) => word === source[at])
    return isSame ? 0 : this.files.imageFile(path, source, size)
  }

  private text({ path, mode, bytes, replaces }: Of<typeof Making.TEXT>): number {
    const errno = this.look(path, false)
    if (errno !== 0 && errno !== -Errno.NOENT) return errno
    if (errno === 0 && !replaces) return 0
    const behind = errno === 0 ? this.look(path, true) : 0
    if (behind !== 0) return behind
    if (errno === 0 && this.found.type === FileType.DIR) return -Errno.ISDIR
    if (errno === 0 && !this.needs(path, bytes)) return 0
    const flags = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.TRUNC
    const owner = this.ownerAbove(path)
    const handle = this.root.open(ROOT_INO, path, flags, mode)
    if (handle < 0) return handle
    if (bytes.length > 0) this.files.write(handle, bytes, 0)
    this.files.close(handle)
    if (errno !== 0) this.giveNew(path, owner)
    return 0
  }
  /** Whether the last look has found a file with other bytes. */
  private needs(path: string, wanted: Uint8Array): boolean {
    if (this.found.type !== FileType.FILE) return false
    if (this.found.aux !== 0 || this.found.size !== wanted.length) return true
    const handle = this.root.open(ROOT_INO, path, OpenFlag.READ, 0)
    const bytes = new Uint8Array(wanted.length)
    this.files.read(handle, bytes, 0)
    this.files.close(handle)
    return !wanted.every((byte, at) => byte === bytes[at])
  }

  private mount(order: Of<typeof Making.MOUNT>): number {
    const { path, mode, pages, hasOwnRoom = false, namesCome, ifEmpty } = order
    const { isComputed: computed = false } = order
    if (ifEmpty && !this.isEmpty(path)) return Math.min(0, this.look(path, true))
    const volume = this.volumes.mount(path, { mode, pages, hasOwnRoom, computed })
    if (volume < 0) return orThere(volume, Errno.BUSY)
    if (namesCome) this.awaitNamesIn(volume)
    return 0
  }
  /** `awaitNames` would follow the path again, and one with `..` may lead through the directory that is hidden now. */
  private awaitNamesIn(volume: number): void {
    const { w, at } = this.files
    const root = w[mountRow(volume) + MountField.ROOT]!
    w[at.inode + root * I.WORDS + I.MODE]! |= ModeFlag.NAMES_COME
  }
  private isEmpty(path: string): boolean {
    const handle = this.root.open(ROOT_INO, path, OpenFlag.DIRECTORY, 0)
    if (handle < 0) return true
    let isEmpty = true
    const see = (name: string): boolean => (isEmpty = name === "." || name === "..")
    this.files.readdir(handle, 0, see)
    this.files.close(handle)
    return isEmpty
  }
}
