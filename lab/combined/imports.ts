/**
 * The imports of `lab/abi` with the few that the joined kernel answers in another way: a short write to a
 * pipe in several pieces is one write, directories are listed straight into the guest, and files can be synced.
 * Five calls come from `core/`, where there is more than one version of them.
 */
import { BLOCK, GONE } from "../abi/calls.ts"
import { follow, narrow, SLOW } from "../abi/gate.ts"
import { GOES_ON, type GuestImport, makeImports } from "../abi/imports.ts"
import { type BlockingImport, blockingImport, type Placement, Restart, type Seat, type SeldomWaits } from "../abi/placement.ts"
import { EFAULT, EINTR, EINVAL, type Guest, Whence, writeByteString, writeU64 } from "../abi/wire.ts"
import { threadImports } from "../threads/imports.ts"
import type { CombinedCalls } from "./calls.ts"
import { type FiveCalls, SIGNATURES } from "./core/five.ts"
import { pread, pwrite } from "./more-calls.ts"
import { MORE, moreImports } from "./more-imports.ts"
import { PIPE_BUF } from "./kernel/layout.ts"
import { type AddedImport, FINISH_OPEN, modules } from "./modules.ts"
import type { Task } from "./task.ts"

function bound(seat: Seat<Task>, call: AddedImport, placement: Placement<Task>): WebAssembly.ImportValue {
  if (typeof call === "function") return placement.plain(seat, call as WebAssembly.ImportValue, "i".repeat(call.length))
  if ("seldom" in call) return placement.plain(seat, call.seldom as WebAssembly.ImportValue, "i".repeat(call.seldom.length), GOES_ON)
  return blockingImport(placement, seat, call)
}

const IOVEC_BYTES = 8
const DIRENT_BYTES = 24
/** Reused for writes in pieces. Nothing in it outlives the call. */
const joined = new Uint8Array(PIPE_BUF)

