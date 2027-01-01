// Go programs that see and keep the rights of files: the official toolchain, and an overlay that
// replaces six files of its standard library while it compiles. See README.md.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { delimiter, dirname, join, resolve } from "node:path"
import { releaseDownload } from "../ci-release-download.ts"

/** One Go release, and the files of its library that the overlay was made for. */
export interface GoPin {
  readonly version: string
  /** The official archives by `${process.platform}-${process.arch}`. */
  readonly archives: Readonly<Record<string, { readonly file: string; readonly sha256: string }>>
  /** SHA-256 of each original by its path in `GOROOT/src`. */
  readonly library: Readonly<Record<string, string>>
}

export const GO_PIN: GoPin = {
  version: "go1.27.5",
  archives: {
    "darwin-arm64": {
      file: "go1.27.5.darwin-arm64.tar.gz",
      sha256: "fc3e42ad253316ca380b8c79650e5949a2070035240bcba14020400eef19d2b0",
    },
    "darwin-x64": {
      file: "go1.27.5.darwin-amd64.tar.gz",
      sha256: "830cfc7aa9cac957f03908131bee2a0e0e5d5b22f1596e2b5dcdd8740e1ee597",
    },
    "linux-arm64": {
      file: "go1.27.5.linux-arm64.tar.gz",
      sha256: "6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb",
    },
    "linux-x64": {
      file: "go1.27.5.linux-amd64.tar.gz",
      sha256: "174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91",
    },
  },
  library: {
    "internal/syscall/unix/at_wasip1.go":
      "868a5e396d581b849050bd3d5ac9a67185aff58f233466999d057261f8ebefe7",
    "os/stat_wasip1.go": "a6aef5a50d684c4d092dc18a64a5a1b3fbf43785f8b999bf3f3d97efc528ca1a",
    "runtime/fds_nonunix.go": "f662698bfb09b33d344c46db013d1cf1b5ebef9a48e4b54a6a2735c199a3c6ee",
    "syscall/fs_wasip1.go": "5cf5a98b3361c2d839e084b183366849cd276c9585620f04cc3c75e35a371448",
    "syscall/syscall_wasip1.go": "2017243455e2f7f62bdd0c36040be61af3989b5d96ab81d115d24228657ed1b1",
    "time/zoneinfo_wasip1.go": "c40d93c1c35037105c24c5c33316b8c45966be401d797053aabc73f92de8729a",
  },
}

/**
 * How many pages a Go program may have at most: 3.75 GiB, for `privateMaximumPages` of
 * `stageProgram`. Go collects garbage late, so a program often has several times what it uses. Only
 * the pages that it takes need memory, because no browser reserves an unshared memory's maximum.
 */
export const GO_MAXIMUM_PAGES = 61_440

/** The changes to the files of `GO_PIN.library`. */
const LIBRARY_PATCH = join(import.meta.dirname, "library.patch")
const DOWNLOADS = "https://go.dev/dl/"
const DOWNLOAD_MS = 600_000
/** What Go calls a file that lists replacements for the files it compiles. */
const OVERLAY_FILE = "overlay.json"
const OVERLAY_FLAG = "-overlay"
const KEY_LENGTH = 16

export interface GoSdk {
  readonly goroot: string
  /** The file for Go's `-overlay`. */
  readonly overlay: string
}

const sha256 = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex")

