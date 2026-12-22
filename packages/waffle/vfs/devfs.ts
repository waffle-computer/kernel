import { bootEpochNs } from "../core/control/boot-clock.js"
import {
  type TtySlotSnapshot,
  type TtyTableView,
  ensureTtyTableBootTime,
  MAX_PTYS_HARD,
  TTY_GROUP_ID,
} from "../proc/tty/table.js"
import { RetainedDirCursorTable, bytesEqual, compareBytes } from "./bytes.js"
import { Errno, VfsErrnoError } from "./errno.js"
import {
  type AppliedMutation,
  type CallerContext,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryEntry,
  type DirectoryPage,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type LookupResult,
  type ParentLink,
  type PreparedMutation,
  type ReadlinkResult,
  type SyncResult,
  type VolumeId,
  DriverKind,
} from "./types.js"
import { NodeKinds } from "../core/node-kinds.js"
import { DEVFS_MOUNT_FLAGS, DevfsUsage } from "./devfs-device.js"
import type { FilesystemUsage } from "./kernel/statfs.js"
import { DESCRIPTOR_DIRECTORY, SyntheticName } from "../core/synthetic-names.js"
import {
  DEVFS_FD_LINK_INO,
  DeviceNumber,
  ptsDeviceNumber,
  ReservedDevice,
  TtyDeviceKind,
} from "../core/filesystem.js"

const utf8Encoder = new TextEncoder()
const MAX_CRYPTO_CHUNK = 65_536
/** devfs's link to the caller's descriptor directory. */
const FD_NAME = "fd"

const INO_ROOT = 1n
const INO_NULL = 2n
const INO_ZERO = 3n
const INO_URANDOM = 4n
const INO_PTMX = 5n
const INO_PTS_DIR = 6n
const INO_TTY = 7n
const INO_FULL = 8n
const INO_RANDOM = 9n
const INO_SHM_DIR = 10n
const INO_CONSOLE = 11n
const INO_FD = DEVFS_FD_LINK_INO
const INO_STDIN = 13n
const INO_STDOUT = 14n
const INO_STDERR = 15n
const INO_PTS_PTMX = 16n

/** The group of every node outside the tty group. */
const ROOT_GID = 0
/** `/dev/pts/ptmx`, which Linux's devpts creates with its default `ptmxmode=000`. */
const PTMX_CLONE_NODE_MODE = 0o000

/** The byte devices' names, which are also their device ids. */
const ByteDevice = Object.freeze({
  FULL: "full",
  RANDOM: "random",
  URANDOM: "urandom",
  ZERO: "zero",
} as const)

/**
 * A devfs node's type. A device always carries its id and its number, so its stat (which goes by
 * `rdev`) and its directory entry (which goes by `kind`) both call it a character device. A link
 * names a descriptor directory entry, as udev's `/dev/fd` and `/dev/std*` links do on Linux.
 */
type DevNode =
  | { readonly kind: typeof NodeKinds.DIRECTORY }
  | {
      readonly kind: typeof NodeKinds.DEVICE
      readonly deviceId: string
      /** The device's Linux number. */
      readonly rdev: bigint
    }
  | { readonly kind: typeof NodeKinds.SYMLINK; readonly target: Uint8Array }

const DIRECTORY_NODE: DevNode = { kind: NodeKinds.DIRECTORY }

type StaticDevEntry = DevNode & {
  readonly nameBytes: Uint8Array
  readonly ino: InodeId
  readonly mode: number
  /** The owning group: the tty group for `/dev/ptmx` and `/dev/tty`, root otherwise. */
  readonly gid?: number
  readonly nlink: bigint
  readonly versionTag: string
}