export function makeGuestImports(
  wanted: readonly GuestImport[], seat: Seat<Task>, guest: Guest, calls: CombinedCalls, five: FiveCalls, placement: Placement<Task>,
): WebAssembly.Imports {
  const imports = makeImports(wanted, seat, guest, calls, placement) as Record<string, Record<string, WebAssembly.ImportValue>>
  const code = (result: number): number => (result < 0 && result !== BLOCK && result !== GONE ? -result : result)

  /** The length of a write in several pieces that a pipe must take as one, or 0. */
  function pieces(iovs: number, count: number): number {
    if (count < 2 || !guest.holds(iovs, count * IOVEC_BYTES)) return 0
    const { view } = guest
    let total = 0
    let used = 0
    for (let i = 0; i < count; i++) {
      const length = view.getUint32(iovs + i * IOVEC_BYTES + 4, true)
      total += length
      if (length > 0) used++
    }
    return used > 1 && total <= PIPE_BUF ? total : 0
  }
  function gather(iovs: number, count: number): boolean {
    const { view, bytes } = guest
    let at = 0
    for (let i = 0; i < count; i++) {
      const from = view.getUint32(iovs + i * IOVEC_BYTES, true)
      const length = view.getUint32(iovs + i * IOVEC_BYTES + 4, true)
      if (!guest.holds(from, length)) return false
      joined.set(bytes.subarray(from, from + length), at)
      at += length
    }
    return true
  }
  function write(fd: number, iovs: number, count: number, out: number): number {
    iovs >>>= 0
    const total = seat.progress === 0 ? pieces(iovs, count) : 0
    if (total === 0 || !calls.isPipe(seat.proc, fd)) return scattered(fd, iovs, count, out)
    if (!gather(iovs, count)) return EFAULT
    const n = calls.write(seat.proc, fd, joined.subarray(0, total))
    if (n < 0) return code(n)
    guest.view.setUint32(out >>> 0, n, true)
    return 0
  }
  /** As in `lab/abi`: each piece until it is all written, with what was moved kept on the seat. */
  function scattered(fd: number, iovs: number, count: number, out: number): number {
    let skip = seat.progress
    for (let i = 0; i < count; i++) {
      const at = iovs + i * IOVEC_BYTES
      if (!guest.holds(at, IOVEC_BYTES)) return cutShort(EFAULT, out)
      const from = guest.view.getUint32(at, true)
      const length = guest.view.getUint32(at + 4, true)
      if (skip >= length && (length > 0 || count > 1)) {
        skip -= length
        continue
      }
      if (!guest.holds(from, length)) return cutShort(EFAULT, out)
      const errno = writeAll(fd, from + skip, length - skip)
      skip = 0
      if (errno === BLOCK || errno === GONE) return errno
      if (errno !== 0) return cutShort(errno, out)
    }
    return endWrite(out)
  }
  function writeAll(fd: number, from: number, length: number): number {
    do {
      const n = calls.write(seat.proc, fd, guest.bytes.subarray(from, from + length))
      if (n < 0) return code(n)
      seat.progress += n
      from += n
      length -= n
    } while (length > 0)
    return 0
  }
  function endWrite(out: number): number {
    guest.view.setUint32(out >>> 0, seat.progress, true)
    seat.progress = 0
    return 0
  }

  /** Move the pieces of `iovs` one after the other, to or from `position` on. What was moved is kept on the seat while the disk has to help. */
  function placed(iovs: number, count: number, position: number, out: number, move: (bytes: Uint8Array, at: number) => number): number {
    if (position < 0) return EINVAL
    if (!guest.holds(out >>> 0, 4)) return EFAULT
    let skip = seat.progress
    for (let i = 0; i < count; i++) {
      const at = (iovs >>> 0) + i * IOVEC_BYTES
      if (!guest.holds(at, IOVEC_BYTES)) return cutShort(EFAULT, out)
      const from = guest.view.getUint32(at, true)
      const length = guest.view.getUint32(at + 4, true)
      if (!guest.holds(from, length)) return cutShort(EFAULT, out)
      for (let done = Math.min(skip, length); done < length; ) {
        const n = move(guest.bytes.subarray(from + done, from + length), position + seat.progress)
        if (n === BLOCK) return BLOCK
        if (n <= 0) return cutShort(-n, out)
        seat.progress += n
        done += n
      }
      skip = Math.max(0, skip - length)
    }
    return endWrite(out)
  }
  /** Something is wrong with the next piece. Those before it count. */
  const cutShort = (errno: number, out: number): number => (seat.progress > 0 || errno === 0 ? endWrite(out) : errno)

  const scratch = new Uint8Array(DIRENT_BYTES)
  const fields = new DataView(scratch.buffer)
  function readdir(fd: number, buf: number, len: number, cookie: bigint, used: number): number {
    buf >>>= 0
    len >>>= 0
    if (!guest.holds(buf, len)) return EFAULT
    const { bytes, view } = guest
    let at = 0
    const found = calls.list(seat.proc, fd, Number(cookie), (name, ino, type, next) => {
      writeU64(fields, 0, next)
      writeU64(fields, 8, ino)
      fields.setUint32(16, name.length, true)
      fields.setUint32(20, type, true)
      // The last entry is cut where the buffer ends, which tells libc to ask again.
      bytes.set(at + DIRENT_BYTES <= len ? scratch : scratch.subarray(0, len - at), buf + at)
      at += DIRENT_BYTES
      if (at < len) writeByteString(name, bytes, buf + at, Math.min(name.length, len - at))
      at += name.length
      return at < len
    })
    if (found < 0) return code(found)
    view.setUint32(used >>> 0, Math.min(at, len), true)
    return 0
  }

  function tell(fd: number, out: number): number {
    const position = calls.seek(seat.proc, fd, 0, Whence.CUR)
    if (position < 0) return -position
    writeU64(guest.view, out >>> 0, position)
    return 0
  }

  const waits = (arity: number, call: BlockingImport["call"], restart: Restart, interrupted: BlockingImport["call"]): BlockingImport => ({ arity, call, restart, interrupted })
  const never = (): number => EINTR
  /** A call that never waits, or seldom, with the place where a long run of them gives way. */
  const plain = (signature: string, call: WebAssembly.ImportValue, seldom?: SeldomWaits): WebAssembly.ImportValue => placement.plain(seat, call, signature, seldom)
  /** `open` may wait long for a file's contents, so a handler without `SA_RESTART` ends it. */
  const toOpen: SeldomWaits = {
    restart: Restart.SYS,
    interrupted() {
      calls.files.questions.withdraw(seat.proc.slot)
      return EINTR
    },
  }
  const added = Object.assign({}, ...modules.imports.map((make) => make(seat, guest, calls))) as Readonly<Record<string, AddedImport>>
  /** An `open` that waits for another program does so in a second import, so all others cost a plain call. */
  function opening(signature: string, open: (...args: number[]) => number): WebAssembly.ImportValue {
    const second = added[FINISH_OPEN]
    if (!second) return plain(signature, open, toOpen)
    const first = (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number): number => {
      const errno = open(a, b, c, d, e, f, g, h, i)
      if (errno !== 0 || calls.halfOpen === 0) return errno
      seat.progress = calls.halfOpen
      calls.halfOpen = 0
      return SLOW
    }
    return follow(signature, plain(signature, first, toOpen), bound(seat, second, placement))
  }
  const FILE_MODE = 0o600
  const own: Readonly<Record<string, () => WebAssembly.ImportValue>> = {
    ...threadImports(seat, guest, calls, placement),
    "wasi_snapshot_preview1.fd_write": () => placement.blocking(seat, waits(4, write, Restart.SYS, (_fd, _iovs, _count, out) => (seat.progress > 0 ? endWrite(out) : EINTR))),
    "wasi_snapshot_preview1.fd_pread": () => placement.blocking(seat, { ...waits(5, (fd, iovs, count, at, out) => placed(iovs, count, at, out, (bytes, from) => pread(calls, seat.proc, fd, bytes, from)), Restart.NOINTR, never), signature: "iiifi" }),
    "wasi_snapshot_preview1.fd_pwrite": () => placement.blocking(seat, { ...waits(5, (fd, iovs, count, at, out) => placed(iovs, count, at, out, (bytes, to) => pwrite(calls, seat.proc, fd, bytes, to)), Restart.NOINTR, never), signature: "iiifi" }),
    "wasi_snapshot_preview1.fd_sync": () => placement.blocking(seat, waits(1, (fd) => code(calls.fsync(seat.proc, fd)), Restart.NOINTR, never)),
    "wasi_snapshot_preview1.fd_datasync": () => placement.blocking(seat, waits(1, (fd) => code(calls.fsync(seat.proc, fd)), Restart.NOINTR, never)),
    "runtime_fs.sync": () => placement.blocking(seat, waits(0, () => calls.sync(seat.proc), Restart.NOINTR, never)),
    "wasi_snapshot_preview1.fd_tell": () => tell as WebAssembly.ImportValue,
    "wasi_snapshot_preview1.fd_readdir": () => plain("iiiIi", readdir as WebAssembly.ImportValue, GOES_ON),
    "runtime_fs.path_open_mode": () => opening(SIGNATURES.open, five.open),
    "wasi_snapshot_preview1.path_open": () =>
      opening("iiiiinxii", (fd, dirflags, path, length, oflags, rights, fdflags, out) => five.open(fd!, dirflags!, path!, length!, oflags!, rights!, fdflags!, FILE_MODE, out!)),
    "wasi_snapshot_preview1.fd_close": () => plain(SIGNATURES.close, five.close as WebAssembly.ImportValue),
    "runtime_fs.path_filestat_ext": () => plain(SIGNATURES.stat, five.stat as WebAssembly.ImportValue, GOES_ON),
    "runtime_proc.fd_dup": () => plain(SIGNATURES.dup, five.dup as WebAssembly.ImportValue),
    "runtime_proc.dup": () => ((fd: number) => five.dup(fd, 0, 0)) as WebAssembly.ImportValue,
    // The first fork of a program waits until the module for its children is made.
    "runtime_proc.fork_reserve": () => placement.blocking(seat, waits(0, () => calls.forkReserve(seat.proc), Restart.NOINTR, never)),
    "runtime_proc.signal_mask": () => placement.blocking(seat, { ...waits(3, five.mask, Restart.NOINTR, never), ...(five.quickMask && { quick: five.quickMask }) }),
  }
  let more: ReturnType<typeof moreImports> | undefined
  for (const { module, name } of wanted) {
    const key = `${module}.${name}`
    const make = own[key]
    const another = added[key]
    if (another) imports[module]![name] = bound(seat, another, placement)
    else if (make) imports[module]![name] = make()
    if (another || make || !MORE.has(key)) continue
    more ??= moreImports(seat, guest, calls)
    const [signature, call, seldom] = more[key]!
    imports[module]![name] = plain(signature, call as WebAssembly.ImportValue, seldom)
  }
  return imports
}
