/** Whole-file calls at a path where there is no file for data. None of them waits for a program, so the page's other calls go on. */
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { BLOCK } from "../../../../../kernel/abi/calls.ts"
import { PageStore } from "../../../../../kernel/page/own/store.ts"
import { Domain } from "../../../../../kernel/tables/sockets.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { unix } from "../../../core/socket-steps.ts"
import { chooseForFile } from "../../../scene.ts"
import { aroundSteps } from "../../after-look.ts"
import { Sockets } from "../../sockets.ts"
import { errnoOf, fileRuntime, type FileRuntime } from "./file-runtime.ts"

await chooseForFile(afterAll)

/** Only for a call that never ends. */
const HANG_MS = 15_000
const FILE = "/work/file"
const FREE = "/work/free"
const PIPE = "/work/pipe"
const LINK = "/work/link"
const SOCKET = "/work/socket"
const FOR_ALL = 0o666
const MOST = 1000
const bytes = new TextEncoder().encode("text")
const EMPTY = { answer: new Uint8Array(0) }

let made: FileRuntime | undefined
afterEach(async () => {
  const last = made
  made = undefined
  await last?.runtime.dispose()
  expect(last?.open() ?? 0).toBe(0)
}, HANG_MS)

function bindSocket({ beside }: FileRuntime): void {
  const sockets = new Sockets(beside.world, beside.system.task)
  const fd = sockets.open(Domain.UNIX)
  expect(sockets.bind(fd, unix(SOCKET))).toBe(0)
  expect(beside.system.close(fd)).toBe(0)
}
async function start(): Promise<FileRuntime> {
  made = await fileRuntime()
  const { beside, runtime } = made
  await runtime.filesystem.writeFile(FILE, bytes)
  await runtime.filesystem.writeFile(FREE, "free")
  expect(beside.root.mkfifo(PIPE, FOR_ALL)).toBe(0)
  expect(beside.root.symlink(PIPE, LINK)).toBe(0)
  bindSocket(made)
  return made
}
/** What a call answers, or its errno. Another one that begins right after it has to end too, and no file stays open. */
async function besideAnother(
  { filesystem, open }: FileRuntime,
  call: () => Promise<unknown>,
): Promise<unknown> {
  const before = open()
  const answer = errnoOf(call())
  expect(await filesystem.readText(FREE)).toBe("free")
  const result = await answer
  expect(open()).toBe(before)
  return result
}

type Call = (scene: FileRuntime, path: string) => Promise<unknown>
/** Each call, and how it ends. */
const CALLS: Readonly<Record<string, readonly [call: Call, end: unknown]>> = {
  read: [({ filesystem }, path) => filesystem.readFile(path), EMPTY],
  "read without a volume": [
    ({ files }, path) => new PageStore(files).contents.readAnyway(path, MOST),
    EMPTY,
  ],
  write: [({ filesystem }, path) => filesystem.writeFile(path, bytes), Errno.ENOTSUP],
  "exclusive write": [
    ({ filesystem }, path) => filesystem.writeFile(path, bytes, { exclusive: true }),
    Errno.EEXIST,
  ],
  "write over these contents": [
    ({ filesystem }, path) => filesystem.writeFile(path, bytes, { ifContent: bytes }),
    Errno.EAGAIN,
  ],
  "remove with these contents": [
    ({ filesystem }, path) => filesystem.remove(path, { ifContent: bytes }),
    { answer: false },
  ],
}
describe.each([PIPE, LINK, SOCKET, "/dev/null", "/dev/tty"])("at %s", (path) => {
  for (const [name, [call, end]] of Object.entries(CALLS))
    test(
      name,
      async () => {
        const scene = await start()
        expect(await besideAnother(scene, () => call(scene, path))).toEqual(end)
      },
      HANG_MS,
    )
})

test.each([PIPE, SOCKET])(
  "a file that %s replaces before the page opens it is not removed",
  async (other) => {
    const scene = await start()
    const { beside, files, filesystem } = scene
    let swaps = 0
    // The first step looks at the file, and the next one opens what has its name by then.
    aroundSteps(files, (step) => {
      const answer = step()
      if (answer === BLOCK || swaps > 0) return answer
      swaps++
      expect(beside.root.rename(other, FILE)).toBe(0)
      return answer
    })
    const remove = (): Promise<boolean> => filesystem.remove(FILE, { ifContent: bytes })
    expect(await besideAnother(scene, remove)).toEqual({ answer: false })
    expect(swaps).toBe(1)
    expect((await filesystem.lookup(FILE))?.kind).toBe(other === PIPE ? "fifo" : "socket")
  },
  HANG_MS,
)

test(
  "a program at a pipe never meets the page there",
  async () => {
    const scene = await start()
    const { core, files, open } = scene
    // In TypeScript the page's open files are no ends of a pipe.
    if (!core) return
    const before = open()
    const seen: number[] = []
    aroundSteps(files, (step) => {
      const answer = step()
      seen.push(open())
      return answer
    })
    for (const [call] of Object.values(CALLS)) await errnoOf(call(scene, PIPE))
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.filter((count) => count !== before)).toEqual([])
  },
  HANG_MS,
)
