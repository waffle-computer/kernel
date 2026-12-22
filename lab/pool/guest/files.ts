// A read-only tree every Worker holds a copy of. File state is another lab's subject; this is just
// enough for a shell to find and start programs.
import { FileKind } from "../kernel/layout.ts"

export interface Node {
  readonly path: string
  readonly kind: FileKind
  readonly data: Uint8Array
  /** The program behind an executable, as a module number. */
  readonly module: number
}
const EMPTY = new Uint8Array(0)

export class Tree {
  readonly nodes: Node[] = []
  private readonly paths = new Map<string, number>()

  constructor(programs: readonly string[], files: Readonly<Record<string, Uint8Array>>) {
    for (const path of ["/", "/bin", "/usr", "/usr/bin", "/dev", "/tmp", "/etc", "/home"])
      this.add(path, FileKind.Directory, EMPTY, -1)
    this.add("/dev/null", FileKind.Null, EMPTY, -1)
    this.add("/dev/tty", FileKind.Terminal, EMPTY, -1)
    for (const [module, name] of programs.entries()) this.add(`/usr/bin/${name}`, FileKind.Regular, EMPTY, module)
    if (programs.includes("dash")) this.add("/usr/bin/sh", FileKind.Regular, EMPTY, programs.indexOf("dash"))
    for (const [path, data] of Object.entries(files)) this.add(path, FileKind.Regular, data, -1)
  }

  private add(path: string, kind: FileKind, data: Uint8Array, module: number): void {
    this.paths.set(path, this.nodes.length)
    this.nodes.push({ path, kind, data, module })
  }

  /** The numbers of what a directory holds. */
  children(directory: number): number[] {
    const { path } = this.nodes[directory]!
    const prefix = path === "/" ? path : `${path}/`
    const found: number[] = []
    for (const [number, node] of this.nodes.entries())
      if (number !== directory && node.path.startsWith(prefix) && !node.path.includes("/", prefix.length)) found.push(number)
    return found
  }

  /** The node's number, or -1. `/bin` is `/usr/bin`. */
  find(path: string): number {
    const plain = path.includes("//") || path.includes("/.") ? normalize(path) : path
    const known = this.paths.get(plain)
    if (known !== undefined) return known
    if (plain.startsWith("/bin/")) return this.paths.get(`/usr${plain}`) ?? -1
    if (plain.length > 1 && plain.endsWith("/")) return this.find(plain.slice(0, -1))
    return -1
  }
}

function normalize(path: string): string {
  const parts: string[] = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return `/${parts.join("/")}`
}
