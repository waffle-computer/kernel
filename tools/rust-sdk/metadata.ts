import { cargo, type Project } from "./cargo.ts"
import type { Selection } from "./options.ts"
import { acceptsLibc, libcVersion } from "./requirements.ts"

const registry = "registry+https://github.com/rust-lang/crates.io-index"
const libc = "libc"
const kind = { dev: "dev", build: "build", macro: "proc-macro" } as const
interface Kind {
  kind: string | null
  target: string | null
}
interface Dependency extends Kind {
  name: string
  optional: boolean
  rename: string | null
  req: string
  source: string | null
}
interface Package {
  id: string
  name: string
  version: string
  features: Record<string, string[]>
  source: string | null
  dependencies: Dependency[]
  targets: { kind: string[] }[]
}
interface Edge {
  pkg: string
  name: string
  dep_kinds: Kind[]
}
interface Metadata {
  packages: Package[]
  workspace_members: string[]
  workspace_default_members: string[]
  resolve: { nodes: { id: string; deps: Edge[] }[] }
}

function matches(pkg: Package, spec: string) {
  return (
    pkg.id === spec || spec === `${pkg.name}@${pkg.version}` || new Bun.Glob(spec).match(pkg.name)
  )
}

function roots(data: Metadata, options: Selection) {
  const { packages, exclude, workspace } = options
  const members = new Set(data.workspace_members)
  return data.packages.filter((pkg) => {
    if (!members.has(pkg.id) || exclude.some((spec) => matches(pkg, spec))) return false
    if (workspace) return true
    if (packages.length) return packages.some((spec) => matches(pkg, spec))
    return data.workspace_default_members.includes(pkg.id)
  })
}

async function metadata(project: Project, args: string[]): Promise<Metadata> {
  return JSON.parse(
    await cargo(
      project,
      ["-Zjson-target-spec", "metadata", "--format-version=1"].concat(project.options.common, args),
    ),
  )
}

async function featureArgs(project: Project) {
  const { features, workspace } = project.options
  if (!features.length) return []
  if (workspace) return ["--features", features.join(",")]
  const selected = roots(await metadata(project, ["--no-deps"]), project.options)
  const qualified = features.flatMap((feature) => {
    if (feature.includes("/")) return [feature]
    const defining = selected.filter((pkg) => Object.hasOwn(pkg.features, feature))
    if (!defining.length) throw new Error(`No selected package defines feature ${feature}`)
    return defining.map((pkg) => `${pkg.name}/${feature}`)
  })
  return ["--features", qualified.join(",")]
}

function checkBinding(parent: Package, child: Package, edge: Edge, active: Kind) {
  const deps = parent.dependencies.filter(
    (dep) =>
      dep.name === libc &&
      (dep.rename ?? dep.name).replaceAll("-", "_") === edge.name &&
      dep.kind === active.kind &&
      dep.target === active.target,
  )
  if (!deps.length) throw new Error(`Cannot identify ${parent.name}'s libc requirement`)
  for (const dep of deps) {
    const label = `${parent.name} requires libc ${dep.req}`
    if (child.source !== registry || dep.source !== registry)
      throw new Error(`${label} from a conflicting source. Use crates.io.`)
    if (!acceptsLibc(dep.req))
      throw new Error(`${label}. Select a version compatible with ${libcVersion}.`)
    if (child.dependencies.some((item) => item.kind !== kind.dev && !item.optional))
      throw new Error(`${label} with a different dependency graph`)
    if (child.version !== libcVersion)
      console.error(`${label}. Using ${libcVersion} instead of locked ${child.version}.`)
  }
}

interface Platform {
  matches: Project["platforms"]["guest"]
  seen: Set<string>
}

interface Visit {
  platform: Platform
  id: string
  dev: boolean
}

function graph(data: Metadata, project: Project) {
  const guest: Platform = { matches: project.platforms.guest, seen: new Set() }
  const host: Platform = { matches: project.platforms.host, seen: new Set() }
  const pending: Visit[] = roots(data, project.options).map((pkg) => ({
    id: pkg.id,
    platform: isMacro(pkg) ? host : guest,
    dev: project.options.development,
  }))
  if (!pending.length) throw new Error("No matching workspace packages")
  return {
    packages: new Map(data.packages.map((pkg) => [pkg.id, pkg])),
    nodes: new Map(data.resolve.nodes.map((node) => [node.id, node.deps])),
    host,
    pending,
  }
}
type Graph = ReturnType<typeof graph>

function isMacro(pkg: Package) {
  return pkg.targets.some((target) => target.kind.includes(kind.macro))
}

// A target condition belongs to the parent. Only after it matches do build
// dependencies and procedural macros switch to the host for their own edges.
function follow(graph: Graph, item: Visit, parent: Package, edge: Edge) {
  const child = graph.packages.get(edge.pkg)
  if (!child) throw new Error(`Unknown Cargo dependency ${edge.pkg}`)
  let binding = false
  for (const active of edge.dep_kinds) {
    if (active.kind === kind.dev && !item.dev) continue
    if (!item.platform.matches(active.target)) continue
    if (child.name === libc) checkBinding(parent, child, edge, active)
    binding ||= child.name === libc
    const platform = active.kind === kind.build || isMacro(child) ? graph.host : item.platform
    graph.pending.push({ platform, id: edge.pkg, dev: false })
  }
  return binding
}

function visit(graph: Graph, item: Visit) {
  const { id, platform } = item
  if (platform.seen.has(id)) return false
  platform.seen.add(id)
  const parent = graph.packages.get(id)
  const deps = graph.nodes.get(id)
  if (!parent || !deps) throw new Error(`Incomplete Cargo metadata for ${id}`)
  let binding = false
  for (const edge of deps) {
    if (follow(graph, item, parent, edge)) binding = true
  }
  return binding
}

export async function libcOverride(project: Project) {
  const flags = await featureArgs(project)
  const data = await metadata(
    project,
    flags.concat("--filter-platform", project.spec, "--filter-platform", project.sdk.host),
  )
  const dependencies = graph(data, project)
  let binding = false
  for (const item of dependencies.pending) {
    if (visit(dependencies, item)) binding = true
  }
  return binding ? ["--config", `paths=[${JSON.stringify(project.sdk.libc)}]`] : []
}
