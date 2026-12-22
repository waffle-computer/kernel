/**
 * Build programs of the release with another optimization level, and nothing else changed. Runs inside a build-recipes checkout of
 * the release. Usage: PROGRAM_LEVEL=2|3|z [ONE_CALLER=1000] bun faster.ts OUT_DIR PROGRAM...
 */
import { copyFileSync, mkdirSync, rmSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { resolve } from "node:path"

const ROOT = process.cwd()
const LEVEL = process.env.PROGRAM_LEVEL ?? "2"
const ONE_CALLER = process.env.ONE_CALLER ?? "10000"
const RELEASED = "z"
const GZIP_BEST = 9
const [out, ...programs] = process.argv.slice(2) as [string, ...string[]]
const load = (path: string): Promise<any> => import(resolve(ROOT, path))

// The levels are written into the recipes and into the installed package, whose files must stay as they were published. So they
// change only in the memory of this process.
Bun.plugin({
  name: "optimization level",
  setup(build) {
    build.onLoad({ filter: /(program-optimize|build-(awk|bash|clear|dash|git-wasi|grep|jq))\.ts$/ }, async ({ path }) => {
      const text = await Bun.file(path).text()
      const contents = text
        .replaceAll('"-Oz"', `"-O${LEVEL}"`)
        .replace('CARGO_PROFILE_RELEASE_OPT_LEVEL: "z"', `CARGO_PROFILE_RELEASE_OPT_LEVEL: "${LEVEL}"`)
        .replace('  "--strip-dwarf",\n', `  "--strip-dwarf",\n  "--one-caller-inline-max-function-size=${ONE_CALLER}",\n`)
      if (LEVEL !== RELEASED && contents === text) throw new Error(`${path} looks different`)
      return { contents, loader: "ts" }
    })
  },
})

const CORE = "packages/coreutils"
interface Built { readonly raw: string; readonly dist: string }
const recipes: Readonly<Record<string, () => Promise<Built>>> = {
  async bash() {
    const { buildWasiBash, stageBash } = await load("packages/bash/scripts/build-bash.ts")
    const built = await buildWasiBash()
    await stageBash(built)
    return { raw: built.guest, dist: "packages/bash/dist/bash.wasm" }
  },
  async dash() {
    const { buildWasiDash, stageDash } = await load("packages/dash/scripts/build-dash.ts")
    const built = await buildWasiDash()
    await stageDash(built)
    return { raw: built.guest, dist: "packages/dash/dist/dash.wasm" }
  },
  async grep() {
    const { buildGrep, releaseDirectory } = await load("packages/grep/scripts/build-grep.ts")
    await buildGrep()
    return { raw: `${releaseDirectory}/grep.wasm`, dist: "packages/grep/dist/grep.wasm" }
  },
  async awk() {
    const { buildAwk } = await load("packages/awk/scripts/build-awk.ts")
    const { releaseDirectory } = await load("packages/awk/scripts/build-config.ts")
    await buildAwk()
    return { raw: `${releaseDirectory}/awk.wasm`, dist: "packages/awk/dist/awk.wasm" }
  },
  async sed() {
    const { buildSed, stageSed } = await load("packages/sed/scripts/build-sed.ts")
    const { releaseDirectory } = await load("packages/sed/scripts/build-config.ts")
    buildSed()
    await stageSed()
    return { raw: `${releaseDirectory}/sed.wasm`, dist: "packages/sed/dist/sed.wasm" }
  },
  sort: () => coreutil("sort"),
  cp: () => coreutil("cp"),
  async sha256sum() {
    const { checksumNames } = await load(`${CORE}/scripts/programs.ts`)
    ;(await load(`${CORE}/scripts/build-checksums.ts`)).buildChecksums()
    if (!checksumNames.includes("sha256sum")) throw new Error("no sha256sum")
    return stagedCoreutil("sha256sum")
  },
  async python() {
    const { withPythonWorkspace, compilePythonWasi, pythonGuestVerification } = await load("packages/python/scripts/build-python.ts")
    const { ensurePythonLibraries } = await load("packages/python/scripts/static-libraries.ts")
    const { withPinnedWafflifyPreparation } = await load("tools/wafflify-cli.ts")
    const { stageProgram, wasiTarget } = await load("node_modules/@waffle-os/runtime/tooling/program/program-build-tools.ts")
    const [raw, dist] = [`${out}/raw-python.wasm`, `${out}/staged-python.wasm`]
    await withPythonWorkspace(process.env.TMPDIR, async (work: string) => {
      const { guest } = await compilePythonWasi(work, { libraries: () => ensurePythonLibraries(wasiTarget) })
      copyFileSync(guest, raw)
      await withPinnedWafflifyPreparation((prepare: unknown) => stageProgram(guest, dist, pythonGuestVerification(), undefined, { prepare, emitReferences: false, optimizerExecutable: process.env.WASM_OPT }))
    })
    return { raw, dist }
  },
}
async function stagedCoreutil(name: string): Promise<Built> {
  await (await load(`${CORE}/scripts/build-family.ts`)).stageFamilyPrograms([name])
  const { programReleaseDirectory } = await load(`${CORE}/scripts/build-config.ts`)
  return { raw: `${programReleaseDirectory(name)}/${name}.wasm`, dist: `${CORE}/dist/${name}.wasm` }
}
async function coreutil(name: string): Promise<Built> {
  ;(await load(`${CORE}/scripts/build-family.ts`)).buildFamilyPrograms(["-p", "waffle-coreutils", "--bins"], [name])
  return stagedCoreutil(name)
}

mkdirSync(`${out}/raw`, { recursive: true })
let failed = 0
for (const program of programs) {
  try {
    const { raw, dist } = await recipes[program]!()
    copyFileSync(resolve(ROOT, raw), `${out}/raw/${program}.wasm`)
    copyFileSync(resolve(ROOT, dist), `${out}/${program}.wasm`)
    const bytes = await Bun.file(`${out}/${program}.wasm`).bytes()
    console.log("BUILT", JSON.stringify({ program, level: LEVEL, oneCaller: ONE_CALLER, bytes: bytes.length, gzip: gzipSync(bytes, { level: GZIP_BEST }).length }))
  } catch (error) {
    failed++
    console.log("FAILED", program, String((error as Error).stack).slice(0, 1500))
  }
}
for (const rest of ["raw-python.wasm", "staged-python.wasm", "staged-python.wasm.br", "staged-python.wasm.gz"]) rmSync(`${out}/${rest}`, { force: true })
process.exit(failed)
