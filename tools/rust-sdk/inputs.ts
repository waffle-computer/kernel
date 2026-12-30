import { join } from "node:path"
import type { FixtureSysroot } from "../../packages/waffle/scripts/fixture-sysroot.ts"
import type { wasiBuildConfiguration } from "../program-build-tools.ts"
import { root } from "./cache.ts"
import type { Project } from "./cargo.ts"

export const cmakeToolchain = join(root, "packages/waffle/cmake/waffle-toolchain.cmake")

interface LinkInputs {
  config: ReturnType<typeof wasiBuildConfiguration>
  installed: FixtureSysroot
  linker: { key: string; path: string }
  tools: { cc: string; cxx?: string; ar: string; ranlib: string; ld: string }
  rustflags: readonly string[]
  cflags: readonly string[]
  cxxflags?: readonly string[]
}

/** Only SDK-owned settings are public. Neither Cargo arguments nor the host environment belong in a receipt. */
export function buildInputs({ sdk, spec, options }: Project, link: LinkInputs) {
  const { config, installed, linker, tools, rustflags, cflags, cxxflags } = link
  const memory = options.privateMemory
  const cmake = [
    `-DCMAKE_TOOLCHAIN_FILE=${cmakeToolchain}`,
    `-DWAFFLE_SDK_PATH=${config.sdk}`,
    `-DWAFFLE_SYSROOT=${installed.path}`,
    `-DWAFFLE_TARGET=${config.target}`,
    "-DWAFFLE_EXCEPTIONS=OFF",
  ]
  if (memory) cmake.push(`-DWAFFLE_MAX_MEMORY=${memory.maxBytes}`)
  return {
    identity: linker.key,
    target: options.stem,
    spec,
    cTarget: config.target,
    sysroot: installed.path,
    source: installed.identity,
    libc: sdk.libc,
    tools: {
      cargo: sdk.cargo,
      rustc: sdk.rustc,
      linker: linker.path,
      ...tools,
    },
    memory,
    rustflags,
    cflags,
    cxxflags,
    cmake: config.cpp ? cmake : undefined,
  }
}
