/** A terminal belongs to the session that opens it first. The page's file calls open what has a name, and leave it to the programs. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Open } from "../../../../../kernel/abi/wire.ts"
import { Access, F } from "../../../../../kernel/tables/layout.ts"
import { Ioctl, PtyFlag } from "../../../../../kernel/tables/termios.ts"
import { PTY_MAJOR } from "../../../../../kernel/tables/terminal.ts"
import { chooseForFile } from "../../../scene.ts"
import { ProgramCalls } from "../../program-calls.ts"
import { PageStore } from "../../../../../kernel/page/own/store.ts"
import { errnoOf, fileRuntime, type FileRuntime } from "./file-runtime.ts"

await chooseForFile(afterAll)

/** Only for a call that never ends. */
const HANG_MS = 15_000
const UNLOCKED = new Uint8Array(4)
const BOTH_WAYS = Access.Read | Access.Write
const MOST = 1000
const bytes = new TextEncoder().encode("text")

let made: FileRuntime | undefined
afterEach(async () => {
  const last = made
  made = undefined
  await last?.runtime.dispose()
  expect(last?.open() ?? 0).toBe(0)
}, HANG_MS)

/** A program has made a terminal, which is nobody's yet. Answers its name. */
function freeTerminal({ beside }: FileRuntime): string {
  const { world, root } = beside
  const maker = new ProgramCalls(world, beside.newProcess())
  expect(maker.call("tty_openpt", PtyFlag.NOCTTY)).toBe(0)
  const master = maker.word()
  expect(maker.call("tty_ioctl", master, Ioctl.TIOCSPTLCK, UNLOCKED)).toBe(0)
  const { kernel } = world
  const number = kernel.fileWord(kernel.file(maker.task.slot, master), F.Target)
  const path = `/dev/pts/${number}`
  // With the core in Rust the name is there as soon as the master is.
  if (typeof root.stat(path) === "number") {
    root.mkdir("/dev/pts")
    root.device(path, PTY_MAJOR + number)
  }
  return path
}

type Call = (scene: FileRuntime, path: string) => Promise<unknown>
const CALLS: Readonly<Record<string, Call>> = {
  read: ({ filesystem }, path) => filesystem.readFile(path),
  "read without a volume": ({ files }, path) =>
    new PageStore(files).contents.readAnyway(path, MOST),
  write: ({ filesystem }, path) => filesystem.writeFile(path, bytes),
  "write over these contents": ({ filesystem }, path) =>
    filesystem.writeFile(path, bytes, { ifContent: bytes }),
  "remove with these contents": ({ filesystem }, path) =>
    filesystem.remove(path, { ifContent: bytes }),
}
/** How the leader of a session makes a terminal its own. Answers 0. */
const TAKES: Readonly<Record<string, (scene: FileRuntime, path: string) => ProgramCalls>> = {
  "by opening it": ({ beside }, path) => {
    const leader = beside.newProcess()
    const fd = beside.programIn(leader.slot).open(path, { access: BOTH_WAYS })
    expect(fd).toBeGreaterThanOrEqual(0)
    return new ProgramCalls(beside.world, leader)
  },
  "by asking for it": ({ beside }, path) => {
    const leader = beside.newProcess()
    const fd = beside.programIn(leader.slot).open(path, { how: Open.NOCTTY, access: BOTH_WAYS })
    const calls = new ProgramCalls(beside.world, leader)
    expect(calls.call("tty_ioctl", fd, Ioctl.TIOCSCTTY, new Uint8Array(4))).toBe(0)
    return calls
  },
}
for (const [name, call] of Object.entries(CALLS))
  for (const [way, takes] of Object.entries(TAKES))
    test(
      `after the page's ${name}, a session can take the terminal ${way}`,
      async () => {
        made = await fileRuntime()
        const path = freeTerminal(made)
        await errnoOf(call(made, path))
        const { task } = takes(made, path)
        // Only a process that has a terminal can open this name.
        const own = made.beside.programIn(task.slot).open("/dev/tty", { access: BOTH_WAYS })
        expect(own).toBeGreaterThanOrEqual(0)
      },
      HANG_MS,
    )
