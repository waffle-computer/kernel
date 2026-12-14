import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { basename, join, resolve } from "node:path"
import { releaseDownload } from "../ci-release-download.ts"
import pins from "./sources.json"

export const root = resolve(import.meta.dir, "../..")
export const output = join(root, ".build/wayland-sdk")
export const headers = join(output, "include")
export const wayland = join(output, "wayland")
export const xkbcommon = join(output, "libxkbcommon")
export const weston = join(output, "weston")

async function extract([name, { url, sha256 }]: [string, { url: string; sha256: string }]) {
  const archive = join(output, sha256 + ".tar.gz")
  if (
    !existsSync(archive) ||
    createHash("sha256").update(readFileSync(archive)).digest("hex") !== sha256
  ) {
    const response = await releaseDownload(url, { expectedSha256: sha256 })
    assert.ok(response.ok, url + ": HTTP " + response.status)
    writeFileSync(archive, new Uint8Array(await response.arrayBuffer()))
  }
  const path = join(output, name)
  rmSync(path, { recursive: true, force: true })
  mkdirSync(path)
  execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", path])
}

function projectVersion(meson: string) {
  const version = meson.match(/^\s*version: '(\d+\.\d+\.\d+(?:-[\w.]+)?)'/m)
  assert.ok(version)
  return version[1]
}

function prepareKeyboard() {
  const src = join(xkbcommon, "include/xkbcommon")
  const dest = join(headers, "xkbcommon")
  mkdirSync(dest, { recursive: true })
  for (const name of readdirSync(src))
    if (name.endsWith(".h")) copyFileSync(join(src, name), join(dest, name))

  // Follow the pinned Meson list, choosing the checked-in parser implementation.
  const meson = readFileSync(join(xkbcommon, "meson.build"), "utf8")
  const list = meson.match(/libxkbcommon_sources = \[([\s\S]*?)\n\]/)
  assert.ok(list)
  const files = list[1].replace("parser_files,", "'src/xkbcomp/parser.c',")
  const sources = Array.from(files.matchAll(/^\s*'(src\/[\w/-]+\.c)',/gm), ([, file]) =>
    join(xkbcommon, file),
  )
  assert.equal(new Set(sources).size, 39)
  return { sources, version: projectVersion(meson) }
}

function scanner(version: string) {
  const src = join(wayland, "src")
  const [major, minor, micro] = version.split(".")
  const header = readFileSync(join(src, "wayland-version.h.in"), "utf8")
    .replace("@WAYLAND_VERSION_MAJOR@", major)
    .replace("@WAYLAND_VERSION_MINOR@", minor)
    .replace("@WAYLAND_VERSION_MICRO@", micro)
    .replace("@WAYLAND_VERSION@", version)
  writeFileSync(join(headers, "wayland-version.h"), header)
  const tool = join(output, "wayland-scanner")
  const expat = execFileSync("pkg-config", ["--cflags", "--libs", "expat"], { encoding: "utf8" })
    .trim()
    .split(/\s+/)
  if (spawnSync("pkg-config", ["--atleast-version=2.9.0", "expat"]).status === 0)
    expat.push("-DHAVE_EXPAT_64BIT_API=1")
  execFileSync(
    "cc",
    [
      "-O2",
      "-DHAVE_STRNDUP=1",
      "-I" + headers,
      join(src, "scanner.c"),
      join(src, "wayland-util.c"),
      "-o",
      tool,
    ].concat(expat),
    { stdio: "inherit" },
  )
  return tool
}

export async function prepareSources() {
  mkdirSync(headers, { recursive: true })
  await Promise.all(Object.entries(pins).map(extract))
  copyFileSync(join(import.meta.dir, "build-include/config.h"), join(wayland, "config.h"))
  for (const file of [
    "src/wayland-client.h",
    "src/wayland-client-core.h",
    "src/wayland-util.h",
    "cursor/wayland-cursor.h",
  ])
    copyFileSync(join(wayland, file), join(headers, basename(file)))
  const keyboard = prepareKeyboard()
  const version = projectVersion(readFileSync(join(wayland, "meson.build"), "utf8"))
  const tool = scanner(version)
  const core = join(wayland, "protocol/wayland.xml")
  const xdg = join(output, "wayland-protocols/stable/xdg-shell/xdg-shell.xml")
  execFileSync(tool, ["client-header", core, join(headers, "wayland-client-protocol.h")])
  execFileSync(tool, ["public-code", core, join(output, "wayland-protocol.c")])
  execFileSync(tool, ["client-header", xdg, join(headers, "xdg-shell-client-protocol.h")])
  execFileSync(tool, ["private-code", xdg, join(output, "xdg-shell-client-protocol.c")])
  for (const file of ["config.h", "sys/epoll.h", "xkbcommon/config.h"])
    assert.ok(!existsSync(join(headers, file)), "private SDK header: " + file)
  return { version, keyboard }
}
