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
  {
    name: "a receive ends when another thread shuts the way in",
    run: "closing shut",
    out: (kind) => [`${kind}: the call ends with what it had: 4 half, then: 0`],
  },
  {
    name: "a receive for no bytes takes none",
    run: "options nothing",
    out: (kind) => [
      `${kind}: receive when nothing is there: EAGAIN, send: 0, when something is: 0, it stays: x, at the end: 0`,
    ],
  },
  {
    name: "SIGPIPE comes with EPIPE, unless a flag says no",
    run: "sigpipe",
    out: () => [
      "ignored: send EPIPE, write EPIPE, handled 0, waiting 0, with MSG_NOSIGNAL EPIPE, handled 0",
      "caught: send EPIPE, write EPIPE, handled 2, waiting 0, with MSG_NOSIGNAL EPIPE, handled 0",
      "blocked: send EPIPE, write EPIPE, handled 0, waiting 1, with MSG_NOSIGNAL EPIPE, handled 0",
      "and unblocked: ended by 13, by default: ended by 13",
    ],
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
const waits = (kind: Kind, kib: number, why?: string): Case => {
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
    ...(why && { fails: { new: why } }),
  }
}
/** The larger ones take more than 64 KiB, and less than Linux keeps for the one who receives. */
const FULL = "a connection holds 64 KiB, whatever SO_SNDBUF says"
const large = [
  waits("unix", 48),
  waits("tcp", 48),
  waits("unix", 128, FULL),
  waits("tcp", 64, FULL),
]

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

/** What the two calls after a long one say, and how many signals came with each. */
type Later = readonly [next: string, last: string]
/** A long write, and where it can be a long send, that the other side cuts short. */
const cut = (kind: string, ways: Readonly<Record<string, Later>>, long: string): Case => ({
  name: `${kind}: a long write that is cut short says its part, and what comes after it`,
  script: `cut-short ${kind}`,
  out: lines(
    ...Object.entries(ways).flatMap(([way, [next, last]]) =>
      (kind === "pipe" ? ["write"] : ["write", "send"]).map(
        (call) => `${way}, ${call}: a part, ${long}, then ${next}, then ${last}`,
      ),
    ),
  ),
})
const RESET: Later = ["ECONNRESET, signals 0", "EPIPE, signals 1"]
const BROKEN: Later = ["EPIPE, signals 1", "EPIPE, signals 1"]
const cuts: readonly Case[] = [
  {
    ...cut(
      "tcp",
      {
        close: RESET,
        "read, close": RESET,
        "shut, close": BROKEN,
        "read, shut, close": BROKEN,
        reset: RESET,
        "own side": BROKEN,
      },
      "signals 0",
    ),
    fails: { typescript: "a write brings a signal beside its part, and a reset is not told" },
  },
  {
    ...cut(
      "unix",
      {
        close: BROKEN,
        "read, close": BROKEN,
        "shut, close": BROKEN,
        "read, shut, close": BROKEN,
        reset: BROKEN,
        "shut to read": BROKEN,
      },
      "signals 0",
    ),
    fails: { typescript: "a write brings a signal beside its part" },
  },
  // Only here a signal comes beside the part.
  cut("pipe", { close: BROKEN, "read, close": BROKEN }, "signals 1"),
]

