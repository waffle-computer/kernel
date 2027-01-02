/** Where the runner finds what it doesn't build. */
import { existsSync } from "node:fs"
import { mkdir, rename, rm } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { programCopySuffixes } from "../../../../../tools/program-pack.ts"
import {
  fetchPinnedCatalog,
  fetchVerifiedArtifact,
  SMOKE_RELEASE,
  type SmokeCatalogProgram,
} from "../../../../../tools/program-release.ts"
import { MANIFEST, PYTHON, RECEIPTS } from "../hosts/programs.ts"

export const PACKAGE = resolve(import.meta.dir, "../../..")
export const REPOSITORY = resolve(PACKAGE, "../..")
export const LAB = join(REPOSITORY, "lab")
/** In the folder of `bash` that `fork-copies.ts` makes: the `BashFunctions` of the released one. */
export const BASH_FUNCTIONS = "functions.json"
export const PROGRAM_CASES = join(PACKAGE, "tests/programs")
/** Kept between runs, and never in the repository. */
export const BUILT = join(REPOSITORY, ".build")
const DOWNLOADS = 8

let released: Promise<string> | undefined
/** The released programs, which are downloaded once for a checkout. `WAFFLE_TEST_PROGRAMS` names others. */
export const releasedPrograms = (): Promise<string> => (released ??= findReleased())
async function findReleased(): Promise<string> {
  const given = process.env.WAFFLE_TEST_PROGRAMS
  if (given) return given
  const folder = join(BUILT, "test-programs", SMOKE_RELEASE.tag)
  if (!existsSync(join(folder, MANIFEST))) await download(folder)
  return folder
}

/** Programs and a sysroot of a C library that has no release yet. */
export interface NewLibrary {
  /** Those that were built with it. The others are the released ones. */
  readonly programs: string
  readonly sysroot: string
}
/** The new kernel can do more than programs of today's C library ask for. `WAFFLE_TEST_NEW_LIBRARY` names a folder. */
export function newLibrary(): NewLibrary | undefined {
  const folder = process.env.WAFFLE_TEST_NEW_LIBRARY
  if (!folder) return undefined
  return { programs: join(folder, "programs-all"), sysroot: join(folder, "sysroot") }
}

async function download(folder: string): Promise<void> {
  const early = `${folder}.${process.pid}`
  await mkdir(early, { recursive: true })
  const { families, assetBase } = await fetchPinnedCatalog()
  const artifacts = new Map(
    families.flatMap((family) => family.artifacts).map((one) => [one.filename, one]),
  )
  const programs = families.flatMap((family) => family.programs)
  const python = families
    .flatMap((family) => family.payloads.map(({ name, filename }) => ({ family, name, filename })))
    .find(({ family, name }) => family.name === "python" && name === "stdlib")!
  const filesOf = ({ id, wasm, copies }: SmokeCatalogProgram): [string, string][] =>
    copies
      .map((file, at): [string, string] => [id + programCopySuffixes[at]!, file.wasm])
      .concat([[`${id}.wasm`, wasm]])
  const wanted = programs
    .flatMap(filesOf)
    .concat([[PYTHON, python.filename]])
    .values()
  await Promise.all(
    Array.from({ length: DOWNLOADS }, async () => {
      for (const [name, filename] of wanted) {
        const { bytes, sha256 } = artifacts.get(filename)!
        await Bun.write(
          join(early, name),
          await fetchVerifiedArtifact(assetBase + filename, bytes, sha256),
        )
      }
    }),
  )
  const receipts = programs.map(({ prepared }) => prepared)
  const rows = programs.map(({ id, path, aliases, copies }) => ({
    id,
    path,
    aliases,
    copies: copies.map((_, at) => id + programCopySuffixes[at]!),
  }))
  await Bun.write(join(early, RECEIPTS), JSON.stringify(receipts))
  await Bun.write(join(early, MANIFEST), JSON.stringify({ programs: rows }))
  try {
    await rename(early, folder)
  } catch (error) {
    // Another process was faster, and somebody may read there already.
    if (!existsSync(join(folder, MANIFEST))) throw error
    await rm(early, { recursive: true, force: true })
  }
}

/** A file of another project, at one commit. */
export interface Remote {
  readonly url: string
  readonly sha256: string
}
const SOURCE_CACHE = join(BUILT, "test-sources")
const SERVER_ERROR = 500
const ATTEMPTS = 3
const PAUSE_MS = 1000

/** Only a failed transfer or a server error merits another request. A body can break after the headers arrive. */
async function downloadSource(
  url: string,
  pause: (ms: number) => Promise<void>,
): Promise<Uint8Array> {
  for (let attempt = 1; ; attempt++) {
    let status: number | undefined
    try {
      const response = await fetch(url)
      if (response.ok) return await response.bytes()
      status = response.status
      await response.body?.cancel()
    } catch (error) {
      if (attempt === ATTEMPTS) throw error
    }
    if (status !== undefined && (status < SERVER_ERROR || attempt === ATTEMPTS))
      throw new Error(`GET ${url}: ${status}`)
    await pause(PAUSE_MS * attempt)
  }
}

/** Verify the bytes on every hit. Only complete, verified downloads may appear under a cache name. */
export async function fetchedSource(
  { url, sha256 }: Remote,
  {
    cache = SOURCE_CACHE,
    pause = Bun.sleep,
  }: {
    cache?: string
    pause?: (ms: number) => Promise<void>
  } = {},
): Promise<string> {
  const path = join(cache, `${sha256}-${basename(url)}`)
  const cached = existsSync(path)
  const bytes = cached ? await Bun.file(path).bytes() : await downloadSource(url, pause)
  const got = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  if (got !== sha256) {
    if (cached) await rm(path, { force: true })
    throw new Error(`${url} should have the sha256 ${sha256}, but it has ${got}`)
  }
  if (cached) return path
  const early = `${path}.${crypto.randomUUID()}`
  try {
    await Bun.write(early, bytes)
    await rename(early, path)
  } finally {
    await rm(early, { force: true })
  }
  return path
}

/** The files in an archive, without the one folder that they are all in. */
export async function fetchedArchive(
  archive: Remote,
  {
    cache = SOURCE_CACHE,
    trees = join(BUILT, "test-source-trees"),
  }: { cache?: string; trees?: string } = {},
): Promise<string> {
  const packed = await fetchedSource(archive, { cache })
  // The CI cache contains only the archive. Always unpack from checked bytes in a fresh checkout.
  const folder = join(trees, archive.sha256)
  if (existsSync(folder)) return folder
  const early = `${folder}.${crypto.randomUUID()}`
  try {
    await mkdir(early, { recursive: true })
    await Bun.$`tar -xzf ${packed} --strip-components=1 -C ${early}`.quiet()
    await rename(early, folder)
  } catch (error) {
    // Another run in this checkout can have been quicker, and its files are the same.
    if (!existsSync(folder)) throw error
  } finally {
    await rm(early, { recursive: true, force: true })
  }
  return folder
}
