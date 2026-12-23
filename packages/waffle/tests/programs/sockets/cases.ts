/**
 * Sockets as a program sees them: TCP and datagrams on this machine, and unix sockets. The programs beside this print
 * what each call answered, and `out` is what they print on Linux.
 */
import { type Case, lines } from "../case.ts"

/** Most of it is the same for a unix socket and for TCP. */
const KINDS = ["unix", "tcp"] as const
type Kind = (typeof KINDS)[number]

interface Both {
  readonly name: string
  readonly run: string
  out(kind: Kind): readonly string[]
}
const BOTH: readonly Both[] = [
  {
    name: "a receive for more than fits waits for all of it",
    run: "transfer whole",
    out: (kind) => [
      `${kind}: one receive for 1310720 waits for all: 1310720, right 1, then the end: 0, exited with 0`,
    ],
  },
  {
    name: "a receive for all waits for each part, and ends at the end",
    run: "transfer parts",
    out: (kind) => [
      `${kind}: in two parts: 6 abcdef, up to the end: 5 short, at the end: 0, exited with 0`,
    ],
  },
  {
    name: "MSG_DONTWAIT and MSG_PEEK wait for nothing more",
    run: "transfer at-once",
    out: (kind) => [
      `${kind}: nothing is there: EAGAIN, EAGAIN, EAGAIN, a look for more: 3, without waiting: 3, two of six: 2 ab, the others: 4 cdef`,
    ],
  },
  {
    name: "a receive for all gives what came in its time",
    run: "transfer late",
    out: (kind) => [
      `${kind}: nothing in time: EAGAIN, EAGAIN, a part in time: 2 ab, without waiting: EAGAIN, at once 1`,
    ],
  },
  {
    name: "an end that is shut to write can still read",
    run: "transfer shut-to-write",
    out: (kind) => [
      `${kind}: the end wakes a poll: 1, read: 0, write goes on: 5`,
      "exited with 0, it came: 5, write: EPIPE",
    ],
  },
  {
    name: "a connection that nobody took is reset with its listener",
    run: "reset never-taken",
    out: (kind) => [`${kind}: IN OUT ERR HUP, read ECONNRESET, 0, write EPIPE`],
  },
  {
    name: "a connection waits while its taker has no descriptor left",
    run: "reset no-room",
    out: (kind) => [
      `${kind}: no descriptor: EMFILE, EMFILE, it still waits: IN, then it is taken, and the first one: 1, again none: EMFILE`,
      "the other one, when the listener closes: IN OUT ERR HUP, read ECONNRESET, 0, write EPIPE",
    ],
  },
  {
    name: "a send that waits gives what went when the other end goes",
    run: "reset midway",
    // TCP hears of the reset once, and a unix socket only that nobody is there.
    out: (kind) => [
      `${kind}: a part went: 1, then ${kind === "tcp" ? "ECONNRESET" : "EPIPE"}, EPIPE, exited with 0`,
    ],
  },
  {
    name: "a parent and its child talk over it",
    run: "inherit fork",
    out: (kind) => [
      `${kind}: the child hears a, then the end: 1`,
      "the parent hears b, exited with 0",
    ],
  },
  {
    name: "the end comes when the last process closes it",
    run: "inherit last",
    out: (kind) => [`${kind}: an end while the child has it: 0, exited with 0, then: 1`],
  },
  {
    name: "a file's calls work on it",
    run: "datagram stream",
    out: (kind) => [
      `${kind}: a socket: 1, does it wait: 0, read: EAGAIN, seek: ESPIPE, a write wakes a poll: 1, read: 12 from a child, exited with 0`,
    ],
  },
  {
    name: "a full one says so, and a send that waits goes on",
    run: "room fills",
    out: (kind) => [
      `${kind}: a part went: 1, then EAGAIN, nothing, room again: 1, all came in order: 1`,
      "a write that waited: 4194304, exited with 0",
    ],
  },
  {
    name: "a full one is free the other way",
    run: "room one-way",
    out: (kind) => [`${kind}: the other way is free: x, its end: 1, a full one: IN`],
  },
  {
    name: "random calls answer as a model of it does",
    run: "model",
    out: (kind) => [
      `${kind}: 150 sequences are right, with much data: 1, and unread data at the end: 1`,
    ],
  },
  {
    name: "a send goes on when another thread closes its descriptor",
    run: "closing send",
    out: (kind) => [`${kind}: the peer has all: 1, then the end: 1, the call sent: 4194304`],
  },
]
const both = BOTH.flatMap(({ name, run, out }) =>
  KINDS.map((kind): Case => ({
    name: `${kind}: ${name}`,
    script: `${run} ${kind}`,
    out: lines(...out(kind)),
  })),
)

