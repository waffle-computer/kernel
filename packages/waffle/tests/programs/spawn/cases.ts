/** What a child of `posix_spawn` begins with. */
import { type Case, lines } from "../case.ts"

const NO_FLAG_AT_ANOTHER_NUMBER =
  "close-on-exec at another number than the opened one closes the file for the child"

const NO_SCRIPT =
  "posix_spawnp starts no script, and says ENOENT when the last entry of PATH is a file"

const SEARCHES = lines(
  "PATH=none:good tool: good/tool",
  "PATH=file:good tool: good/tool",
  "PATH=shut:good tool: good/tool",
  "PATH=good:shut tool: good/tool",
  "PATH=folder:good tool: good/tool",
  "PATH=none tool: ENOENT",
  "PATH=file tool: ENOTDIR",
  "PATH=file:none tool: ENOENT",
  "PATH=none:file tool: ENOTDIR",
  "PATH=shut:none tool: EACCES",
  "PATH=none:shut:file tool: EACCES",
  "PATH=closed:none tool: EACCES",
  "PATH=closed:good tool: good/tool",
  "PATH=folder:none tool: EACCES",
  "PATH=circle:good tool: ELOOP",
  "PATH=none:circle tool: ELOOP",
  "PATH= tool: ENOENT",
  "PATH=none good/tool: good/tool",
  "PATH=good file/tool: ENOTDIR",
  "PATH=lost:good tool: good/tool",
  "PATH=lost:none tool: ENOENT",
  "PATH=behind:good tool: good/tool",
  "PATH=behind tool: ENOTDIR",
  "PATH=barred:good tool: good/tool",
  "PATH=barred:none tool: EACCES",
  "a name that is too long: ENAMETOOLONG",
  "an entry that is too long, then good: good/tool",
)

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
    fails: { today: NO_FLAG_AT_ANOTHER_NUMBER },
  },
  {
    name: "a file opened with O_CLOEXEC is closed in the new program",
    script: "mark; echo status $?",
    out: lines("with the flag at 3: closed, without it at 9: open", "status 0"),
    fails: {
      today: "after the program has closed all its descriptors it can't open a file by name",
    },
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
  },
  {
    name: "posix_spawnp says what the search along PATH came to",
    script: "search spawnp; echo status $?",
    out: `${SEARCHES}${lines("only an entry that is too long: ENOENT", "status 0")}`,
    fails: { today: NO_SCRIPT },
  },
  {
    name: "execvp says what the search along PATH came to",
    script: "search execvp; echo status $?",
    out: `${SEARCHES}${lines("status 0")}`,
  },
  {
    name: "system runs a command in the shell and says how it ended",
    script: "shell; echo status $?",
    out: lines(
      "there is a shell: 1",
      "exit 3: exited with 3",
      "kill -9 $$: ended by 9",
      "no-such-program 2> /dev/null: exited with 127",
      "from the caller",
      "echo $WORD: exited with 0",
      "kill -INT $PPID: exited with 0",
      "heard: 0",
      "heard afterwards: 1",
      "kill -INT $$: ended by 2",
      "status 0",
    ),
  },
]
export default cases
