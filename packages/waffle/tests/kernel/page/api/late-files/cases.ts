/** Late files in a real browser: real programs wait for them, and the page brings them. */
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import { startMachine } from "../../../../../kernel/page/own/machine.ts"
import type { PendingFile, PendingOptions } from "../../../../../kernel/page/types/pending.ts"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import type { Runtime } from "../../../../../runtime.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { PAGE_OWNER } from "../../../core.ts"
import { DASH, ENV, type PageCase, Place, sleep, textOf } from "../case.ts"
import { inOwn, saved, settled } from "../files/cases.ts"
import { count } from "../files/leftovers.ts"

const LOOK_MS = 5
const LOOKS = 100
/** A program that does nothing and ends well. No program of the system has these bytes. */
const TOOL = Uint8Array.fromHex(
  "0061736d01000000" +
    // One type without arguments, one function of it, and one page of memory.
    "01040160000003020100" +
    "0503010001" +
    // The exports `memory` and `_start`.
    "071302066d656d6f72790200065f73746172740000" +
    // The function is empty.
    "0a040102000b",
)
const LARGE = 3_000_001
/** What the page keeps open itself: two folders, and the directory where stages wait. */
const HELD = 3
const TEXT = "brought later\n"
const visible = { durability: "visible" } as const
const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)
const forever = (): Promise<never> => new Promise(() => {})

async function until(isTrue: () => boolean): Promise<void> {
  while (!isTrue()) await sleep(LOOK_MS)
}
async function optionsFor(bytes: Uint8Array<ArrayBuffer>, mode = 0o755): Promise<PendingOptions> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return { mode, size: BigInt(bytes.length), sha256: hash.toHex() }
}
/** The files of a product by their SHA-256, which it brings when a program wants them. */
class Store {
  readonly asked: string[] = []
  private readonly all = new Map<string, Uint8Array<ArrayBuffer>>()
  constructor(private readonly root: RootedFilesystem) {}

  async add(path: string, bytes: Uint8Array<ArrayBuffer>, mode?: number): Promise<void> {
    const options = await optionsFor(bytes, mode)
    this.all.set(options.sha256, bytes)
    await this.root.createPending(path, options)
  }
  readonly bring = async (file: PendingFile): Promise<void> => {
    this.asked.push(textOf(this.all.get(file.sha256)!.subarray(0, 4)))
    const stage = await this.root.stageFile()
    await stage.write(this.all.get(file.sha256)!)
    await stage.finish()
    await this.root.fillPending(file, stage, visible)
  }
}
async function storeIn({ filesystem }: Runtime, path = "/work"): Promise<Store> {
  const store = new Store(await filesystem.root(path))
  filesystem.servePending(store.bring)
  return store
}

/** A runtime, and how many files its page has open for itself: `most`, or what is still too many after a while. */
function counted(): { runtime: Runtime; open(most: number): Promise<number> } {
  let count = (): number => 0
  const runtime = createRuntime({}, async (...given) => {
    const machine = await startMachine(...given)
    count = () => machine.files.orphansOf(PAGE_OWNER).length
    return machine
  })
  const open = async (most: number): Promise<number> => {
    for (let look = 0; look < LOOKS && count() > most; look++) await sleep(LOOK_MS)
    return count()
  }
  return { runtime, open }
}