const STATIC_ROOT_ENTRIES: readonly StaticDevEntry[] = [
  {
    nameBytes: utf8Encoder.encode(FD_NAME),
    ino: INO_FD,
    kind: NodeKinds.SYMLINK,
    mode: 0o777,
    nlink: 1n,
    target: utf8Encoder.encode(DESCRIPTOR_DIRECTORY),
    versionTag: "dev:fd",
  },
  {
    nameBytes: utf8Encoder.encode(ByteDevice.FULL),
    ino: INO_FULL,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: ByteDevice.FULL,
    rdev: DeviceNumber.FULL,
    versionTag: "dev:full",
  },
  {
    nameBytes: utf8Encoder.encode(SyntheticName.NULL),
    ino: INO_NULL,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: SyntheticName.NULL,
    rdev: DeviceNumber.NULL,
    versionTag: "dev:null",
  },
  {
    nameBytes: utf8Encoder.encode("ptmx"),
    ino: INO_PTMX,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    gid: TTY_GROUP_ID,
    nlink: 1n,
    deviceId: TtyDeviceKind.PTMX,
    rdev: DeviceNumber.PTMX,
    versionTag: "dev:ptmx",
  },
  {
    nameBytes: utf8Encoder.encode("pts"),
    ino: INO_PTS_DIR,
    kind: NodeKinds.DIRECTORY,
    mode: 0o755,
    nlink: 2n,
    versionTag: "dev:pts",
  },
  {
    nameBytes: utf8Encoder.encode(ByteDevice.RANDOM),
    ino: INO_RANDOM,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: ByteDevice.RANDOM,
    rdev: DeviceNumber.RANDOM,
    versionTag: "dev:random",
  },
  {
    nameBytes: utf8Encoder.encode("shm"),
    ino: INO_SHM_DIR,
    kind: NodeKinds.DIRECTORY,
    mode: 0o1777,
    nlink: 2n,
    versionTag: "dev:shm",
  },
  {
    nameBytes: utf8Encoder.encode(SyntheticName.STDERR),
    ino: INO_STDERR,
    kind: NodeKinds.SYMLINK,
    mode: 0o777,
    nlink: 1n,
    target: utf8Encoder.encode(`${DESCRIPTOR_DIRECTORY}/2`),
    versionTag: "dev:stderr",
  },
  {
    nameBytes: utf8Encoder.encode(SyntheticName.STDIN),
    ino: INO_STDIN,
    kind: NodeKinds.SYMLINK,
    mode: 0o777,
    nlink: 1n,
    target: utf8Encoder.encode(`${DESCRIPTOR_DIRECTORY}/0`),
    versionTag: "dev:stdin",
  },
  {
    nameBytes: utf8Encoder.encode(SyntheticName.STDOUT),
    ino: INO_STDOUT,
    kind: NodeKinds.SYMLINK,
    mode: 0o777,
    nlink: 1n,
    target: utf8Encoder.encode(`${DESCRIPTOR_DIRECTORY}/1`),
    versionTag: "dev:stdout",
  },
  {
    nameBytes: utf8Encoder.encode("tty"),
    ino: INO_TTY,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    gid: TTY_GROUP_ID,
    nlink: 1n,
    deviceId: TtyDeviceKind.TTY,
    rdev: DeviceNumber.TTY,
    versionTag: "dev:tty",
  },
  {
    nameBytes: utf8Encoder.encode(ByteDevice.URANDOM),
    ino: INO_URANDOM,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: ByteDevice.URANDOM,
    rdev: DeviceNumber.URANDOM,
    versionTag: "dev:urandom",
  },
  {
    nameBytes: utf8Encoder.encode(ByteDevice.ZERO),
    ino: INO_ZERO,
    kind: NodeKinds.DEVICE,
    mode: 0o666,
    nlink: 1n,
    deviceId: ByteDevice.ZERO,
    rdev: DeviceNumber.ZERO,
    versionTag: "dev:zero",
  },
]

/** The clone node Linux's devpts keeps beside the slaves: opening it allocates a new pair. */
const PTS_PTMX_ENTRY: StaticDevEntry = {
  nameBytes: utf8Encoder.encode("ptmx"),
  ino: INO_PTS_PTMX,
  kind: NodeKinds.DEVICE,
  mode: PTMX_CLONE_NODE_MODE,
  nlink: 1n,
  deviceId: TtyDeviceKind.PTMX,
  rdev: DeviceNumber.PTMX,
  versionTag: "dev:pts:ptmx",
}

function directoryEntry(def: StaticDevEntry): DirectoryEntry {
  return { name: def.nameBytes, ino: def.ino, kind: def.kind }
}

const STATIC_ROOT_DIR_ENTRIES: readonly DirectoryEntry[] = STATIC_ROOT_ENTRIES.map(directoryEntry)
const PTS_PTMX_DIR_ENTRY = directoryEntry(PTS_PTMX_ENTRY)

const STATIC_BY_INO = new Map<InodeId, StaticDevEntry>(
  STATIC_ROOT_ENTRIES.concat(PTS_PTMX_ENTRY).map((def) => [def.ino, def]),
)

