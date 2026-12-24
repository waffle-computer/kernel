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
const cases: readonly Case[] = [
  {
    name: "a FIFO that is opened for the first time",
    script: "mkdir deep; first make deep/fifo; first read deep/fifo; rm -r deep",
    out: OPENED,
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
]
export default cases
