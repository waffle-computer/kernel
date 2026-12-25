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
export const INTERRUPTED = lines("without SA_RESTART: EINTR", "with SA_RESTART: ENOENT")
/** Something comes only after the program has begun to wait for it. */
const LATER = "(sleep 0.4; echo x) |"
const UNTAKEN_MS = 20_000
const cases: readonly Case[] = [
  {
    name: "a signal that nobody can take ends each call that waits, and nothing stands still",
    script: `${LATER} no-dispatcher`,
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
    name: "a FIFO that is opened for the first time",
    script: "mkdir deep; first make deep/fifo; first read deep/fifo; rm -r deep",
    out: OPENED,
  },
  {
    // `docs/host-abi.md` has the message. On Linux a signal ends it, and nobody writes one.
    name: "a trap ends the program with status 1 and one message on its stderr",
    script: "breaks 2>err; echo status $?; grep -ci unreachable err; rm err",
    out: lines("before", "status 1", 1),
    fails: { linux: "a signal ends it, and nobody writes a message" },
  },
  {
    name: "an alarm while the program computes",
    script: "alarm-computes",
    out: lines("with a handler: rang 1", "in the next program: rang 1"),
    status: 142,
  },
]
export default cases
