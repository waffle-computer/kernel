import GithubSlugger from "github-slugger"
import { readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { parseArgs } from "node:util"

const readme = "README.md"
const index = join("docs", readme)
const internalText =
  /\/(?:Users|home)\/shaul\b|\b(?:heavy-job\s+queue|C4D2|on\s+the\s+Mac|the\s+owner\s+selected|owner-approved|managing\s+chat|reserved\s+Mac)\b/gi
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

function resolveLink(root: string, from: string, href: string) {
  const target = destination(from, href)
  if (!target) return undefined
  let file = resolve(root, target.path)
  if (file !== root && !file.startsWith(root + sep)) return undefined
  const stat = statSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (stat.isDirectory() && target.anchor) {
    file = join(file, readme)
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined
  }
  const actual = realpathSync(file)
  if (actual !== root && !actual.startsWith(root + sep)) return undefined
  return { path: relative(root, file), anchor: target.anchor }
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

export function checkDocs(directory: string, checkOrphans = false): string[] {
  const root = realpathSync(directory)
  const docs = Array.from(new Bun.Glob("docs/**/*.md").scanSync({ cwd: root, dot: true }))
  docs.sort()
  const pages = new Map<string, Page>()
  const errors: string[] = []
  for (const path of [readme].concat(docs)) {
    const source = readFileSync(join(root, path), "utf8")
    for (const match of source.matchAll(internalText)) {
      const line = source.slice(0, match.index).split("\n").length
      errors.push(`${path}:${line}: internal text "${match[0]}"`)
    }
    pages.set(path, parsePage(source))
  }

  if (!pages.has(index)) errors.push(`Missing ${index}`)
  for (const from of pages.keys()) {
    const targets = checkLinks(root, pages, from, errors)
    if (!checkOrphans || from !== index) continue
    for (const path of docs) {
      if (path !== index && !targets.has(path)) errors.push(`${path}: missing from ${index}`)
    }
  }
  return errors
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { "check-orphans": { type: "boolean" } } })
  const errors = checkDocs(resolve(import.meta.dir, "../../.."), values["check-orphans"])
  for (const error of errors) console.error(error)
  if (errors.length) process.exitCode = 1
}
