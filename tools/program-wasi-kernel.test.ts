import assert from "node:assert/strict"
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { after, before, test } from "node:test"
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
/** The runner consumers run: the prepared bundle, which loads the package's Node entries. */
const runner = resolve(repoRoot, "packages/waffle/tooling/program/wasi-command.mjs")
const toolchain = resolve(repoRoot, "packages/waffle/cmake/waffle-toolchain.cmake")
const generatorSource = resolve(import.meta.dirname, "fixtures/threaded-generator.c")
const node = ["--disable-warning=ExperimentalWarning", runner]
/** A hang cap only; each command finishes in about a second. */
const COMMAND_CAP_MS = 120_000
const INPUT = "make dna\n"
const GENERATED = 'static const char generated[] = "MAKE DNA\\n";\n'
const GeneratorStatus = { Ok: 0, Input: 3 } as const

let scratch = ""
let generator = ""

function run(args: readonly string[], cwd = scratch, input = ""): SpawnSyncReturns<string> {
  const result = spawnSync("node", node.concat(args), {
    cwd,
    encoding: "utf8",
    input,
    timeout: COMMAND_CAP_MS,
  })
  if (result.error) throw result.error
  return result
}

before(() => {
  assert.ok(existsSync(runner), "Run `bun run prepare:package` to build the command runner")
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-kernel-"))
  const config = wasiBuildConfiguration(recipe, { profile: true })
  mkdirSync(join(scratch, "src"))
  mkdirSync(join(scratch, "build"))
  writeFileSync(join(scratch, "src/input.txt"), INPUT)
  generator = join(scratch, "build/generator.wasm")
  execFileSync(
    config.linker,
    [`--target=${config.target}`, `--sysroot=${config.sysroot}`, "-O2"].concat(
      config.cFlags,
      generatorSource,
      config.cLinkFlags,
      "-Wl,--import-memory,--export-memory,--max-memory=33554432",
      "-o",
      generator,
    ),
    { stdio: "inherit" },
  )
})

after(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true })
})

test("a threaded generator reads, spawns a thread and writes through one host directory", () => {
  const build = join(scratch, "build")
  const output = join(build, "generated.c")
  // Relative paths resolve from the host working directory, which the --dir grant covers.
  const result = run(
    ["--dir", `${scratch}=${scratch}`, "--", generator, "../src/input.txt", "generated.c"],
    build,
  )
  assert.equal(result.status, GeneratorStatus.Ok, result.stderr)
  assert.equal(
    result.stdout,
    "generated generated.c from 9 bytes on a second thread (pointer size 4)\n",
  )
  assert.equal(result.stderr, "")
  assert.equal(readFileSync(output, "utf8"), GENERATED)
})

test("the guest reads the runner's standard input", () => {
  const output = join(scratch, "build/piped.c")
  const result = run(
    ["--dir", `${scratch}=${scratch}`, "--", generator, "-", output],
    scratch,
    INPUT,
  )
  assert.equal(result.status, GeneratorStatus.Ok, result.stderr)
  assert.equal(readFileSync(output, "utf8"), GENERATED)
})

test("the guest's failure status and stderr reach the caller", () => {
  const output = join(scratch, "build/missing.c")
  const result = run([
    "--dir",
    `${scratch}=${scratch}`,
    "--cwd",
    join(scratch, "build"),
    "--",
    generator,
    join(scratch, "src/absent.txt"),
    output,
  ])
  assert.equal(result.status, GeneratorStatus.Input, result.stderr)
  assert.equal(result.stdout, "")
  assert.equal(result.stderr, `${join(scratch, "src/absent.txt")}: No such file or directory\n`)
  assert.equal(existsSync(output), false)
})

test("the kernel path refuses grants and flags it cannot honor", () => {
  const cases: readonly (readonly [readonly string[], RegExp])[] = [
    [["--dir", `${scratch}=${scratch}`, "--dir", `/other=${scratch}`], /exactly one --dir/],
    [["--dir", `/=${scratch}`], /absolute path below \//],
    [["--dir", `/src=${join(scratch, "src")}`], /must contain the program/],
    [["--argv0", "generator", "--dir", `${scratch}=${scratch}`], /--argv0 applies only/],
  ]
  for (const [options, message] of cases) {
    const result = run(options.concat("--", generator, "in", "out"))
    assert.notEqual(result.status, GeneratorStatus.Ok)
    assert.match(result.stderr, message)
  }
})

test("CMake runs a threaded generator through the runner as its cross-compiling emulator", () => {
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const project = join(scratch, "cmake")
  const source = join(project, "src")
  const build = join(project, "build")
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, "input.txt"), INPUT)
  writeFileSync(join(source, "generator.c"), readFileSync(generatorSource))
  // CMake prefixes the emulator to a bare target name; Blender's generators name the target file,
  // so they prefix ${CMAKE_CROSSCOMPILING_EMULATOR} themselves. Both forms run here.
  writeFileSync(
    join(source, "CMakeLists.txt"),
    `cmake_minimum_required(VERSION 3.31)
project(generate C)
add_executable(generator generator.c)
add_custom_command(
  OUTPUT bare.c
  COMMAND generator \${CMAKE_CURRENT_SOURCE_DIR}/input.txt bare.c
  DEPENDS generator input.txt)
add_custom_command(
  OUTPUT prefixed.c
  COMMAND \${CMAKE_CROSSCOMPILING_EMULATOR} $<TARGET_FILE:generator> input.txt \${CMAKE_CURRENT_BINARY_DIR}/prefixed.c
  WORKING_DIRECTORY \${CMAKE_CURRENT_SOURCE_DIR}
  DEPENDS generator input.txt)
add_custom_target(generated ALL DEPENDS
  \${CMAKE_CURRENT_BINARY_DIR}/bare.c \${CMAKE_CURRENT_BINARY_DIR}/prefixed.c)
`,
  )
  const emulator = ["node"].concat(node, "--dir", `${project}=${project}`, "--").join(";")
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
      `-DCMAKE_CROSSCOMPILING_EMULATOR=${emulator}`,
    ],
    { stdio: "inherit", timeout: COMMAND_CAP_MS },
  )
  execFileSync("cmake", ["--build", build], { stdio: "inherit", timeout: COMMAND_CAP_MS })
  for (const name of ["bare.c", "prefixed.c"])
    assert.equal(readFileSync(join(build, name), "utf8"), GENERATED, name)
})
