/**
 * Wasm that a compiler for another language makes. CI builds it once and hands it to its jobs and to a release, and an archive
 * brings it along, so only this repository needs the compiler. Each group of modules has checksums, and a hash of what it was
 * built from.
 *
 * CI runs the producers with the runner's Node before any tool is set up, so nothing here may need Bun.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

/** Cargo writes the compiler's diagnosis straight to the terminal, unless Cargo itself is missing. */
export function cargoHint(cause: unknown): string {
  if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
    return "Cargo was not found. Run bin/setup, or install Rust with rustup."
  return "See Cargo's error above. If the linker `cc` or a target is missing, run bin/setup."
}

export interface BuiltWasm {
  /** What it is called in messages and in the key of CI's cache. */
  readonly name: string
  /** Where it is, below the package. */
  readonly folder: string
  readonly modules: readonly string[]
  readonly checksums: string
  readonly inputHash: string
}
export interface Producer {
  readonly built: BuiltWasm
  /** Files, below the repository. */
  readonly inputs: (repository: string) => readonly string[]
  /** Puts each module into the folder. `inputs` is their hash. */
  readonly make: (root: string, repository: string, inputs: string) => void
  /** What `inputHash` says. Without it that is the hash alone. */
  readonly stampOf?: (inputs: string) => string
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes)

/** One `sha256sum` line per module, so none can be replaced or left out alone. */
function checksumsOf(root: string, { folder, modules }: BuiltWasm): string {
  const line = (module: string): string =>
    `${sha256(readFileSync(join(root, folder, module))).digest("hex")}  ${module}\n`
  return modules.map(line).join("")
}
/** A prepared archive has no Rust workspace and never launches a compiler. */
export function verifyBuilt(root: string, built: BuiltWasm): void {
  const said = readFileSync(join(root, built.folder, built.checksums), "utf8")
  assert.equal(said, checksumsOf(root, built), `${built.name} artifact checksum mismatch`)
}

/** All files below a folder whose name ends like one of these, for the list of inputs. */
export function filesBelow(
  repository: string,
  folder: string,
  ...ends: readonly string[]
): readonly string[] {
  const files = readdirSync(join(repository, folder), { recursive: true, encoding: "utf8" })
  return files
    .filter((file) => ends.some((end) => file.endsWith(end)))
    .map((file) => `${folder}/${file}`)
}
/** Frames names and digests, so moving bytes between neighboring inputs changes the hash. */
function hashOf(repository: string, inputs: readonly string[]): string {
  const hash = createHash("sha256")
  for (const file of inputs.toSorted())
    hash
      .update(file)
      .update("\0")
      .update(sha256(readFileSync(join(repository, file))).digest())
  return hash.digest("hex")
}

/** Browser bundles import the stamp even when a disposable checkout needs no Wasm. */
export function sourceStamp(root: string, { built, inputs, stampOf = String }: Producer) {
  const repository = resolve(root, "../..")
  const digest = hashOf(repository, inputs(repository))
  const file = join(root, built.folder, built.inputHash)
  const stamp = stampOf(digest)
  return { repository, digest, file, stamp, write: () => writeFileSync(file, stamp) }
}

/** Makes the modules when they are not those of this source. With `prebuilt` that is a mistake instead. */
export function produce(root: string, producer: Producer, prebuilt: boolean): void {
  const { built, make } = producer
  const { repository, digest, file, stamp, write } = sourceStamp(root, producer)
  try {
    if (readFileSync(file, "utf8") !== stamp)
      throw new Error(`${built.name} artifact input hash does not match this source`)
    verifyBuilt(root, built)
    return
  } catch (error) {
    if (prebuilt) throw error
  }
  mkdirSync(join(root, built.folder), { recursive: true })
  make(root, repository, digest)
  writeFileSync(join(root, built.folder, built.checksums), checksumsOf(root, built))
  write()
}
/** What the script of a producer does. `--cache-key` says what it depends on, and `--verify` builds nothing. */
export function runProducer(root: string, producer: Producer, isPrebuilt: boolean): void {
  if (!process.argv.includes("--cache-key"))
    return produce(root, producer, isPrebuilt || process.argv.includes("--verify"))
  const repository = resolve(root, "../..")
  const { name } = producer.built
  console.log(
    `key=${name.toLowerCase()}-wasm-v1-${hashOf(repository, producer.inputs(repository))}`,
  )
}
