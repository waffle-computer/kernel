import { type Case, lines } from "../case.ts"

/** What `first.c` prints, whether the name of the FIFO is in memory or not. */
export const OPENED = lines(
  "0123456789",
  "open: 1",
  "it waited: 1",
  "write: 11",
  "read: 7",
  "through",
  "the other half: exit 0",
)
/** What it prints about a name that the page has to be asked for. */
export const INTERRUPTED = lines(
  "SIGINT without SA_RESTART: EINTR",
  "SIGINT with SA_RESTART: ENOENT",
  "SIGUSR1 without SA_RESTART: ENOENT",
)
/** What `rings.c` prints when an alarm has ended its command. */
export const RANG = {
  waits: lines("the other half: signal 14"),
  reads: lines("its pipe has ended", "the other half: signal 14"),
}
/** Something comes only after the program has begun to wait for it. */
const LATER = "(sleep 0.4; echo x) |"
const UNTAKEN_MS = 20_000
const cases: readonly Case[] = [
  {
    name: "a signal that nobody can take ends each call that waits, and nothing stands still",
    // It holds the only end that could write, so there is never a byte. Another program that waits for this one to be over would
    // wait for ever when the two are cut off.
    script: "first make in$$; no-dispatcher <>in$$; rm in$$",
    out: lines("sleep: EINTR", "the whole time: 0", "read: EINTR", "and it goes on"),
    limitMs: UNTAKEN_MS,
  },
  {
    name: "a signal that a program leaves for later ends no call, and nothing stands still",
    script: `${LATER} leaves-signal`,
    out: lines("sleep: 0", "the whole time: 1", "read: 1", "and it goes on"),
    limitMs: UNTAKEN_MS,
  },
  {
    name: "calls with a mask end in time beside a signal that a program leaves for later",
    script: "leaves-limited",
    out: lines(
      "ppoll with 0 ms: 0, not early",
      "epoll_pwait with 0 ms: 0, not early",
      "ppoll with 200 ms: 0, not early",
      "epoll_pwait with 200 ms: 0, not early",
      "something to read: 1 1",
    ),
    limitMs: UNTAKEN_MS,
  },
  {
    name: "a FIFO that is opened for the first time",
    script: "mkdir deep; first make deep/fifo; first read deep/fifo; rm -r deep",
    out: OPENED,
  },
  {
    // One call for one piece, one for two empty pieces, and one for none.
    name: "only one empty piece is refused for a folder",
    script: "empty",
    out: lines("a folder: EISDIR 0 0", "closed: EBADF EBADF EBADF"),
  },
  {
    name: "an alarm while the program computes",
    script: "alarm-computes",
    out: lines("with a handler: rang 1", "in the next program: rang 1"),
    status: 142,
  },
  {
    name: "a program whose Worker has waited for it",
    script: "sleep 1.2; begins",
    out: lines("it has just begun"),
  },
  {
    name: "large appends of two programs are whole",
    script: "large append log a & large append log b & wait; large look log; rm log here",
    out: lines("24 records, 0 torn"),
  },
  {
    name: "long lists of arguments arrive",
    script: "large start 2000; large start 5000; large start 40000",
    out: lines("2000 names, 2000 right", "5000 names, 5000 right", "40000 names, 40000 right"),
  },
  {
    name: "a program that starts another one",
    script: "starts echo hello",
    out: lines("hello", "exit 0"),
  },
  {
    name: "an alarm that ends a child",
    script: "rings wait sh -c 'while :; do :; done'; rings read sleep 100",
    out: RANG.waits + RANG.reads,
  },
]
export default cases
