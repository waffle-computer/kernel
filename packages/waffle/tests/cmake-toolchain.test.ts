import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import manifest from "../package.json" with { type: "json" }

const toolchainDirectory = join(import.meta.dir, "../cmake")
const toolchainFile = join(toolchainDirectory, "waffle-toolchain.cmake")
const cmakePath = Bun.which("cmake")

function hasCmake331(): boolean {
  if (!cmakePath) return false
  const probe = spawnSync(cmakePath, ["--version"], { encoding: "utf8" })
  if (probe.status !== 0) return false
  const match = probe.stdout.match(/cmake version (\d+)\.(\d+)/)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 3 || (major === 3 && minor >= 31)
}

function makeFakeToolchainInputs(root: string): { sdk: string; sysroot: string } {
  const sdk = join(root, "sdk")
  const sysroot = join(root, "sysroot")
  mkdirSync(join(sdk, "bin"), { recursive: true })
  for (const tool of ["clang", "clang++", "llvm-ar", "llvm-ranlib"]) {
    writeFileSync(join(sdk, "bin", tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  }
  mkdirSync(join(sysroot, "include/c++/v1"), { recursive: true })
  for (const target of ["wasm32-wasip1", "wasm32-wasip1-threads"]) {
    mkdirSync(join(sysroot, "lib", target), { recursive: true })
    writeFileSync(join(sysroot, "lib", target, "libc.a"), "")
  }
  return { sdk, sysroot }
}

function probeToolchain(
  root: string,
  name: string,
  extraArgs: readonly string[],
): { status: number | null; stdout: string; stderr: string } {
  const source = join(root, "src")
  const build = join(root, name)
  const { sdk, sysroot } = makeFakeToolchainInputs(root)
  mkdirSync(source, { recursive: true })
  writeFileSync(
    join(source, "CMakeLists.txt"),
    [
      "cmake_minimum_required(VERSION 3.31)",
      "project(probe NONE)",
      'message(STATUS "WAFFLE_LINK_FLAGS=${CMAKE_C_STANDARD_LIBRARIES}")',
    ].join("\n") + "\n",
  )
  if (!cmakePath) throw new Error("cmake not found on PATH")
  return spawnSync(
    cmakePath,
    [
      "-S",
      source,
      "-B",
      build,
      `-DCMAKE_TOOLCHAIN_FILE=${toolchainFile}`,
      `-DWAFFLE_SDK_PATH=${sdk}`,
      `-DWAFFLE_SYSROOT=${sysroot}`,
    ].concat(extraArgs),
    { encoding: "utf8" },
  )
}

test("the runtime ships one CMake toolchain with all cache inputs forwarded to probes", () => {
  expect(manifest.files).toContain("cmake")
  const file = "waffle-toolchain.cmake"
  expect(readdirSync(toolchainDirectory)).toEqual([file])
  const text = readFileSync(toolchainFile, "utf8")
  const inputs = [
    "WAFFLE_SDK_PATH",
    "WAFFLE_SYSROOT",
    "WAFFLE_TARGET",
    "WAFFLE_EXCEPTIONS",
    "WAFFLE_PROFILE",
    "WAFFLE_SOCKETS",
    "WAFFLE_LOCKS",
    "WAFFLE_MAX_MEMORY",
  ]
  const forwarded = text.match(/list\(APPEND CMAKE_TRY_COMPILE_PLATFORM_VARIABLES([^)]*)\)/)?.[1]
  expect(new Set(forwarded?.trim().split(/\s+/))).toEqual(new Set(inputs))
  expect(text).toContain('CMAKE_VERSION VERSION_LESS "3.31"')
  expect(text).not.toContain("WAFFLE_MAX_MEMORY_BYTES")
  for (const language of ["C", "CXX"]) {
    expect(text).toContain(`set(CMAKE_EXECUTABLE_SUFFIX_${language} ".wasm")`)
    expect(text).toContain(`set(CMAKE_${language}_LINKER_DEPFILE_SUPPORTED OFF)`)
  }
})

test.skipIf(!hasCmake331())(
  "WAFFLE_MAX_MEMORY preserves target defaults, applies valid overrides and rejects bad values",
  () => {
    const root = mkdtempSync(join(tmpdir(), "waffle-cmake-maxmem-"))
    try {
      const singleDefault = probeToolchain(root, "single-default", [])
      expect(singleDefault.status).toBe(0)
      expect(singleDefault.stdout).toContain("-Wl,--max-memory=268435456")

      const threadsDefault = probeToolchain(root, "threads-default", [
        "-DWAFFLE_TARGET=wasm32-wasip1-threads",
      ])
      expect(threadsDefault.status).toBe(0)
      expect(threadsDefault.stdout).toContain(
        "-Wl,--import-memory,--export-memory,--max-memory=33554432",
      )

      const singleOverride = probeToolchain(root, "single-override", [
        "-DWAFFLE_MAX_MEMORY=67108864",
      ])
      expect(singleOverride.status).toBe(0)
      expect(singleOverride.stdout).toContain("-Wl,--max-memory=67108864")

      const threadsOverride = probeToolchain(root, "threads-override", [
        "-DWAFFLE_TARGET=wasm32-wasip1-threads",
        "-DWAFFLE_MAX_MEMORY=134217728",
      ])
      expect(threadsOverride.status).toBe(0)
      expect(threadsOverride.stdout).toContain(
        "-Wl,--import-memory,--export-memory,--max-memory=134217728",
      )

      for (const [label, value, expectedMessage] of [
        ["zero", "0", "WAFFLE_MAX_MEMORY must be a positive multiple of 65536"],
        ["negative", "-65536", "WAFFLE_MAX_MEMORY must be a positive multiple of 65536"],
        ["unaligned", "65537", "WAFFLE_MAX_MEMORY must be a positive multiple of 65536"],
        ["non-numeric", "64MiB", "WAFFLE_MAX_MEMORY must be a positive multiple of 65536"],
        ["overflow", "4295032832", "WAFFLE_MAX_MEMORY must not exceed 4294967296"],
      ] as const) {
        const result = probeToolchain(root, `invalid-${label}`, [`-DWAFFLE_MAX_MEMORY=${value}`])
        expect(result.status).not.toBe(0)
        expect(result.stderr).toContain(expectedMessage)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(!hasCmake331())("a build directory rejects a changed target or exception mode", () => {
  const root = mkdtempSync(join(tmpdir(), "waffle-cmake-abi-"))
  try {
    for (const change of ["-DWAFFLE_EXCEPTIONS=OFF", "-DWAFFLE_TARGET=wasm32-wasip1-threads"]) {
      const build = change.slice(2)
      expect(probeToolchain(root, build, []).status).toBe(0)
      expect(probeToolchain(root, build, ["-DWAFFLE_EXCEPTIONS=ON"]).status).toBe(0)
      const result = probeToolchain(root, build, [change])
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain(
        "This build directory was configured for wasm32-wasip1 -fwasm-exceptions",
      )
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
