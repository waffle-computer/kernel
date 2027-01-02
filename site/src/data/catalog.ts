import { BUILD_RECIPES_URL, GITHUB, PROJECTS } from "../home"
import relay from "../../../packages/waffle-relay/package.json"

export const programRelease = "programs-v0.0.45"
export const catalogUrl = `https://packages.waffleos.dev/v1/program-releases/${programRelease}/catalog.json`
const recipes = `${BUILD_RECIPES_URL}/tree/${programRelease}`

// 46 coreutils + 2 ripgrep, built in waffle-computer/build-recipes.
export const baseCount = 48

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
    href: family ? `${recipes}/packages/${family}` : recipes,
  }
}

// Program recipes live in waffle-computer/build-recipes and publish waffle-program-release/7
// releases to packages.waffleos.dev. Archives carry full third-party notices.
const packages: readonly Entry[] = [
  recipe(
    Group.Base,
    "baseFamilies",
    undefined,
    "Permissive",
    `${baseCount} commands from coreutils and ripgrep`,
  ),
  recipe(
    Group.Base,
    "@waffle-os/coreutils",
    "coreutils",
    "MIT AND X11-distribute-modifications-variant",
    "Unix utilities including threaded dd",
  ),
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
  recipe(
    Group.Wasi,
    "@waffle-os/findutils",
    "findutils",
    "MIT AND GPL-3.0-or-later",
    "GNU find and xargs",
  ),
  recipe(Group.Wasi, "@waffle-os/grep", "grep", "MIT AND GPL-3.0-or-later", "GNU grep with PCRE2"),
  recipe(Group.Wasi, "@waffle-os/xan", "xan", "GPL-3.0-or-later", "Query and transform CSV files"),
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
  ["CPython 3.15.2", "Interpreter with a separate standard library archive"],
  ["dash", "Unmodified shell with continuation fork"],
  ["yaml-cpp 0.9.0", "C++20 build with Wasm exceptions"],
  ["weston-simple-shm", "Wayland SDK build fixture only"],
  ["Base families", `${baseCount} commands including rg and dd`],
] as const
