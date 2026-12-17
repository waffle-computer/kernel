import assert from "node:assert/strict"
import { cpSync, mkdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  VerificationMode,
  WASI_THREADS_TARGET,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiTarget,
} from "../../../../tools/program-build-tools.ts"
import { THREAD_DEFAULT_MEMORY_PAGES } from "../../memory/shared-memory-limits.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { developmentSysroot, pinnedFixtureSysroot } from "../../scripts/fixture-sysroot.ts"
import { run, withPackedToolchain } from "./packed-toolchain.ts"
import { createThreadRuntime } from "../../tests/threads-runtime-host.js"

const waffle = resolve(import.meta.dir, "../..")
const root = resolve(waffle, "../..")
const source = join(import.meta.dir, "cmake")
type Config = ReturnType<typeof wasiBuildConfiguration>

function checkCommands(log: string, config: Config, objects: readonly string[]) {
  assert.doesNotMatch(log, /-Wunused-command-line-argument/)
  const lines = log
    .split("\n")
    .filter((line) => /^\s*(?:cd .* && )?\S*\/clang(?:\+\+)? /.test(line))
  const abi = (line: string) => {
    const [compiler, flags] = line.includes(config.cxx)
      ? [config.cxx, config.cxxFlags]
      : [join(config.sdk, "bin/clang"), config.cFlags]
    return `${compiler} --start-no-unused-arguments ${flags.join(" ")} --end-no-unused-arguments `
  }
  for (const line of lines) {
    assert(line.includes(`--target=${config.target} `), line)
    assert(line.includes(`--sysroot=${config.sysroot} `), line)
    assert(line.includes(abi(line)), line)
  }
  for (const object of objects) {
    const commands = lines.filter((line) => line.includes(object))
    const compile = commands.find((line) => line.includes(" -c "))
    const link = commands.find((line) => !line.includes(" -c ") && line.includes(".wasm"))
    assert(compile && link, `Missing compile or link for ${object}\n${lines.join("\n")}`)
    assert(!link.replace(abi(link), "").includes(" -mllvm "), link)
    const words = link.replaceAll('"', "").split(/\s+/)
    for (const flag of config.cxxLinkFlags) {
      assert.equal(words.filter((word) => word === flag).length, 1, `${flag} once in ${link}`)
    }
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
  const threadMaximumPages =
    target === WASI_THREADS_TARGET ? THREAD_DEFAULT_MEMORY_PAGES : undefined
  for (const output of ["pure.wasm", "simple.wasm", "clobbered.wasm", "sub/nest.wasm"]) {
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
      // Consumers pass their own language flags; they must not replace the ABI flags.
      "-DCMAKE_C_FLAGS=-Wall",
      "-DCMAKE_CXX_FLAGS=-Wall",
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
  checkCommands(verbose, config, ["pure.dir/", "simple.dir/", "clobbered.dir/", "nest.dir/"])
  const clobbered = verbose
    .split("\n")
    .find((line) => line.includes("clobbered.dir/simple.cpp") && line.includes(" -c "))
  assert(clobbered?.includes(" -Wall ") && clobbered.includes(" -Wextra "), clobbered)
  await execute(await compareGuest(build, config, exceptions), exceptions)
  await execute(readFileSync(join(build, "clobbered.wasm")), exceptions)
}

await withPackedToolchain(async (directory, flags, signal) => {
  const configure = flags.concat("-S", source)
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
  const local = developmentSysroot(wasiTarget)
  const c = local
    ? join(directory, "c-sysroot")
    : (await pinnedFixtureSysroot(wasiTarget, signal)).path
  if (local)
    cpSync(local.path, c, { recursive: true, filter: (path) => !path.endsWith("/include/c++") })
  await run(configure.concat("-B", "c-only", `-DWAFFLE_SYSROOT=${c}`), directory, "include/c++/v1")
  for (const target of [wasiTarget, WASI_THREADS_TARGET]) {
    const { path: sysroot } =
      developmentSysroot(target, true) ?? (await pinnedFixtureSysroot(target, signal, true))
    const recipe = { root, waffle, cpp: true, target, sysroot }
    for (const exceptions of [true, false]) {
      const extras = target === wasiTarget && !exceptions
      const options = { profile: true, exceptions, sockets: extras, locks: extras }
      const args = extras ? configure.concat("-DWAFFLE_SOCKETS=ON", "-DWAFFLE_LOCKS=ON") : configure
      await buildVariant(directory, args, wasiBuildConfiguration(recipe, options), exceptions)
    }
  }
  const { path: singleSysroot } =
    developmentSysroot(wasiTarget, true) ?? (await pinnedFixtureSysroot(wasiTarget, signal, true))
  await run(
    configure.concat(
      "-B",
      "bad-max-memory",
      `-DWAFFLE_TARGET=${wasiTarget}`,
      `-DWAFFLE_SYSROOT=${singleSysroot}`,
      "-DWAFFLE_MAX_MEMORY=12345",
    ),
    directory,
    "WAFFLE_MAX_MEMORY must be a positive multiple of 65536",
  )
  const overrideBuild = join(directory, "override-max-memory")
  await run(
    configure.concat(
      "-B",
      overrideBuild,
      `-DWAFFLE_TARGET=${wasiTarget}`,
      `-DWAFFLE_SYSROOT=${singleSysroot}`,
      "-DWAFFLE_MAX_MEMORY=67108864",
    ),
    directory,
  )
  const overrideLog = await run(["cmake", "--build", overrideBuild, "--verbose"], directory)
  assert(overrideLog.includes("-Wl,--max-memory=67108864"), overrideLog)
})