const NOT_READ = "SO_LINGER can be set, and not read"
const alone: readonly Case[] = [
  // Nobody is there any more, and TCP has heard of a reset before that.
  {
    name: "unix: a send that waits gives what went when the other end goes",
    script: "reset midway unix",
    out: lines("unix: a part went: 1, then EPIPE, EPIPE, exited with 0"),
  },
  {
    name: "tcp: a send that waits gives what went when the other end goes, and the next one the reset",
    script: "reset midway tcp",
    out: lines("tcp: a part went: 1, then ECONNRESET, EPIPE, exited with 0"),
    fails: { typescript: "the next one gives EPIPE at once" },
  },
  {
    name: "a bound name is a socket with the mode of the umask",
    script: "node kind",
    out: lines("a socket 1, size 0, links 1, mode 750"),
  },
  {
    name: "the file of a socket can't be made or cut again, and can have a second name",
    script: "node no-file",
    out: lines(
      "bind again: EADDRINUSE",
      "create it: EEXIST, a folder: EEXIST",
      "truncate: EINVAL",
      "another name for it: 0, the same node 1, links 2",
      "its listener hears: x",
    ),
  },
  {
    name: "the file of a socket can't be opened",
    script: "node not-opened",
    out: lines("to read: ENXIO, to write: ENXIO, to create or write: ENXIO"),
    fails: { typescript: "it opens like an empty file" },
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
    fails: { typescript: "a program may connect to a socket that it may not write to" },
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
    name: "sockets in two folders with one name are two",
    script: "names places",
    out: lines("/tmp/one: b", "/work/one: a"),
  },
  {
    name: "a name in no folder may have any bytes",
    script: "names bytes",
    out: lines(
      "names in no folder that differ in a byte: 5 of 5 are reached, and 5 told as they are",
      "one that is taken: EADDRINUSE",
      "and when its socket is closed: 0",
    ),
    fails: { typescript: "getpeername gives no name for the other end of a unix socket" },
  },
  {
    name: "a path may have any bytes",
    script: "names path-bytes",
    out: lines("a path with a byte that is no text: 1, and another: 2"),
    fails: { typescript: "bytes that are no UTF-8 all become the same one, so two names are one" },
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
      "it has a port: 1, taken for IPv4 too: EADDRINUSE",
      "before it listens: ECONNREFUSED",
      "IPv4 reaches it: 1, IPv6 reaches it: 1",
    ),
  },
  {
    name: "a listener for IPv6 alone leaves IPv4 out",
    script: "ports one",
    out: lines(
      "after a bind it stays so: EINVAL, an IPv4 socket has none of it: ENOPROTOOPT",
      "IPv6 reaches it: 1, IPv4 doesn't: ECONNREFUSED",
    ),
    fails: { typescript: "IPV6_V6ONLY has no effect" },
  },
  {
    name: "a client that chose its port keeps it, also after a refusal",
    script: "ports own",
    out: lines(
      "refused: ECONNREFUSED, the port stays: 1, taken: EADDRINUSE",
      "connect: 0, the same port: 1, and the listener sees it: 1, taken: EADDRINUSE",
      "it hears: x, the end: 1, then the port is free: 0",
    ),
    fails: { typescript: "another socket can take the port of a client that is connected" },
  },
  {
    name: "no program gets the port of the name server",
    script: "ports names",
    out: lines(
      "TCP: EACCES EACCES EACCES EACCES EACCES EACCES",
      "UDP: EACCES EACCES EACCES EACCES EACCES EACCES",
    ),
  },
  {
    name: "a socket of IPv6 treats a mapped address as its IPv4 one",
    script: "ports mapped",
    out: lines(
      "::ffff:127.0.0.1: connect 1, sendto a, send b, bind 0",
      "::ffff:127.0.0.2: connect 1, sendto a, send b, bind 0",
      "::ffff:0.0.0.0: connect 1, sendto a, send b, bind 0",
    ),
  },
  {
    name: "socket state after a TCP connect reaches its send deadline",
    script: "backlog pending-tcp",
    out: lines("connect: EINPROGRESS, pending: nothing, again: EALREADY", "after accept: x"),
    fails: { typescript: "a full TCP queue leaves no pending connection" },
  },
  {
    name: "socket state after changing a duplicate and unlinking its path",
    script: "names attributes",
    out: lines("path 640, descriptor 610, times 1"),
    fails: { typescript: "socket descriptors have no mode or times of their own" },
  },
  {
    name: "a queue for N connections takes one more",
    script: "backlog size",
    out: lines("0: 1 wait", "1: 2 wait", "2: 3 wait", "3: 4 wait"),
    fails: { typescript: "it takes N, except for 0" },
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
    out: "it waits: 1, until the queue is longer: c, exited with 0\n".repeat(3),
    fails: { typescript: "nobody wakes those that wait" },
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
      "the time: 80000 us, receive: EAGAIN, not before: 1, read: EAGAIN, send: EAGAIN, write: EAGAIN",
      "accept: EAGAIN, connect: EAGAIN, a datagram: EAGAIN",
    ),
  },
  {
    name: "a TCP connection has the options of its listener",
    script: "options listener",
    out: lines("taken: TCP_NODELAY 1, SO_KEEPALIVE 1, the client: 0 0"),
  },
  {
    name: "a TCP connection has the times of its listener",
    script: "timeouts listener",
    out: lines("one that was taken: EAGAIN"),
  },
  {
    name: "a call that doesn't wait pays no heed to the times",
    script: "timeouts without",
    out: lines(
      "exited with 0",
      "a short time takes nothing away: 49152, right 1",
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
    fails: { typescript: "four of the reasons are others" },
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
      "its time is over although there is none any more: 1, 1 byte",
      "one without a time goes on: 1, 2 bytes",
    ),
    fails: { typescript: "a new SO_RCVTIMEO changes a wait that has begun" },
  },
  {
    name: "a datagram socket has no listener's calls and no peer",
    script: "udp rules",
    out: lines(
      "its type is right: 1, no listener: 1, listen: EOPNOTSUPP, accept: EOPNOTSUPP, shutdown: ENOTCONN, to nobody: EDESTADDRREQ",
      "a stream of UDP: 1, datagrams of TCP: 1",
    ),
  },
  {
    name: "each receive takes one datagram, and tells who sent it",
    script: "udp records",
    out: lines(
      "a look: 4 a lo, from the sender: 1, its address has 16 bytes",
      "its whole length: 13, taken with room for four: 4, the empty one: 0, from the sender: 1, last, then nothing: 1",
    ),
  },
  {
    name: "a connected datagram socket hears its peer alone",
    script: "udp connections",
    out: lines(
      "before, from the peer, no more: 1, send: 11, to the peer, to another: 10 to another",
    ),
  },
  {
    name: "a connect to AF_UNSPEC lets a datagram socket hear everybody again",
    script: "udp disconnected",
    out: lines("no peer any more: 0, ENOTCONN, send: EDESTADDRREQ, the same port: 1, from another"),
    fails: { typescript: "connect doesn't know AF_UNSPEC" },
  },
  {
    name: "a refused datagram is an error of the next call, for the peer alone",
    script: "udp refusals",
    out: lines(
      "without a peer: 1, 1, no error: 0",
      "to its peer: 1, ERR, then ECONNREFUSED, again 1, which SO_ERROR tells: 1, once: 0",
      "to another: 1, no error: 0",
    ),
  },
  {
    name: "the longest datagram arrives, and a longer one is refused",
    script: "udp sizes",
    out: lines("IPv4: 65507 arrives, 65508 too long"),
  },
  {
    name: "a datagram of IPv6 may be 20 bytes longer",
    script: "udp sizes-six",
    out: lines("IPv6: 65527 arrives, 65528 too long"),
    fails: { typescript: "it has the limit of IPv4" },
  },
  {
    name: "a datagram without room is dropped whole",
    script: "udp flood",
    out: lines("sent 100, some came: 1, whole and in order: 1, then there is room again: 5, again"),
  },
  {
    name: "one datagram socket hears both families",
    script: "udp families",
    out: lines(
      "its port is taken: EADDRINUSE, EADDRINUSE, for TCP it is free: 0",
      "from IPv4, sent by ::ffff:127.0.0.1, an answer: 7 to IPv4, from IPv6, sent by ::1",
    ),
    fails: { typescript: "a sender with IPv4 is told as ::1" },
  },
  {
    name: "a datagram socket for IPv6 alone doesn't hear IPv4",
    script: "udp one-family",
    out: lines("one for IPv6 alone hears from IPv6, and nothing else: 1"),
  },
  {
    name: "the calls that ask for an address give all of it, or cut it",
    script: "options addresses",
    out: lines(
      "IPv4: family 1, lengths 1, accept names the client: 1, both ends agree: 1",
      "IPv6: family 1, lengths 1, accept names the client: 1, both ends agree: 1",
      "IPv4 with room for 1: 16, the next byte is untouched: 1",
      "IPv4 with room for 0: 16, the next byte is untouched: 1",
      "a path with room for 4: 7, the next byte is untouched: 1",
      "a pair: 2 and 2 bytes",
      "too short a name: EINVAL, not of this machine: EADDRNOTAVAIL",
    ),
  },
  {
    name: "a socket refuses the address and the option of another family",
    script: "options other-family",
    out: lines("an IPv4 socket refuses an IPv6 address: 1, and a unix socket TCP_NODELAY: 1"),
    fails: { typescript: "it takes both" },
  },
  {
    name: "an option is cut when there is little room",
    script: "options cut",
    out: lines("SO_TYPE: 1 byte, right 1, SO_DOMAIN: 1 byte, right 1"),
    fails: { typescript: "SO_DOMAIN gives nothing then" },
  },
  {
    name: "SO_LINGER without time doesn't reset a unix socket",
    script: "linger unix",
    out: lines(
      "unix: SO_LINGER: 1 0",
      "closed: IN OUT HUP, read 3 abc",
      "then: IN OUT HUP, read 0, 0",
    ),
    fails: { typescript: `${NOT_READ}, and it still resets a unix socket` },
  },
  {
    name: "a unix socket with SO_LINGER is still reset for what nobody read",
    script: "linger unix unread",
    out: lines(
      "unix: SO_LINGER: 1 0",
      "closed: IN OUT ERR HUP, read 3 abc",
      "then: IN OUT ERR HUP, read ECONNRESET, 0",
    ),
    fails: { typescript: NOT_READ },
  },
  {
    name: "SO_LINGER without time resets a TCP connection",
    script: "linger tcp",
    out: lines(
      "tcp: SO_LINGER: 1 0",
      "closed: IN OUT ERR HUP, read 3 abc",
      "then: IN OUT ERR HUP, read ECONNRESET, 0",
    ),
    fails: { typescript: NOT_READ },
  },
  {
    name: "SO_LINGER reads back",
    script: "options linger",
    out: lines("SO_LINGER: 1 7"),
    fails: { typescript: NOT_READ },
  },
  {
    name: "a socket's options read back",
    script: "options facts",
    out: lines(
      "type 1, domain 1, protocol 1",
      "listens: 0, then 1",
      "SO_REUSEADDR: 0, then 1",
      "SO_KEEPALIVE: 0, then 1",
      "TCP_NODELAY: 0, then 1",
      "buffers of at least that: 1",
      "an option that nobody knows: ENOPROTOOPT, too short a value: EINVAL, on a pipe: ENOTSOCK",
    ),
  },
]

export default both.concat(large, restarts, cuts, alone)
