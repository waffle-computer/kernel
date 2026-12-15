import assert from "node:assert/strict"
import { execFileSync, type ExecFileSyncOptions } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { wasiBuildConfiguration, wasiSysrootCommand } from "../program-build-tools.ts"
import { verifyRouteType } from "../program-fork-wasm.ts"
import { optimizeProgram, programCOptimizationFlags } from "../program-optimize.ts"
import { WasmForkImport, WasmImportModule, WasmJsKind } from "../wasm-format.ts"
import { intrinsic, suspend } from "./guest.ts"

export const program = { Dash: "dash", Python: "python" } as const
export type Program = (typeof program)[keyof typeof program]
export const PYTHON_STDLIB_ARCHIVE = "python-stdlib.tgz"

const repository = resolve(import.meta.dirname, "../..")
const recipe = { root: repository, waffle: resolve(repository, "packages/waffle") }
const dashUrl = "https://deb.debian.org/debian/pool/main/d/dash/dash_0.5.12.orig.tar.gz"
const dashDigest = "6a474ac46e8b0b32916c4c60df694c82058d3297d8b385b74508030ca4a8f28a"
const forkFlag = "-D_WAFFLE_CONTINUATION_FORK"
const BUILD_RECIPES_ENV = "WAFFLE_BUILD_RECIPES_DIR"
const PYTHON_FIXTURE_ENV = "WAFFLE_PYTHON_FIXTURE_DIR"

type PythonExecute = (
  command: string,
  args: readonly string[],
  options: ExecFileSyncOptions & { readonly env: NodeJS.ProcessEnv },
) => Buffer | string

interface BuildRecipesPythonModule {
  readonly pythonStartupRouteId: string
  readonly stagePythonPayload: (initialLib: string, host: string, output: string) => unknown
  readonly withPythonWorkspace: <T>(
    output: string,
    run: (work: string) => Promise<T> | T,
  ) => Promise<T>
  readonly compilePythonWasi: (
    work: string,
    options: {
      readonly execute?: PythonExecute
      readonly verifyInventory?: (
        artifacts: readonly { readonly wasmPath: string; readonly routeId: string }[],
      ) => void
    },
  ) => Promise<{ readonly guest: string; readonly initialLib: string; readonly host: string }>
}

interface BuildRecipesLinkedImportsModule {
  readonly linkedImports: ReadonlyMap<string, readonly string[]>
}

function forkObject() {
  const { processObject } = wasiBuildConfiguration(recipe)
  return resolve(dirname(processObject), "waffle-continuation-fork.o")
}

// Only the WASI configure step needs to see fork. The family's normal build
// interpreter, pybuilddir generation, startup audit and inventory checks still run.
const buildPython: PythonExecute = (command, args, options) => {
  const host = args.indexOf("--host-runner")
  if (host < 0) return execFileSync(command, args, options)
  const runner = `${process.execPath} --disable-warning=ExperimentalWarning ${resolve(import.meta.dirname, "guest.ts")} {CHECKOUT} {ARGV0}`
  const env = {
    ...options.env,
    CFLAGS: `${options.env.CFLAGS ?? ""} ${forkFlag}`,
    LDFLAGS: `${options.env.LDFLAGS ?? ""} ${forkObject()}`,
  }
  return execFileSync(command, args.with(host + 1, runner), { ...options, env })
}

async function buildDash(work: string, output: string) {
  const cwd = resolve(work, "dash")
  mkdirSync(cwd)
  const response = await fetch(dashUrl)
  assert.ok(response.ok, `dash download failed: ${response.status}`)
  const archive = Buffer.from(await response.arrayBuffer())
  assert.equal(createHash("sha256").update(archive).digest("hex"), dashDigest)
  execFileSync("tar", ["-xz", "--strip-components=1"], { cwd, input: archive })
  const native = resolve(work, "native")
  cpSync(cwd, native, { recursive: true })
  execFileSync("./configure", [], { cwd: native, stdio: "inherit" })
  execFileSync("make", ["-j2"], { cwd: native, stdio: "inherit" })
  copyFileSync(resolve(native, "src/dash"), resolve(output, program.Dash))

  const config = wasiBuildConfiguration(recipe, { profile: true })
  const emulated = ["signal", "process-clocks", "getpid", "mman"]
  const flags = config.cFlags.concat(
    programCOptimizationFlags,
    forkFlag,
    emulated.map((lib) => `-D_WASI_EMULATED_${lib.toUpperCase().replace("-", "_")}`),
  )
  const env = {
    ...process.env,
    CC: `${config.linker} --target=${config.target} --sysroot=${config.sysroot}`,
    CFLAGS: flags.join(" "),
    LDFLAGS: config.cLinkFlags
      .concat(
        forkObject(),
        "-Wl,--export=__waffle_fork_arena",
        "-Wl,--max-memory=268435456",
        "-Wl,-z,stack-size=8388608",
        emulated.map((lib) => `-lwasi-emulated-${lib}`),
      )
      .join(" "),
  }
  execFileSync("./configure", [`--host=${config.target}`], { cwd, env, stdio: "inherit" })
  const make = (...args: string[]) => execFileSync("make", args, { cwd, stdio: "inherit" })
  make("-C", "src", "builtins.def", "CFLAGS=-O2")
  make("-C", "src", "builtins.h")
  // Dash always passes NULL for rusage. Use libc's waitpid and the host's existing waitid.
  make("-j2", `CFLAGS=${env.CFLAGS} -Dvfork=fork '-Dwait3(s,f,r)=waitpid(-1,s,f)'`)
  return resolve(cwd, "src/dash")
}