const PTS_NAME_BYTES = utf8Encoder.encode("pts")
const SHM_NAME_BYTES = utf8Encoder.encode("shm")
const CONSOLE_NAME_BYTES = utf8Encoder.encode(TtyDeviceKind.CONSOLE)
const CONSOLE_DIR_ENTRY: DirectoryEntry = {
  name: CONSOLE_NAME_BYTES,
  ino: INO_CONSOLE,
  kind: NodeKinds.DEVICE,
}

interface PtsBinding {
  readonly ptsId: number
  readonly generation: bigint
}

/** Bijective stateless packing of (generation, ptsId) into an InodeId (zero map growth). */
function encodePtsIno(ptsId: number, generation: bigint): InodeId {
  return (generation << 32n) | BigInt(ptsId)
}

const ASCII_DIGIT_ZERO = 0x30
const ASCII_DIGIT_NINE = 0x39
const DECIMAL_RADIX = 10

function decodePtsIno(ino: InodeId): PtsBinding | undefined {
  const generation = ino >> 32n
  if (generation <= 0n) return undefined
  const ptsId = Number(ino & 0xffff_ffffn)
  if (ptsId < 0 || ptsId >= MAX_PTYS_HARD) return undefined
  return { ptsId, generation }
}

/** `/dev/pts`, its clone node and its slaves: the inodes devfs reports as devpts. */
function isPtsInode(inode: InodeId): boolean {
  return inode === INO_PTS_DIR || inode === INO_PTS_PTMX || decodePtsIno(inode) !== undefined
}

/** A slot's slave while `/dev/pts/N` names it: from allocation until the master's last close. */
function livePtsSlot(view: TtyTableView, slot: number): TtySlotSnapshot | undefined {
  const info = view.readSlot(slot)
  return info.openable && info.generation !== 0 ? info : undefined
}

const ptsSlotNameCache = new Map<number, Uint8Array>()

function ptsSlotNameBytes(slot: number): Uint8Array {
  let bytes = ptsSlotNameCache.get(slot)
  if (!bytes) {
    bytes = utf8Encoder.encode(String(slot))
    ptsSlotNameCache.set(slot, bytes)
  }
  return bytes
}

/**
 * Every named slave, locked ones included, then `ptmx`, as Linux's devpts lists them. Entries are in
 * name byte order (`RetainedDirCursorTable` resumes by name), and `ptmx` sorts after every number.
 */
function ptsDirectoryEntries(view: TtyTableView | undefined): DirectoryEntry[] {
  if (!view) return [PTS_PTMX_DIR_ENTRY]
  const entries: DirectoryEntry[] = []
  for (let slot = 0; slot < view.capacity; slot++) {
    const info = livePtsSlot(view, slot)
    if (!info) continue
    entries.push({
      name: ptsSlotNameBytes(slot),
      ino: encodePtsIno(slot, BigInt(info.generation)),
      kind: NodeKinds.DEVICE,
    })
  }
  entries.sort((left, right) => compareBytes(left.name, right.name))
  entries.push(PTS_PTMX_DIR_ENTRY)
  return entries
}

function parsePtsSlotName(name: Uint8Array): number | undefined {
  if (name.byteLength === 0) return undefined
  if (name.byteLength > 1 && name[0] === ASCII_DIGIT_ZERO) return undefined
  let value = 0
  for (let i = 0; i < name.byteLength; i++) {
    const ch = name[i]!
    if (ch < ASCII_DIGIT_ZERO || ch > ASCII_DIGIT_NINE) return undefined
    value = value * DECIMAL_RADIX + (ch - ASCII_DIGIT_ZERO)
    if (value >= MAX_PTYS_HARD) return undefined
  }
  return value
}

function validateTtyTableResolver(
  resolve: (context: CallerContext) => TtyTableView | undefined,
  bootTimeNs: bigint,
): (context: CallerContext) => TtyTableView | undefined {
  return (context) => {
    const view = resolve(context)
    if (!view) return undefined
    if (view.bootTimeNs !== bootTimeNs) {
      throw new VfsErrnoError(Errno.EINVAL, "TTY table boot timestamp does not match devfs mount")
    }
    return view
  }
}

let nextDevfsId = 1

/** Virtual /dev filesystem: null, zero, full, random, urandom, static /dev/{ptmx,pts,tty}, the
 * /dev/fd and /dev/std* links, and generation-bound /dev/pts/N lookup/stat. */
export class DevfsDriver implements FilesystemDriver {
  readonly kind = DriverKind.DEVFS
  readonly volumeId: VolumeId
  readonly devId: bigint
  readonly rootInode: InodeId = INO_ROOT
  readonly readOnlyDriver = DEVFS_MOUNT_FLAGS.readOnly

