import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import {
  functionNames,
  PROGRAM_MAX_MEMORY_BYTES,
  VerificationMode,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiSysrootCommand,
} from "../program-build-tools.ts"
import { THREAD_DEFAULT_MEMORY_PAGES } from "../../packages/waffle/memory/platform.ts"
import {
  DEFAULT_WASI_TARGET,
  WASI_TARGETS,
  WASI_THREADS_TARGET,
  type WasiTarget,
} from "../wasi-libc-install.ts"
import { headers, output, prepareSources, root, wayland, weston, xkbcommon } from "./sources.ts"
import { library, writePackages } from "./pkg-config.ts"

export const command = {
  callbacks: "callbacks",
  keyboard: "keyboard",
  roundtrip: "roundtrip",
  cursor: "cursor",
  weston: "weston-simple-shm",
} as const
export type Command = (typeof command)[keyof typeof command]
const memoryPages = THREAD_DEFAULT_MEMORY_PAGES
const wasmPageBytes = 65_536
const sharedMemory =
  "-Wl,--import-memory,--export-memory,--shared-memory,--max-memory=" + memoryPages * wasmPageBytes
const clientImports = ["runtime_net.sendmsg", "runtime_net.recvmsg"]
const bufferImports = clientImports.concat(
  "runtime_fs.memfd_create",
  "runtime_fs.mmap_shared_attach",
  "runtime_fs.mmap_shared_detach",
)
const here = import.meta.dir
const waylandIncludes = ["-I" + join(here, "ffi"), "-I" + join(here, "build-include")]
const privateHeaders = waylandIncludes.concat("-I" + join(wayland, "src"))
const client = ["wayland-util.c", "wayland-os.c", "connection.c", "wayland-client.c"]
  .map((name) => join(wayland, "src", name))
  .concat(join(output, "wayland-protocol.c"))
const cursor = ["wayland-cursor.c", "os-compatibility.c", "xcursor.c"].map((name) =>
  join(wayland, "cursor", name),
)

function toolchain(target: WasiTarget) {
  const recipe = { root, waffle: join(root, "packages/waffle"), target }
  const [program, args] = wasiSysrootCommand(recipe)
  execFileSync(program, args, { stdio: "inherit" })
  return wasiBuildConfiguration(recipe, { profile: true, sockets: true })
}
type Toolchain = ReturnType<typeof toolchain>

function verify(path: string, name: Command, sdk: string, target: WasiTarget) {
  const needsBuffer = name === command.cursor || name === command.weston
  const requiredImports = name === command.roundtrip ? clientImports : []
  const shared = needsBuffer && target === DEFAULT_WASI_TARGET
  verifyWasiGuest(path, {
    sdk,
    target,
    profile: VerificationMode.Shared,
    requiredImports: needsBuffer ? bufferImports : requiredImports,
    threadMaximumPages: target === WASI_THREADS_TARGET ? memoryPages : undefined,
    sharedMemoryMaximumPages: shared ? memoryPages : undefined,
  })
  const bytes = readFileSync(path)
  const module = new WebAssembly.Module(bytes)
  const names = functionNames(module)
  if (name !== command.keyboard) assert.ok(names.has("ffi_call"))
  if (needsBuffer) assert.ok(names.has("ppoll"))
  assert.ok(WebAssembly.Module.exports(module).every((entry) => entry.kind !== "table"))
  // The epoll initializer is a data symbol, absent from the function name section.
  assert.doesNotMatch(readFileSync(path + ".map", "utf8"), /wl_epoll_create1|\bepoll_create1?\b/)
  for (const entry of WebAssembly.Module.imports(module))
    assert.doesNotMatch(entry.name, /dlopen|epoll|signalfd|timerfd|event/)
  return bytes
}

