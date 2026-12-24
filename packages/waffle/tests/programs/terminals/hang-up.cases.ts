/** The two ends of a terminal go away. The programs beside this say what they do, and what they print is what Linux prints. */
import { type Case, lines } from "../case.ts"

const NAMES = "the name of a terminal stays while a program has it open, though its master has gone"

const cases: readonly Case[] = [
  {
    name: "what a waiting read gets when the terminal hangs up",
    script: "hang-up waiting; echo status $?",
    out: lines(
      'typed "ab", MIN 4 TIME 0: "ab", then the end',
      'typed "ab", MIN 4 TIME 100: "ab", then the end',
      'typed "", MIN 4 TIME 0: EIO, then the end',
      'typed "", MIN 1 TIME 0: EIO, then the end',
      "lines: EIO, then the end",
      "status 0",
    ),
  },
  {
    name: "two waiting reads when the terminal hangs up",
    script: "hang-up two; echo status $?",
    out: lines(
      "one gets the bytes: 1",
      "one gets an error: 1",
      "then the end and the end",
      "status 0",
    ),
  },
  {
    name: "a leader that handles SIGHUP still reads its last bytes",
    script: "hang-up with-handler; echo status $?",
    out: lines('"ab", SIGHUP 1, the end', "exited with 0", "status 0"),
    fails: {
      new: "a read that goes on after its handler counts as a new one, and gets the end of the file",
    },
  },
  {
    name: "what works after a hang-up",
    script: "hang-up afterwards; echo status $?",
    out: lines(
      "read the end, write EIO",
      "TCGETS EIO, TCSETS EIO, TIOCGWINSZ EIO, TIOCSWINSZ EIO",
      "TIOCGPGRP EIO, TIOCSPGRP ENOTTY, TCFLSH EIO, TCSBRK EIO",
      "open ENOENT",
      "status 0",
    ),
    fails: { new: NAMES },
  },
  {
    name: "isatty after a hang-up",
    script: "hang-up isatty; echo status $?",
    out: lines("before 1, after 0", "status 0"),
    fails: { new: "isatty asks only what kind of file it is, and the kind stays after a hang-up" },
  },
  {
    name: "a hang-up ends a write that waits",
    script: "hang-up writer; echo status $?",
    out: lines("some of it or an error: 1, then EIO", "exited with 0", "status 0"),
  },
  {
    name: "a hang-up ends a program that computes, whatever it calls next",
    script: "hang-up computing; echo status $?",
    out: lines("ended by SIGHUP: 60", "status 0"),
  },
  {
    name: "the master reads the rest after the last program has left",
    script: "hang-up slave-leaves; echo status $?",
    out: lines('"bye\\r\\n", then EIO', '"back\\r\\n"', "status 0"),
  },
  {
    name: "the last close of the master hangs up, whichever thread does it",
    script: "thread-shares closes; echo status $?",
    out: lines(
      "a second thread closes: before out, after out hup err, read the end",
      "a second thread puts something over it: before out, after out hup err, read the end",
      'a copy is left: out, read "line\\n"',
      "the first thread closes what the second one opened: out hup err, read the end",
      "status 0",
    ),
  },
  {
    name: "a leader with threads ends, and alone has both ends of its terminal",
    script: "thread-leads end; echo status $?",
    out: lines("the first thread: exited with 7", "another thread: exited with 7", "status 0"),
  },
  {
    name: "a thread of such a leader runs another program, and that closes the end that types",
    script: "thread-leads exec; echo status $?",
    out: lines("the first thread: ended by 1", "another thread: ended by 1", "status 0"),
  },
  {
    name: "the same when the leader ignores SIGHUP",
    script: "thread-leads exec-ignores; echo status $?",
    out: lines(
      "the next program runs, SIGHUP waits: 0",
      "the first thread: exited with 7",
      "the next program runs, SIGHUP waits: 0",
      "another thread: exited with 7",
      "status 0",
    ),
  },
  {
    name: "the same when the thread blocks SIGHUP",
    script: "thread-leads exec-blocks; echo status $?",
    out: lines(
      "the next program runs, SIGHUP waits: 1",
      "the first thread: exited with 7",
      "the next program runs, SIGHUP waits: 1",
      "another thread: exited with 7",
      "status 0",
    ),
  },
]
export default cases
