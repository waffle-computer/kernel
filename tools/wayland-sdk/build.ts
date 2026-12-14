import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import {
  functionNames,
  VerificationMode,
  verifyWasiGuest,
  wasiBuildConfiguration,
  wasiSysrootCommand,
} from "../program-build-tools.ts"
import { THREAD_MAX_MEMORY_PAGES } from "../../packages/waffle/memory/platform.ts"
import { WASI_TARGETS, WASI_THREADS_TARGET, type WasiTarget } from "../wasi-libc-install.ts"
import { headers, output, prepareSources, root, wayland, weston, xkbcommon } from "./sources.ts"
import { library, writePackages } from "./pkg-config.ts"

export const command = {
  callbacks: "callbacks",
  keyboard: "keyboard",
  cursor: "cursor",
  weston: "weston-simple-shm",
} as const
const memoryPages = THREAD_MAX_MEMORY_PAGES
const wasmPageBytes = 65_536
const guestMemory =
  "-Wl,--import-memory,--export-memory,--shared-memory,--max-memory=" + memoryPages * wasmPageBytes
const clientImports = [
  "runtime_net.sendmsg",
  "runtime_net.recvmsg",
  "runtime_fs.memfd_create",
  "runtime_fs.mmap_shared_attach",
  "runtime_fs.mmap_shared_detach",
]
const here = import.meta.dir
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

function verify(path: string, name: string, cfg: Toolchain) {
  const { target, sdk } = cfg
  const display = name === command.cursor || name === command.weston
  verifyWasiGuest(path, {
    sdk,
    target,
    profile: VerificationMode.Shared,
    requiredImports: display ? clientImports : [],
    ...(target === WASI_THREADS_TARGET
      ? { threadMaximumPages: memoryPages }
      : { sharedMemory: true, sharedMemoryMaximumPages: memoryPages }),
  })
  const bytes = readFileSync(path)
  const module = new WebAssembly.Module(bytes)
  const names = functionNames(module)
  if (name !== command.keyboard) assert.ok(names.has("ffi_call"))
  if (display) assert.ok(names.has("ppoll"))
  assert.ok(WebAssembly.Module.exports(module).every((entry) => entry.kind !== "table"))
  // The epoll initializer is a data symbol, absent from the function name section.
  assert.doesNotMatch(readFileSync(path + ".map", "utf8"), /wl_epoll_create1|\bepoll_create1?\b/)
  for (const entry of WebAssembly.Module.imports(module))
    assert.doesNotMatch(entry.name, /dlopen|epoll|signalfd|timerfd|event/)
  return bytes
}

function buildTarget(
  cfg: Toolchain,
  shared: Toolchain,
  sources: Awaited<ReturnType<typeof prepareSources>>,
) {
  const dir = join(output, cfg.target)
  mkdirSync(dir, { recursive: true })
  const flags = cfg.cFlags.concat(
    "--target=" + cfg.target,
    "--sysroot=" + cfg.sysroot,
    "-O2",
    "-D_WASI_EMULATED_MMAN",
    "-matomics",
    "-mbulk-memory",
    "-ffunction-sections",
    "-fdata-sections",
    "-I" + headers,
  )
  const waylandIncludes = ["-I" + join(here, "ffi"), "-I" + join(here, "build-include")]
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

  // Like libc-mmap-shared, both links need atomics-enabled libc and process objects.
  // Only the pthread command roots the thread-spawn import and wasi_thread_start.
  const linkFlags =
    cfg.target === WASI_THREADS_TARGET
      ? shared.cLinkFlags
      : [shared.processObject, shared.socketsObject, "--no-wasm-opt"]
  function link(name: string, inputs: readonly string[], libraries: readonly string[]) {
    const path = join(dir, name + ".wasm")
    const args = [
      "--target=" + shared.target,
      "--sysroot=" + shared.sysroot,
      "-matomics",
      "-mbulk-memory",
    ]
    execFileSync(
      shared.linker,
      args.concat(
        inputs,
        libraries,
        "-lwasi-emulated-mman",
        linkFlags,
        guestMemory,
        "-Wl,--gc-sections,-Map=" + path + ".map",
        "-o",
        path,
      ),
      { stdio: "inherit" },
    )
    return verify(path, name, cfg)
  }
  const keyboard = link(command.keyboard, [compile(join(here, "xkbcommon/test.c"))], libs.keyboard)
  const privateHeaders = waylandIncludes.concat("-I" + join(wayland, "src"))
  const callbacks = link(
    command.callbacks,
    [compile(join(here, "ffi/test.c"), privateHeaders)],
    [ffi],
  )
  const theme = link(command.cursor, [compile(join(here, "cursor.c"), privateHeaders)], libs.cursor)
  const includes = waylandIncludes.concat("-I" + weston, "-I" + join(weston, "include"))
  const shm = link(
    command.weston,
    [
      compile(join(weston, "clients/simple-shm.c"), includes),
      compile(join(weston, "shared/os-compatibility.c"), includes),
      compile(join(output, "xdg-shell-client-protocol.c")),
    ],
    libs.client,
  )
  return { callbacks, theme, shm, keyboard }
}

export async function build() {
  const sources = await prepareSources()
  const shared = toolchain(WASI_THREADS_TARGET)
  return WASI_TARGETS.map((target) =>
    buildTarget(target === WASI_THREADS_TARGET ? shared : toolchain(target), shared, sources),
  )
}

if (import.meta.main) await build()
