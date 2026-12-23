/** What a child of `posix_spawn` begins with. */
import { type Case, lines } from "../case.ts"

const NO_PLACES = "the C library of the released programs refuses to ask for a group or a session"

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
  {
    name: "a child begins in the group or the session that is asked for",
    script: "places; echo status $?",
    out: lines(
      "nothing asked: group inherited, session inherited, terminal of others",
      "a group of its own: group of its own, session inherited, terminal of others",
      "the group of another child: group asked for, session inherited, terminal of others",
      "a session, and the terminal it opens: group of its own, session of its own, terminal of its own",
      "a session without the terminal: group of its own, session of its own, terminal of others",
      "ids reset: group inherited, session inherited, terminal of others",
      "a group that is gone: EPERM",
      "a negative group: EINVAL",
      "both: EPERM",
      "children left: none",
      "status 0",
    ),
    fails: { today: NO_PLACES, new: NO_PLACES },
  },
]
export default cases
