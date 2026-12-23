/** Where the runner finds what it doesn't build. */
import { existsSync } from "node:fs"
import { mkdir, rename, rm } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import {
  fetchPinnedCatalog,
  fetchVerifiedArtifact,
  SMOKE_RELEASE,
} from "../../../../../tools/program-release-smoke.ts"
import { MANIFEST, PYTHON, RECEIPTS } from "../hosts/programs.ts"
import { type Plan, planned } from "./plan.ts"

export const PACKAGE = resolve(import.meta.dir, "../../..")
export const REPOSITORY = resolve(PACKAGE, "../..")
export const LAB = join(REPOSITORY, "lab")
/** Which copies of its functions a program needs for most forks. */
export const FORK_LISTS = join(PACKAGE, "tests/kernel/worker/fork-lists")
export const PROGRAM_CASES = join(PACKAGE, "tests/programs")
/** Kept between runs, and never in the repository. */
const BUILT = join(REPOSITORY, ".build")
const DOWNLOADS = 8

/** The released programs, which are downloaded once for a checkout. `WAFFLE_TEST_PROGRAMS` names others. */
export async function releasedPrograms(): Promise<string> {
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
  const wanted = programs
    .map(({ id, wasm }): [string, string] => [`${id}.wasm`, wasm])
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
  const rows = programs.map(({ id, path, aliases }) => ({ id, path, aliases }))
  await Bun.write(join(early, RECEIPTS), JSON.stringify(receipts))
  await Bun.write(join(early, MANIFEST), JSON.stringify({ programs: rows }))
  await rm(folder, { recursive: true, force: true })
  await rename(early, folder)
}

/** A source file of another project, at one commit. */
export interface Remote {
  readonly url: string
  readonly sha256: string
}
/** Downloaded once for a checkout. */
export async function fetchedSource({ url, sha256 }: Remote): Promise<string> {
  const path = join(BUILT, "test-sources", `${sha256.slice(0, 12)}-${basename(url)}`)
  if (existsSync(path)) return path
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`)
  const bytes = await response.bytes()
  const got = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  if (got !== sha256) throw new Error(`${url} has changed: its sha256 is ${got}`)
  const early = `${path}.${process.pid}`
  await Bun.write(early, bytes)
  await rename(early, path)
  return path
}

/** The files of a repository on GitHub at one commit, downloaded once for a checkout. */
export async function fetchedArchive(repository: string, commit: string): Promise<string> {
  const folder = join(BUILT, "test-sources", `${basename(repository)}-${commit.slice(0, 12)}`)
  if (existsSync(folder)) return folder
  const url = `https://github.com/${repository}/archive/${commit}.tar.gz`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`)
  const early = `${folder}.${process.pid}`
  await mkdir(early, { recursive: true })
  await Bun.write(`${early}.tar.gz`, await response.bytes())
  await Bun.$`tar -xzf ${early}.tar.gz --strip-components=1 -C ${early}`.quiet()
  await rm(`${early}.tar.gz`)
  await rename(early, folder)
  return folder
}

/** Finds a file of a program: one that only this suite has, one made for the tests, or a released one. */
export async function programFile({ folder, suite }: Plan, name: string): Promise<string> {
  const own = join(planned.lists(folder, suite), name)
  if (name === MANIFEST || name === RECEIPTS || existsSync(own)) return own
  const made = join(planned.programs(folder), name)
  return existsSync(made) ? made : join(await releasedPrograms(), name)
}