  readonly bootTimeNs: bigint
  private readonly dirCursors = new RetainedDirCursorTable()
  private readonly resolveTtyTable: (context: CallerContext) => TtyTableView | undefined

  constructor(
    options: {
      readonly volumeId?: VolumeId
      readonly devId?: bigint
      readonly bootTimeNs?: bigint
      readonly ttyTable?: SharedArrayBuffer | ((context: CallerContext) => TtyTableView | undefined)
    } = {},
  ) {
    const seq = nextDevfsId++
    this.volumeId = options.volumeId ?? `devfs-${seq}`
    this.devId = options.devId ?? BigInt(ReservedDevice.DEVFS)
    this.bootTimeNs = options.bootTimeNs ?? bootEpochNs()
    if (this.bootTimeNs <= 0n) throw new RangeError("devfs boot timestamp must be positive")
    if (typeof options.ttyTable === "function") {
      this.resolveTtyTable = validateTtyTableResolver(options.ttyTable, this.bootTimeNs)
    } else if (options.ttyTable) {
      const fixed = this.attachTtyTable(options.ttyTable)
      this.resolveTtyTable = () => fixed
    } else {
      this.resolveTtyTable = () => undefined
    }
  }

  /** Stamp an unstamped root `TtyTable` once for this devfs mount, or verify it already matches. */
  attachTtyTable(buffer: SharedArrayBuffer): TtyTableView {
    return ensureTtyTableBootTime(buffer, this.bootTimeNs)
  }

