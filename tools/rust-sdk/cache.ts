import { createHash } from "node:crypto"
import { spawn, type ChildProcess } from "node:child_process"
import { closeSync, existsSync, openSync, readFileSync, readdirSync, statSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"

export const root = resolve(import.meta.dirname, "../..")
export const cache = join(root, ".build/rust-sdk")
const receipt = "recipe.sha256"

export function fingerprint(identity: unknown, files: readonly string[]) {
  const hash = createHash("sha256").update(JSON.stringify(identity))
  for (const file of files) {
    const bytes = readFileSync(file)
    hash.update(String(bytes.length)).update(":").update(bytes)
  }
  return hash.digest("hex")
}

export function inventory(path: string): string[] {
  return readdirSync(path)
    .toSorted()
    .flatMap((entry) => {
      const file = join(path, entry)
      return statSync(file).isDirectory() ? inventory(file) : [file]
    })
}

async function reap(directory: string, prefix: string) {
  for (const name of readdirSync(directory)) {
    if (name.startsWith(prefix)) await rm(join(directory, name), { recursive: true, force: true })
  }
}

interface Publication {
  destination: string
  create: (scratch: string) => Promise<void>
  check: (directory: string) => Promise<void>
  signal?: AbortSignal
}

async function publishLocked({ destination, create, check, signal }: Publication) {
  const key = basename(destination)
  const prefix = key + ".staging."
  await reap(dirname(destination), prefix)
  if (existsSync(destination)) {
    try {
      if ((await readFile(join(destination, receipt), "utf8")) !== key)
        throw new Error("invalid receipt")
      await check(destination)
      return
    } catch (error) {
      throw new Error(`Corrupt SDK cache. Remove ${destination} when unused and retry. ${error}`)
    }
  }
  const scratch = await mkdtemp(join(dirname(destination), prefix))
  try {
    await create(scratch)
    await check(scratch)
    signal?.throwIfAborted()
    await writeFile(join(scratch, receipt), key)
    await rename(scratch, destination)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** Waits for a child even after an abort has stopped it, so its files may be removed. */
export async function exitStatus(child: ChildProcess, signal?: AbortSignal) {
  const stop = () => child.kill()
  signal?.addEventListener("abort", stop, { once: true })
  try {
    return await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject)
      child.once("close", resolve)
    })
  } finally {
    signal?.removeEventListener("abort", stop)
  }
}

async function acquire(lock: number, { signal, destination }: Publication) {
  const child = spawn("flock", ["-x", "-w", "600", "3"], {
    stdio: ["ignore", "inherit", "inherit", lock],
  })
  if ((await exitStatus(child, signal)) !== 0) throw new Error(`Cannot lock ${destination}`)
}
// flock locks the shared open file description. Closing our copy releases it.
export async function publish(input: Publication) {
  await mkdir(dirname(input.destination), { recursive: true })
  const lock = openSync(input.destination + ".lock", "a")
  try {
    input.signal?.throwIfAborted()
    await acquire(lock, input)
    input.signal?.throwIfAborted()
    await publishLocked(input)
  } finally {
    closeSync(lock)
  }
}
