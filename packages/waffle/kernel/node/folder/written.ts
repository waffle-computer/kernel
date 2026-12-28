/** How the computer has to open a file for what a program has asked. */
import { Access, FdFlag, SAVING_FLAGS } from "../../abi/wire.ts"
import { For } from "./computer.ts"

/** By the two bits of `Access`. When a program has asked for neither, the kernel lets it read nothing. */
const WAYS = [For.READING, For.READING, For.WRITING, For.BOTH] as const
const BOTH_WAYS = Access.READ | Access.WRITE
const SAVES_ALL = SAVING_FLAGS & ~FdFlag.DSYNC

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
