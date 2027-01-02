/**
 * Forks of a shell whose copies of functions can't be had from the server. They are made from its own bytes then. Its file is
 * gone by that time, so these come from wherever the page can still get them, or the fork fails and the shell goes on.
 */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { ProgramPackage } from "../../../../../kernel/page/types/programs.ts"
import { comes, ENV, type PageCase, type Place, sleep, textOf } from "../case.ts"
import { PROGRAM, withOptions } from "./cases.ts"
import {
  asking,
  bytesOfShell,
  COPY,
  heardIn,
  PATH,
  receiptOfBuild,
  REST,
  USUAL,
} from "./copies-cases.ts"

const LOOK_MS = 10
const SOON_MS = 5000
const UNAVAILABLE = 404
const READY = "/tmp/ready"
/** It has begun, and forks only once its own file is gone. */
const script = (path: string): string => `before=kept
echo > ${READY}
while [ -e ${path} ]; do :; done
x=$(echo got)
echo "$x $before"
`
const AGAIN = `x=$(echo got)
echo "$x $before"
`
const encoder = new TextEncoder()

/** What the server says to the page, which may change. */
class Server {
  hasCopies = false
  hasProgram = true
  /** How often it was asked for the program. */
  loads = 0
  readonly instead = (name: string): Response | undefined =>
    this.hasCopies || (name !== USUAL && name !== REST)
      ? undefined
      : new Response("", { status: UNAVAILABLE })
  async packageOf(): Promise<ProgramPackage> {
    const [prepared, bytes] = await Promise.all([receiptOfBuild(), bytesOfShell()])
    const source = async (): Promise<Uint8Array> => {
      this.loads++
      if (!this.hasProgram) throw new Error("no program there")
      return bytes.slice()
    }
    return { name: "shell", programs: [{ path: PATH, source, prepared }] }
  }
}
/**
 * Starts the shell at `path`, takes its file away, and answers what it printed. It is an interactive one, because any other
 * ends when a fork fails, as it does on Linux.
 */
async function printWithout(
  { runtime }: Place,
  path: string,
  takeAway: () => Promise<unknown> = () => runtime.filesystem.remove(path),
  more = "",
): Promise<string> {
  const { filesystem } = runtime
  const stdin = encoder.encode(script(path) + more)
  const running = runtime.run(path, ["--norc", "-i"], { env: ENV, stdin })
  while (!(await filesystem.stat(READY))) await sleep(LOOK_MS)
  // An uninstall is over only when the shell has ended.
  const [{ stdout }] = await Promise.all([running, takeAway()])
  return textOf(stdout.bytes)
}

export const lostCopiesCases: readonly PageCase[] = [
  {
    name: "a fork without its files of copies gets the program from its package again",
    right: ["got kept\n", 2],
    async got(place) {
      const server = new Server()
      const pkg = await server.packageOf()
      return withOptions(place, { onError: () => {} }, async (own) => {
        await installPrograms(own.runtime, [pkg])
        const { got } = await asking(() => printWithout(own, PATH), server.instead)
        return [got, server.loads]
      })
    },
  },
  {
    name: "a fork that gets neither fails and leaves the shell as it was, and the next one works when the server is back",
    right: [" kept\ngot kept\n", ["Error: no program there"]],
    async got(place) {
      const server = new Server()
      const pkg = await server.packageOf()
      const heard: string[] = []
      const hear = heardIn(heard)
      const onError = (error: unknown): void => {
        hear(error)
        // It has told of the program, so the first fork has failed for good.
        if (!server.hasProgram && String(error).includes("no program")) server.hasCopies = true
      }
      return withOptions(place, { onError }, async (own) => {
        await installPrograms(own.runtime, [pkg])
        const takeAway = (): Promise<unknown> => {
          server.hasProgram = false
          return own.runtime.filesystem.remove(PATH)
        }
        const { got } = await asking(() => printWithout(own, PATH, takeAway, AGAIN), server.instead)
        return [got, heard.filter((each) => each.includes("no program"))]
      })
    },
  },
  {
    name: "a file that the page wrote forks although it is gone and nobody can bring it again",
    right: "got kept\n",
    async got(place) {
      const server = new Server()
      const [bytes, receipt] = await Promise.all([bytesOfShell(), receiptOfBuild()])
      const options = { preparedReceipts: [receipt], onError: () => {} }
      return withOptions(place, options, async (own) => {
        await own.runtime.filesystem.writeFile(COPY, bytes, PROGRAM)
        return (await asking(() => printWithout(own, COPY), server.instead)).got
      })
    },
  },
  {
    name: "a shell still forks after its package is uninstalled, whatever the server says",
    right: "got kept\n",
    async got(place) {
      const server = new Server()
      const pkg = await server.packageOf()
      return withOptions(place, { onError: () => {} }, async (own) => {
        const installed = await installPrograms(own.runtime, [pkg])
        const takeAway = (): Promise<void> => {
          server.hasProgram = false
          return installed.dispose()
        }
        return (await asking(() => printWithout(own, PATH, takeAway), server.instead)).got
      })
    },
  },
  {
    name: "a fork that waits for its package gives up when that is uninstalled, and the shell goes on",
    right: [" kept\n", 2],
    async got(place) {
      const server = new Server()
      const { programs, name } = await server.packageOf()
      const [program] = programs
      const asked = Promise.withResolvers<void>()
      const source = async (stop: AbortSignal): Promise<Uint8Array | Response> => {
        const bytes = await program!.source!(stop)
        if (server.loads === 1) return bytes
        asked.resolve()
        return new Promise(() => {})
      }
      const { path, prepared } = program!
      const pkg = { name, programs: [{ path, source, prepared: prepared! }] }
      return withOptions(place, { onError: () => {} }, async (own) => {
        const installed = await installPrograms(own.runtime, [pkg])
        const takeAway = async (): Promise<void> => {
          await own.runtime.filesystem.remove(PATH)
          await asked.promise
          await installed.dispose()
        }
        const { got } = await asking(() => printWithout(own, PATH, takeAway), server.instead)
        return [got, server.loads]
      })
    },
  },
  {
    name: "a shell that waits for its bytes can be killed, and the end of the page doesn't wait for them",
    right: [true, true],
    async got(place) {
      const server = new Server()
      const [prepared, bytes] = await Promise.all([receiptOfBuild(), bytesOfShell()])
      const asked = Promise.withResolvers<void>()
      const source = async (): Promise<Uint8Array> => {
        if (server.loads++ === 0) return bytes.slice()
        asked.resolve()
        return new Promise(() => {})
      }
      const pkg = { name: "shell", programs: [{ path: PATH, source, prepared }] }
      return withOptions(place, { onError: () => {} }, async (own) => {
        const { runtime } = own
        await installPrograms(runtime, [pkg])
        const start = async () => {
          const shell = runtime.spawn(PATH, ["-c", script(PATH)], { env: ENV })
          while (!(await runtime.filesystem.stat(READY))) await sleep(LOOK_MS)
          await runtime.filesystem.remove(PATH)
          return shell
        }
        const { got } = await asking(async () => {
          const shell = await start()
          await asked.promise
          await shell.kill()
          return comes(shell.result, SOON_MS)
        }, server.instead)
        return [got, await comes(runtime.dispose(), SOON_MS)]
      })
    },
  },
]