export const lateFileCases: readonly PageCase[] = [
  {
    name: "programs start, read and change files that the page brings then",
    right: [
      "-rwxrwxrwx 14\n0\n",
      ["126\n", 0],
      TEXT + TEXT,
      "ran\n",
      `${TEXT}more\n`,
      ["brou", "\0asm", "long"],
      LARGE,
      "",
    ],
    async got(place) {
      const { runtime } = place
      const { filesystem } = runtime
      const store = await storeIn(runtime)
      await store.add("text", bytesOf(TEXT), 0o777)
      const look = await place.sh(
        "ls -l /work/text | { read mode a b c size rest; echo $mode $size; }; test -x /work/text && echo $?",
      )
      await store.add("plain", bytesOf("not to run\n"), 0o644)
      const plain = await place.sh("/work/plain 2> /dev/null; echo $?")
      const askedBefore = store.asked.length
      const root = await filesystem.root("/work")
      await root.link("text", "twin")
      await root.symlink("twin", "link")
      const both = await place.sh("cat /work/link /work/twin")
      // A program, which another one starts.
      await store.add("tool", TOOL)
      const tool = await place.sh("/work/tool && echo ran")
      const added = await place.sh("echo more >> /work/text; cat /work/text")
      await store.add("large", bytesOf("long".padEnd(LARGE, "x")))
      const large = await place.sh("wc -c < /work/large")
      return [
        look.out,
        [plain.out, askedBefore],
        both.out,
        tool.out,
        added.out,
        store.asked,
        Number(large.out),
        look.err + both.err + tool.err + added.err + large.err,
      ]
    },
  },
  {
    name: "the page starts a program that is still to come",
    right: [0, "from a script\n", ["\0asm", "#!/u"]],
    async got({ runtime }) {
      const store = await storeIn(runtime)
      await store.add("tool", TOOL)
      const tool = await runtime.run("/work/tool", [], { env: ENV })
      await store.add("script", bytesOf(`#!${DASH}\necho from a script\n`))
      const script = await runtime.run("/work/script", [], { env: ENV })
      return [tool.exit?.status, textOf(script.stdout.bytes), store.asked]
    },
  },
  {
    name: "a program hears that a download failed, and one that is killed stops it",
    right: ["none failed 28 failed", "waits", true, "killed", "again\n"],
    async got(place) {
      const { filesystem } = place.runtime
      const root = await filesystem.root("/work")
      await root.createPending("text", await optionsFor(bytesOf("again\n")))
      const none = await place.sh("cat /work/text 2> /dev/null || echo none failed")
      const failing = filesystem.servePending(() => Promise.reject(new VfsErrnoError(Errno.ENOSPC)))
      const full = await place.sh("cat /work/text 2>&1 || echo failed")
      failing.dispose()
      let asked: AbortSignal | undefined
      const stuck = filesystem.servePending(async (_, signal) => {
        asked = signal
        await forever()
      })
      const command = place.runtime.spawn(DASH, ["-c", "cat /work/text"], { env: ENV })
      await until(() => asked !== undefined)
      const waits = await Promise.race([
        command.result.then(() => "over"),
        sleep(50).then(() => "waits"),
      ])
      const { exit } = await command.kill()
      await until(() => asked!.aborted)
      stuck.dispose()
      const store = await storeIn(place.runtime)
      await store.add("other", bytesOf("again\n"))
      const said = full.out.includes("No space left") ? "28 failed" : full.out
      const last = await place.sh("cat /work/other")
      return [
        `${none.out.trim()} ${said}`,
        waits,
        asked!.aborted,
        exit?.kind === "exited" ? "exited" : "killed",
        last.out,
      ]
    },
  },
  {
    name: "programs find names that a loader brings, and learn when all are there",
    right: [
      "one\n",
      "two\n",
      "from the path\n",
      "no\n",
      ["/lib/one", "/lib/deep", "/lib/deep/two"],
      ["/pack", "/pack/bin", "/pack/bin/tool"],
      0,
    ],
    async got(place) {
      const { filesystem } = place.runtime
      await filesystem.mkdirp("/lib")
      const files: Record<string, string> = {
        "/lib/one": "one\n",
        "/lib/deep/two": "two\n",
        "/pack/bin/tool": `#!${DASH}\necho from the path\n`,
      }
      const loader = (asked: string[]) => async (path: string) => {
        asked.push(path)
        const text = files[path]
        const isDirectory = Object.keys(files).some((name) => name.startsWith(`${path}/`))
        if (isDirectory) await filesystem.mkdirp(path)
        if (text) await filesystem.writeFile(path, text, { mode: 0o755 })
      }
      const [lib, pack]: string[][] = [[], []]
      const lazy = filesystem.registerLazyPaths({ prefixes: ["/lib/"] }, loader(lib!))
      filesystem.registerLazyPaths({ prefixes: ["/pack"] }, loader(pack!))
      const one = await place.sh("cat /lib/one")
      const two = await place.sh("cat /lib/deep/two")
      // The first directory of the path counts, although the second one has its file already.
      await filesystem.writeFile("/work/tool", `#!${DASH}\necho wrong\n`, { mode: 0o755 })
      const tool = await place.sh("tool", { env: { PATH: "/pack/bin:/work:/usr/bin" } })
      lazy.markMaterialized({ prefixes: ["/lib"] })
      const before = lib!.length
      const none = await place.sh("test -e /lib/none && echo yes || echo no")
      const asked = lib!.length - before
      return [one.out, two.out, tool.out, none.out, lib, pack, asked]
    },
  },
  {
    name: "a file is still pending in the next runtime, and filled in the one after that",
    right: [true, "kept\n", ["kept"], undefined, "kept\n"],
    async got({ runtime }) {
      await runtime.dispose()
      const options = saved()
      const bytes = bytesOf("kept\n")
      await inOwn(options, async ({ runtime: { filesystem } }) => {
        const root = await filesystem.root("/work")
        await root.createPending("file", await optionsFor(bytes))
        await root.sync()
      })
      const next = await inOwn(options, async (own) => {
        const { filesystem } = own.runtime
        const root = await filesystem.root("/work")
        const { pending } = await root.stat("file")
        const asked: string[] = []
        filesystem.servePending(async (file) => {
          asked.push("kept")
          const stage = await root.stageFile()
          await stage.write(bytes)
          await stage.finish()
          await root.fillPending(file, stage, { durability: "durable" })
        })
        return [pending, (await own.sh("cat /work/file")).out, asked]
      })
      return inOwn(options, async ({ runtime: { filesystem } }) => {
        const stat = await filesystem.stat("/work/file")
        return next.concat(stat?.pending, await filesystem.readText("/work/file"))
      })
    },
  },
  {
    name: "the page has nothing open of what has come",
    right: [6, HELD, HELD],
    async got(place) {
      await place.runtime.dispose()
      const { runtime, open } = counted()
      try {
        const store = await storeIn(runtime)
        const root = await runtime.filesystem.root("/work")
        const turn = async (): Promise<void> => {
          await store.add("text", bytesOf(TEXT))
          await runtime.run(DASH, ["-c", "cat /work/text"], { env: ENV })
          await root.unlink("text")
          const lease = await runtime.filesystem.directoryHandle("/work")
          lease.release()
        }
        // The first one also opens the directory where stages wait.
        await turn()
        const before = await open(HELD)
        for (let turns = 0; turns < 5; turns++) await turn()
        const after = await open(before)
        return [store.asked.length, before, after]
      } finally {
        await runtime.dispose()
      }
    },
  },
  {
    name: "nothing is left after the end, although programs still waited",
    right: { workers: 0, timers: 0, aborted: [true, true] },
    async got({ runtime }) {
      await runtime.dispose()
      const counting = count()
      try {
        const own = new Place()
        const { filesystem } = own.runtime
        await filesystem.mkdirp("/lib")
        const root = await filesystem.root("/work")
        await root.createPending("text", await optionsFor(bytesOf(TEXT)))
        const signals: AbortSignal[] = []
        const stuck = async (_: unknown, signal: AbortSignal): Promise<void> => {
          signals.push(signal)
          await forever()
        }
        filesystem.servePending(stuck)
        filesystem.registerLazyPaths({ prefixes: ["/lib"] }, stuck)
        filesystem.watch("/work")
        await filesystem.directoryHandle("/work")
        const over = own.sh("cat /work/text & cat /lib/none & wait").catch(() => {})
        await until(() => signals.length === 2)
        await own.runtime.dispose()
        await over
        const aborted = signals.map((signal) => signal.aborted)
        return { ...(await settled(counting)), aborted }
      } finally {
        counting.stop()
      }
    },
  },
]
