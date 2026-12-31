import GithubSlugger from "github-slugger"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

const readme = "README.md"
const index = join("docs", readme)
const guides = [readme, "CONTRIBUTING.md", "AGENTS.md"]
const internalText =
  /(?<![\w./-])\/(?:Users|home)\/[\w.-]+|(?<![\w./-])\/work\/(?:projects|worktrees|reports|heavy-runner)(?![\w-]|\.\w)|\(owner,\s+\d{4}-|\b(?:heavy-job\s+queue|C4D2|on\s+the\s+Mac|the\s+owner\s+selected|owner's\s+choice|owner-approved|managing\s+chat|reserved\s+Mac|heavy[- ]runner|machine-fleet|the\s+owner's\s+(?:PC|machine|Mac))\b/gi
const external = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i

function parsePage(source: string) {
  const slugger = new GithubSlugger()
  const headings = new Set<string>()
  const links = new Set<string>()
  Bun.markdown.render(source, {
    heading(text) {
      headings.add(slugger.slug(text))
      return ""
    },
    link(text, { href }) {
      if (!external.test(href)) links.add(href)
      return text
    },
    image(_, { src }) {
      if (!external.test(src)) links.add(src)
      return ""
    },
  })
  return { headings, links }
}

function destination(from: string, href: string) {
  if (!href || href === "#") return undefined
  const hash = href.indexOf("#")
  const path = (hash < 0 ? href : href.slice(0, hash)).split("?")[0]!
  try {
    const file = decodeURIComponent(path)
    if (file.includes("\0")) return undefined
    const anchor = hash < 0 ? "" : decodeURIComponent(href.slice(hash + 1))
    if (file.startsWith("/")) return { path: file.slice(1), anchor }
    return { path: file ? join(dirname(from), file) : from, anchor }
  } catch {
    return undefined
  }
}

function isPrivate(path: string) {
  return /^plans(?:[\\/]|$)/.test(path)
}

function resolveLink(root: string, from: string, href: string) {
  const target = destination(from, href)
  if (!target) return undefined
  let file = resolve(root, target.path)
  if (file !== root && !file.startsWith(root + sep)) return undefined
  const stat = statSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (stat.isDirectory()) {
    const entry = join(file, readme)
    if (statSync(entry, { throwIfNoEntry: false })?.isFile()) file = entry
    else if (target.anchor) return undefined
  }
  const actual = realpathSync(file)
  if (actual !== root && !actual.startsWith(root + sep)) return undefined
  const path = relative(root, file)
  if (isPrivate(path) || isPrivate(relative(root, actual))) return undefined
  return { path, anchor: target.anchor }
}

type Page = ReturnType<typeof parsePage>

function checkLinks(
  root: string,
  pages: ReadonlyMap<string, Page>,
  from: string,
  errors: string[],
) {
  const targets = new Set<string>()
  for (const href of pages.get(from)!.links) {
    const target = resolveLink(root, from, href)
    if (!target) {
      errors.push(`${from}: broken link "${href}"`)
      continue
    }
    const { path, anchor } = target
    targets.add(path)
    if (!anchor || !/\.md$/i.test(path)) continue
    const linked = pages.get(path) ?? parsePage(readFileSync(join(root, path), "utf8"))
    if (!linked.headings.has(anchor)) errors.push(`${from}: missing heading "${href}"`)
  }
  return targets
}

function reachablePages(graph: ReadonlyMap<string, ReadonlySet<string>>) {
  const reachable = new Set([index])
  // GitHub shows a directory listing when there is no README.
  const listings = new Map<string, string[]>()
  for (const path of graph.keys()) {
    const directory = dirname(path)
    const children = listings.get(directory) ?? []
    children.push(path)
    listings.set(directory, children)
  }
  for (const path of reachable) {
    const links = graph.get(path) ?? listings.get(path)
    if (!links) continue
    for (const link of links) reachable.add(link)
  }
  return reachable
}

export function checkDocs(directory: string): string[] {
  const root = realpathSync(directory)
  const markdown = (pattern: string) =>
    Array.from(new Bun.Glob(pattern).scanSync({ cwd: root, dot: true })).toSorted()
  const docs = markdown("docs/**/*.md")
  const plans = markdown("plans/**/*.md")
  const pages = new Map<string, Page>()
  const errors: string[] = []
  const read = (path: string) => {
    const source = readFileSync(join(root, path), "utf8")
    for (const match of source.matchAll(internalText)) {
      const line = source.slice(0, match.index).split("\n").length
      errors.push(`${path}:${line}: internal text "${match[0]}"`)
    }
    return source
  }
  for (const path of guides.filter((guide) => existsSync(join(root, guide))).concat(docs)) {
    pages.set(path, parsePage(read(path)))
  }
  for (const path of plans) read(path)

  if (!pages.has(index)) errors.push(`Missing ${index}`)
  const graph = new Map<string, Set<string>>()
  for (const from of pages.keys()) graph.set(from, checkLinks(root, pages, from, errors))
  const reachable = reachablePages(graph)
  for (const path of docs) {
    if (!reachable.has(path)) errors.push(`${path}: unreachable from ${index}`)
  }
  return errors
}

if (import.meta.main) {
  const errors = checkDocs(resolve(import.meta.dir, "../../.."))
  for (const error of errors) console.error(error)
  if (errors.length) process.exitCode = 1
}