  async lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    if (directory === INO_ROOT) return this.lookupRoot(context, name)
    if (directory === INO_PTS_DIR) return this.lookupPts(context, name)
    if (directory === INO_SHM_DIR) return undefined
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
  }

  async getattr(context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    if (inode === INO_ROOT) return this.makeRecord(INO_ROOT, DIRECTORY_NODE, 0o755, 0, 0, 4n, 1n)
    if (inode === INO_CONSOLE) return this.getattrConsole(context)
    const def = STATIC_BY_INO.get(inode)
    if (def) return this.staticRecord(def)
    const pts = decodePtsIno(inode)
    if (pts) return this.getattrPts(context, inode, pts)
    throw new VfsErrnoError(Errno.ENOENT, "Unknown device inode")
  }

  private resolveOpenConsole(context: CallerContext): {
    readonly bound: boolean
    readonly slot?: number
    readonly generation?: number
    readonly info?: ReturnType<TtyTableView["readSlot"]>
  } {
    const view = this.resolveTtyTable(context)
    const identity = view?.consoleIdentity()
    if (!view || !identity) return { bound: false }
    const info = view.readSlot(identity.slot)
    if (!info.openable || info.generation !== identity.generation) return { bound: true }
    return { bound: true, slot: identity.slot, generation: identity.generation, info }
  }

  private consoleRecord(
    slot: number,
    generation: number,
    info: ReturnType<TtyTableView["readSlot"]>,
  ): InodeRecord {
    return this.makeRecord(
      INO_CONSOLE,
      {
        kind: NodeKinds.DEVICE,
        deviceId: `console:${slot}:${generation}`,
        rdev: DeviceNumber.CONSOLE,
      },
      info.mode,
      info.uid,
      TTY_GROUP_ID,
      1n,
      BigInt(generation),
    )
  }

  private lookupConsole(context: CallerContext): LookupResult | undefined {
    const resolved = this.resolveOpenConsole(context)
    if (!resolved.bound) return undefined
    if (!resolved.info || resolved.slot === undefined || resolved.generation === undefined) {
      throw new VfsErrnoError(Errno.ENXIO, "Console device is not openable")
    }
    return {
      inode: this.consoleRecord(resolved.slot, resolved.generation, resolved.info),
      entryVersion: `dev:console:${resolved.slot}:${resolved.generation}`,
    }
  }

  private getattrConsole(context: CallerContext): InodeRecord {
    const resolved = this.resolveOpenConsole(context)
    if (!resolved.bound) throw new VfsErrnoError(Errno.ENOENT, "Console device does not exist")
    if (!resolved.info || resolved.slot === undefined || resolved.generation === undefined) {
      throw new VfsErrnoError(Errno.ENXIO, "Console device is not openable")
    }
    return this.consoleRecord(resolved.slot, resolved.generation, resolved.info)
  }

  private lookupPts(context: CallerContext, name: Uint8Array): LookupResult | undefined {
    if (bytesEqual(name, PTS_PTMX_ENTRY.nameBytes)) {
      return { inode: this.staticRecord(PTS_PTMX_ENTRY), entryVersion: PTS_PTMX_ENTRY.versionTag }
    }
    const slot = parsePtsSlotName(name)
    if (slot === undefined) return undefined
    const view = this.resolveTtyTable(context)
    if (!view || slot >= view.capacity) return undefined
    const info = livePtsSlot(view, slot)
    if (!info) return undefined
    const gen = BigInt(info.generation)
    const ino = encodePtsIno(slot, gen)
    return {
      inode: this.makeRecord(
        ino,
        {
          kind: NodeKinds.DEVICE,
          deviceId: `pts:${slot}:${info.generation}`,
          rdev: ptsDeviceNumber(slot),
        },
        info.mode,
        info.uid,
        TTY_GROUP_ID,
        1n,
        gen,
      ),
      entryVersion: `dev:pts:${slot}:${info.generation}`,
    }
  }

  private getattrPts(context: CallerContext, inode: InodeId, pts: PtsBinding): InodeRecord {
    const view = this.resolveTtyTable(context)
    if (!view || pts.ptsId >= view.capacity) {
      throw new VfsErrnoError(Errno.ENOENT, "PTY slave does not exist")
    }
    const info = view.readSlot(pts.ptsId)
    if (!info.openable || BigInt(info.generation) !== pts.generation) {
      throw new VfsErrnoError(Errno.ENOENT, "PTY slave generation is no longer openable")
    }
    return this.makeRecord(
      inode,
      {
        kind: NodeKinds.DEVICE,
        deviceId: `pts:${pts.ptsId}:${info.generation}`,
        rdev: ptsDeviceNumber(pts.ptsId),
      },
      info.mode,
      info.uid,
      TTY_GROUP_ID,
      1n,
      pts.generation,
    )
  }

  async readlink(_context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    const def = STATIC_BY_INO.get(inode)
    if (def?.kind !== NodeKinds.SYMLINK) throw new VfsErrnoError(Errno.EINVAL, "Not a symlink")
    return { target: new Uint8Array(def.target), magicLink: false }
  }

  async readPages(): Promise<readonly Uint8Array[]> {
    throw new VfsErrnoError(Errno.ENOTSUP, "devfs does not support page leases")
  }

  async readRange(
    _context: CallerContext,
    inode: InodeId,
    _offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    if (inode === INO_NULL) return 0
    // As on Linux, /dev/full reads as /dev/zero, and /dev/random as /dev/urandom.
    if (inode === INO_ZERO || inode === INO_FULL) {
      into.fill(0)
      return into.byteLength
    }
    if (inode === INO_URANDOM || inode === INO_RANDOM) {
      fillRandomBounded(into)
      return into.byteLength
    }
    throw new VfsErrnoError(Errno.EINVAL, "Character device requires TTY transport")
  }

  async writeDevice(_context: CallerContext, inode: InodeId, bytes: Uint8Array): Promise<number> {
    if (inode === INO_NULL || inode === INO_ZERO || inode === INO_URANDOM || inode === INO_RANDOM) {
      return bytes.byteLength
    }
    // Every write to /dev/full fails, as Linux's write_full does.
    if (inode === INO_FULL) throw new VfsErrnoError(Errno.ENOSPC, "No space left on device")
    throw new VfsErrnoError(Errno.EINVAL, "Character device requires TTY transport")
  }

  async readDirectory(
    context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    if (inode === INO_ROOT) {
      const consoleOpen = this.resolveOpenConsole(context).info !== undefined
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: consoleOpen
          ? [CONSOLE_DIR_ENTRY].concat(STATIC_ROOT_DIR_ENTRIES)
          : STATIC_ROOT_DIR_ENTRIES,
      }))
    }
    if (inode === INO_PTS_DIR) {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({
        entries: ptsDirectoryEntries(this.resolveTtyTable(context)),
      }))
    }
    if (inode === INO_SHM_DIR) {
      return this.dirCursors.readPage(inode, cursor, limit, () => ({ entries: [] }))
    }
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
  }

  closeDirectoryCursor(cursor: DirectoryCursor): void {
    this.dirCursors.close(cursor)
  }

  async apply(_context: CallerContext, _tx: PreparedMutation): Promise<AppliedMutation> {
    throw new VfsErrnoError(Errno.EROFS, "devfs namespace is managed by the kernel")
  }

  async sync(throughMutation: bigint): Promise<SyncResult> {
    return { kind: "volatile", throughMutation }
  }

  async captureRevision(): Promise<ContentRoot> {
    throw new VfsErrnoError(Errno.ENOTSUP, "devfs does not support content revisions")
  }

  releaseRevision(): void {}
  retainOpen(): void {}
  releaseOpen(): void {}

  async getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    if (inode === INO_PTS_DIR) return { parent: INO_ROOT, name: new Uint8Array(PTS_NAME_BYTES) }
    if (inode === INO_SHM_DIR) return { parent: INO_ROOT, name: new Uint8Array(SHM_NAME_BYTES) }
    return undefined
  }

  /** Every node has the one name it is listed under, which `/proc/<pid>/fd` link text shows. */
  async getParentLinks(inode: InodeId): Promise<{
    readonly links: readonly ParentLink[]
    readonly truncated: boolean
  }> {
    const link = parentLinkOf(inode)
    return { links: link ? [link] : [], truncated: false }
  }

  /** devpts for `/dev/pts` and each terminal in it, devtmpfs for the rest of `/dev`. */
  async statfs(inode: InodeId): Promise<FilesystemUsage> {
    return isPtsInode(inode) ? DevfsUsage.PTS : DevfsUsage.DEV
  }

  async release(): Promise<void> {
    this.dirCursors.clear()
  }

  private lookupRoot(context: CallerContext, name: Uint8Array): LookupResult | undefined {
    if (bytesEqual(name, CONSOLE_NAME_BYTES)) return this.lookupConsole(context)
    for (const def of STATIC_ROOT_ENTRIES) {
      if (!bytesEqual(name, def.nameBytes)) continue
      return { inode: this.staticRecord(def), entryVersion: def.versionTag }
    }
    return undefined
  }

  private staticRecord(def: StaticDevEntry): InodeRecord {
    return this.makeRecord(def.ino, def, def.mode, 0, def.gid ?? ROOT_GID, def.nlink, 1n)
  }

  private makeRecord(
    ino: InodeId,
    node: DevNode,
    mode: number,
    uid: number,
    gid: number,
    nlink: bigint,
    generation: bigint,
  ): InodeRecord {
    return {
      ino,
      dev: this.devId,
      kind: node.kind,
      mode,
      uid,
      gid,
      nlink,
      size: node.kind === NodeKinds.SYMLINK ? BigInt(node.target.byteLength) : 0n,
      blocks: 0n,
      atimeNs: this.bootTimeNs,
      mtimeNs: this.bootTimeNs,
      ctimeNs: this.bootTimeNs,
      fileIdentity: `${this.volumeId}:${ino.toString(16)}:${generation.toString(16)}`,
      contentVersion: `dev:c:${generation.toString(16)}`,
      metadataVersion: `dev:m:${generation.toString(16)}`,
      dirRevision: 1n,
      inodeSealed: true,
      treeSealed: true,
      ...(node.kind === NodeKinds.DEVICE ? { deviceId: node.deviceId, rdev: node.rdev } : {}),
    }
  }
}

