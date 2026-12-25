/** Writing to a terminal: room, the stop key, and calls that wait until output is written. The programs beside this say what they do, and what they print is what Linux prints. */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "an interrupted write returns exactly what came out",
    script: "cut-write prefix; echo status $?",
    out: lines(
      "handler",
      "a part: 1, as much as came out: 1, exact: 1",
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "an interrupted write that wrote nothing fails with EINTR",
    script: "cut-write nothing-yet; echo status $?",
    out: lines("handler, EINTR", "exited with 0", "status 0"),
  },
  {
    name: "a killed writer leaves a beginning, and others go on",
    script: "cut-write killed; echo status $?",
    out: lines("ended by 9", "a part: 1, exact: 1", 'another write: ok, "next"', "status 0"),
  },
  {
    name: "a writer that was stopped and continued writes all of it",
    script: "cut-write stopped; echo status $?",
    out: lines("stopped by 19", "all, came out: 1, exact: 1", "exited with 0", "status 0"),
  },
  {
    name: "a second writer waits until the whole of a long write is through",
    script: "cut-write in-turn; echo status $?",
    out: lines(
      "it has begun: in",
      "the second one says nothing",
      'all of the first: 1, exact: 1, then "next"',
      "they say 200000 and ok",
      "status 0",
    ),
  },
  {
    name: "a stopped writer keeps nobody else from the terminal",
    script: "cut-write stopped-writer; echo status $?",
    out: lines("stopped by 19", "the second one: ok", "exited with 0", "status 0"),
  },
  {
    name: "a stopped writer goes on after the start key and without flow keys",
    script: "stopped-output let-go; echo status $?",
    out: lines(
      "the start key: before nothing, write EAGAIN, it says nothing",
      'after: it says ok, "hello", poll out',
      "no flow keys: before nothing, write EAGAIN, it says nothing",
      'after: it says ok, "hello", poll out',
      "status 0",
    ),
  },
  {
    name: "a stopped writer hears of a hang-up",
    script: "stopped-output hung-up; echo status $?",
    out: lines("EIO", "exited with 0", "status 0"),
  },
  {
    name: "echo of stopped output stays when the last program closes the terminal",
    script: "stopped-output echo-stays; echo status $?",
    out: lines(
      'read "x\\n", echo nothing, drain ok, opened again nothing, then "x\\r\\n"',
      "status 0",
    ),
  },
  {
    name: "a stopped writer that has given up prints nothing later",
    script: "stopped-output given-up; echo status $?",
    out: lines("handler, EINTR", "ended by 9", 'only "next"', "then nothing", "status 0"),
  },
  {
    name: "the interrupt key lets stopped output go on",
    script: "stopped-output key; echo status $?",
    out: lines('ok, SIGINT 1, "^C!"', "exited with 0", "status 0"),
  },
  {
    name: "a return that prints nothing waits for the start key too",
    script: "stopped-output empty-return; echo status $?",
    out: lines("running: ok, prints nothing", "stopped: EAGAIN", "status 0"),
  },
  {
    name: "tcflow stops output and starts it",
    script: "stopped-output by-call; echo status $?",
    out: lines(
      'TCOOFF ok, poll nothing, "before", TCOON ok, poll out',
      'TCIOFF ok, the master gets "\\x13", TCION ok, "\\x11"',
      "another number: EINVAL",
      "status 0",
    ),
  },
  {
    name: "draining doesn't wait for whoever should read",
    script: "drain unread; echo status $?",
    out: lines(
      "unread: ok ok ok ok ok ok",
      "stopped: ok ok ok ok ok ok",
      'the output is still there: "out"',
      "status 0",
    ),
  },
  {
    name: "TCSADRAIN and TCSAFLUSH wait for a write that has begun",
    script: "drain behind-a-writer; echo status $?",
    out: lines(
      "TCSADRAIN: it says nothing, still the old ones: 1",
      'the writer all, each line with the old ones: 1, then it says ok, still the old ones: 0, input "in\\n"',
      "TCSAFLUSH: it says nothing, still the old ones: 1",
      "the writer all, each line with the old ones: 1, then it says ok, still the old ones: 0, input nothing",
      "status 0",
    ),
  },
  {
    name: "TCSANOW doesn't wait for a write that has begun",
    script: "drain now; echo status $?",
    out: lines(
      "sets ok, still the old ones: 0",
      "the writer says nothing",
      "then all, some lines with the new ones: 1",
      "status 0",
    ),
  },
  {
    name: "TCSADRAIN goes on when the writer was interrupted or killed",
    script: "drain writer-leaves; echo status $?",
    out: lines(
      "it says nothing, after signal 10 ok",
      "it says nothing, after signal 9 ok",
      "status 0",
    ),
  },
  {
    name: "TCSADRAIN and TCSAFLUSH by the master wait for a write that has begun",
    script: "drain master; echo status $?",
    out: lines(
      "TCSADRAIN: it says nothing, still the old ones: 1",
      'the writer all, each line with the old ones: 1, then it says ok, still the old ones: 0, input "in\\n"',
      "TCSAFLUSH: it says nothing, still the old ones: 1",
      "the writer all, each line with the old ones: 1, then it says ok, still the old ones: 0, input nothing",
      "status 0",
    ),
  },
  {
    name: "two processes that wait with TCSADRAIN both go on",
    script: "drain two-setters; echo status $?",
    out: lines("ok, ok", "status 0"),
  },
  {
    name: "TCSADRAIN ends when the terminal hangs up",
    script: "drain hung-up; echo status $?",
    out: lines(
      "the writer ends: 1, the setter gets an answer: 1",
      "exited with 0",
      "exited with 0",
      "status 0",
    ),
  },
  {
    name: "only TCSAFLUSH throws input away",
    script: "settings unread; echo status $?",
    out: lines(
      'TCSANOW ok, input "line\\n", output "out"',
      'TCSADRAIN ok, input "line\\n", output "out"',
      'TCSAFLUSH ok, input nothing, output "out"',
      "status 0",
    ),
  },
  {
    name: "a part of a line can be read once the terminal has no lines",
    script: "settings readable; echo status $?",
    out: lines(
      "a part of a line: 0, holds 0",
      "without lines: 1, holds 2",
      '"ab"',
      "more: 1",
      "thrown away: 0, nothing",
      "status 0",
    ),
  },
  {
    name: "a read of a line gets a part of it once the terminal has no lines",
    script: "settings while-reading; echo status $?",
    out: lines("a part of a line: nothing", 'without lines: "ab"', "exited with 0", "status 0"),
  },
  {
    name: "the interrupt key works while the settings change",
    script: "settings key; echo status $?",
    out: lines("TCSANOW: ok 1", "TCSADRAIN: ok 1", "TCSAFLUSH: ok 1", "exited with 0", "status 0"),
  },
  {
    name: "settings belong to the terminal",
    script: "settings shared; echo status $?",
    out: lines(
      "another open: echo 0, lines 0, the master: echo 0, lines 0",
      "set by the master: echo 1",
      "opened again: echo 1, lines 0",
      "status 0",
    ),
  },
  {
    name: "a key that sends a signal, when nobody reads what is printed",
    script: "signal-key full; echo status $?",
    out: lines(
      'alone: ended by 2, the last bytes "^C"',
      'behind a letter: ended by 2, the last bytes "^C"',
      'behind a line: ended by 2, the last bytes "^C"',
      'behind a quoted one: ended by 2, the last bytes "^C"',
      "status 0",
    ),
  },
  {
    name: "the same with settings that throw nothing away",
    script: "signal-key keeps; echo status $?",
    out: lines("ended by 2", "status 0"),
  },
]
export default cases
