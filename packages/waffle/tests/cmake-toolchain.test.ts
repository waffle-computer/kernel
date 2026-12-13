import { expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import manifest from "../package.json" with { type: "json" }

test("the runtime ships one CMake toolchain with all cache inputs forwarded to probes", () => {
  const directory = join(import.meta.dir, "../cmake")
  expect(manifest.files).toContain("cmake")
  const file = "waffle-toolchain.cmake"
  expect(readdirSync(directory)).toEqual([file])
  const text = readFileSync(join(directory, file), "utf8")
  const inputs = [
    "WAFFLE_SDK_PATH",
    "WAFFLE_SYSROOT",
    "WAFFLE_TARGET",
    "WAFFLE_EXCEPTIONS",
    "WAFFLE_PROFILE",
    "WAFFLE_SOCKETS",
    "WAFFLE_LOCKS",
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
