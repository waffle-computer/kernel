import assert from "node:assert/strict"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { access, constants, copyFile, realpath } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  developmentSysroot,
  pinnedFixtureSysroot,
} from "../../packages/waffle/scripts/fixture-sysroot.ts"
import {
  cargoCommandEnvironment,
  cargoTargetVariables,
  rustProcessLink,
  wasiBuildConfiguration,
} from "../program-build-tools.ts"
import { readWasiLibcPin } from "../wasi-libc-install.ts"
import { fingerprint, inventory, publish, root } from "./cache.ts"
import type { Project } from "./cargo.ts"
import { buildInputs, cmakeToolchain, processClocks } from "./inputs.ts"
import { cppVariables } from "./config.ts"

export const Profile = { Std: "std", Core: "core", Mixed: "mixed" } as const
export type Profile = (typeof Profile)[keyof typeof Profile]
export interface Link {
  executable: string
  profile: Profile
  omitSockets?: boolean
}

const waffle = join(root, "packages/waffle")
async function sysroot({ options, signal }: Project) {
  const { target, offline, cpp } = options
  const pin = readWasiLibcPin(waffle)
  try {
    const local = developmentSysroot(target, cpp)
    const config = wasiBuildConfiguration(
      { root, waffle, target, sysroot: local?.path, cpp },
      { profile: true, sockets: true, locks: true, exceptions: false },
    )
    if (!local && offline && !existsSync(join(config.directory, "recipe.sha256")))
      throw new Error(`Missing offline sysroot ${config.sysroot}`)
    const installed = local ?? (await pinnedFixtureSysroot(target, signal, cpp))
    assert.equal(installed.path, await realpath(config.sysroot))
    return { config, installed, files: local ? inventory(local.path) : [] }
  } catch (error) {
    const assets = [pin.sysroots[target].asset]
    if (cpp) assets.push(pin.cxxSysroots[target].asset)
    throw new Error(
      `${target} needs WASI SDK ${pin.wasiSdkVersion} (libc ${pin.wasiSdkLibcRevision}) and ${assets.join(" and ")}. Check WASI_SDK_PATH and WAFFLE_DEV_SYSROOT. ${error}`,
    )
  }
}

async function linker(project: Project, link: Link, identity: unknown, files: string[]) {
  const recipe = [
    "link.ts",
    "artifacts.ts",
    "../waffle-process.cfg",
    "../program-build-tools.ts",
  ].map((file) => join(import.meta.dir, file))
  const key = fingerprint(
    { stage: project.sdk.directory, profile: link.profile, identity },
    recipe.concat(link.executable, files),
  )
  // Private ABI stages and their linker slots share the same scratch lifetime.
  const destination = join(dirname(project.sdk.directory), "linkers", key)
  const path = (dir: string) => join(dir, "waffle-clang")
  await publish({
    destination,
    signal: project.signal,
    create: (dir) => copyFile(link.executable, path(dir)),
    check: async (dir) => {
      await access(path(dir), constants.X_OK)
      assert.ok(readFileSync(path(dir)).equals(readFileSync(link.executable)), "stale linker")
    },
  })
  return { key, path: path(destination) }
}

function escapeFlag(flag: string) {
  if (!/[\s'"\\]/.test(flag)) return flag
  return "'" + flag.replaceAll("'", "'\\''") + "'"
}

export async function linkEnvironment(project: Project, link: Link) {
  const { config, installed, files } = await sysroot(project)
  const { target, stem, cpp, privateMemory } = project.options
  const physical = (s: string) => s.replace(config.sysroot, () => installed.path)
  const sysrootFlag = `--sysroot=${installed.path}`
  const args = [sysrootFlag, "-Wl,--fatal-warnings"].concat(config.cLinkFlags)
  if (privateMemory)
    args.push(
      `-Wl,--max-memory=${privateMemory.maxBytes},-z,stack-size=${privateMemory.stackBytes}`,
    )
  const lib = join(config.sysroot, "lib", target)
  const common = [`--target=${target}`, sysrootFlag]
  const ranlib = join(config.sdk, "bin/llvm-ranlib")
  let cxxflags: string[] | undefined
  const companion: Record<string, string> = {}
  args.push(join(lib, "waffle-continuation-fork.o"))
  if (cpp) {
    const keys = cppVariables(stem.replaceAll("-", "_"))
    common.push(processClocks)
    companion[keys.cxx] = config.cxx
    cxxflags = common.concat(config.cxxFlags)
    companion[keys.flags] = cxxflags.map(escapeFlag).join(" ")
    companion[keys.stdlib] = ""
    companion[keys.ranlib] = ranlib
    args.push(
      join(lib, "noeh/libc++.a"),
      join(lib, "noeh/libc++abi.a"),
      join(lib, "libwasi-emulated-process-clocks.a"),
    )
  }
  const linkArgs = args
    .filter((arg) => !link.omitSockets || arg !== config.socketsObject)
    .map((arg) => (arg === config.processObject ? rustProcessLink : physical(arg)))
  // Cargo puts a hash of its Rust flags into every crate's file name, and LTO orders modules by that name.
  // These arguments hold absolute paths, so the linker gets them without Cargo.
  const env = cargoCommandEnvironment(project.env, "", { ...config, rustflags: [] }, stem)
  if (project.env.CARGO_TARGET_DIR === undefined) delete env.CARGO_TARGET_DIR
  else env.CARGO_TARGET_DIR = project.env.CARGO_TARGET_DIR
  const names = cargoTargetVariables(stem)
  const archiver = env[names.ar]
  assert.ok(archiver, `Missing ${names.ar}`)
  const tools = {
    cc: config.linker,
    cxx: cpp ? config.cxx : undefined,
    ar: archiver,
    ranlib,
    ld: join(config.sdk, "bin/wasm-ld"),
  }
  const cflags = common.concat(config.cFlags)
  env[names.cflags] = cflags.map(escapeFlag).join(" ")
  env.CC_SHELL_ESCAPED_FLAGS = "1"
  const identity = {
    sysroot: installed.identity,
    recipe: config.identity,
    tools,
    companion,
    linkArgs,
    cflags,
    files,
  }
  // In wasi-sdk the C and C++ drivers share a binary, as do ar and ranlib.
  const binaries = new Set<string>()
  for (const path of Object.values(tools)) if (path) binaries.add(realpathSync(path))
  if (cpp) binaries.add(cmakeToolchain)
  const driver = await linker(project, link, identity, files.concat(Array.from(binaries)))
  env[names.linker] = driver.path
  const environment = {
    ...env,
    ...companion,
    WAFFLE_CPP: String(cpp),
    WAFFLE_C_SYSROOT: installed.path,
    WAFFLE_CLANG: config.linker,
    WAFFLE_C_TARGET: target,
    WAFFLE_LINK_PROFILE: link.profile,
    WAFFLE_LINK_ARGS: linkArgs.join("\x1f"),
    WAFFLE_LIBC_SOURCE: project.sdk.libc,
  }
  return {
    environment,
    inputs: () =>
      buildInputs(project, {
        config,
        installed,
        linker: driver,
        tools,
        linkArgs,
        cflags,
        cxxflags,
      }),
  }
}
