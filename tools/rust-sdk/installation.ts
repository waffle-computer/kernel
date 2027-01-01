import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { readDeterministicTarGz } from "../tar-gz.ts"
import { exitStatus, inventory, publish } from "./cache.ts"

/** What the runtime package's preparation packs, laid out like the kernel checkout. */
const ARCHIVE = "tooling/program/rust-sdk.tar.gz"
const INSTALLED_PACKAGES = "node_modules"

export interface RustSdkOptions {
  /** Where the SDK and everything it builds go. Every revision gets its own folder below it. */
  readonly directory: string
  /** Fail instead of downloading the pinned Rust compiler. */
  readonly offline?: boolean
  readonly signal?: AbortSignal
}

export interface RustSdk {
  /** The installed SDK, laid out like a kernel checkout. */
  readonly root: string
  /** Put it on `PATH` for `cargo waffle`. */
  readonly bin: string
  /** SHA-256 of the packaged SDK. */
  readonly revision: string
}

function packageRoot() {
  const root = resolve(import.meta.dirname, "../../..")
  // Node loads the compiled copy of these tools.
  return basename(root) === "dist" ? dirname(root) : root
}

function readArchive(root: string) {
  const path = join(root, ARCHIVE)
  try {
    const bytes = readFileSync(path)
    return {
      files: readDeterministicTarGz(bytes, path),
      revision: createHash("sha256").update(bytes).digest("hex"),
    }
  } catch (cause) {
    throw new Error(
      `Cannot read the packaged Rust SDK ${path}. Install @waffle-os/runtime again. In a kernel checkout, follow docs/sdk/rust.md. ${cause}`,
      { cause },
    )
  }
}

/** Resolves links in the part that exists, without creating the rest. */
function physicalPath(path: string) {
  const target = resolve(path)
  let existing = target
  while (!existsSync(existing)) existing = dirname(existing)
  return join(realpathSync(existing), relative(existing, target))
}

function installDirectory(path: string, runtime: string) {
  const directory = physicalPath(path)
  assert.ok(
    !directory.split(sep).includes(INSTALLED_PACKAGES) &&
      !(directory + sep).startsWith(realpathSync(runtime) + sep),
    `Install the Rust SDK outside ${INSTALLED_PACKAGES} and the runtime package, not in ${directory}`,
  )
  return directory
}

async function run(command: string, args: readonly string[], signal?: AbortSignal) {
  signal?.throwIfAborted()
  // The caller may read its own standard output as data.
  const child = spawn(command, args, { stdio: ["ignore", 2, 2] })
  const status = await exitStatus(child, signal)
  signal?.throwIfAborted()
  if (status !== 0) throw new Error(`${[command].concat(args).join(" ")} failed (${status})`)
}

async function unpack(root: string, files: ReadonlyMap<string, Buffer>, signal?: AbortSignal) {
  for (const [path, bytes] of files) {
    signal?.throwIfAborted()
    const output = join(root, path)
    await mkdir(dirname(output), { recursive: true })
    await writeFile(output, bytes, { flag: "wx" })
  }
}

/** Every packaged file must be intact, and the source folders must hold no others. */
function checkFiles(root: string, files: ReadonlyMap<string, Buffer>) {
  const nested = Array.from(files.keys()).filter((path) => path.includes("/"))
  const folders = new Set(nested.map((path) => path.slice(0, path.indexOf("/"))))
  const found = Array.from(folders).flatMap((folder) => inventory(join(root, folder)))
  assert.deepEqual(found.map((path) => relative(root, path)).toSorted(), nested.toSorted())
  for (const [path, bytes] of files)
    assert.ok(readFileSync(join(root, path)).equals(bytes), `${path} differs from the package`)
}

/**
 * Installs the Rust SDK that this package carries, once per revision, and returns where it is. It
 * compiles the SDK's Cargo command and, unless `offline`, may install the pinned Rust compiler. It
 * never writes to the package.
 */
export async function installRustSdk(options: RustSdkOptions): Promise<RustSdk> {
  assert.equal(process.platform, "linux", "The Rust SDK needs Linux")
  const { directory, offline = false, signal } = options
  const runtime = packageRoot()
  const { files, revision } = readArchive(runtime)
  const root = join(installDirectory(directory, runtime), revision)
  const args = offline ? ["--offline"] : []
  await publish({
    destination: root,
    signal,
    create: async (scratch) => {
      await unpack(scratch, files, signal)
      await run("bun", [join(scratch, "tools/rust-sdk/driver.ts")].concat(args), signal)
    },
    check: async (installed) => {
      checkFiles(installed, files)
      // Starts Bun and loads every module of the SDK.
      await run(join(installed, "bin/cargo-waffle"), ["version"], signal)
    },
  })
  return { root, bin: join(root, "bin"), revision }
}
