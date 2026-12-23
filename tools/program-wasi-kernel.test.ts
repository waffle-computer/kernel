import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { after, test } from "node:test"
import {
  WASI_THREADS_TARGET,
  wasiBuildConfiguration,
  wasiSysrootCommand,
} from "./program-build-tools.ts"

const repoRoot = resolve(import.meta.dirname, "..")
const recipe = {
  root: repoRoot,
  waffle: resolve(repoRoot, "packages/waffle"),
  target: WASI_THREADS_TARGET,
  // The CMake toolchain needs the C++ headers even for a C project.
  cpp: true,
}
/** The runner consumers run: the prepared bundle, which loads the package's own entries. */
const runner = resolve(repoRoot, "packages/waffle/tooling/program/wasi-command.mjs")
const toolchain = resolve(repoRoot, "packages/waffle/cmake/waffle-toolchain.cmake")
const generatorSource = resolve(import.meta.dirname, "fixtures/threaded-generator.c")
/** The runner runs under either JavaScript host. */
const hosts = [
  { name: "Node", command: ["node", "--disable-warning=ExperimentalWarning", runner] },
  { name: "Bun", command: ["bun", runner] },
] as const
/** A hang cap only; each command finishes in about a second. */
const COMMAND_CAP_MS = 120_000

/** The generator, built by CMake for the threads target once at module load. */
function buildGenerator(): { readonly scratch: string; readonly generator: string } {
  assert.ok(existsSync(runner), "Run `bun run prepare:package` to build the command runner")
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-kernel-"))
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const source = join(scratch, "src")
  const build = join(scratch, "build")
  mkdirSync(source)
  writeFileSync(join(source, "generator.c"), readFileSync(generatorSource))
  writeFileSync(
    join(source, "CMakeLists.txt"),
    "cmake_minimum_required(VERSION 3.31)\nproject(generate C)\nadd_executable(generator generator.c)\n",
  )
  execFileSync(
    "cmake",
    [
      "-S",
      source,
      "-B",
      build,
      "-G",
      "Unix Makefiles",
      `-DCMAKE_TOOLCHAIN_FILE=${toolchain}`,
      `-DWAFFLE_SDK_PATH=${config.sdk}`,
      `-DWAFFLE_SYSROOT=${config.sysroot}`,
      `-DWAFFLE_TARGET=${WASI_THREADS_TARGET}`,
      "-DWAFFLE_EXCEPTIONS=OFF",
    ],
    { stdio: "inherit", timeout: COMMAND_CAP_MS },
  )
  execFileSync("cmake", ["--build", build], { stdio: "inherit", timeout: COMMAND_CAP_MS })
  return { scratch, generator: join(build, "generator.wasm") }
}

const { scratch, generator } = buildGenerator()

after(() => {
  rmSync(scratch, { recursive: true, force: true })
})

test("CMake links a threaded C program that imports a shared memory and can start threads", () => {
  const module = new WebAssembly.Module(readFileSync(generator))
  const imports = WebAssembly.Module.imports(module).map(({ module, name }) => `${module}.${name}`)
  assert.ok(imports.includes("env.memory"), imports.join(" "))
  assert.ok(imports.includes("wasi.thread-spawn"), imports.join(" "))
})

for (const host of hosts)
  test(`${host.name}: the runner refuses a threaded program by name and writes nothing`, () => {
    const output = join(scratch, `generated-${host.name}.c`)
    const [executable, ...prefix] = host.command
    const result = spawnSync(
      executable,
      prefix.concat("--dir", `${scratch}=${scratch}`, "--", generator, generatorSource, output),
      { cwd: scratch, encoding: "utf8", timeout: COMMAND_CAP_MS },
    )
    if (result.error) throw result.error
    assert.notEqual(result.status, 0)
    assert.match(
      result.stderr,
      /generator\S* imports its memory, so only Waffle's kernel can run it/,
    )
    assert.equal(existsSync(output), false)
  })
