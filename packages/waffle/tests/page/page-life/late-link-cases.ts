/** Programs that the page brings when somebody looks for them, reached through links. A link behaves as on Linux, whoever brings its target. */
import type { Runtime } from "../../../runtime.ts"
import { Errno, type ErrnoCode, VfsErrnoError } from "../../../vfs/errno.ts"
import { ENV, type PageCase, type Place, textOf } from "../../kernel/page/api/case.ts"

const PREFIX = "/opt/lazy"
const PROGRAM = `${PREFIX}/bin/cat`
const TEXT = "printed by a lazy program\n"
const SCRIPT = "/tmp/script"
/** Any program that prints files. No program of the system has these bytes at a path of ours. */
const CAT_URL = "/programs/cat.wasm"

interface Scene {
  readonly path: string
  /** Where the first link stands, and where it leads. */
  readonly link: readonly [path: string, target: string]
  /** The directory of the program isn't there either. */
  readonly isBare?: boolean
  /** Links that the page brings instead of a program. */
  readonly links?: Readonly<Record<string, string>>
  /** What the page is asked for, one name at a time. */
  readonly asked: readonly string[]
  readonly failing?: ErrnoCode
}
const SCENES: Readonly<Record<string, Scene>> = {
  "a relative link": {
    path: "/tmp/cat",
    link: ["/tmp/cat", "../opt/lazy/bin/cat"],
    asked: [PROGRAM],
  },
  "an absolute link": {
    path: "/tmp/cat",
    link: ["/tmp/cat", PROGRAM],
    asked: [PROGRAM],
  },
  "a link whose target's directory is missing too": {
    path: "/tmp/cat",
    link: ["/tmp/cat", PROGRAM],
    isBare: true,
    asked: [PREFIX, `${PREFIX}/bin`, PROGRAM],
  },
  "a link to the directory": {
    path: "/tmp/lazy/cat",
    link: ["/tmp/lazy", `${PREFIX}/bin`],
    asked: [PROGRAM],
  },
  "a link that is brought too": {
    path: "/tmp/cat",
    link: ["/tmp/cat", `${PREFIX}/alias`],
    links: { [`${PREFIX}/alias`]: "bin/cat" },
    asked: [`${PREFIX}/alias`, PROGRAM],
  },
}
/** A folder of the page ends where another file system begins, so each link is made in its own directory. */
async function makeLink({ filesystem }: Runtime, target: string, path: string): Promise<void> {
  const end = path.lastIndexOf("/")
  const folder = await filesystem.root(path.slice(0, end))
  await folder.symlink(target, path.slice(end + 1))
}
/** Answers the names that the page is asked for from now on. */
async function prepare(
  { runtime }: Place,
  { link: [path, target], isBare = false, links = {}, failing }: Scene,
): Promise<string[]> {
  const { filesystem } = runtime
  const program = new Uint8Array(await (await fetch(CAT_URL)).arrayBuffer())
  if (!isBare) await filesystem.mkdirp(`${PREFIX}/bin`)
  await makeLink(runtime, target, path)
  await filesystem.writeFile("/tmp/text", TEXT)
  await filesystem.writeFile(SCRIPT, new TextEncoder().encode("#!/tmp/cat\n"), { mode: 0o755 })
  const asked: string[] = []
  filesystem.registerLazyPaths({ prefixes: [PREFIX] }, async (path) => {
    asked.push(path)
    if (failing !== undefined) throw new VfsErrnoError(failing, "not for this test")
    const next = links[path]
    if (next) return makeLink(runtime, next, path)
    if (path === PROGRAM) return filesystem.writeFile(path, program, { mode: 0o755 })
    if (PROGRAM.startsWith(`${path}/`)) return void (await filesystem.mkdirp(path))
  })
  return asked
}
async function run(runtime: Runtime, path: string, ...args: string[]): Promise<string> {
  const { exit, stdout } = await runtime.run(path, args, { env: ENV })
  return exit?.code === 0 ? textOf(stdout.bytes) : JSON.stringify(exit)
}
const throughLinks = Object.entries(SCENES).flatMap(([name, scene]): PageCase[] => [
  {
    name: `the page runs a program that it brings through ${name}`,
    right: [TEXT, scene.asked],
    async got(place) {
      const asked = await prepare(place, scene)
      return [await run(place.runtime, scene.path, "/tmp/text"), asked]
    },
  },
  {
    name: `a shell finds and runs such a program through ${name}, and asks for it once`,
    right: ["may run\n", scene.asked, TEXT, scene.asked.length],
    async got(place) {
      const asked = await prepare(place, scene)
      const { out: found } = await place.sh(`test -x ${scene.path} && echo may run`)
      const first = Array.from(asked)
      return [found, first, (await place.sh(`${scene.path} /tmp/text`)).out, asked.length]
    },
  },
])
/** Failures of the page reach the program that asked. */
const failing = (
  [
    ["ENOENT", Errno.ENOENT, "No such file or directory"],
    ["EIO", Errno.EIO, "I/O error"],
  ] as const
).map(([code, errno, words]): PageCase => ({
  name: `a program hears ${code} when the page's loader fails with it, after one call`,
  right: [true, [PROGRAM]],
  async got(place) {
    const asked = await prepare(place, { ...SCENES["an absolute link"]!, failing: errno })
    const { err } = await place.sh("cat /tmp/cat")
    return [err.includes(words) || err, asked]
  },
}))