/** So many bytes wait, and a receive wants so many: at once, or all of them. */
const waiting = (kind: Kind, queued: number, wanted: number): string => {
  const taken = Math.min(queued, wanted)
  return `${kind}: ${queued} wait, a look sees ${queued}, right 1. A receive for ${wanted} gives ${taken}, right 1, ${queued - taken} stay: 1, exited with 0`
}
const waits = (kind: Kind, kib: number): Case => {
  const most = kib * 1024
  const less = (most / 4) * 3
  const more = (most / 4) * 5
  return {
    name: `${kind}: a receive takes all that is there, up to the ${kib} KiB it wants`,
    script: `transfer waits ${kind} ${kib}`,
    out: lines(
      waiting(kind, most, most),
      waiting(kind, less, most),
      waiting(kind, less, most),
      waiting(kind, more, most),
      waiting(kind, more, more),
    ),
  }
}
/** The larger ones take more than 64 KiB, and less than Linux keeps for the one who receives. */
const large = [waits("unix", 48), waits("tcp", 48), waits("unix", 128), waits("tcp", 64)]

/** What each waiting call answers in the end, when signals came before that and their handlers had SA_RESTART. */
const RESTARTS = {
  accept: "it goes on, then 1",
  receive: "it goes on, then 3",
  "receive-tcp": "it goes on, then 3",
  "receive-all": "it goes on, then 3",
  // One with a timeout never goes on.
  "receive-timed": "EINTR",
  send: "it goes on, then 1",
  connect: "it goes on, then 0",
  empty: "it goes on, then 0",
} as const
const restarts = Object.entries(RESTARTS).flatMap(([call, end]): readonly Case[] => [
  {
    name: `signals with SA_RESTART during a call: ${call}`,
    script: `restarts goes-on ${call}`,
    out: lines(`${call}: ${end}`),
  },
  {
    name: `a signal ends a call: ${call}`,
    script: `restarts ends ${call}`,
    out: lines(`${call}: EINTR`),
  },
])

