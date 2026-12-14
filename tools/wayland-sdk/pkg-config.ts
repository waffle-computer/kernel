import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { WasiTarget } from "../wasi-libc-install.ts"
import { headers, output } from "./sources.ts"

export const library = {
  client: "wayland-client",
  cursor: "wayland-cursor",
  keyboard: "xkbcommon",
} as const

export function writePackages(target: WasiTarget, waylandVersion: string, xkbVersion: string) {
  const dir = join(output, target)
  const path = join(dir, "pkgconfig")
  const prefix = output.replaceAll(" ", "\\ ")
  mkdirSync(path, { recursive: true })
  for (const name of Object.values(library)) {
    const version = name === library.keyboard ? xkbVersion : waylandVersion
    const dependency = name === library.cursor ? "Requires.private: " + library.client + "\n" : ""
    const ffi = name === library.client ? " -lffi" : ""
    writeFileSync(
      join(path, name + ".pc"),
      `prefix=${prefix}
libdir=\${prefix}/${target}
includedir=\${prefix}/include

Name: ${name}
Description: Static ${name} for ${target}
Version: ${version}
${dependency}Libs: -L\${libdir} -l${name}${ffi}
Cflags: -I\${includedir}
`,
    )
  }

  // The scanner already requires pkg-config. Exclude the host's search path
  // so a missing SDK package or dependency cannot resolve to a native library.
  function query(...args: string[]) {
    return execFileSync("pkg-config", args, {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        PKG_CONFIG_ALLOW_CROSS: "1",
        PKG_CONFIG_PATH: path,
        PKG_CONFIG_LIBDIR: path,
      },
    }).trim()
  }
  function flags(...args: string[]) {
    return query(...args)
      .split(/(?<!\\)\s+/)
      .map((arg) => arg.replaceAll("\\ ", " "))
  }
  const { client, cursor, keyboard } = library
  const packages = Object.values(library)
  const versions = query("--modversion", ...packages).split(/\s+/)
  assert.deepEqual(versions, [waylandVersion, waylandVersion, xkbVersion])
  assert.deepEqual(
    new Set(flags("--cflags", "--libs", "--static", ...packages)),
    new Set(["-I" + headers, "-L" + dir, "-l" + client, "-lffi", "-l" + cursor, "-l" + keyboard]),
  )
  assert.equal(query("--libs-only-l", cursor), "-l" + cursor)
  function staticLibs(name: string, dependencies: readonly string[] = []) {
    assert.deepEqual(flags("--cflags", name), ["-I" + headers])
    const libs = flags("--libs", "--static", name)
    // Some pkg-config versions repeat -L for private dependencies.
    assert.equal(libs[0], "-L" + dir)
    assert.deepEqual(
      libs.filter((flag) => flag !== libs[0]),
      ["-l" + name].concat(dependencies),
    )
    return libs
  }
  return {
    client: staticLibs(client, ["-lffi"]),
    cursor: staticLibs(cursor, ["-l" + client, "-lffi"]),
    keyboard: staticLibs(keyboard),
  }
}