/** The directory a static node is listed in: `/dev/pts` for its clone node, `/dev` for the rest. */
function staticParentOf(def: StaticDevEntry): InodeId {
  return def === PTS_PTMX_ENTRY ? INO_PTS_DIR : INO_ROOT
}

/** The name `inode` is listed under in its devfs directory, if it is a live devfs node. */
function parentLinkOf(inode: InodeId): ParentLink | undefined {
  const def = STATIC_BY_INO.get(inode)
  if (def) return { parent: staticParentOf(def), name: new Uint8Array(def.nameBytes) }
  if (inode === INO_CONSOLE) return { parent: INO_ROOT, name: new Uint8Array(CONSOLE_NAME_BYTES) }
  const pts = decodePtsIno(inode)
  if (!pts) return undefined
  return { parent: INO_PTS_DIR, name: utf8Encoder.encode(String(pts.ptsId)) }
}

function fillRandomBounded(target: Uint8Array): void {
  if (target.byteLength === 0) return
  const scratch = new Uint8Array(Math.min(MAX_CRYPTO_CHUNK, target.byteLength))
  let offset = 0
  while (offset < target.byteLength) {
    const chunk = Math.min(scratch.byteLength, target.byteLength - offset)
    const slice = chunk === scratch.byteLength ? scratch : scratch.subarray(0, chunk)
    crypto.getRandomValues(slice)
    target.set(slice, offset)
    offset += chunk
  }
}
