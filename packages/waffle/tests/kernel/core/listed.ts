/**
 * Every function that the kernel's module offers has a stop test, or a reason why it needs none. A function that somebody adds
 * isn't in the lists, and this says so. `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/listed.ts`.
 *
 * `LAB_REACHED` names an empty folder in which the other scripts have left which places they came to. Then this also names each
 * line that changes the tables and that none of them came to, with its function. No test has seen that such a line has the lock
 * and has written down what it changes.
 */
import { readdirSync } from "node:fs"
import { STOPS } from "../../../../../lab/combined/core/stops.ts"
import { coreFile } from "./files.ts"
import { STOPPED } from "./stopped.ts"
import { isStore, ownerOf, readSites } from "./store-check.ts"

/** Which cases stop in the middle of a function. Those that several share are named once for each. */
const STOPPED_IN: Readonly<Record<string, readonly string[]>> = {
  open: ["open a file", "make a file", "empty a file"],
  close: [
    "close one of two",
    "close the last",
    "close a socket",
    "close a listener that has a connection",
  ],
  socket: ["make a socket", "make a socket for datagrams"],
  socket_pair: ["make a pair of sockets"],
  bind: ["bind to a port", "bind to a name"],
  listen: ["listen without a port"],
  connect: [
    "connect to somebody who waits",
    "connect to a name",
    "connect to a listener that is full",
    "connect that doesn't wait and is refused",
    "connect that is refused at once and hears of it later",
  ],
  accept: ["accept a connection, for somebody who waits for room", "accept when nobody comes"],
  shutdown: ["shut down a connection for somebody who waits"],
  option: ["take the error of a socket"],
  set_option: ["set an option"],
  send: [
    "send a datagram",
    "send a datagram to somebody who waits",
    "send a large datagram",
    "send a datagram to a port that nobody has",
  ],
  receive: ["receive a datagram", "receive a large datagram", "receive when nothing comes"],
  peek: ["look into a socket in a thread that has to wait"],
  dup: ["dup"],
  mask: ["block a signal"],
  stat: ["stat"],
  stat_into: ["stat"],
  fork: ["fork", "fork in a thread"],
  pipe: ["pipe"],
  read: [
    "read a part",
    "read everything",
    "read of several steps in a thread",
    "read in a thread that has to wait",
    "read that an epoll hears of",
    "read of a timer that is due",
    "read of a timer that has to wait",
    "read of a socket",
    "read of a socket in a thread that has to wait",
  ],
  write: [
    "write a little",
    "write much",
    "write of several steps in a thread",
    "write in a thread that has to wait",
    "write that an epoll of an epoll hears of",
    "write to a socket",
    "write to a socket that is full, in a thread",
  ],
  poll: [
    "poll that has to wait for each kind of file",
    "poll of a timer that is due",
    "poll of an epoll that watches a signal",
  ],
  let_go: ["read of several steps in a thread", "write of several steps in a thread"],
  wait: ["wait for one that has ended"],
  wait_into: ["wait for one that has ended"],
  end: [
    "exit",
    "exit of the last that has a pipe",
    "exit of the last that has a pair of sockets",
    "exit of the last that has a listener with a connection",
    "exit of the last that has datagrams",
    "end of a thread",
  ],
}
/** These change nothing that another Worker relies on. */
const CHANGE_NOTHING: Readonly<Record<string, string>> = {
  version: "a number of the build",
  staged: "an address",
  put: "bytes for the stage, which is the Worker's own",
  put_long: "bytes for the stage",
  take: "bytes from the stage",
  take_long: "bytes from the stage",
  file_over: "the row for questions to the disk, which is the process's own",
  is_called: "it only looks at the signals of the thread",
  pause: "it only tells the wake word of the thread",
  look_at: "a number that the Worker left for itself",
  limit: "a number that the Worker left for itself",
  address: "it only reads the stage",
  own_address: "bytes for the stage",
  name_of: "bytes for the stage",
  socket_type: "a hint, which it reads without the lock",
  left_at: "a number of the Worker's own",
  go_on_from: "the same number",
}

/** Functions of the source with a line that no test comes to, and why that is so. */
const NOT_REACHED: Readonly<Record<string, string>> = {
  "signals::stop":
    "what stops a process between two programs waits for the second. Only `kill` sends that, and it is still in TypeScript",
}
/** The lines that no test came to, by their functions. The compiler copies lines, and one of the copies is enough. */
async function missedLines(directory: string): Promise<ReadonlyMap<string, readonly string[]>> {
  const sites = await readSites()
  const files = readdirSync(directory)
  const read = files.map(
    async (file) => (await Bun.file(`${directory}/${file}`).json()) as number[],
  )
  const reached = new Set((await Promise.all(read)).flat())
  const cameTo = new Set(sites.filter((_, index) => reached.has(index)).map(({ line }) => line))
  const missed = sites.filter((site) => isStore(site) && !cameTo.has(site.line))
  const byFunction = Map.groupBy(missed, ownerOf)
  return new Map(
    Array.from(byFunction, ([name, all]) => [
      name,
      Array.from(new Set(all.map(({ line }) => line))),
    ]),
  )
}

const wrong: string[] = []
const known = new Set(STOPS.concat(STOPPED))
for (const [name, cases] of Object.entries(STOPPED_IN))
  for (const one of cases)
    if (!known.has(one)) wrong.push(`${name}: there is no stop test "${one}"`)
const module = await WebAssembly.compile(await coreFile("plain/kernel.wasm"))
const offered = WebAssembly.Module.exports(module)
  .filter(({ kind }) => kind === "function")
  .map(({ name }) => name)
for (const name of offered)
  if (!(name in STOPPED_IN) && !(name in CHANGE_NOTHING))
    wrong.push(`${name}: no stop test. Add one to stopped.ts, and its name here`)
for (const name of Object.keys({ ...STOPPED_IN, ...CHANGE_NOTHING }))
  if (!offered.includes(name)) wrong.push(`${name}: the module doesn't offer it any more`)
const directory = process.env.LAB_REACHED
if (directory) {
  const missed = await missedLines(directory)
  for (const [name, lines] of missed)
    if (!(name in NOT_REACHED))
      wrong.push(`${name}: no test comes to ${lines.toSorted().join(", ")}`)
  for (const name of Object.keys(NOT_REACHED))
    if (!missed.has(name)) wrong.push(`${name}: the tests come to all of it by now`)
}
for (const line of wrong) console.log(`WRONG: ${line}`)
if (wrong.length === 0) console.log(`ok: ${offered.length} functions`)
process.exit(wrong.length === 0 ? 0 : 1)