/** Makes `destination` with everything that `create` writes, or not at all. One that is there stays. */
async function publish(
  destination: string,
  create: (staging: string) => void | Promise<void>,
): Promise<void> {
  if (existsSync(destination)) return
  mkdirSync(dirname(destination), { recursive: true })
  const staging = mkdtempSync(`${destination}.staging-`)
  try {
    await create(staging)
    renameSync(staging, destination)
  } catch (error) {
    // Another build of the same content can be first.
    if (!existsSync(destination)) throw error
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

/** The pinned archive of Go for this computer. A recipe can keep it with its other downloads. */
export function goArchive(): { url: string; sha256: string } {
  const host = `${process.platform}-${process.arch}`
  const archive = GO_PIN.archives[host]
  if (!archive) throw new Error(`No pinned archive of ${GO_PIN.version} for ${host}`)
  return { url: DOWNLOADS + archive.file, sha256: archive.sha256 }
}

async function readArchive(path?: string): Promise<Uint8Array> {
  const { url, sha256: expected } = goArchive()
  if (path === undefined) {
    const response = await releaseDownload(url, {
      expectedSha256: expected,
      timeoutMs: DOWNLOAD_MS,
    })
    if (!response.ok) throw new Error(`Cannot download ${url}: HTTP ${response.status}`)
    return new Uint8Array(await response.arrayBuffer())
  }
  const bytes = readFileSync(path)
  const actual = sha256(bytes)
  if (actual !== expected)
    throw new Error(`${path} isn't ${url}: SHA-256 ${actual}, expected ${expected}`)
  return bytes
}

/** Unpacks the pinned Go below `directory`, once, and prepares its overlay. */
export async function installGo(options: {
  readonly directory: string
  /** A copy of `goArchive()`. Without it the archive is downloaded. */
  readonly archive?: string
}): Promise<GoSdk> {
  const goroot = resolve(options.directory, GO_PIN.version)
  await publish(goroot, async (staging) => {
    const archive = `${staging}.tar.gz`
    try {
      writeFileSync(archive, await readArchive(options.archive))
      execFileSync("tar", ["-xzf", archive, "-C", staging, "--strip-components=1"])
    } finally {
      rmSync(archive, { force: true })
    }
  })
  return overlayGo({ goroot, directory: options.directory })
}

function checkVersion(goroot: string, pin: GoPin): void {
  const file = join(goroot, "VERSION")
  if (!existsSync(file)) throw new Error(`${goroot} has no Go toolchain: ${file} is missing`)
  const version = readFileSync(file, "utf8").split("\n")[0]!.trim()
  if (version === pin.version) return
  throw new Error(
    `Waffle's changes to Go's library are for ${pin.version}, but ${goroot} is ${version}`,
  )
}

function checkLibrary(goroot: string, pin: GoPin): void {
  for (const [path, expected] of Object.entries(pin.library)) {
    const file = join(goroot, "src", path)
    if (!existsSync(file))
      throw new Error(`${file} is missing, which Waffle's changes for ${pin.version} replace`)
    const actual = sha256(readFileSync(file))
    if (actual === expected) continue
    throw new Error(
      `${file} isn't the file of ${pin.version} that Waffle's changes were made for: ` +
        `SHA-256 ${actual}, expected ${expected}`,
    )
  }
}

/**
 * Prepares the overlay for a Go that is there already. Fails for another version than the pinned
 * one, and when one of the originals has other bytes.
 */
export async function overlayGo(options: {
  readonly goroot: string
  readonly directory: string
  readonly pin?: GoPin
  readonly patch?: string
}): Promise<GoSdk> {
  const { pin = GO_PIN, patch = LIBRARY_PATCH } = options
  const goroot = resolve(options.goroot)
  checkVersion(goroot, pin)
  checkLibrary(goroot, pin)
  const paths = Object.keys(pin.library)
  const key = sha256(`${goroot}\0${pin.version}\0${readFileSync(patch, "utf8")}`)
  const directory = resolve(options.directory, `overlay-${key.slice(0, KEY_LENGTH)}`)
  await publish(directory, (staging) => {
    for (const path of paths) {
      mkdirSync(join(staging, dirname(path)), { recursive: true })
      copyFileSync(join(goroot, "src", path), join(staging, path))
    }
    // Inside of a checkout Git would leave out files that it doesn't track.
    const env = { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: dirname(staging) }
    execFileSync("git", ["apply", patch], { cwd: staging, env })
    const Replace = Object.fromEntries(
      paths.map((path) => [join(goroot, "src", path), join(directory, path)]),
    )
    writeFileSync(join(staging, OVERLAY_FILE), `${JSON.stringify({ Replace }, null, 2)}\n`)
  })
  return { goroot, overlay: join(directory, OVERLAY_FILE) }
}

/**
 * The environment in which every `go build`, `go test` and `go list` works for Waffle, also when a
 * Makefile starts it. Keeps the caller's `GOFLAGS`, `GOCACHE`, `GOMODCACHE` and `GOPROXY`.
 */
export function goBuildEnvironment(
  { goroot, overlay }: GoSdk,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const flags = env.GOFLAGS ?? ""
  if (flags.includes(OVERLAY_FLAG))
    throw new Error(`Remove ${OVERLAY_FLAG} from GOFLAGS: Go takes one, and Waffle's is needed`)
  return {
    ...env,
    GOROOT: goroot,
    PATH: [join(goroot, "bin"), env.PATH].filter(Boolean).join(delimiter),
    GOOS: "wasip1",
    GOARCH: "wasm",
    CGO_ENABLED: "0",
    // Neither another toolchain nor the settings of this computer.
    GOTOOLCHAIN: "local",
    GOENV: "off",
    GOWASM: "",
    GOEXPERIMENT: "",
    // Packing needs the names, but not DWARF. The last of two equal flags wins.
    GOFLAGS: ["-trimpath", "-buildvcs=false", "-ldflags=-w", flags, `"${OVERLAY_FLAG}=${overlay}"`]
      .filter(Boolean)
      .join(" "),
  }
}
