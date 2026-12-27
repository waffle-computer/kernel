import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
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
const INPUT = "make dna\n"
const GENERATED = 'static const char generated[] = "MAKE DNA\\n";\n'
const GeneratorStatus = {
  Ok: 0,
  Input: 3,
  Decoy: 23,
  BrokenPipe: 141,
  Terminated: 143,
  CannotExecute: 126,
  Missing: 127,
} as const
type Host = (typeof hosts)[number]

/** The generator, built by CMake for the threads target once at module load. */
function buildGenerator(): string {
  assert.ok(existsSync(runner), "Run `bun run prepare:package` to build the command runner")
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit" })
  const scratch = mkdtempSync(resolve(repoRoot, ".build/wasi-command-kernel-"))
  after(() => rmSync(scratch, { recursive: true, force: true }))
  const config = wasiBuildConfiguration(recipe, { profile: true })
  const source = join(scratch, "src")
  const build = join(scratch, "build")
  mkdirSync(source)
  writeFileSync(join(source, "generator.c"), readFileSync(generatorSource))
  writeFileSync(join(source, "decoy.c"), `int main(void) { return ${GeneratorStatus.Decoy}; }\n`)
  writeFileSync(
    join(source, "CMakeLists.txt"),
    `cmake_minimum_required(VERSION 3.31)
project(generate C)
add_executable(generator generator.c)
add_executable(decoy decoy.c)
`,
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
  return scratch
}

const scratch = buildGenerator()
const generator = join(scratch, "build/generator.wasm")
const nested = join(scratch, "build/nested")
const grant = ["--dir", `/project/files=${scratch}`]
mkdirSync(nested)
symlinkSync("build/nested", join(scratch, "link"))
symlinkSync("build/decoy.wasm", join(scratch, "generator.wasm"))
writeFileSync(join(scratch, "src/input.txt"), INPUT)
symlinkSync(generator, join(scratch, "src/outside.wasm"))
writeFileSync(join(scratch, "private.wasm"), readFileSync(generator), { mode: 0o644 })

function run(host: Host, args: readonly string[], cwd = scratch, input = "") {
  const [executable, ...prefix] = host.command
  const result = spawnSync(executable, prefix.concat(args), {
    cwd,
    env: { ...process.env, HOST_ONLY: "private" },
    encoding: "utf8",
    input,
    timeout: COMMAND_CAP_MS,
  })
  if (result.error) throw result.error
  return result
}

test("CMake links a threaded C program that imports a shared memory and can start threads", () => {
  const module = new WebAssembly.Module(readFileSync(generator))
  const imports = WebAssembly.Module.imports(module).map(({ module, name }) => `${module}.${name}`)
  assert.ok(imports.includes("env.memory"), imports.join(" "))
  assert.ok(imports.includes("wasi.thread-spawn"), imports.join(" "))
})

function brokenPipe(host: Host, output: "--stdout" | "--stderr") {
  const redirect = output === "--stderr" ? "2>&1 >/dev/null" : ""
  const script = `"$@" ${redirect} | head -c 1 >/dev/null; exit "\${PIPESTATUS[0]}"`
  const command = Array.from<string>(host.command).concat(grant, "--", generator, output)
  const result = spawnSync("bash", ["-c", script, "reader"].concat(command), {
    cwd: scratch,
    encoding: "utf8",
    timeout: COMMAND_CAP_MS,
  })
  if (result.error) throw result.error
  return result
}

for (const host of hosts) {
  test(`${host.name}: follows a directory link before .. in the executable`, () => {
    const options = ["--dir", "/build=.", "--"]
    const top = run(host, options.concat("generator.wasm"))
    assert.equal(top.status, GeneratorStatus.Decoy, top.stderr)
    const output = `linked-${host.name}.c`
    const args = options.concat("link/../generator.wasm", "src/input.txt", output)
    const result = run(host, args)
    assert.equal(result.status, GeneratorStatus.Ok, result.stderr)
    assert.equal(readFileSync(join(scratch, output), "utf8"), GENERATED)
  })

  test(`${host.name}: follows a directory link before .. in the grant and maps cwd`, () => {
    const output = `grant-${host.name}.c`
    const options = ["--dir", `/files=${scratch}/link/..`, "--env", "GENERATOR_LABEL=mounted"]
    const result = run(host, options.concat("--", generator, "-", output), nested, INPUT)
    assert.equal(result.status, GeneratorStatus.Ok, result.stderr)
    assert.match(result.stdout, /^\/files\/generator\.wasm: mounted\n/)
    assert.equal(readFileSync(join(nested, output), "utf8"), GENERATED)
  })

  test(`${host.name}: a closed stdout pipe ends a multi-chunk command cleanly`, () => {
    const result = brokenPipe(host, "--stdout")
    assert.equal(result.status, GeneratorStatus.BrokenPipe, result.stderr)
    assert.match(result.stderr, /EPIPE/)
    assert.doesNotMatch(result.stderr, /Unhandled|uncaughtException/)
  })

  test(`${host.name}: a closed stderr pipe also ends a multi-chunk command cleanly`, () => {
    const result = brokenPipe(host, "--stderr")
    assert.equal(result.status, GeneratorStatus.BrokenPipe, result.stderr)
  })

  test(`${host.name}: a file cannot serve as the host directory`, () => {
    const result = run(host, ["--dir", `/files=${generator}`, "--", generator])
    assert.equal(result.status, GeneratorStatus.CannotExecute, result.stderr)
    assert.match(result.stderr, /generator.wasm: cannot start:/)
  })

  test(`${host.name}: drains multi-chunk output without losing bytes`, () => {
    const [executable, ...prefix] = host.command
    const args = prefix.concat(grant, "--", generator, "--stdout")
    const expected = Buffer.alloc(4 * 1024 * 1024)
    const result = spawnSync(executable, args, {
      cwd: scratch,
      timeout: COMMAND_CAP_MS,
      maxBuffer: expected.length * 2,
    })
    if (result.error) throw result.error
    assert.equal(result.status, GeneratorStatus.Ok, result.stderr.toString())
    assert.equal(result.stdout.equals(expected), true)
  })

  test(`${host.name}: an empty host path does not grant the current directory`, () => {
    const result = run(host, ["--dir", "/files=", "--", generator])
    assert.equal(result.status, GeneratorStatus.CannotExecute, result.stderr)
    assert.match(result.stderr, /non-empty host/)
  })

  test(`${host.name}: a threaded generator reads, spawns a thread and writes through one host directory`, () => {
    const output = `generated-${host.name}.c`
    const options = grant.concat("--env", "GENERATOR_LABEL=a=b", "--")
    const args = options.concat("../generator.wasm", "../../src/input.txt", output)
    const result = run(host, args, nested)
    assert.equal(result.status, GeneratorStatus.Ok, result.stderr)
    assert.equal(result.stderr, "")
    assert.equal(
      result.stdout,
      `/project/files/build/generator.wasm: a=b\ngenerated ${output} from 9 bytes on a second thread (pointer size 4)\n`,
    )
    assert.equal(readFileSync(join(nested, output), "utf8"), GENERATED)
  })

  test(`${host.name}: reads stdin and resolves the output from an explicit guest cwd`, () => {
    const output = `piped-${host.name}.c`
    const args = grant.concat("--cwd", "/project/files/build/nested", "--", generator, "-", output)
    const result = run(host, args, scratch, INPUT)
    assert.equal(result.status, GeneratorStatus.Ok, result.stderr)
    assert.equal(readFileSync(join(nested, output), "utf8"), GENERATED)
  })

  test(`${host.name}: the caller can keep stdin open when a generator does not read it`, async () => {
    const [executable, ...prefix] = host.command
    const args = prefix.concat(grant, "--", generator, "absent", "unused.c")
    const child = spawn(executable, args, { cwd: nested, timeout: COMMAND_CAP_MS })
    child.stdout.resume()
    child.stderr.resume()
    const [status, signal] = await once(child, "close")
    assert.equal(signal, null)
    assert.equal(status, GeneratorStatus.Input)
  })

  test(`${host.name}: forwards stderr and returns the guest's exit status`, () => {
    const output = join(scratch, "missing.c")
    const result = run(host, ["--dir", `${scratch}=${scratch}`, "--", generator, "absent", output])
    assert.equal(result.status, GeneratorStatus.Input, result.stderr)
    assert.equal(result.stderr, "absent: No such file or directory\n")
    assert.equal(result.stdout, "")
    assert.equal(existsSync(output), false)
  })

  test(`${host.name}: returns the shell status for SIGTERM`, () => {
    const result = run(host, grant.concat("--", generator, "--signal"))
    assert.equal(result.status, GeneratorStatus.Terminated, result.stderr)
    assert.equal(result.signal, null)
  })

  test(`${host.name}: start failures identify the program and report shell statuses`, () => {
    const denied = run(host, grant.concat("--", "private.wasm"))
    assert.equal(denied.status, GeneratorStatus.CannotExecute, denied.stderr)
    assert.match(denied.stderr, /private.wasm: cannot start: EACCES/)
    const missing = run(host, grant.concat("--cwd", "/absent", "--", generator))
    assert.equal(missing.status, GeneratorStatus.Missing, missing.stderr)
    assert.match(missing.stderr, /generator.wasm: cannot start: ENOENT/)
  })

  test(`${host.name}: rejects unsupported grants and stock-only options`, () => {
    const cases: readonly (readonly [readonly string[], RegExp])[] = [
      [[], /exactly one --dir/],
      [grant.concat("--dir", `/other=${scratch}`), /exactly one --dir/],
      [grant.concat(grant), /exactly one --dir/],
      [["--dir", `/=${scratch}`], /absolute path below/],
      [["--dir", `.=${scratch}`], /absolute path below/],
      [grant.concat("--argv0", "other"), /--argv0 applies only/],
      [grant.concat("--clock-realtime-ns", "1"), /--clock-realtime-ns applies only/],
      [grant.concat("--require-clock-read"), /--require-clock-read applies only/],
    ]
    for (const [options, message] of cases) {
      const result = run(host, options.concat("--", generator))
      assert.notEqual(result.status, GeneratorStatus.Ok)
      assert.match(result.stderr, message)
    }
    const outside = run(host, ["--dir", "/src=src", "--", "src/outside.wasm"])
    assert.match(outside.stderr, /must contain the program/)
  })
}
