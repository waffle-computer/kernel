import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  VerificationMode,
  WASI_THREADS_TARGET,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiTarget,
} from "../../../../tools/program-build-tools.ts"
import { THREAD_MAX_MEMORY_PAGES } from "../../memory/platform.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { pinnedFixtureSysroot } from "../../scripts/fixture-sysroot.ts"
import { CommandCleanupError, startOwned } from "../../scripts/owned-command.ts"
import { createThreadRuntime } from "../../tests/threads-runtime-host.js"

const waffle = resolve(import.meta.dir, "../..")
const root = resolve(waffle, "../..")
const source = join(import.meta.dir, "cmake")
const controller = new AbortController()
const { signal } = controller
const environment = { ...process.env }
delete environment.WASI_SDK_PATH
type Config = ReturnType<typeof wasiBuildConfiguration>

async function run(command: readonly string[], cwd: string, failure?: string) {
  const result = await startOwned(command, {
    cwd,
    env: environment,
    output: "pipe",
    signal,
    timeoutMs: 120_000,
  }).result
  const log = result.stdout + result.stderr
  assert(!result.stopped, `Stopped ${command.join(" ")}\n${log}`)
  if (failure) {
    assert.notEqual(result.exitCode, 0, log)
    assert(log.includes(failure), log)
    return log
  }
  assert.equal(result.exitCode, 0, `${command.join(" ")}\n${log}`)
  assert.doesNotMatch(log, /-Wunused-command-line-argument/)
  return log
}

function checkCommands(log: string, config: Config, objects: readonly string[]) {
  assert.doesNotMatch(log, /-Wunused-command-line-argument/)
  const lines = log
    .split("\n")
    .filter((line) => /^\s*(?:cd .* && )?\S*\/clang(?:\+\+)? /.test(line))
  for (const line of lines) {
    assert(line.includes(`--target=${config.target} `), line)
    assert(line.includes(`--sysroot=${config.sysroot} `), line)
    if (!line.includes(" -c ")) continue
    const flags = line.includes(config.cxx) ? config.cxxFlags : config.cFlags
    assert(line.includes(flags.join(" ")), line)
  }
  for (const object of objects) {
    const commands = lines.filter((line) => line.includes(object))
    const compile = commands.find((line) => line.includes(" -c "))
    const link = commands.find((line) => !line.includes(" -c ") && line.includes(".wasm"))
    assert(compile && link, `Missing compile or link for ${object}\n${lines.join("\n")}`)
    assert(!link.includes(" -mllvm "), link)
    assert(link.replaceAll('"', "").includes(config.cxxLinkFlags.join(" ")), link)
    if (!config.cxxFlags.includes("-fwasm-exceptions"))
      assert.doesNotMatch(link, /-fwasm-exceptions|-wasm-enable-eh|-lunwind/)
  }
}

async function compareGuest(build: string, config: Config, exceptions: boolean) {
  const { cxx, target, sysroot, sdk } = config
  const map = readFileSync(join(build, "simple.map"), "utf8")
  const variant = exceptions ? "eh" : "noeh"
  const libraries = ["libc++.a", "libc++abi.a"]
  if (exceptions) libraries.push("libunwind.a")
  else assert(!map.includes("libunwind.a"))
  for (const library of libraries) {
    const path = join(sysroot, "lib", target, variant, library)
    assert(map.includes(path), `Missing ${path} in ${build}/simple.map`)
  }
  assert(map.includes(config.processObject), `Missing process profile in ${build}/simple.map`)
  const threadMaximumPages = target === WASI_THREADS_TARGET ? THREAD_MAX_MEMORY_PAGES : undefined
  for (const output of ["pure.wasm", "simple.wasm", "sub/nest.wasm"]) {
    verifyWasiGuest(join(build, output), {
      target,
      sdk,
      threadMaximumPages,
      profile: VerificationMode.Shared,
    })
  }

  // wasm-ld embeds the output basename in the name section. Match it for byte comparison.
  const direct = join(build, "direct")
  mkdirSync(direct)
  const driver = [cxx, `--target=${target}`, `--sysroot=${sysroot}`]
  await run(
    driver.concat(
      config.cxxFlags,
      "-std=gnu++20",
      "-c",
      join(source, "simple.cpp"),
      "-o",
      "simple.o",
    ),
    direct,
  )
  await run(driver.concat("simple.o", config.cxxLinkFlags, "-o", "simple.wasm"), direct)
  const bytes = readFileSync(join(build, "simple.wasm"))
  assert(
    bytes.equals(readFileSync(join(direct, "simple.wasm"))),
    `CMake and clang++ differ for ${target} ${variant}`,
  )
  return bytes
}

