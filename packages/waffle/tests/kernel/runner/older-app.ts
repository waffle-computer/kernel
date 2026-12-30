/** An app with version 0.0.212 of the package, which npm has and the repository's lockfile pins. Vite builds it as its author would. */
import { cp, mkdir, realpath, symlink } from "node:fs/promises"
import { dirname, join } from "node:path"
import { startOwned } from "../../../scripts/owned-command.ts"

/** What the app takes from the package's sources beside its own folder. It finds that at the same place in its copy. */
const EXAMPLE = "examples/move-workspace.ts"
const APP = "tests/kernel/older-app"
const PACKAGE = join(import.meta.dir, "../../..")
const RUNTIME = "node_modules/@waffle-os/runtime"
const VITE = "node_modules/vite"
const LIMIT_MS = 300_000
/** Where the app is in the site of a test. `vite.config.ts` says the same. */
export const OLDER = "/older/"

const appIn = (folder: string): string => join(folder, "older", APP)
const packageAt = (file: string): Promise<string> => realpath(dirname(Bun.fileURLToPath(file)))

export async function buildOlderApp(folder: string): Promise<void> {
  const app = appIn(folder)
  await cp(join(PACKAGE, APP), app, { recursive: true })
  await cp(join(PACKAGE, EXAMPLE), join(folder, "older", EXAMPLE))
  await Bun.write(join(app, "package.json"), JSON.stringify({ private: true, type: "module" }))
  await mkdir(dirname(join(app, RUNTIME)), { recursive: true })
  await symlink(await packageAt(import.meta.resolve("older-runtime")), join(app, RUNTIME))
  await symlink(await packageAt(import.meta.resolve("vite/package.json")), join(app, VITE))
  const command = ["node", join(VITE, "bin/vite.js"), "build"]
  const { exitCode, stdout, stderr } = await startOwned(command, {
    cwd: app,
    output: "pipe",
    timeoutMs: LIMIT_MS,
  }).result
  if (exitCode !== 0) throw new Error(`${command.join(" ")}\n${stdout}${stderr}`)
}

/** The app's file for this path of the site. */
export async function olderFile(folder: string, path: string): Promise<Response | undefined> {
  if (!path.startsWith(OLDER)) return undefined
  const file = Bun.file(join(appIn(folder), "dist", path.slice(OLDER.length) || "index.html"))
  if (!(await file.exists())) return undefined
  // Bun adds the type only when it sends the answer. The server looks for it before that.
  return new Response(file, { headers: { "content-type": file.type } })
}
