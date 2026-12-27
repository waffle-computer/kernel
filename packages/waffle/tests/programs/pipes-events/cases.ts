/** Pipes, FIFOs, waits, timers and watches of files. The C programs beside this play one scene for each case. */
import { type Case, lines } from "../case.ts"

const NO_TIMERS = "the timers of POSIX are missing"
/** How an end of a FIFO goes from one process to another. */
const WAYS = [
  "spawn",
  "fork",
  "leave spawn",
  "spawn exec",
  "fork exec",
  "spawn fork exec",
  "leave exec",
] as const
const SENT = lines(
  "the other one writes, and it closes first",
  "  there: 3",
  "  here: abc",
  "  there: closed",
  "  here: 0",
  "the other one writes, and this one closes first",
  "  there: 3",
  "  here: abc",
  "  there: EPIPE",
  "the other one reads, and it closes first",
  "  here: 3",
  "  there: abc",
  "  there: closed",
  "  here: EPIPE",
  "the other one reads, and this one closes first",
  "  here: 3",
  "  there: abc",
  "  there: 0",
)
const sent = WAYS.map((way): Case => ({
  name: `an end of a FIFO goes by ${way}`,
  script: `fifo-ends ${way}`,
  out: SENT,
}))

const NOT_ON_LINUX = "Linux has no calls of WASI"
interface Raw {
  readonly scene: string
  readonly about: string
  readonly out: readonly string[]
}
/**
 * The call of WASI below `poll`, and those for the clocks. The kernel before this one gave 28, which is EINVAL, for what
 * isn't there, and 21, which is EFAULT, for memory that isn't.
 */
const RAW: readonly Raw[] = [
  {
    scene: "ready-one",
    about: "tells of the one that is ready",
    out: ["a month and a pipe with a byte: 0, 1 is 0"],
  },
  {
    scene: "type",
    about: "refuses a type that isn't there",
    out: ["no such type: 0, 0 is 28"],
  },
  {
    scene: "clocks",
    about: "refuses clocks that wake nobody",
    out: ["times", "absolute times"].map(
      (what) => `${what} of 6 clocks: 0, 0 is 0, 1 is 0, 2 is 28, 3 is 28, 4 is 28, 5 is 28`,
    ),
  },
  {
    scene: "two-times",
    about: "tells only of the time that is over",
    out: [
      "a month and 5 ms: 0, 1 is 0",
      "5 ms and the day in a month: 0, 0 is 0",
      "a month and no such clock: 0, 1 is 28",
    ],
  },
  {
    scene: "mixed",
    about: "tells of an error and of what is ready beside it",
    out: [
      "an empty pipe and no such clock: 0, 1 is 28",
      "a byte and no such type: 0, 0 is 0, 1 is 28",
    ],
  },
  {
    scene: "counts",
    about: "refuses counts that can't be",
    out: ["none: 28", "far too many: 28", "so many that they start again at 0: 28"],
  },
  {
    scene: "places",
    about: "refuses memory that isn't there",
    out: ["questions outside: refused 1", "answers outside: refused 1", "nothing was written: 1"],
  },
  {
    scene: "place-of-count",
    about: "refuses a count that has no place",
    out: ["the count outside: refused 1"],
  },
]
const CLOCKS: readonly Raw[] = [
  {
    scene: "clock-ids",
    about: "are four, and others tell nothing",
    out: [0, 1, 2, 3]
      .map((clock) => `clock ${clock}: 0 0, told 1 1`)
      .concat([4, 5].map((clock) => `clock ${clock}: 28 28, told 0 0`)),
  },
  {
    scene: "clock-places",
    about: "write only where there is memory",
    out: ["into new memory: 0, told 1", "outside: 21, the precision: 21"],
  },
  {
    scene: "clock-kinds",
    about: "go on during a sleep, except the two of the processor",
    out: [1, 1, 0, 0].map((goes, clock) => `clock ${clock} went on meanwhile: ${goes}`),
  },
]
const PLACES: readonly Raw[] = [
  {
    scene: "other-places",
    about: "do nothing when their answer has no place",
    out: [
      "sizes: 21 21",
      "write: 21, then the pipe has EAGAIN",
      "read: 21, then the pipe has y",
      "seek: 21, then it is at 0, tell: 21",
      "state: 21, root: 21, its name: 21",
      "link: 21, its length: 21, then its text is there: 0",
      "umask: 21, then it is 22",
      "pipe: -21, then the next number is free: 1",
      "limits: -21 -21",
      "mask: -21",
      "list: 21",
      "sleep: -21, what is left of it: -21",
    ],
  },
  {
    scene: "advice",
    about: "refuse advice that nobody knows",
    out: ["advice -1: 28, 0: 0, 5: 0, 6: 28"],
  },
  {
    scene: "cut-paths",
    about: "don't take the part of a path that is inside the memory for the path",
    out: [
      "make: 21 21, there: 0",
      "open: 21, there: 0",
      "enter: 21, remove: 21, there: 1",
      "look: 21 21 21",
      "link: 21, mode: 21",
      "delete: 21 21, there: 1",
      "the part alone: 0, there: 0",
    ],
  },
  {
    scene: "two-paths",
    about: "change no name when one of two paths is not inside the memory",
    out: [
      "rename: 21, link: 21, symlink: 21, old: 1, new: 0",
      "rename: 21, link: 21, symlink: 21, old: 1, new: 0",
    ],
  },
  {
    scene: "terminals",
    about: "make no terminal when its number has no place",
    out: ["a terminal: -21, its other side: -21, then the next number is free: 1"],
  },
]
const named = (what: string, all: readonly Raw[]): readonly Raw[] =>
  all.map((raw) => ({ ...raw, about: `${what} ${raw.about}` }))