async function execute(bytes: Uint8Array<ArrayBuffer>, exceptions: boolean) {
  const errors: string[] = []
  const runtime = createThreadRuntime(true, errors)
  try {
    const path = "/bin/simple"
    await installPrograms(runtime, [
      defineProgramPackage({ name: "cmake", programs: [{ path, source: async () => bytes }] }),
    ])
    const result = await runtime.spawn(path, [], { deadlineMs: 30_000 }).result
    assert.equal(result.exit?.code, 0, new TextDecoder().decode(result.stderr.bytes))
    assert.equal(new TextDecoder().decode(result.stdout.bytes), exceptions ? "caught\n" : "noeh\n")
    if (exceptions) {
      const uncaught = await runtime.spawn(path, ["uncaught"], { deadlineMs: 30_000 }).result
      assert.equal(uncaught.exit?.kind, "exited")
      assert.equal(uncaught.exit.code, 1)
      assert.equal(
        new TextDecoder().decode(uncaught.stderr.bytes),
        "Uncaught WebAssembly.Exception\n",
      )
    }
  } finally {
    await runtime.dispose()
  }
  assert.deepEqual(errors, [])
}

async function buildVariant(
  directory: string,
  configure: readonly string[],
  config: Config,
  exceptions: boolean,
) {
  const mode = exceptions ? "ON" : "OFF"
  const build = join(directory, config.target + "-" + mode)
  await run(
    configure.concat(
      "-B",
      build,
      `-DWAFFLE_TARGET=${config.target}`,
      `-DWAFFLE_SYSROOT=${config.sysroot}`,
      `-DWAFFLE_EXCEPTIONS=${mode}`,
    ),
    directory,
  )
  const probes = readFileSync(join(build, "CMakeFiles/CMakeConfigureLog.yaml"), "utf8")
  assert.match(probes, /\/clang .* -DC_STATIC .* -c /)
  assert.match(probes, /\/clang\+\+ .* -DCXX_STATIC .* -c /)
  checkCommands(probes, config, [
    "CMakeCCompilerABI.c.obj",
    "CMakeCXXCompilerABI.cpp.obj",
    "src.c.obj",
    "src.cxx.obj",
    "probe_c.dir/",
    "probe_cxx.dir/",
  ])
  const verbose = await run(["cmake", "--build", build, "--verbose"], directory)
  checkCommands(verbose, config, ["pure.dir/", "simple.dir/", "nest.dir/"])
  await execute(await compareGuest(build, config, exceptions), exceptions)
}

async function checkToolchain(directory: string) {
  const archive = join(directory, "runtime.tgz")
  await run([process.execPath, "pm", "pack", "--ignore-scripts", "--filename", archive], waffle)
  const file = "package/cmake/waffle-toolchain.cmake"
  await run(["tar", "-xzf", archive, file], directory)
  const { sdk } = wasiBuildConfiguration({ root, waffle })
  const configure = [
    "cmake",
    "-G",
    "Unix Makefiles",
    "-S",
    source,
    `-DCMAKE_TOOLCHAIN_FILE=${join(directory, file)}`,
    "-DCMAKE_POLICY_DEFAULT_CMP0137=NEW",
    `-DWAFFLE_SDK_PATH=${sdk}`,
  ]
  await run(
    configure.concat("-B", "invalid", "-DWAFFLE_TARGET=wasm32-wasip2"),
    directory,
    "WAFFLE_TARGET must be",
  )
  await run(
    configure.concat("-B", "bad-sdk", "-DWAFFLE_SDK_PATH=missing"),
    directory,
    "Set WAFFLE_SDK_PATH",
  )
  await run(configure.concat("-B", "missing"), directory, "Set WAFFLE_SYSROOT")
  const c = await pinnedFixtureSysroot(wasiTarget, signal)
  await run(
    configure.concat("-B", "c-only", `-DWAFFLE_SYSROOT=${c.path}`),
    directory,
    "include/c++/v1",
  )
  for (const target of [wasiTarget, WASI_THREADS_TARGET]) {
    const { path: sysroot } = await pinnedFixtureSysroot(target, signal, true)
    const recipe = { root, waffle, cpp: true, target, sysroot }
    for (const exceptions of [true, false]) {
      const extras = target === wasiTarget && !exceptions
      const options = { profile: true, exceptions, sockets: extras, locks: extras }
      const args = extras ? configure.concat("-DWAFFLE_SOCKETS=ON", "-DWAFFLE_LOCKS=ON") : configure
      await buildVariant(directory, args, wasiBuildConfiguration(recipe, options), exceptions)
    }
  }
}

const directory = mkdtempSync(join(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "waffle-cmake-"))
const stop = () => controller.abort()
const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
for (const event of signals) process.on(event, stop)
let retired = true
try {
  await checkToolchain(directory)
  signal.throwIfAborted()
} catch (error) {
  retired = !(error instanceof CommandCleanupError)
  throw error
} finally {
  for (const event of signals) process.off(event, stop)
  if (retired) rmSync(directory, { recursive: true, force: true })
}
