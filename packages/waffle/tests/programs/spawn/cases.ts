/** What a child of `posix_spawn` begins with. */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "an open action follows all flags of open",
    script: "opens; echo status $?",
    out: lines(
      "only to read: read old, write EBADF",
      "without an access mode: read old, write EBADF",
      "at the end: append, read EBADF, write ok",
      "file has [oldnew]",
      "through a link: ELOOP",
      "a FIFO without waiting: nonblock, read , write EBADF",
      "only the path: path only, read EBADF, write EBADF",
      "only the link: path only, read EBADF, write EBADF",
      "file has [oldnew]",
      "only the path of nothing: ENOENT",
      "made: ENOENT",
      "a folder: ENOTDIR",
      "a new one: EEXIST",
      "another new one: read EBADF, write ok",
      "made with 640",
      "close-on-exec at another number: read oldnew, write EBADF",
      "close-on-exec at the first free number: closed",
      "status 0",
    ),
  },
]
export default cases