const alone: readonly Case[] = [
  {
    name: "a bound name is a socket with the mode of the umask",
    script: "node kind",
    out: lines("a socket 1, size 0, links 1, mode 750"),
  },
  {
    name: "the file of a socket can't be opened, cut or bound again, and can have a second name",
    script: "node no-file",
    out: lines(
      "bind again: EADDRINUSE",
      "create it: EEXIST, a folder: EEXIST",
      "open to read: ENXIO, to write: ENXIO, to create or write: ENXIO",
      "truncate: EINVAL",
      "another name for it: 0, the same node 1, links 2",
      "its listener hears: x",
    ),
  },
  {
    name: "a folder of 300 files lists its one socket as a socket",
    script: "node list",
    out: lines("files 300, sockets 1"),
  },
  {
    name: "the file of a socket can be renamed, and its listener stays",
    script: "node renamed",
    out: lines(
      "the same node 1, a socket 1, mode 600, links 1",
      "by the old name: ENOENT",
      "by the new name its listener hears: x",
    ),
  },
  {
    name: "links, dots and a whole path lead to the same socket",
    script: "names links",
    out: lines(
      "it is in deep: 1, and not here: ENOENT",
      "link: a",
      "second: a",
      "alias/../listener: a",
      "/work/deep/../deep/listener: a",
      "round: ELOOP",
      "nowhere: ENOENT",
      "bind to a link: EADDRINUSE, to one that leads nowhere: EADDRINUSE",
      "../listener: a",
    ),
  },
  {
    name: "a connect tells what is wrong with a path",
    script: "names kinds",
    out: lines(
      "file: ECONNREFUSED",
      "folder: ECONNREFUSED",
      "missing: ENOENT",
      "file/no: ENOTDIR",
      "closed/listener: EACCES",
      "quiet: EACCES",
      "bound: ECONNREFUSED",
      "gone: ECONNREFUSED",
      "bind below a file: ENOTDIR, in no folder: ENOENT, in a closed one: EACCES",
      "bind twice: EINVAL",
    ),
  },
  {
    name: "a listener goes with its name, and the old name is free",
    script: "names renamed",
    out: lines("name: 2", "moved: 1", "moved: ECONNREFUSED", "name: 2"),
  },
  {
    name: "a connection outlives the name of its listener",
    script: "names unlinked",
    out: lines(
      "name: ENOENT",
      "a connection goes on: x",
      "one that waited is taken: 1",
      "name: 2",
      "the name stays when its socket is closed: 1",
      "name: ECONNREFUSED",
    ),
  },
  {
    name: "sockets in three filesystems with one name are three",
    script: "names places",
    out: lines("/dev/shm/one: c", "/tmp/one: b", "/work/one: a"),
  },
  {
    name: "a name may have any bytes",
    script: "names bytes",
    out: lines(
      "names in no folder that differ in a byte: 5 of 5 are right",
      "one that is taken: EADDRINUSE",
      "and when its socket is closed: 0",
      "a path with such a byte: 1, and another: 2",
    ),
  },
  {
    name: "a name that fills its place needs no zero at the end",
    script: "names longest",
    out: lines(
      "room for 108 bytes. A name that fills it: 0, connect: 0",
      "an address that is longer: EINVAL",
      "a file of that name is there: 1",
    ),
  },
  {
    name: "one IPv6 listener serves both families",
    script: "ports both",
    out: lines(
      "it has a port: 1, taken for IPv4 too: EADDRINUSE, only for IPv6, too late: EINVAL, and for an IPv4 socket: ENOPROTOOPT",
      "before it listens: ECONNREFUSED",
      "IPv4 reaches it: 1, IPv6 reaches it: 1",
    ),
  },
  {
    name: "a listener for IPv6 alone leaves IPv4 out",
    script: "ports one",
    out: lines("IPv6 reaches it: 1, IPv4 doesn't: ECONNREFUSED"),
  },
  {
    name: "a client that chose its port keeps it, also after a refusal",
    script: "ports own",
    out: lines(
      "refused: ECONNREFUSED, the port stays: 1, taken: EADDRINUSE",
      "connect: 0, the same port: 1, and the listener sees it: 1, taken: EADDRINUSE",
      "it hears: x, the end: 1, then the port is free: 0",
    ),
  },
  {
    name: "a queue for N connections takes one more",
    script: "backlog size",
    out: lines("0: 1 wait", "1: 2 wait", "2: 3 wait", "3: 4 wait"),
  },
  {
    name: "a connect waits for room in a full queue",
    script: "backlog taken",
    out: lines(
      "one more waits: 1, until one is taken: c, the queue is full again: 1, exited with 0",
      "it is the last one: x",
    ),
  },
  {
    name: "a second listen with more room lets one in that waits",
    script: "backlog longer",
    out: lines("it waits: 1, until the queue is longer: c, exited with 0"),
  },
  {
    name: "a second listen with less room lets nobody in until there is some",
    script: "backlog shorter",
    out: lines("it waits: 1, one is taken, and it still waits: 1, one more: c, exited with 0"),
  },
  {
    name: "one that waits for room is refused when the listener closes",
    script: "backlog gone",
    out: lines("it waits: 1, until the listener closes: r, exited with 0"),
  },
  {
    name: "the room that a killed program waited for goes to another",
    script: "backlog killed",
    out: lines(
      "the first one waits: 1, ended by 9, the second one waits: 1, then not: c, exited with 0",
    ),
  },
  {
    name: "those that wait by two names are in one queue",
    script: "backlog two-names",
    out: lines("both wait: 1, both come: 1, exited with 0, exited with 0"),
  },
  {
    name: "an end that is shut to read doesn't end the other one",
    script: "transfer shut-to-read",
    out: lines(
      "read: 0, the other one: OUT, no end there: EAGAIN, write goes on: 3, then not: EPIPE, and an end: 0",
    ),
  },
  {
    name: "one long send has one time for all of it",
    script: "timeouts long",
    out: lines("a part in time: 1, exited with 0"),
  },
  {
    name: "each call that waits ends with EAGAIN when its time is over",
    script: "timeouts nothing",
    out: lines(
      "the time: 70000 us, receive: EAGAIN, not before: 1, read: EAGAIN, send: EAGAIN, write: EAGAIN",
      "accept: EAGAIN, connect: EAGAIN, a datagram: EAGAIN",
    ),
  },
  {
    name: "a call that doesn't wait pays no heed to the times",
    script: "timeouts without",
    out: lines(
      "exited with 0",
      "a short time takes nothing away: 131072, right 1",
      "receive: EAGAIN, a part is sent: 1, then EAGAIN, at once: 1",
    ),
  },
  {
    name: "a spawned program has a connection by its new numbers",
    script: "inherit spawn",
    out: lines(
      "not marked: open open, marked: EBADF EBADF",
      "a stream: 1, child hears parent",
      "parent hears child",
      "the end: 1, exited with 0",
    ),
  },
  {
    name: "the next program reads what was sent to the one before",
    script: "inherit exec",
    out: lines(
      "not marked: open open, marked: EBADF EBADF",
      "a stream: 1, child hears parent",
      "parent hears child",
      "the end: 1, exited with 0",
    ),
  },
  {
    name: "a file's calls work on datagrams, one record each",
    script: "datagram records",
    out: lines(
      "a socket: 1, nothing yet: EAGAIN, OUT",
      "write: 10, send: 6, then IN OUT",
      "a look with room for three: 3 one, cut 1, all of it: 10 one record, cut 0",
      "read three: 3 sec, the others are gone: EAGAIN",
      "an empty record: 0, IN OUT, read: 0, then EAGAIN",
    ),
  },
  {
    name: "a parent and its child share the queue of a port",
    script: "datagram shared",
    out: lines(
      "the same port: 1, a socket: 1, the child has: 12 to the child",
      "exited with 0",
      "the parent has: 13 to the parent",
    ),
  },
  {
    name: "a listener is ready until its connection is taken",
    script: "listener ready",
    out: lines(
      "nobody: EAGAIN, nothing",
      "one comes: IN, still IN, it is taken, and waits: 1, marked: 0, then nothing, EAGAIN",
      "asked for: waits 0, marked 1, read: EAGAIN",
      "a poll wakes: 1, an accept wakes: x, exited with 0",
    ),
  },
  {
    name: "a wrong call on a listener takes no connection away",
    script: "listener wrong",
    out: lines(
      "wrong flags: 6 of 6 refused, the connection is there: x",
      "accept on a pipe: ENOTSOCK, on none: EBADF, on a connection: EINVAL, on one that doesn't listen: EINVAL",
    ),
  },
  {
    name: "a call on the wrong kind of socket gives its reason",
    script: "listener reasons",
    out: lines(
      "the listener itself: receive ENOTCONN, send EPIPE, connect EISCONN",
      "a local one: receive EINVAL, send ENOTCONN, listen without a name: EINVAL, shutdown: 0, a wrong way: EINVAL",
    ),
  },
  {
    name: "a copied listener goes on until the last copy closes",
    script: "listener copies",
    out: lines(
      "one state for both: EAGAIN, the copy serves: answer",
      "it hears: question, the end: 1, the client hears the end: 1, write: EPIPE",
      "without the last copy: ECONNREFUSED",
    ),
  },
  {
    name: "the port of a killed listener is free at once",
    script: "listener killed",
    out: lines("taken: EADDRINUSE, ended by 9, free: 1"),
  },
  {
    name: "a receive goes on when another thread closes its descriptor, and a copy stays",
    script: "closing copy",
    out: lines("closed: EBADF, the call has all: 8 halfmore, the copy goes on: x"),
  },
  {
    name: "a receive goes on when another thread closes the last descriptor",
    script: "closing last",
    out: lines(
      "closed: EBADF, the call has all: 8 halfmore, then the peer hears the end: 1, write: EPIPE",
    ),
  },
  {
    name: "an accept goes on when another thread closes the listener",
    script: "closing accept",
    out: lines("the call takes a connection: 1, which works: x, then nobody listens: ECONNREFUSED"),
  },
  {
    name: "two threads that signals interrupt lose no byte and read none twice",
    script: "together cut",
    out: lines("calls that a signal cut short: 1, lost 0, twice 0, broken 0"),
  },
  {
    name: "a look sees one piece of the stream while another thread reads",
    script: "together looks",
    out: lines("looks at more than 4 KiB: 1, broken 0, the reader has all in order: 1"),
  },
  {
    name: "a wait keeps the time that it began with",
    script: "together time",
    out: lines(
      "its time is over although there is none any more: 1, EAGAIN",
      "one without a time goes on: 1, 1",
    ),
  },
]

export default both.concat(large, restarts, alone)
