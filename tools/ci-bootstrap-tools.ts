import { execFileSync } from "node:child_process"
import { appendFile, mkdir, mkdtemp, rm, symlink } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  askAgain,
  isBrokenConnection,
  releaseDownload,
  saveReleaseResponse,
} from "./ci-release-download.ts"

type Transport = {
  download?: (url: string) => Promise<Response>
  sleep?: (milliseconds: number) => Promise<void>
}

/** `read` is part of what is tried again, because a connection can also break while the body comes. */
const downloaded = <T>(
  url: string,
  what: string,
  read: (response: Response) => Promise<T>,
  { download = releaseDownload, sleep }: Transport,
): Promise<T> =>
  askAgain(
    () => download(url),
    (response) => {
      if (!response.ok) throw new Error(`${what} failed: HTTP ${response.status}`)
      return read(response)
    },
    isBrokenConnection,
    sleep,
  )

/** The name of a release of `actions/node-versions` has everything that its address needs, so nobody has to be asked for that. */
const nodeReleasePattern = /^(\d+\.\d+\.\d+)-\d+$/

async function installArchive(
  url: string,
  destination: string,
  kind: "node" | "bun",
  transport: Transport,
): Promise<string> {
  await mkdir(destination, { recursive: true })
  const stage = await mkdtemp(join(destination, ".download-"))
  try {
    const archive = join(stage, "archive")
    const save = (response: Response): Promise<void> => saveReleaseResponse(archive, response)
    await downloaded(url, `${kind} download`, save, transport)
    if (kind === "node")
      execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", destination])
    else execFileSync("unzip", ["-qo", archive, "-d", destination])
    return kind === "node" ? join(destination, "bin") : join(destination, "bun-linux-x64")
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function setupTools(
  root: string,
  bunVersion: string,
  nodeRelease?: string,
  transport: Transport = {},
): Promise<string[]> {
  if (process.platform !== "linux" || process.arch !== "x64")
    throw new Error("CI bootstrap requires Linux x64")
  if (!/^\d+\.\d+\.\d+$/.test(bunVersion)) throw new Error("Bun version must be exact")
  const paths: string[] = []
  if (nodeRelease) {
    const version = nodeReleasePattern.exec(nodeRelease)?.[1]
    if (!version) throw new Error(`Node release must be exact: ${nodeRelease}`)
    const bin = await installArchive(
      `https://github.com/actions/node-versions/releases/download/${nodeRelease}/node-${version}-linux-x64.tar.gz`,
      join(root, `node-${version}`),
      "node",
      transport,
    )
    if (
      execFileSync(join(bin, "node"), ["--version"], { encoding: "utf8" }).trim() !== `v${version}`
    )
      throw new Error("Node version mismatch")
    paths.push(bin)
  }
  const bin = await installArchive(
    `https://github.com/oven-sh/bun/releases/download/bun-v${bunVersion}/bun-linux-x64.zip`,
    join(root, `bun-${bunVersion}`),
    "bun",
    transport,
  )
  if (execFileSync(join(bin, "bun"), ["--version"], { encoding: "utf8" }).trim() !== bunVersion)
    throw new Error("Bun version mismatch")
  await rm(join(bin, "bunx"), { force: true })
  await symlink("bun", join(bin, "bunx"))
  paths.push(bin)
  return paths
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.env.RUNNER_TEMP
  const output = process.env.GITHUB_PATH
  if (!root || !output) throw new Error("Set RUNNER_TEMP and GITHUB_PATH")
  const paths = await setupTools(
    join(root, "ci-tools"),
    process.env.CI_BUN_VERSION ?? "",
    process.env.CI_NODE_RELEASE || undefined,
  )
  await appendFile(output, paths.join("\n") + "\n")
}
