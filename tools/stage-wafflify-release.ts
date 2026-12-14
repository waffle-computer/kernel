import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { releaseDownload } from "./ci-release-download.ts"
import { dependencyLicenses } from "./cargo-about.ts"

const root = resolve(import.meta.dir, "..")
const target = "x86_64-unknown-linux-musl"
const archive = `wafflify-${target}.tar.gz`

function build(directory: string) {
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--manifest-path",
      "crates/Cargo.toml",
      "-p",
      "wafflify-cli",
      "--target",
      target,
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        ...process.env,
        CARGO_TARGET_DIR: directory,
        CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER: "rust-lld",
      },
    },
  )
  const binary = join(directory, target, "release/wafflify")
  const elf = execFileSync("readelf", ["-h", "-l", binary], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  })
  assert.match(elf, /Machine:.* X86-64$/m)
  assert.doesNotMatch(elf, /INTERP/)
  return binary
}

async function stage(scratch: string, assets: string) {
  const binary = build(join(scratch, "target"))
  const licenses = await dependencyLicenses(
    scratch,
    join(root, "crates/wafflify-cli"),
    [target],
    releaseDownload,
  )
  assert.match(readFileSync(licenses, "utf8"), /^wasmparser /m)
  copyFileSync(binary, join(scratch, "wafflify"))
  chmodSync(join(scratch, "wafflify"), 0o755)
  copyFileSync(join(root, "LICENSE"), join(scratch, "LICENSE"))
  const tar = archive.slice(0, -".gz".length)
  execFileSync(
    "tar",
    [
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "--mode=u=rwX,go=rX",
      "-cf",
      tar,
      "LICENSE",
      "dependency-licenses.txt",
      "wafflify",
    ],
    { cwd: scratch },
  )
  execFileSync("gzip", ["-n", tar], { cwd: scratch })
  mkdirSync(assets, { recursive: true })
  copyFileSync(join(scratch, archive), join(assets, archive))
  writeFileSync(
    join(assets, archive + ".sha256"),
    execFileSync("sha256sum", [archive], { cwd: assets }),
  )
}

const [out] = process.argv.slice(2)
if (!out) throw new Error("Usage: bun tools/stage-wafflify-release.ts ASSETS")
const scratch = mkdtempSync(join(tmpdir(), "wafflify-release-"))
try {
  await stage(scratch, resolve(out))
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