// Only this fixture links the continuation object. Keep the production contract exact.
function verifyPythonFork(
  artifacts: readonly { readonly wasmPath: string; readonly routeId: string }[],
  pythonStartupRouteId: string,
  linkedImports: ReadonlyMap<string, readonly string[]>,
) {
  assert.equal(artifacts.length, 1)
  const { wasmPath, routeId } = artifacts[0]!
  assert.equal(routeId, pythonStartupRouteId)
  const expected = linkedImports.get(`${routeId}/${program.Python}`)
  assert.ok(expected)
  const bytes = readFileSync(wasmPath)
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes))
  const actual = imports.map((entry) => {
    assert.equal(entry.kind, WasmJsKind.Function)
    return `${entry.module}.${entry.name}`
  })
  assert.deepEqual(
    actual.toSorted(),
    expected
      .concat([
        `${WasmImportModule.RuntimeProc}.${WasmForkImport.Reserve}`,
        `${WasmImportModule.RuntimeProc}.${WasmForkImport.Resume}`,
        `${intrinsic}.${suspend}`,
      ])
      .toSorted(),
  )
  verifyRouteType(wasmPath, bytes)
}

function optimizeContinuationGuest(source: string, output: string, name: Program) {
  optimizeProgram({
    source,
    destination: resolve(output, `${name}.wasm`),
    verify(file) {
      const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(file)))
      assert.ok(
        imports.some((entry) => entry.module === intrinsic && entry.name === suspend),
        `${name} did not link the continuation fork object`,
      )
    },
  })
}

async function buildPythonFromRecipes(recipesDir: string, output: string) {
  const buildScript = resolve(recipesDir, "packages/python/scripts/build-python.ts")
  const linkedImportsPath = resolve(recipesDir, "tools/linked-imports.ts")
  assert.ok(existsSync(buildScript), `Missing build-recipes CPython script: ${buildScript}`)
  assert.ok(existsSync(linkedImportsPath), `Missing build-recipes import map: ${linkedImportsPath}`)
  const pythonMod = (await import(pathToFileURL(buildScript).href)) as BuildRecipesPythonModule
  const linkedMod = (await import(
    pathToFileURL(linkedImportsPath).href
  )) as BuildRecipesLinkedImportsModule
  await pythonMod.withPythonWorkspace(output, async (work) => {
    const { guest, initialLib, host } = await pythonMod.compilePythonWasi(work, {
      execute: buildPython,
      verifyInventory: (artifacts) =>
        verifyPythonFork(artifacts, pythonMod.pythonStartupRouteId, linkedMod.linkedImports),
    })
    pythonMod.stagePythonPayload(initialLib, host, output)
    optimizeContinuationGuest(guest, output, program.Python)
  })
}

function stageExternalPython(sourceDir: string, output: string) {
  const wasm = resolve(sourceDir, `${program.Python}.wasm`)
  const stdlib = resolve(sourceDir, PYTHON_STDLIB_ARCHIVE)
  assert.ok(existsSync(wasm), `Missing unprepared continuation-fork CPython fixture: ${wasm}`)
  assert.ok(existsSync(stdlib), `Missing CPython stdlib archive: ${stdlib}`)
  copyFileSync(stdlib, resolve(output, PYTHON_STDLIB_ARCHIVE))
  optimizeContinuationGuest(wasm, output, program.Python)
}

function prepareSysroot() {
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { stdio: "inherit" })
}

export async function buildInputs(output: string, name: Program) {
  mkdirSync(output, { recursive: true })
  if (name === program.Dash) {
    prepareSysroot()
    const work = mkdtempSync(resolve(tmpdir(), "wafflify-differential-build-"))
    try {
      const source = await buildDash(work, output)
      optimizeContinuationGuest(source, output, name)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
    return
  }
  const recipesDir = process.env[BUILD_RECIPES_ENV]
  if (recipesDir) {
    prepareSysroot()
    await buildPythonFromRecipes(resolve(recipesDir), output)
    return
  }
  const fixtureDir = process.env[PYTHON_FIXTURE_ENV]
  assert.ok(
    fixtureDir,
    `Set ${BUILD_RECIPES_ENV} to a waffle-computer/build-recipes checkout (to compile the continuation-fork CPython variant) or ${PYTHON_FIXTURE_ENV} to a directory with a prebuilt unprepared continuation-fork python.wasm and ${PYTHON_STDLIB_ARCHIVE}`,
  )
  stageExternalPython(resolve(fixtureDir), output)
}
