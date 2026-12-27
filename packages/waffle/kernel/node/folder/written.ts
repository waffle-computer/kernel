/** Calls that write to a file of the folder that a program has open, or change something else about it. */
import { Access, EBADF, EINVAL, FdFlag, SAVING_FLAGS } from "../../abi/wire.ts"
import { type CombinedCalls, F, FILE_ACCESS, type FileCalls } from "../../core.ts"
import { changeTimes } from "./attributes.ts"
import { AT_END, For } from "./computer.ts"
import type { OpenFiles } from "./open-files.ts"
import { NO_TICKET, type Paths } from "./paths.ts"
import { callerOf, isAppending, isPathOnly, isWritten } from "./rows.ts"

/** By the two bits of `Access`. When a program has asked for neither, the kernel lets it read nothing. */
const WAYS = [For.READING, For.READING, For.WRITING, For.BOTH] as const
const BOTH_WAYS = Access.READ | Access.WRITE
const SAVES_ALL = SAVING_FLAGS & ~FdFlag.DSYNC

/** How the computer has to open a file for what a program has asked. */
export function flagsFor(access: number, fdflags: number): number {
  const isAtEnd = (fdflags & FdFlag.APPEND) !== 0
  const savesAll = (fdflags & SAVES_ALL) !== 0
  const savesContents = (fdflags & FdFlag.DSYNC) !== 0
  return (
    WAYS[access & BOTH_WAYS]! |
    (isAtEnd ? For.APPENDING : 0) |
    (savesAll ? For.SAVING : 0) |
    (savesContents ? For.SAVING_CONTENTS : 0)
  )
}

/** How a kind of open files is written. */
export function writesFor(
  calls: CombinedCalls,
  paths: Paths,
  open: OpenFiles,
): Pick<FileCalls, "write" | "writeAt" | "isWhole"> {
  const { kernel } = calls
  const { computer } = open
  /** Where a write to the end has ended. Others may have written behind it by now, and then that is only near. */
  function endOf(file: number, otherwise: number): number {
    const seen = computer.look(file)
    return typeof seen === "number" ? otherwise : Number(seen.size)
  }
  return {
    // So a short line in several pieces is not torn apart by what another process writes to the end.
    isWhole: true,
    write(_, file, from) {
      if (from.length === 0) return 0
      const isAtEnd = isAppending(kernel, file)
      let count = 0
      const end = open.move(paths.ticketOf(file), (row, position) => {
        const to = open.fileFor(row, isAtEnd)
        count = computer.write(to, from, isAtEnd ? AT_END : position)
        if (count < 0) return count
        return isAtEnd ? endOf(to, position + count) : position + count
      })
      return end === undefined ? -EBADF : count
    },
    writeAt(_, file, from, position) {
      calls.moves(from.length)
      // As on Linux, a file that is open for writing at the end is written there whatever the place.
      const isAtEnd = isAppending(kernel, file)
      const count = open.using(paths.ticketOf(file), (row) =>
        computer.write(open.fileFor(row, isAtEnd), from, isAtEnd ? AT_END : position),
      )
      return count ?? -EBADF
    },
  }
}

export function addWriting(calls: CombinedCalls, paths: Paths, open: OpenFiles): void {
  const { kernel } = calls
  const { computer } = open

  const truncate = calls.truncate.bind(calls)
  calls.truncate = (p, fd, size) => {
    const file = calls.fileOf(p, fd)
    const ticket = paths.ticketOf(file)
    if (ticket === NO_TICKET) return truncate(p, fd, size)
    if (isPathOnly(kernel, file)) return -EBADF
    if (!isWritten(kernel, file)) return -EINVAL
    return open.using(ticket, (row) => computer.cut(open.fileOf(row), size)) ?? -EBADF
  }
  const setFlags = calls.setFlags.bind(calls)
  calls.setFlags = (p, fd, flags) => {
    const file = calls.fileOf(p, fd)
    const ticket = paths.ticketOf(file)
    if (ticket !== NO_TICKET && isWritten(kernel, file)) {
      const errno = open.using(ticket, (row) => prepare(row, file, flags)) ?? -EBADF
      if (errno < 0) return errno
    }
    return setFlags(p, fd, flags)
  }
  /** The descriptor has to be there before the flag says that it is used. */
  function prepare(row: number, file: number, flags: number): number {
    const now = kernel.fileWord(file, F.Flags)
    const next = (now & SAVING_FLAGS) | (flags & FdFlag.APPEND)
    return open.makeFor(row, (flags & FdFlag.APPEND) !== 0, flagsFor(now >> FILE_ACCESS, next))
  }
  const fsync = calls.fsync.bind(calls)
  calls.fsync = (p, fd) => {
    const file = calls.fileOf(p, fd)
    const ticket = paths.ticketOf(file)
    if (ticket === NO_TICKET) return fsync(p, fd)
    if (isPathOnly(kernel, file)) return -EBADF
    const errno = open.using(ticket, (row) => computer.save(open.fileOf(row))) ?? -EBADF
    // The descriptor is there, so it is one that only names the file. Nothing was written through it.
    return errno === -EBADF ? 0 : errno
  }
  const setTimes = calls.setTimes.bind(calls)
  calls.setTimes = (p, fd, atime, mtime) => {
    const file = calls.fileOf(p, fd)
    const ticket = paths.ticketOf(file)
    if (ticket === NO_TICKET) return setTimes(p, fd, atime, mtime)
    if (isPathOnly(kernel, file)) return -EBADF
    const caller = callerOf(kernel, p.home)
    const errno = open.withFile(ticket, (end, mounted) =>
      changeTimes(computer, { end, mounted, caller }, atime, mtime),
    )
    return errno ?? -EBADF
  }
}
