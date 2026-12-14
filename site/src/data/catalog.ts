import { GITHUB, PROJECTS } from "../home"
import base from "../../../packages/base/package.json"
import coreutils from "../../../packages/coreutils/package.json"
import findutils from "../../../packages/findutils/package.json"
import grep from "../../../packages/grep/package.json"
import ripgrep from "../../../packages/ripgrep/package.json"
import sed from "../../../packages/sed/package.json"
import gitWasi from "../../../packages/git-wasi/package.json"
import python from "../../../packages/python/package.json"
import awk from "../../../packages/awk/package.json"
import jq from "../../../packages/jq/package.json"
import tar from "../../../packages/tar/package.json"
import diffutils from "../../../packages/diffutils/package.json"
import git from "../../../packages/git/package.json"
import relay from "../../../packages/waffle-relay/package.json"
import utilities from "../../../packages/coreutils/package-artifacts.json"
import searches from "../../../packages/findutils/package-artifacts.json"
import patterns from "../../../packages/grep/package-artifacts.json"
import recursive from "../../../packages/ripgrep/package-artifacts.json"
import edits from "../../../packages/sed/package-artifacts.json"

const commands = [utilities, searches, patterns, recursive, edits]
export const baseCount = commands.flatMap(({ files }) =>
  files.filter((file) => file.endsWith(".wasm")),
).length

export const groups = {
  base: `Base · ${baseCount} commands`,
  wasi: "Opt-in WASI",
  host: "Host & script",
  infra: "Infrastructure",
  projects: "Built on Waffle",
} as const
type Entry = {
  name: string
  note: string
  license: string
  href: string
  group: keyof typeof groups
}

type Manifest = { name: string; repository: { directory: string }; license?: string }
function entry(group: Entry["group"], pkg: Manifest, note: string, fallback?: string): Entry {
  const license = pkg.license ?? fallback
  if (!license) throw new Error(`Missing package license for ${pkg.name}`)
  return {
    name: pkg.name,
    license,
    note,
    group,
    href: `${GITHUB}/tree/main/${pkg.repository.directory}`,
  }
}

// SPDX for the package itself. Where the manifest omits it, use the package's
// LICENSE (LICENSE.integration for ripgrep). Archives carry additional notices.
const packages = [
  entry("base", base, `${baseCount} commands with permissive dependencies`, "MIT"),
  entry("base", coreutils, "Unix utilities including threaded dd"),
  entry("base", findutils, "Find paths and pass arguments with xargs"),
  entry("base", grep, "FreeBSD grep"),
  entry("base", ripgrep, "Recursive search with rg", "MIT"),
  entry("base", sed, "Stream editing with uutils sed"),
  entry("wasi", gitWasi, "Git 2.56.0 with fork-to-exec"),
  entry("wasi", python, "CPython 3.15.2 and its standard library", "MIT AND PSF-2.0"),
  entry("wasi", awk, "One True Awk", "LicenseRef-Lucent-One-True-Awk"),
  entry("wasi", jq, "jq 1.8.2 with Oniguruma", "MIT"),
  entry("wasi", tar, "bsdtar with gzip support"),
  entry("wasi", diffutils, "GNU diff and cmp"),
  entry("host", git, "Git script using isomorphic-git"),
  entry("infra", relay, "Relay client for outbound connections"),
]
const projectNotes = {
  "Waffle OS": "Persistent browser workspace and shell",
  "Bash Web": "Interactive shell with job control",
  "Bun in the browser": "TypeScript, tests and development servers",
  Sprockt: "Browser IDE with previews",
}
const projects = (Object.keys(PROJECTS) as (keyof typeof PROJECTS)[]).map((name): Entry => ({
  name,
  href: PROJECTS[name],
  note: projectNotes[name],
  license: name === "Waffle OS" ? "See repository" : "MIT",
  group: "projects",
}))
export const catalog = packages.concat(projects)
export const workloads = [
  ["Git 2.56.0", "Upstream Git in @waffle-os/git-wasi"],
  ["CPython 3.15.2", "One archive with the standard library and os.fork()"],
  ["dash", "Unmodified shell with continuation fork"],
  ["yaml-cpp 0.9.0", "C++20 build with Wasm exceptions"],
  ["weston-simple-shm", "Wayland client with shared pixels"],
  ["@waffle-os/base", `${baseCount} commands including grep, rg and dd`],
] as const
