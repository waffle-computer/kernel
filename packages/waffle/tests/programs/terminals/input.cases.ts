/** Reading a terminal: when a read or a poll has enough, and who gets what was typed. The programs beside this say what they do, and what they print is what Linux prints. */
import { type Case, lines } from "../case.ts"

const BEGUN = "a read that waits is judged again by each new setting and each new foreground"

const cases: readonly Case[] = [
  {
    name: "whether a read may wait belongs to the open file",
    script: "nonblocking shared; echo status $?",
    out: lines(
      "the first: nonblocking, its copy: nonblocking, another open: waits",
      "the first: EAGAIN, its copy: EAGAIN",
      "a child: EAGAIN",
      "cleared, the copy: waits",
      "a child says nothing",
      'then it reads "line\\n"',
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "a read that waits goes on waiting when O_NONBLOCK is set",
    script: "nonblocking set-late; echo status $?",
    out: lines(
      "after the flag was set it says nothing",
      'then it reads "line\\n"',
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "what a read that may not wait gets, for each MIN and TIME",
    script: "nonblocking table; echo status $?",
    out: lines(
      'raw MIN 0 TIME 0 | nothing, the end | in, "a" | in, "a\\n"',
      'raw MIN 0 TIME 1 | nothing, EAGAIN | in, "a" | in, "a\\n"',
      'raw MIN 1 TIME 0 | nothing, EAGAIN | in, "a" | in, "a\\n"',
      'raw MIN 1 TIME 1 | nothing, EAGAIN | in, "a" | in, "a\\n"',
      'raw MIN 3 TIME 0 | nothing, EAGAIN | nothing, "a" | nothing, "a\\n"',
      'raw MIN 3 TIME 1 | nothing, EAGAIN | in, "a" | in, "a\\n"',
      'lines MIN 0 TIME 0 | nothing, EAGAIN | nothing, EAGAIN | in, "a\\n"',
      'lines MIN 0 TIME 1 | nothing, EAGAIN | nothing, EAGAIN | in, "a\\n"',
      'lines MIN 1 TIME 0 | nothing, EAGAIN | nothing, EAGAIN | in, "a\\n"',
      'lines MIN 1 TIME 1 | nothing, EAGAIN | nothing, EAGAIN | in, "a\\n"',
      'lines MIN 3 TIME 0 | nothing, EAGAIN | nothing, EAGAIN | in, "a\\n"',
      'lines MIN 3 TIME 1 | nothing, EAGAIN | nothing, EAGAIN | in, "a\\n"',
      "status 0",
    ),
  },
  {
    name: "a write that may not wait takes what fits",
    script: "nonblocking writes; echo status $?",
    out: lines(
      "full: EAGAIN, poll nothing",
      "all of it came out: 1, then the master EAGAIN",
      'room again: poll out, write ok, "y"',
      "status 0",
    ),
  },
  {
    name: "a read that a signal ends leaves the line to another process",
    script: "two-readers interrupted; echo status $?",
    out: lines("the first: handler", "the first: EINTR", 'the other: "last\\n"', "status 0"),
  },
  {
    name: "a read that a handler leaps out of leaves the line to another process",
    script: "two-readers leapt; echo status $?",
    out: lines("the first: leapt", 'the other: "last\\n"', "status 0"),
  },
  {
    name: "a read whose handler still runs leaves the line to another process",
    script: "two-readers in-handler; echo status $?",
    out: lines("the first: handler", 'the other: "last\\n"', "the first: EINTR", "status 0"),
  },
  {
    name: "the last bytes before a hang-up go to whoever still waits",
    script: "two-readers last-bytes; echo status $?",
    out: lines("the first: handler, EINTR", 'the other: "ab"', "a new read: the end", "status 0"),
  },
  {
    name: "a read goes on after a handler with SA_RESTART",
    script: "two-readers restarted; echo status $?",
    out: lines("handler, then nothing", 'then "line\\n"', "exited with 0", "status 0"),
  },
  {
    name: "a raw read that a signal ends gives the bytes that it has",
    script: "two-readers own-bytes; echo status $?",
    out: lines(
      "with two of four bytes it says nothing",
      'handler, "ab"',
      'the next read: "cdef"',
      "status 0",
    ),
    fails: { new: "a raw read that a signal ends says EINTR and leaves its bytes to the next one" },
  },
  {
    name: "two processes that wait get one line each",
    script: "two-readers each-line; echo status $?",
    out: lines("one line each: 1", "status 0"),
  },
  {
    name: "a long write leaves the read of another process alone",
    script: "two-readers beside-a-writer; echo status $?",
    out: lines("the writer: all, the reader: nothing", 'the reader: "line\\n"', "status 0"),
  },
  {
    name: "a read that began in the foreground is still the first in the line",
    script: "two-readers moved; echo status $?",
    out: lines('in the background: "one\\n"', 'in the foreground: "two\\n"', "status 0"),
    fails: { new: BEGUN },
  },
  {
    name: "a stopped reader leaves the line to the one in the foreground",
    script: "two-readers stopped; echo status $?",
    out: lines(
      "stopped by 19",
      'the second: "one\\n"',
      'the first goes on: "two\\n"',
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "a poll wakes for a whole line and leaves it",
    script: "polls whole-line; echo status $?",
    out: lines("for a part: nothing", 'for the line: in, "abc\\n"', "exited with 0", "status 0"),
  },
  {
    name: "MIN 0 and TIME 0 don't make an empty terminal ready",
    script: "polls nothing-there; echo status $?",
    out: lines(
      "read: the end, poll: nothing",
      "it says nothing",
      'then in, "a"',
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "a poll for room wakes when somebody reads",
    script: "polls room; echo status $?",
    out: lines("full: nothing", "it says nothing", "read: out", "exited with 0", "status 0"),
  },
  {
    name: "a poll for room or input wakes when somebody reads",
    script: "polls room-or-input; echo status $?",
    out: lines("full: nothing", "it says nothing", "read: out", "exited with 0", "status 0"),
  },
  {
    name: "a poll of three terminals sleeps until one has input",
    script: "polls many; echo status $?",
    out: lines("it says nothing", "then 1: 0 1 0", "exited with 0", "status 0"),
  },
  {
    name: "what a poll of the master says",
    script: "polls master; echo status $?",
    out: lines(
      "new: out",
      "with output: in out",
      'which is "x"',
      "nobody there: hup, read EIO",
      "open again: out",
      "status 0",
    ),
  },
  {
    name: "what a poll says after a hang-up",
    script: "polls hung-up; echo status $?",
    out: lines(
      "the waiting poll: in hup err, read the end",
      "exited with 0",
      "a new one: in out hup err",
      "one that asks for nothing: hup err",
      "status 0",
    ),
  },
  {
    name: "a raw read with less room than MIN ends when it is full",
    script: "min-time small-room; echo status $?",
    out: lines(
      "room for 2, one byte: nothing",
      'two bytes: "ab"',
      "four bytes: it is gone",
      "exited with 0",
      "room for 8, one byte: nothing",
      "two bytes: nothing",
      'four bytes: "abcd"',
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "a raw read keeps the MIN and TIME that it began with",
    script: "min-time keeps; echo status $?",
    out: lines(
      'MIN 0 TIME 0: it says nothing, then "abcd"',
      "exited with 0",
      'MIN 0 TIME 2: it says nothing, then "abcd"',
      "exited with 0",
      'its time taken away: "a"',
      "exited with 0",
      "status 0",
    ),
    fails: { new: BEGUN },
  },
  {
    name: "TIME runs between bytes and begins with the first one",
    script: "min-time between-bytes; echo status $?",
    out: lines(
      "before the first byte: nothing",
      'then "ab", after its time: 1',
      "exited with 0",
      'three bytes: nothing, four: "abcd"',
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "output doesn't begin the time of a read again",
    script: "min-time beside-output; echo status $?",
    out: lines('while there is output: 1, "a"', "exited with 0", "status 0"),
  },
  {
    name: "TIME without MIN runs from the start of the read",
    script: "min-time only-a-time; echo status $?",
    out: lines(
      "the end, after its time: 1",
      'the first byte is enough: "a"',
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "a raw read begins without input that was thrown away",
    script: "min-time flushed; echo status $?",
    out: lines("holds 0", 'only what came later: "bcd"', "exited with 0", "status 0"),
  },
  {
    name: "a signal and a line at the same time lose neither",
    script: "signal-and-line together; echo status $?",
    out: lines("both came 50 times", "exited with 0", "status 0"),
  },
  {
    name: "a handler ends a read with EINTR",
    script: "signal-and-line ends-it; echo status $?",
    out: lines("handler EINTR", "exited with 0", "status 0"),
  },
  {
    name: "a handler with SA_RESTART lets the read go on to its line",
    script: "signal-and-line goes-on; echo status $?",
    out: lines("handler, then nothing", 'then "a\\n"', "exited with 0", "status 0"),
  },
  {
    name: "a blocked signal waits while a read gets its line",
    script: "signal-and-line held; echo status $?",
    out: lines(
      "nothing",
      '"a\\n"',
      "it waits",
      "handler 0",
      "handler 1",
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "keys that change the line",
    script: "typing edited; echo status $?",
    out: lines('read "ac\\n", echo "ab\\x08 \\x08c\\r\\n"', 'read "four\\n"', "status 0"),
  },
  {
    name: "64 KiB go through a raw terminal unchanged both ways",
    script: "typing burst; echo status $?",
    out: lines("typed: exact", "exited with 0", "printed: exact", "exited with 0", "status 0"),
  },
  {
    name: "a line can be typed while output is stopped",
    script: "typing stopped; echo status $?",
    out: lines(
      'read "ac\\n", output "before", then nothing',
      'again: "ab\\x08 \\x08c\\r\\n"',
      "status 0",
    ),
  },
  {
    name: "each signal key sends one signal, in order, and takes the line away",
    script: "typing keys; echo status $?",
    out: lines(
      'echo "^C"',
      'echo "^\\"',
      'echo "^Z"',
      "signals 2 3 20 ",
      'the line: "Z\\n"',
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "signal keys that are typed at once with other keys",
    script: "typing at-once; echo status $?",
    out: lines(
      'the line: "Z\\n", SIGINT 1, SIGQUIT 1, SIGTSTP 1',
      "the end of the echo: 1",
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "the end-of-file key",
    script: "typing end-of-file; echo status $?",
    out: lines('"ab", the end', '"more\\n"', "status 0"),
  },
  {
    name: "a line that is longer than the read",
    script: "typing in-parts; echo status $?",
    out: lines('"abcd" "e\\n" "f\\n" ', "status 0"),
  },
]
export default cases
