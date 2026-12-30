/** An app that has the package from its archive, and is built and served by Vite as its author would. */
import { cp, mkdir, realpath, symlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import runtimeManifest from "../../../package.json" with { type: "json" }
import { startOwned } from "../../../scripts/owned-command.ts"
import { runtimeArchive } from "../../../scripts/runtime-archive.ts"
import { checkWorkerEntries } from "./worker-entries.ts"

const SOURCE = join(import.meta.dir, "../vite-app")
const VITE = ["node", "node_modules/vite/bin/vite.js"]
const LOOPBACK = "127.0.0.1"
const LIMIT_MS = 300_000
/** Each browser has a server of its own for the one folder, which Vite allows only so. */
const SHARED = "--bypass-lock"
/** Vite prints its address in colours. */
const ADDRESS = /Local:\D*(http:\/\/127\.0\.0\.1:)\D*(\d+)/

const RUNTIME = "node_modules/@waffle-os/runtime"
const VITE_PACKAGE = "node_modules/vite"

export const Served = {
  Dev: "dev",
  Preview: "preview",
  /** By the dev server too. The package lies outside of the app, as after `bun link` or in a store that apps share. */
  Linked: "linked",
} as const
export type Served = (typeof Served)[keyof typeof Served]
const COMMAND = {
  [Served.Dev]: "dev",
  [Served.Preview]: "preview",
  [Served.Linked]: "dev",
} as const

const appIn = (folder: string): string => join(folder, "vite-app")
const linkedAppIn = (folder: string): string => join(folder, "linked-app")

/** C programs are built at the same time, with the installer in `dist`. The runner has made that before both. */
export const packForApp = (folder: string): Promise<string> =>
  runtimeArchive(folder, { isPrepared: true })

export async function buildViteApp(folder: string): Promise<void> {
  const app = appIn(folder)
  const packed = join(folder, "packed")
  await Promise.all([cp(SOURCE, app, { recursive: true }), mkdir(packed)])
  const archive = await packForApp(packed)
  const manifest = {
    name: "app",
    private: true,
    type: "module",
    dependencies: { "@waffle-os/runtime": `file:${archive}` },
    devDependencies: { vite: runtimeManifest.devDependencies.vite },
  }
  await Bun.write(join(app, "package.json"), JSON.stringify(manifest))
  await inApp(app, ["bun", "install", "--no-progress", "--ignore-scripts"])
  await Promise.all([inApp(app, VITE.concat("build")), linkApp(folder)])
  const dist = join(app, "dist")
  const scripts = new Map<string, string>()
  for await (const file of new Bun.Glob("**/*.js").scan(dist))
    scripts.set(file, await Bun.file(join(dist, file)).text())
  checkWorkerEntries(scripts)
}
async function linkApp(folder: string): Promise<void> {
  const [app, linked, runtime] = [appIn(folder), linkedAppIn(folder), join(folder, "runtime")]
  const installed = await realpath(join(app, RUNTIME))
  await Promise.all([
    cp(SOURCE, linked, { recursive: true }),
    cp(installed, runtime, { recursive: true }),
  ])
  await mkdir(dirname(join(linked, RUNTIME)), { recursive: true })
  await cp(join(app, "package.json"), join(linked, "package.json"))
  await symlink(runtime, join(linked, RUNTIME))
  await symlink(await realpath(join(app, VITE_PACKAGE)), join(linked, VITE_PACKAGE))
}
async function inApp(cwd: string, command: readonly string[]): Promise<void> {
  const { exitCode, stdout, stderr } = await startOwned(command, {
    cwd,
    output: "pipe",
    timeoutMs: LIMIT_MS,
  }).result
  if (exitCode !== 0) throw new Error(`${command.join(" ")}\n${stdout}${stderr}`)
}

/** Answers the address, and how to end the server. */
export async function serveViteApp(
  folder: string,
  how: Served,
): Promise<{ readonly url: string; end(): Promise<void> }> {
  const over = new AbortController()
  const address = Promise.withResolvers<string>()
  const decoder = new TextDecoder()
  let said = ""
  const hear = (piece: Uint8Array): void => {
    said += decoder.decode(piece, { stream: true })
    const [, start, port] = ADDRESS.exec(Bun.stripANSI(said)) ?? []
    if (port) address.resolve(`${start}${port}/`)
  }
  const { result } = startOwned(
    VITE.concat(COMMAND[how], SHARED, "--host", LOOPBACK, "--port", "0"),
    {
      cwd: how === Served.Linked ? linkedAppIn(folder) : appIn(folder),
      output: "pipe",
      onStdout: hear,
      onStderr: hear,
      signal: over.signal,
      timeoutMs: LIMIT_MS,
    },
  )
  const ended = result.then(() => {
    throw new Error(`vite ${how} has ended: ${said}`)
  })
  const end = async (): Promise<void> => {
    over.abort()
    await result
  }
  return { url: await Promise.race([address.promise, ended]), end }
}
