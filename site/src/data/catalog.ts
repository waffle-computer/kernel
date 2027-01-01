import { BUILD_RECIPES_URL, GITHUB, PROJECTS } from "../home"
import relay from "../../../packages/waffle-relay/package.json"

// 46 coreutils + 2 findutils + grep + 2 ripgrep, built in waffle-computer/build-recipes.
export const baseCount = 51

const Group = {
  Base: "base",
  Wasi: "wasi",
  Infra: "infra",
  Projects: "projects",
} as const

type GroupKey = (typeof Group)[keyof typeof Group]

export const groups: Record<GroupKey, string> = {
  [Group.Base]: `Base · ${baseCount} commands`,
  [Group.Wasi]: "Opt-in WASI",
  [Group.Infra]: "Infrastructure",
  [Group.Projects]: "Built on Waffle",
}
type Entry = {
  name: string
  note: string
  license: string
  href: string
  group: GroupKey
}

function recipe(
  group: typeof Group.Base | typeof Group.Wasi,
  name: string,
  family: string | undefined,
  license: string,
  note: string,
): Entry {
  return {
    name,
    license,
    note,
    group,
    href: family ? `${BUILD_RECIPES_URL}/tree/main/packages/${family}` : BUILD_RECIPES_URL,
  }
}

// Program recipes live in waffle-computer/build-recipes and publish waffle-program-release/7
// releases to packages.waffleos.dev. Archives carry full third-party notices.
const packages: readonly Entry[] = [
  recipe(
    Group.Base,
    "@waffle-os/base",
    undefined,
    "MIT",
    `${baseCount} commands with permissive dependencies`,
  ),
  recipe(
    Group.Base,
    "@waffle-os/coreutils",
    "coreutils",
    "MIT AND X11-distribute-modifications-variant",
    "Unix utilities including threaded dd",
  ),
  recipe(
    Group.Base,
    "@waffle-os/findutils",
    "findutils",
    "MIT",
    "Find paths and pass arguments with xargs",
  ),
  recipe(Group.Base, "@waffle-os/grep", "grep", "MIT AND BSD-2-Clause", "FreeBSD grep"),
  recipe(Group.Base, "@waffle-os/ripgrep", "ripgrep", "MIT", "Recursive search with rg"),
  recipe(Group.Wasi, "@waffle-os/git-wasi", "git-wasi", "GPL-2.0-only", "Git 2.56.0 for WASI"),
  recipe(
    Group.Wasi,
    "@waffle-os/python",
    "python",
    "MIT AND PSF-2.0",
    "CPython 3.15.2 and its standard library",
  ),
  recipe(Group.Wasi, "@waffle-os/awk", "awk", "LicenseRef-Lucent-One-True-Awk", "One True Awk"),
  recipe(Group.Wasi, "@waffle-os/jq", "jq", "MIT", "jq 1.8.2 with Oniguruma"),
  recipe(Group.Wasi, "@waffle-os/tar", "tar", "MIT", "bsdtar with gzip support"),
  recipe(
    Group.Wasi,
    "@waffle-os/diffutils",
    "diffutils",
    "MIT AND GPL-3.0-or-later",
    "GNU diff, cmp, diff3 and sdiff",
  ),
  recipe(
    Group.Wasi,
    "@waffle-os/sed",
    "sed",
    "MIT AND GPL-3.0-or-later",
    "Stream editing with GNU sed",
  ),
  {
    name: relay.name,
    license: relay.license,
    note: "Relay client for outbound connections",
    group: Group.Infra,
    href: `${GITHUB}/tree/main/${relay.repository.directory}`,
  },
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
  group: Group.Projects,
}))
export const catalog = packages.concat(projects)
export const workloads = [
  ["Git 2.56.0", "Upstream Git in @waffle-os/git-wasi"],
  ["CPython 3.15.2", "One archive with the standard library and os.fork()"],
  ["dash", "Unmodified shell with continuation fork"],
  ["yaml-cpp 0.9.0", "C++20 build with Wasm exceptions"],
  ["weston-simple-shm", "Wayland SDK build fixture only"],
  ["@waffle-os/base", `${baseCount} commands including grep, rg and dd`],
] as const
