/** What an epoll hears of changes that its watch didn't ask for. */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "a file changes, and its watch asked for that, for something else or for nothing",
    script: "unasked",
    out: lines(
      "a pipe gets a byte: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
      "a pipe has no writer any more: 1, asked for the other 1, for nothing 1; itself 1, the other 1",
      "a pipe has room: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
      "a pipe has no reader any more: 1, asked for the other 1, for nothing 1; itself 1, the other 1",
      "a counter is counted up: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
      "a full counter is read: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
      "a timer is due: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
      "a process ends: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
      "a process is gone: 1, asked for the other 1, for nothing 1; itself 1, the other 1",
      "a file is made: 1, asked for the other 1, for nothing 1; itself 1, the other 0",
      "a signal comes: 1, asked for the other 1, for nothing 1; itself 1, the other 0",
      "a connection gets bytes: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
      "a connection has room: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
      "a connection is closed: 1, asked for the other 1, for nothing 1; itself 1, the other 1",
      "somebody connects: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
      "a terminal gets a line: 1, asked for the other 0, for nothing 0; itself 1",
      "a terminal shows something: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
      "an epoll has news: 1, asked for the other 0, for nothing 0; itself 1, the other 0",
    ),
  },
  {
    name: "a line comes into a terminal whose watch asked for changes of its room",
    script: "unasked room",
    out: lines("a terminal gets a line, and its watch asked for room: 0"),
    fails: {
      new: "A terminal doesn't know whether room was made since somebody asked for it, so it says so at the next change.",
    },
  },
]
export default cases