function buildTarget(cfg: Toolchain, sources: Awaited<ReturnType<typeof prepareSources>>) {
  const dir = join(output, cfg.target)
  mkdirSync(dir, { recursive: true })
  const targetFlags = ["--target=" + cfg.target, "--sysroot=" + cfg.sysroot]
  const flags = cfg.cFlags.concat(
    targetFlags,
    "-O2",
    "-D_WASI_EMULATED_MMAN",
    "-ffunction-sections",
    "-fdata-sections",
    "-I" + headers,
  )
  const keyboardIncludes = [
    "-std=c11",
    "-I" + join(here, "xkbcommon"),
    "-I" + xkbcommon,
    "-I" + join(xkbcommon, "src"),
  ]
  function compile(source: string, includes: readonly string[] = []) {
    const object = join(dir, basename(dirname(source)) + "-" + basename(source, ".c") + ".o")
    execFileSync(cfg.linker, flags.concat(includes, "-c", source, "-o", object), {
      stdio: "inherit",
    })
    return object
  }
  function archive(name: string, files: readonly string[], includes: readonly string[] = []) {
    const lib = join(dir, "lib" + name + ".a")
    const objects = files.map((source) => compile(source, includes))
    rmSync(lib, { force: true })
    execFileSync(join(cfg.sdk, "bin/llvm-ar"), ["rcs", lib].concat(objects))
    return lib
  }
  const ffi = archive("ffi", [join(here, "ffi/ffi.c")])
  archive(library.client, client, waylandIncludes)
  archive(library.cursor, cursor, waylandIncludes)
  archive(library.keyboard, sources.keyboard.sources, keyboardIncludes)

  const libs = writePackages(cfg.target, sources.version, sources.keyboard.version)

  function link(
    name: Command,
    inputs: readonly string[],
    libraries: readonly string[],
    target = cfg.target,
  ) {
    const path = join(output, target, name + ".wasm")
    // Writable MAP_SHARED needs the threads sysroot even without a pthread entry point.
    const linkFlags =
      target === cfg.target
        ? cfg.cLinkFlags
        : [cfg.processObject, cfg.socketsObject, "--no-wasm-opt"]
    const memory =
      cfg.target === WASI_THREADS_TARGET
        ? sharedMemory
        : "-Wl,--max-memory=" + PROGRAM_MAX_MEMORY_BYTES
    execFileSync(
      cfg.linker,
      targetFlags.concat(
        inputs,
        libraries,
        "-lwasi-emulated-mman",
        linkFlags,
        memory,
        "-Wl,--gc-sections,-Map=" + path + ".map",
        "-o",
        path,
      ),
      { stdio: "inherit" },
    )
    return verify(path, name, cfg.sdk, target)
  }
  const keyboard = link(command.keyboard, [compile(join(here, "xkbcommon/test.c"))], libs.keyboard)
  const callbacks = link(
    command.callbacks,
    [compile(join(here, "ffi/test.c"), privateHeaders)],
    [ffi],
  )
  const roundtrip = link(
    command.roundtrip,
    [compile(join(here, "roundtrip.c"))],
    libs.cursor.concat(libs.keyboard),
  )
  const guests = { callbacks, keyboard, roundtrip }
  return { guests, compile, link, libs }
}

export async function build() {
  const sources = await prepareSources()
  const single = buildTarget(toolchain(DEFAULT_WASI_TARGET), sources)
  const shared = buildTarget(toolchain(WASI_THREADS_TARGET), sources)
  const { compile, link, libs } = shared
  const theme = compile(join(here, "cursor.c"), privateHeaders)
  const includes = waylandIncludes.concat("-I" + weston, "-I" + join(weston, "include"))
  const shm = [
    compile(join(weston, "clients/simple-shm.c"), includes),
    compile(join(weston, "shared/os-compatibility.c"), includes),
    compile(join(output, "xdg-shell-client-protocol.c")),
  ]
  return WASI_TARGETS.map((target) => ({
    ...(target === WASI_THREADS_TARGET ? shared : single).guests,
    theme: link(command.cursor, [theme], libs.cursor, target),
    shm: link(command.weston, shm, libs.client, target),
  }))
}

if (import.meta.main) await build()