const SEEDS = 12
const NAMES = 6
/** Small numbers that are the same in every run. */
function numbers(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return (state >>> 16) % below
  }
}
interface Tree {
  /** Path below the tree's root, and where the link leads. */
  readonly links: Readonly<Record<string, string>>
  readonly files: readonly string[]
}
/** Directories `a` and `b` with files and links between them, some of which lead in circles or nowhere. */
function treeOf(seed: number): Tree {
  const next = numbers(seed)
  const links: Record<string, string> = {}
  const files: string[] = []
  const paths = ["a", "b"].flatMap((directory) =>
    Array.from({ length: NAMES }, (_, at) => `${directory}/${at}`),
  )
  const other = (): string => paths[next(paths.length)]!
  const targets = [
    (): string => `../${other()}`,
    (): string => `../${other()}/${next(NAMES)}`,
    (): string => `../${next(2) === 0 ? "a" : "b"}`,
    (): string => `../nowhere/${next(NAMES)}`,
  ]
  for (const path of paths) {
    if (next(3) === 0) files.push(path)
    else links[path] = targets[next(targets.length)]!()
  }
  return { links, files }
}
const read = (root: string): string =>
  `for d in a b; do for n in 0 1 2 3 4 5; do for l in "" /0 /3; do cat ${root}/$d/$n$l 2>/dev/null || echo none; done; done; done`
/** The same tree twice: one is there, and the other one comes name by name. */
async function sameAsWhole(place: Place, seed: number): Promise<string | undefined> {
  const { runtime } = place
  const { filesystem } = runtime
  const { links, files } = treeOf(seed)
  const [whole, lazy] = [`/tmp/whole${seed}`, `/tmp/lazy${seed}`]
  const make = async (tree: string, path: string): Promise<void> => {
    const target = links[path]
    if (target) return makeLink(runtime, target, `${tree}/${path}`)
    if (files.includes(path)) await filesystem.writeFile(`${tree}/${path}`, `${path}\n`)
  }
  for (const directory of ["a", "b"])
    for (const tree of [whole, lazy]) await filesystem.mkdirp(`${tree}/${directory}`)
  for (const path of files.concat(Object.keys(links))) await make(whole, path)
  const asked: string[] = []
  filesystem.registerLazyPaths({ prefixes: [lazy] }, async (path) => {
    asked.push(path)
    await make(lazy, path.slice(lazy.length + 1))
  })
  const wanted = (await place.sh(read(whole))).out
  const got = (await place.sh(read(lazy))).out
  if (got !== wanted) return `tree ${seed}: ${got} instead of ${wanted}`
  // A name that nobody has may be asked for each time. One that is there now was asked for once.
  const twice = files
    .concat(Object.keys(links))
    .filter((path) => asked.filter((one) => one === `${lazy}/${path}`).length > 1)
  return twice.length > 0 ? `tree ${seed}: asked again for ${twice.join(" ")}` : undefined
}

export const lateLinkCases: readonly PageCase[] = throughLinks.concat(failing, [
  {
    name: "a script runs by a program that the page brings through a link",
    right: ["#!/tmp/cat\n", "#!/tmp/cat\n", [PROGRAM]],
    async got(place) {
      const asked = await prepare(place, SCENES["an absolute link"]!)
      const byPage = await run(place.runtime, SCRIPT)
      return [byPage, (await place.sh(SCRIPT)).out, asked]
    },
  },
  {
    name: "a name outside of the prefix asks the page for nothing, and one that it doesn't have is asked for once",
    right: ["none\n", [], "none\n", [`${PREFIX}/bin/none`]],
    async got(place) {
      const asked = await prepare(place, SCENES["an absolute link"]!)
      const { out: outside } = await place.sh("test -e /tmp/none || echo none")
      const before = Array.from(asked)
      const { out: inside } = await place.sh(`test -e ${PREFIX}/bin/none || echo none`)
      return [outside, before, inside, asked]
    },
  },
  {
    name: "random trees of links lead to the same files whether they are there or come name by name",
    right: [],
    async got(place) {
      const wrong: string[] = []
      for (let seed = 1; seed <= SEEDS; seed++) {
        const problem = await sameAsWhole(place, seed)
        if (problem) wrong.push(problem)
      }
      return wrong
    },
  },
])
