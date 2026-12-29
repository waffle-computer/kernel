/** Each part of main's `posix-modes`, with the lines that main wants on Linux and on its own kernel. */
import { lines, type ScriptCase } from "../case.ts"
import { PARTS } from "./main-posix-modes-expected.ts"

type Part = keyof typeof PARTS

const TITLES: Readonly<Record<Part, string>> = {
  chmod: "modes are set by path, by descriptor and in a folder",
  "spawn-umask": "spawn inherits the mask and exec preserves it",
  umask: "each way to make a file or a folder takes the mask",
  mkstemp: "a file for a while has a name of its own and is private",
  identity: "the user has a number, a name and a home",
  access: "what the owner may do, asked in five ways",
  cwd: "the working folder keeps its place under another name",
  "readdir-types": "a listing knows files, named pipes and sockets apart",
  fifo: "named pipes are made, refused and never cut",
  "fifo-open": "a named pipe opens, waits and ends as it should",
  "fifo-peers": "readers and writers of a named pipe come and go",
  "poll-hangups": "poll tells when the other side of a terminal hangs up",
  "pty-hangup": "a terminal that hung up reads as the end",
  "create-slash": "names with a slash are refused in the right order",
  "open-slash": "opening names with slashes and dots",
  "open-devname": "opening the names of devices and descriptors",
  "device-numbers": "each device has the number that Linux gives it",
  "named-semaphore": "a semaphore with a name",
}
/** What is only wrong as long as the calls run in TypeScript. */
const TYPESCRIPT_FAILS: Partial<Record<Part, string>> = {
  chmod: "fchmodat changes the file behind a link that it should not follow",
  "open-devname": "a link that is not followed is ELOOP where a folder is asked for",
}
const FAILS: Partial<Record<Part, string>> = {
  "open-slash":
    "link and symlink don't see the slash at the end, and a folder opens with O_CREAT by the name of its descriptor",
  "named-semaphore": "no semaphore has a name yet",
}

const caseOf = (part: Part): ScriptCase => ({
  name: `main: ${TITLES[part]}`,
  script: `umask 022; mkdir box; main-posix-modes ${part} /work/box`,
  out: lines(...PARTS[part]),
  fails: {
    ...(FAILS[part] !== undefined && { new: FAILS[part] }),
    ...(TYPESCRIPT_FAILS[part] !== undefined && { typescript: TYPESCRIPT_FAILS[part] }),
  },
})

const parts = Object.keys(PARTS) as Part[]
export default parts.map(caseOf)