const raw = named("poll_oneoff", RAW)
  .concat(named("the clocks of WASI", CLOCKS), named("calls below the C library", PLACES))
  .map(({ scene, about, out }): Case => ({
    name: about,
    script: `poll-oneoff ${scene}`,
    out: lines(...out),
    fails: { linux: NOT_ON_LINUX },
  }))

const cases: readonly Case[] = sent.concat([
  {
    name: "an exec closes an end of a FIFO that is close-on-exec",
    script: "fifo-ends close-on-exec",
    out: lines("0", "exited with 0", "EPIPE", "exited with 0"),
  },
  {
    name: "a child that closes its copies takes nothing from its parent",
    script: "fifo-ends close-in-child",
    out: lines(
      "exited with 0",
      "nothing yet: EAGAIN",
      "written: 5",
      "read: still",
      "at the end: 0",
    ),
  },
  // What is in a FIFO when it is opened again, and when an open goes on
  {
    name: "an open of a FIFO goes on although the other side has gone again",
    script: "fifo-opens short-visits",
    out: lines("100 of 100 opens went on, and the child exited with 0"),
  },
  {
    name: "opens that meet the last close lose no byte",
    script: "fifo-opens many-opens",
    out: lines("100 bytes, 0 wrong, in more than one turn: 1", "exited with 0"),
  },
  {
    name: "a FIFO that everybody closed is empty",
    script: "fifo-opens nothing-left",
    out: lines("no writer: 0", "a new writer: EAGAIN", "the second writer: second", "then: 0"),
  },
  {
    name: "the next reader of a FIFO gets what the last one left",
    script: "fifo-opens next-reader",
    out: lines("the first one: ab", "the next one: cdef", "then: EAGAIN"),
  },
  {
    name: "a FIFO never takes more than it has room for, whoever opens it",
    script: "fifo-opens next-writers",
    out: lines("it was full: 1, all came: 1, as written: 1"),
  },
  {
    name: "a writer that comes ends the hangup of the last one",
    script: "fifo-opens writer-returns",
    out: lines(
      "without a writer: hangup 1, read 0",
      "with a new one: poll says 0, read EAGAIN",
      "poll says POLLIN: 1",
      "it read one",
      "it read two",
      "exited with 0",
    ),
  },
  {
    name: "a signal with a handler ends the open of a FIFO",
    script: "fifo-opens eintr",
    out: lines(
      "reader: EINTR, handled: 1",
      "a writer finds no reader: ENXIO",
      "writer: EINTR, handled: 1",
      "a reader finds no writer: 0",
    ),
  },
  {
    name: "with SA_RESTART the open of a FIFO goes on after a signal",
    script: "fifo-opens restart",
    out: lines(
      "reader: text",
      "exited with 0, and here it was 4",
      "writer: 4",
      "exited with 0, and here it was text",
    ),
  },
  {
    name: "the open of a FIFO goes on after a stop",
    script: "fifo-opens stop",
    out: lines(
      "stopped by 20",
      "continued: 1",
      "reader: text",
      "exited with 0, and here it was 4",
      "stopped by 20",
      "continued: 1",
      "writer: 4",
      "exited with 0, and here it was text",
    ),
  },
  {
    name: "a FIFO that is moved keeps its pipe, and the old name gets another one",
    script: "fifo-opens renamed",
    out: lines(
      "the new one: 0",
      "the moved one: first and late",
      "the new one: second",
      "the moved one: without a name",
    ),
  },
  {
    name: "one end of a FIFO is close-on-exec",
    script: "fifo-opens close-on-exec",
    out: lines("reader 0, writer 1"),
  },
  {
    name: "a FIFO that is opened for both directions never waits",
    script: "fifo-opens both-ways",
    out: lines(
      "cut: EINVAL",
      "no reader yet: ENXIO",
      "it reads what it wrote: own",
      "reader: text",
      "exited with 0, and here it was 4",
      "writer: 4",
      "exited with 0, and here it was text",
    ),
  },
  // O_NONBLOCK
  {
    name: "O_NONBLOCK of a pipe is the same in parent and child",
    script: "open-flags pipe",
    out: lines(
      "child: the reader waits",
      "child: the reader doesn't wait, reads EAGAIN",
      "parent: the reader waits",
      "child: a full writer doesn't wait, writes EAGAIN",
      "parent: the writer waits",
      "child: at last it writes 1",
      "parent: the last byte is x",
      "exited with 0",
    ),
  },
  {
    name: "O_NONBLOCK of a FIFO is the same in parent and child",
    script: "open-flags fifo",
    out: lines(
      "child: the reader waits",
      "child: the reader doesn't wait, reads EAGAIN",
      "parent: the reader waits",
      "child: a full writer doesn't wait, writes EAGAIN",
      "parent: the writer waits",
      "child: at last it writes 1",
      "parent: the last byte is x",
      "exited with 0",
    ),
  },
  {
    name: "O_NONBLOCK of a copy, and what a copy doesn't share",
    script: "open-flags copies",
    out: lines(
      "the first one doesn't wait: EAGAIN",
      "the other end waits",
      "the first one waits, and it is still only for reading: 1",
      "write to it: EBADF",
      "FD_CLOEXEC of the first one: 0",
    ),
  },
  {
    name: "a child gets the one of two open files that it was given",
    script: "open-flags apart",
    out: lines(
      "child: the second one doesn't wait, reads EAGAIN",
      "child: the second one waits",
      "exited with 0",
      "parent: the first one waits, the second one doesn't wait",
      "parent: the second one reads text",
    ),
  },
  // Bytes
  {
    name: "nothing to read or write is done at once",
    script: "pipe-data nothing",
    out: lines("empty: read 0, write 0", "without a reader: write 0", "without a writer: read 0"),
  },
  {
    name: "each end of a pipe is for one direction",
    script: "pipe-data wrong-end",
    out: lines(
      "read where one writes: EBADF",
      "write where one reads: EBADF",
      "and nothing is lost: text",
    ),
  },
  {
    name: "long writes in parts, from and to many places",
    script: "pipe-data in-parts",
    out: lines("some went in part: 1, all came as written: 1"),
  },
  {
    name: "a read crosses several writes in their order",
    script: "pipe-data across",
    out: lines(
      "10: abc de fghij",
      "one two three",
      "at the end: 0",
      "10: abc de fghij",
      "one two three",
      "at the end: 0",
    ),
  },
  {
    name: "writes of several processes in the order of the calls",
    script: "pipe-data in-turns",
    out: lines("in the order of the calls: 1"),
  },
  {
    name: "output and errors in one pipe in the order of the calls",
    script: "pipe-data two-names",
    out: lines("oeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoeoe", "exited with 0"),
  },
  {
    name: "what a reader leaves when it ends is for the next one",
    script: "pipe-data reader-goes",
    out: lines(
      "it reads ab",
      "exited with 0",
      "the next one reads cdef and more",
      "it reads ab",
      "ended by 9",
      "the next one reads cdef and more",
    ),
  },
  {
    name: "blocks of PIPE_BUF bytes from two writers stay whole",
    script: "pipe-data blocks",
    out: lines("300 and 300 blocks, torn: 0, both wrote at the same time: 1"),
  },
  {
    name: "where poll promises room a block of PIPE_BUF bytes fits",
    script: "pipe-data room",
    out: lines("60 others are full. It took a block: 1, refused: 0", "no part of a block: 1"),
  },
  {
    name: "a writer that waits for room goes on when the last reader closes",
    script: "pipe-data last-reader",
    out: lines("a part was written: 1, then EPIPE", "exited with 0"),
  },
  {
    name: "many pipes that are empty again leave room for another one",
    script: "pipe-data empty-again",
    out: lines("filled 120 of 120, emptied 120"),
  },
  {
    name: "each write of four writers is refused or whole",
    script: "pipe-data crowd",
    out: lines("writers that were wrong: 0, all bytes came: 1"),
  },
  // Many pipes, and ends that close while somebody waits
  {
    name: "a new pipe has nothing of the one before it",
    script: "pipe-stress again",
    out: lines("wrong 0, heard of a new pipe 0, the same number again: 1"),
  },
  {
    name: "nobody hears of the end before the last byte",
    script: "pipe-stress last-byte",
    out: lines("read: wrong 0", "poll: wrong 0", "epoll: wrong 0"),
  },
  {
    name: "a writer has a reader while one takes over from another",
    script: "pipe-stress next-reader",
    out: lines("it wrote meanwhile: 1, without a reader: 0", "exited with 0"),
  },
  {
    name: "two readers of one pipe get each byte once",
    script: "pipe-stress two-readers",
    out: lines("all bytes came once: 1, errors: 0, both read: 1"),
  },
  {
    name: "an edge-triggered wait misses no byte",
    script: "pipe-stress edges",
    out: lines("20000 bytes, left alone with some: 0", "ended by 9"),
  },
  {
    name: "thousands of children with a pipe each",
    script: "pipe-stress children",
    out: lines("3001 of 3001"),
    limitMs: 180_000,
  },
  // Threads
  {
    name: "a read and a write use what another thread put there before",
    script: "pipe-threads before",
    out: lines(
      "read: new",
      "write: 4, and it is in the new one: here",
      "the old one has old and then 0",
    ),
  },
  {
    name: "a write stays with its pipe when another thread replaces the descriptor",
    script: "pipe-threads replaced",
    out: lines("written 200000, and the first pipe got 200000", "the second one got next"),
  },
  {
    name: "a write goes on when another thread closes the last writing end",
    script: "pipe-threads closed",
    out: lines("written 200000, and the first pipe got 200000"),
  },
  {
    name: "a long write to an inherited pipe, with threads and without",
    script: "for program in pipe-threads pipe-data; do $program output | wc -c; done",
    out: lines("200000", "200000"),
  },
  {
    name: "the open of a FIFO goes on when its directory is closed",
    script: "pipe-threads directory",
    out: lines("text"),
  },
  {
    name: "a read that waits stays with its pipe when another thread replaces the descriptor",
    script: "pipe-threads reading",
    out: lines("the read that waited: first", "the next one: second"),
  },
  {
    name: "a child that is killed while it computes gives its time once",
    script: "killed-time working",
    out: lines("ended by 9", "all of its time: 1, and once: 1"),
  },
  {
    name: "a child that is killed while it waits gives no time for the wait",
    script: "killed-time waiting",
    out: lines("ended by 9", "all of its time: 1, and nothing for the wait: 1"),
  },
  {
    name: "a program that a second thread starts goes on with the time of that thread",
    script: "exec-time",
    out: lines(
      "the time of the thread is there: 1, and none of the first one: 1",
      "the process has both: 1",
    ),
    fails: { typescript: "the program goes on with the time of the first thread" },
  },
  // Waits
  {
    name: "of the waits without time, only ppoll lets a signal in",
    script: "wait-masks no-time",
    out: lines(
      "ppoll: EINTR, handled 1, it waits 0, blocked 1",
      "  a moment later: 0, handled 1",
      "epoll_pwait: 0, handled 0, it waits 1, blocked 1",
      "  a moment later: EINTR, handled 1",
    ),
  },
  {
    name: "a jump out of a handler keeps the mask of the wait",
    script: "wait-masks jump",
    out: lines(
      "ppoll: SIGHUP 1, SIGUSR1 1, SIGUSR1 waits 0",
      "  nothing there: 0, then 1",
      "epoll_pwait: SIGHUP 1, SIGUSR1 1, SIGUSR1 waits 0",
      "  nothing there: 0, then 1",
      "sigsuspend: SIGHUP 1, SIGUSR1 1, SIGUSR1 waits 0",
    ),
  },
  {
    name: "what is ready comes before a signal that only the wait lets in",
    script: "wait-masks ready-first",
    out: lines(
      "ppoll: 1, handled 0, it waits 1",
      "  nothing ready: EINTR, handled 1, it waits 0, blocked 1",
      "epoll_pwait: 1, handled 0, it waits 1",
      "  nothing ready: EINTR, handled 1, it waits 0, blocked 1",
    ),
  },
  {
    name: "without a mask the wait answers and the handler runs",
    script: "wait-masks no-mask",
    out: lines(
      "ppoll: ready 30 of 30",
      "epoll_pwait: ready 30 of 30",
      "handled: 60, and all was written: 1",
    ),
  },
  {
    name: "a wait that fails gives the mask back",
    script: "wait-masks failures",
    out: lines(
      "no descriptor: EBADF, handled 0, it waits 1, blocked 1 and 0",
      "another kind: EINVAL, handled 0, it waits 1, blocked 1 and 0",
      "room for none: EINVAL, handled 0, it waits 1, blocked 1 and 0",
      "events nowhere: EFAULT, handled 0, it waits 1, blocked 1 and 0",
      "a wrong time: EINVAL, handled 0, it waits 1, blocked 1 and 0",
    ),
  },
  {
    name: "a signal that does nothing doesn't end a wait",
    script: "wait-masks nothing-happens",
    out: lines("ppoll: 1", "exited with 0", "epoll_pwait: 1", "exited with 0"),
  },
  {
    name: "a signal during a wait comes in when the wait's mask says so",
    script: "wait-masks from-outside",
    out: lines(
      "let in",
      "ppoll: EINTR, handled 1 with SIGUSR2 0, then 1",
      "epoll_pwait: EINTR, handled 1 with SIGUSR2 0, then 1",
      "kept out until the wait is over",
      "ppoll: 1, handled 1 with SIGUSR2 1, then 1",
      "epoll_pwait: 1, handled 1 with SIGUSR2 1, then 1",
    ),
  },
  {
    name: "a deadly signal that only the wait kept out ends the process when the wait is over",
    script: "wait-masks deadly",
    out: lines("ppoll: ended by 10", "epoll_pwait: ended by 10", "pselect: ended by 10"),
  },
  {
    name: "a signal ends the wait of the thread that lets it in",
    script: "signal-files let-in",
    out: lines(
      "for the process: the wait ends 1, handled there 1, and here 0",
      "for the thread: the wait ends 1, handled there 1, and here 0",
    ),
  },
  {
    name: "a thread's wait gives back the mask of that thread",
    script: "signal-files own-mask",
    out: lines("the second thread: 1110", "the first one: SIGTERM 1, SIGUSR2 0, SIGHUP 0"),
  },
  {
    name: "a thread sees the signals of the process and its own in a signalfd",
    script: "signal-files who-sees",
    out: lines(
      "nothing: 0 0",
      "for the process: 1 1",
      "the second thread takes it: 1",
      "then: 0 0",
      "for the first thread: 1 0",
      "the second one gets EAGAIN: 1",
      "the first one takes it: 1",
      "never to write: 0",
    ),
  },
  {
    name: "a new mask of a signalfd wakes the thread that waits",
    script: "signal-files mask-wakes",
    out: lines("read: 1", "poll: 1"),
  },
  {
    name: "an epoll that watches one signalfd changes no others",
    script: "signal-files neighbours",
    out: lines(
      "the others see their own signals: 7 of 7",
      "a new mask of the first wakes whoever waits: 1",
    ),
  },
  {
    name: "the mask of a signalfd changes while others look",
    script: "signal-files new-masks",
    out: lines("missed 0, wrong 0", "with another mask: 0", "with the old one: 1"),
  },
  {
    name: "EPOLLONESHOT of a signalfd is for one thread",
    script: "signal-files once",
    out: lines(
      "nothing: 0",
      "the second thread hears of it: 1",
      "nobody hears again: 0 0",
      "after a MOD the first one hears: 1",
      "it still waits: 1",
    ),
  },
  {
    name: "a signalfd that is added late wakes the thread that waits",
    script: "signal-files added-late",
    out: lines("added: 1", "changed: 1", "added with another epoll between: 1"),
  },
  {
    name: "what poll says of a pipe and a FIFO in each state",
    script: "poll-states states",
    out: lines(
      "empty: none and OUT",
      "a byte: IN and OUT",
      "without a writer: IN HUP, and empty: HUP",
      "without a reader: OUT ERR",
      "full: IN and none, and without a reader: ERR",
      "a FIFO for both: OUT, with a byte: IN OUT",
    ),
  },
  {
    name: "what poll says of a terminal's master",
    script: "poll-states terminal",
    out: lines("a master: OUT", "a byte, and the slave is closed: IN OUT HUP, and empty: OUT HUP"),
  },
  {
    name: "an edge-triggered wait hears of each change once, and of no read",
    script: "poll-states last-events",
    out: lines(
      "written: IN, then nothing",
      "a byte is read: nothing, and the last one: nothing",
      "written and closed: IN HUP, then nothing",
      "the last byte is read: c, nothing",
      "the end is read: 0, nothing",
    ),
  },
  {
    name: "with room for one event each one has its turn",
    script: "poll-states turns",
    out: lines("one after the other: 1 2 3 1 2"),
  },
  {
    name: "epoll tells of a file for each of its numbers",
    script: "poll-states aliases",
    out: lines("idle: 0, written: 64, read: 0"),
  },
  {
    name: "a wait for nothing ends when the other side goes",
    script: "poll-states ends-wait",
    out: lines(
      "the writer goes: HUP",
      "the reader goes: ERR",
      "the other socket goes: HUP",
      "it goes with a byte unread: ERR HUP",
    ),
  },
  {
    name: "what an eventfd counts and refuses",
    script: "event-files counters",
    out: lines(
      "both numbers have one count: 1 12",
      "empty: EAGAIN",
      "half a number: EINVAL",
      "more than it can hold: EINVAL",
      "a number from nowhere: EFAULT, and the count is still 9",
      "one at a time: 1 1 EAGAIN",
      "a timer that is written: EINVAL",
    ),
  },
  {
    name: "what a signalfd reads and refuses",
    script: "event-files signals",
    out: lines(
      "nothing: EAGAIN",
      "in one read: 2, the lower one first: 1",
      "a new mask, the same number: 1, and it still doesn't wait: EAGAIN",
      "room for half of one: EINVAL",
      "written: EINVAL",
      "the signal is still there: 1",
    ),
  },
  {
    name: "a signalfd has the signals of the process that reads it",
    script: "event-files whose-signal",
    out: lines(
      "the parent hears of nothing: 0 1",
      "of its own it does: 1",
      "the child takes its own: 1, and no other: 1",
      "the new program takes it: 1",
      "and there is no more: 1",
      "exited with 0",
      "the parent's one is still there: 1",
    ),
  },
  {
    name: "poll and epoll say when one direction of a socket ends",
    script: "event-files half-closed",
    out: lines(
      "bytes: nothing, then the end: the end",
      "epoll: 1, and for the other side 0",
      "open: 0, its own reading ends: 1",
      "a datagram socket: nothing",
    ),
  },
  {
    name: "what epoll refuses",
    script: "event-files refusals",
    out: lines(
      "an unknown flag: EINVAL",
      "read: EINVAL",
      "an event from nowhere: EFAULT",
      "no descriptor: EBADF",
      "a plain file: EPERM",
      "itself: EINVAL",
      "an unknown order: EINVAL",
      "not there: ENOENT ENOENT",
      "twice: EEXIST",
    ),
  },
  {
    name: "who asks poll for bytes and for the end gets both",
    script: "event-files bytes-and-end",
    out: lines("open: bytes, then bytes and the end, or only the bytes that it asks for"),
  },
  {
    name: "what epoll refuses besides",
    script: "event-files more-refusals",
    out: lines("written: EINVAL", "EPOLLEXCLUSIVE and EPOLLONESHOT: EINVAL"),
  },
  {
    name: "the name of an epoll in /proc",
    script: "event-files its-name",
    out: lines("anon_inode:[eventpoll]"),
    fails: { typescript: "in /proc an epoll has the name of a pipe" },
  },
  {
    name: "what can't be written is neither read nor told",
    script: "event-files no-room",
    out: lines(
      "a count for nowhere: EFAULT, then 9",
      "a timer for nowhere: EFAULT, then 1",
      "a signal for nowhere: EFAULT, then it is there: 1",
      "events for nowhere: EFAULT",
      "both are told: 2, then 0",
    ),
  },
  {
    name: "an epoll in an epoll in an epoll",
    script: "event-files one-in-another",
    out: lines("5 in one another, then ELOOP", "a circle: ELOOP", "the outer one: 0, then 1"),
  },
  {
    name: "a semaphore that is taken once is no news",
    script: "event-files still-one",
    out: lines("two: 1, 1 is taken: 0, one is added: 1"),
  },
  {
    name: "a program waits with epoll for files that it began with",
    script: "event-files other-program",
    out: lines("the socket: the end", "the pipe: gone", "the terminal: bytes", "exited with 0"),
  },
  {
    name: "a child puts a pipe into its parent's epoll",
    script: "event-files by-child",
    out: lines(
      "forked: exited with 0, nothing: 0, a byte: 1, taken out: 0",
      "spawned: exited with 0, nothing: 0, a byte: 1, taken out: 0",
    ),
  },
  {
    name: "an edge-triggered wait hears of room in a pipe",
    script: "event-files room-again",
    out: lines("empty: 1, full: 0, a block is read: 1"),
  },
  {
    name: "files that come over a socket when their sender has closed them",
    script: "event-files given",
    out: lines(
      "all four: 1",
      "the counter: 19, the timer: 1, the signal: 1",
      "epoll is ready: 1, and still tells it: 1",
    ),
    fails: { new: "sockets can't carry descriptors yet" },
  },
  {
    name: "lseek leaves a descriptor of events at its start",
    script: "event-files at-the-start",
    out: lines(
      "eventfd: taken 0",
      "timerfd: taken 0",
      "signalfd: taken 0",
      "epoll: taken 0",
      "inotify: taken 0",
    ),
    fails: { new: "lseek of a descriptor of events is refused" },
  },
  // Descriptors that stand for a process
  {
    name: "a descriptor of a process says that it has ended, and then that it is gone",
    script: "process-files life",
    out: lines(
      "it runs: nothing",
      "read EINVAL, write EINVAL",
      "it ends: in",
      "exited with 3",
      "then: in and hup",
      "again: ESRCH",
      "this one: nothing",
    ),
  },
  {
    name: "pidfd_open refuses what is no process, and flags that it doesn't know",
    script: "process-files refused",
    out: lines("process 0: EINVAL", "process -1: EINVAL", "another flag: EINVAL"),
  },
  {
    name: "one epoll waits for the ends of several children",
    script: "process-files many",
    out: lines(
      "1: child 4 exited with 5",
      "1: child 3 exited with 4",
      "1: child 2 exited with 3",
      "1: child 1 exited with 2",
      "1: child 0 exited with 1",
      "nothing is left: 0",
    ),
  },
  {
    name: "a process waits for the end of one that isn't its child",
    script: "process-files sister",
    out: lines("the sister: exited with 7"),
  },
  {
    name: "a descriptor of a process ends with an exec",
    script: "process-files after-exec",
    out: lines("it is EBADF"),
  },
  // Timers
  {
    name: "a sleep ends in time although a stop came between",
    script: "timer-files sleep-and-stop",
    out: lines("it ends in time, without a new beginning: 1"),
  },
  {
    name: "a new time for a timerfd wakes whoever waits for the old one",
    script: "timer-files sooner",
    out: lines("read: 1", "exited with 0", "poll: 1", "exited with 0", "epoll: 1", "exited with 0"),
  },
  {
    name: "an epoll that watches one timerfd changes no others",
    script: "timer-files neighbours",
    out: lines(
      "before: 12 of 12",
      "one is watched: 12 of 12",
      "all are watched: 12 of 12, and 0 ring",
    ),
  },
  {
    name: "a new time for a timerfd",
    script: "timer-files ticks",
    out: lines(
      "the old time: every 5 ms: 1, less than that left: 1",
      "a new time forgets the ticks: EAGAIN",
      "once: 1, then EAGAIN",
      "switched off: time left 0, every 7 ms still there: 1",
      "and it doesn't ring: 0",
    ),
  },
  {
    name: "somebody asks for the time left when a timerfd rings",
    script: "timer-files asked-at-the-end",
    out: lines("20 of 20"),
  },
  {
    name: "copies of a timerfd and an eventfd stay when the number gets another meaning",
    script: "timer-files copies",
    out: lines(
      "the first number reads text",
      "the timer's number reads 3, and its copy 1",
      "nothing is left: EAGAIN",
    ),
  },
  {
    name: "a timerfd and an eventfd across an exec",
    script: "timer-files across-exec",
    out: lines(
      "the closed one: EBADF",
      "the timer rings: 1",
      "exited with 0",
      "the parent's counter: 5",
      "the parent's timer: 1, and the one that was closed there: 1",
    ),
  },
  {
    name: "files on their way over a socket go with it",
    script: "timer-files discarded",
    out: lines(
      "on its way the pipe's end is open: EAGAIN",
      "then it is closed: 0",
      "the counter: 3, the timer: 1",
    ),
    fails: { new: "sockets can't carry descriptors yet" },
  },
  {
    name: "a timerfd and an alarm in a month",
    script: "timer-files far-ahead",
    out: lines("the file rings: 0", "the alarm rings: 0", "more than 29 days are left: 1 1"),
  },
  {
    name: "an alarm rings after an exec",
    script: "timer-files alarm-over-exec",
    out: lines("the alarm of the old program rings"),
  },
  {
    name: "an alarm during a stop",
    script: "timer-files alarm-and-stop",
    out: lines(
      "stopped by 19",
      "it is still stopped: 1",
      "it goes on, the alarm rang: 1",
      "exited with 0",
      "stopped by 19",
      "it is still stopped: 1",
      "ended by 14",
    ),
  },
  {
    name: "a timer in a month",
    script: "posix-timers far-ahead",
    out: lines("it rings: 0, more than 29 days are left: 1"),
    fails: { new: NO_TIMERS },
  },
  {
    name: "a timer that rings more often than an int can count",
    script: "posix-timers too-often",
    out: lines("it came: 1, as often as can be said: 1 1"),
    fails: { new: NO_TIMERS },
  },
  {
    name: "an exec ends the timers and drops their signals",
    script: "posix-timers exec",
    out: lines("SIGTERM waits: 1", "SIGTERM waits: 0", "the new program goes on"),
    fails: { new: NO_TIMERS },
  },
  {
    name: "a timer during a stop",
    script: "posix-timers stops",
    out: lines(
      "stopped by 19",
      "it is still stopped: 1",
      "it goes on, the timer rang: 1",
      "exited with 0",
      "stopped by 19",
      "it is still stopped: 1",
      "ended by 15",
    ),
    fails: { new: NO_TIMERS },
  },
  {
    name: "signals of a timer that are dropped",
    script: "posix-timers dropped",
    out: lines(
      "ignored: 0",
      "ignored and blocked, then handled: 1",
      "after a new time: 0",
      "after its end: 0",
    ),
    fails: { new: NO_TIMERS },
  },
  {
    name: "a stop from a timer drops SIGCONT, and SIGCONT the stop",
    script: "posix-timers stop-and-go",
    out: lines("SIGCONT waits 0, SIGTSTP waits 1", "SIGCONT waits 1, SIGTSTP waits 0"),
    fails: { new: NO_TIMERS },
  },
  {
    name: "the deadly signal of a timer is let through",
    script: "posix-timers deadly",
    out: lines("it waits", "ended by 15"),
    fails: { new: NO_TIMERS },
  },
  {
    name: "signals of timers and of kill come in their order",
    script: "posix-timers with-kill",
    out: lines(
      "kill first: kill; timer 77, too late 1; timer 88, too late 0;",
      "kill last: timer 88, too late 0; nothing; nothing;",
    ),
    fails: { new: NO_TIMERS },
  },
  {
    name: "a timer with SIGCONT ends the stop of its process",
    script: "posix-timers go-on",
    out: lines(
      "stopped by 19",
      "it goes on, the handler ran: 1",
      "exited with 0",
      "stopped by 19",
      "it goes on, the handler ran: 0",
      "exited with 0",
    ),
    fails: { new: NO_TIMERS },
  },
  {
    name: "a timer's signal that waits when its handler goes",
    script: "posix-timers given-up",
    out: lines("ended by 10", "stopped by 20", "it is still there", "exited with 0"),
    fails: { new: NO_TIMERS },
  },
  {
    name: "timers go on when the first thread has ended",
    script: "leader-timer",
    out: lines("time is left: 1", "it rings: 1"),
    fails: { new: NO_TIMERS },
  },
  // Watches
  {
    name: "a file made, changed, renamed and removed in a watched folder",
    script: "watch-calls changes",
    out: lines(
      "nothing done: EAGAIN",
      "made and written: create a; modify a;",
      "changed: modify a;",
      "renamed: from a; to b (a pair);",
      "removed: delete b;",
      "the watch ends: 0",
      "the end: ignored;",
      "made afterwards: EAGAIN",
    ),
  },
  {
    name: "a watch of a path from the present folder",
    script: "watch-calls folders",
    out: lines("here: create folder here;", "there: create folder there;"),
  },
  {
    name: "the flags of a new watcher",
    script: "watch-calls flags",
    out: lines(
      "inotify_init: kept by exec, waits",
      "no flags: kept by exec, waits",
      "IN_CLOEXEC: closed by exec, waits",
      "IN_NONBLOCK: kept by exec, does not wait",
      "both: closed by exec, does not wait",
    ),
  },
  {
    name: "what the calls of inotify refuse",
    script: "watch-calls refusals",
    out: lines(
      "unknown flags: EINVAL",
      "no descriptor: EBADF",
      "a descriptor of a file: EINVAL",
      "no events: EINVAL",
      "add and create: EINVAL",
      "no path: EFAULT",
      "an empty path: ENOENT",
      "no such file: ENOENT",
      "below a file: ENOTDIR",
      "a long name: ENAMETOOLONG",
      "a long path: ENAMETOOLONG",
      "a file for a folder: ENOTDIR",
      "a link for a folder: ENOTDIR",
      "a folder: taken",
      "the same by its link: the same watch",
      "a second one: EEXIST",
      "ends with no descriptor: EBADF",
      "ends with a descriptor of a file: EINVAL",
      "ends an unknown watch: EINVAL",
      "ends: taken",
      "ends again: EINVAL",
      "a small buffer: EINVAL",
      "a write: EBADF",
    ),
  },
  {
    name: "a file with two names and a watch for each",
    script: "watches names-of-one",
    out: lines(
      "written by the other name, the file: 1 modify;",
      "  its first directory: nothing",
      "  its second directory: 1 modify b;",
      "moved and written, the file: 1 moved; 1 modify;",
      "  its first directory: 1 from a; 1 to c; 1 modify c;",
      "  its second directory: nothing",
      "cut and changed, the file: 1 modify; 1 attributes;",
      "  its second directory: 1 modify b; 1 attributes b;",
      "without a name, the file: 1 attributes; 1 gone; 1 end;",
    ),
  },
  {
    name: "a file with two names that was open before the watch began",
    script: "watches opened-before",
    out: lines(
      "by the first name, its directory: 1 modify a;",
      "  the other one: nothing",
      "by the second name, the first directory: nothing",
      "  the other one: 1 modify b;",
    ),
    fails: { typescript: "only the core in Rust notes by which name it opens a file" },
  },
  {
    name: "a change has the name that the file had then",
    script: "watches name-at-the-time",
    out: lines(
      "all in one: 1 modify old; 1 from old; 1 to new; 1 modify new; 1 moved; 1 modify new;",
    ),
  },
  {
    name: "a file without a name keeps its watch",
    script: "watches without-a-name",
    out: lines(
      "unlinked and written: 1 attributes; 1 modify;",
      "a new watch: ENOENT",
      "written again: 1 modify;",
      "closed: 1 gone; 1 end;",
    ),
  },
  {
    name: "changes of two processes come in their order",
    script: "watches two-processes",
    out: lines(
      "in turns: 1 create a; 1 create A; 1 create b; 1 create B; 1 create c; 1 create C; 1 create d; 1 create D; 1 create e; 1 create E; 1 create f; 1 create F; 1 create g; 1 create G; 1 create h; 1 create H; 1 create i; 1 create I; 1 create j; 1 create J; 1 create k; 1 create K; 1 create l; 1 create L; 1 create m; 1 create M; 1 create n; 1 create N; 1 create o; 1 create O; 1 create p; 1 create P; 1 create q; 1 create Q; 1 create r; 1 create R; 1 create s; 1 create S; 1 create t; 1 create T;",
      "exited with 0",
    ),
  },
  {
    name: "a process waits for a change of another one, and a third one is killed",
    script: "watches waiters",
    out: lines("ended by 9", "the first one hears of file", "exited with 0"),
  },
  {
    name: "one name is made and removed 5000 times",
    script: "watches one-name",
    out: lines("10000 events, wrong 0"),
  },
  {
    name: "names of all kinds in a watch",
    script: "watches all-names",
    out: lines(
      "letters of two to four bytes: made, create 9 bytes c3 a9 e4 b8 ad f0 9f 98 80",
      "a mark at the start: made, create 4 bytes ef bb bf 78",
      "a line and a space: made, create 3 bytes 20 0a 09",
      "as long as can be: made, create 255 bytes",
      "one byte more: ENAMETOOLONG, nothing",
    ),
  },
  {
    name: "a name that is no text in a watch",
    script: "watches raw-names",
    out: lines("no text: made, create 3 bytes ff fe 80"),
  },
  {
    name: "a watch of a directory deeper than PATH_MAX",
    script: "watches deep",
    out: lines("deeper than PATH_MAX: 1 create file; 1 modify file;"),
  },
  {
    name: "looking for changes takes none away",
    script: "watches looking",
    out: lines(
      "idle: 0 0",
      "two there: 1 1",
      "two there: 1 1",
      "no room for one: EINVAL",
      "one is read: 1, still ready: 1 1",
      "the others: 1 create b; 1 create c;",
      "then: 0 0",
    ),
  },
  {
    name: "what can't be watched is refused",
    script: "watches refused",
    out: lines(
      "no descriptor: EBADF",
      "another kind: EINVAL",
      "no such file: ENOENT",
      "nothing to hear: EINVAL",
      "a file as a directory: ENOTDIR",
      "no such watch: EINVAL",
      "the watch: 1 create file;",
    ),
  },
  {
    name: "a watch may name no change at all, but no bit that nobody knows",
    script: "watches masks",
    out: lines(
      "only once: it works",
      "only of directories: it works",
      "only that nothing is mounted any more: it works",
      "only a directory: it works",
      "a bit that nobody knows: EINVAL",
      "the same with a change: EINVAL",
      "nothing, with no descriptor: EINVAL",
      "add and create, with no descriptor: EBADF",
      "changes that nobody asked for: nothing",
      "the directory goes: 1 end;",
    ),
    fails: {
      typescript: "a mask without a change is refused, and a bit that nobody knows is taken",
    },
  },
  {
    name: "a read of a watcher for no bytes",
    script: "watches for-nothing",
    out: lines(
      "nothing is there: EAGAIN",
      "something is there: EINVAL",
      "two empty pieces: it works",
      "it is still there: 1 create file;",
    ),
    fails: { typescript: "a read for no bytes always works" },
  },
  {
    name: "a file that is removed and still written goes on telling its directory",
    script: "watches still-written",
    out: lines(
      "one goes and another one is replaced: 1 delete a; 1 to b;",
      "  only of files that are there: 1 delete a; 1 to b;",
      "  the file: 1 attributes;",
      "written: 1 modify a; 1 modify b; 1 modify a;",
      "  only of files that are there: nothing",
      "  the file: nothing",
    ),
    fails: {
      typescript: "nobody hears of a file without a name but those who watch the file itself",
    },
  },
  {
    name: "a file that is removed and still open tells its directory of all that becomes of it",
    script: "watches still-open",
    out: lines(
      "one goes and another one is replaced: 1 delete a; 1 to b;",
      "  only of files that are there: 1 delete a; 1 to b;",
      "  the file: 1 attributes;",
      "changed: 1 attributes a;",
      "  only of files that are there: 1 attributes a;",
      "  the file: 1 attributes;",
      "cut: 1 modify b;",
      "  only of files that are there: 1 modify b;",
      "  the file: nothing",
      "closed: 1 close a; 1 close b;",
      "  only of files that are there: nothing",
      "  the file: 1 gone; 1 end;",
    ),
    fails: { new: "nobody hears of a file without a name but those who watch the file itself" },
  },
  {
    name: "a change is told to each watch that it is about, and to no other",
    script: "watches who-hears",
    out: lines(
      "a: 1 create one; 1 modify one; 1 from one;",
      "b: 1 create two; 1 modify two; 1 to two;",
      "c: 1 create more; 1 attributes;",
      "the file: 1 moved;",
      "one watcher of all: 1 create one; 1 modify one; 2 create two; 2 modify two; 1 from one; 2 to two; 3 create more; 3 attributes;",
    ),
  },
  {
    name: "many watches in several processes",
    script: "watches many-processes",
    out: lines(
      "before there is anything: exited with 1",
      "all of them: exited with 0",
      "all of them: exited with 0",
      "all of them: exited with 0",
    ),
  },
  {
    name: "a watch among those of thousands of files",
    script: "watches many-files",
    out: lines("200 of 200"),
  },
  {
    name: "only the watcher that doesn't read misses changes",
    script: "watches slow-and-fast",
    out: lines(
      "calls that failed: 0",
      "the fast one: all 1, told of too many 0",
      "the slow one: all 0, told of too many 1, at the end 1",
      "a new one: nothing",
      "a new one: 1 create file;",
      "the slow one: 1 create file;",
    ),
  },
  // What Linux doesn't have
  ...raw,
  {
    name: "one watch for a whole tree tells long paths",
    script: "watches whole-tree",
    out: lines("a path of 3019 bytes: 1"),
    fails: { linux: "IN_RECURSIVE is ours" },
  },
  {
    name: "one watch for a whole tree follows directories that move",
    script: "watches moved-tree",
    out: lines(
      "before: 1 modify a/deep/file;",
      "moved: 1 modify b/deep/file;",
      "outside: nothing",
      "back again: 1 modify c/deep/file;",
    ),
    fails: { linux: "IN_RECURSIVE is ours" },
  },
])
export default cases
