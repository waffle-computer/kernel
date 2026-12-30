import { createHash } from "node:crypto"
import { mkdir, mkdtemp, open, rename, rm, type FileHandle } from "node:fs/promises"
import { createWriteStream, realpathSync } from "node:fs"
import { pipeline } from "node:stream/promises"
import { setTimeout } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { join } from "node:path"

export type ReleaseDownloadOptions = {
  env?: NodeJS.ProcessEnv
  token?: string
  timeoutMs?: number
  signal?: AbortSignal
  cache?: string
  localCache?: string
  expectedSha256?: string
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  sleep?: Sleep
}

export const releaseCacheKey = (url: string): string =>
  createHash("sha256").update(url).digest("hex")
const releasePattern =
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\/download\/([^/?#]+)\/([^/?#]+)$/
const tagArchivePattern =
  /^https:\/\/codeload\.github\.com\/[\w.-]+\/[\w.-]+\/tar\.gz\/refs\/tags\/[\w.-]+$/
const retryable = new Set([408, 429, 500, 502, 503, 504])
const ATTEMPTS = 3
const PAUSE_MS = 1000

type Sleep = (milliseconds: number) => Promise<void>
/**
 * Asks again after a pause that grows, when the server had no answer for now, or when `isBroken` says so of what `ask` or `read`
 * threw. `read` gets the first answer that asking again wouldn't change, or else the last one.
 */
export async function askAgain<T>(
  ask: () => Promise<Response>,
  read: (response: Response) => T | Promise<T>,
  isBroken: (error: unknown) => boolean,
  sleep: Sleep = setTimeout,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const isLast = attempt === ATTEMPTS
    try {
      const response = await ask()
      if (isLast || !retryable.has(response.status)) return await read(response)
      await response.body?.cancel()
    } catch (error) {
      if (isLast || !isBroken(error)) throw error
    }
    await sleep(PAUSE_MS * attempt)
  }
}
/** Node's `fetch` throws this when it gets no connection, or loses it while the body comes. The cause says which. */
export const isBrokenConnection = (error: unknown): boolean =>
  error instanceof TypeError && error.cause !== undefined

async function request(
  url: string,
  accept: string,
  options: ReleaseDownloadOptions,
): Promise<Response> {
  const download = options.fetch ?? fetch
  const target = new URL(url)
  const headers = new Headers({ Accept: accept })
  if (target.origin === "https://api.github.com" && options.token)
    headers.set("Authorization", `Bearer ${options.token}`)
  try {
    return await askAgain(
      () => download(url, { headers, redirect: "manual", signal: options.signal }),
      (response) => response,
      () => !options.signal?.aborted,
      options.sleep,
    )
  } catch {
    throw new Error("GitHub release request failed")
  }
}

function redirectTarget(location: string, from: string): string {
  const target = new URL(location, from)
  if (
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    ![
      "api.github.com",
      "release-assets.githubusercontent.com",
      "objects.githubusercontent.com",
    ].includes(target.hostname)
  )
    throw new Error("Unsupported GitHub release redirect")
  return target.href
}

async function assetResponse(
  url: string,
  accept: string,
  options: ReleaseDownloadOptions,
): Promise<Response> {
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await request(url, accept, options)
    if (response.status < 300 || response.status >= 400) return response
    const location = response.headers.get("location")
    await response.body?.cancel()
    if (!location || redirects === 3) throw new Error("Invalid GitHub release redirect")
    url = redirectTarget(location, url)
  }
  throw new Error("Unreachable release redirect state")
}

function findAsset(value: unknown, name: string): string {
  if (!value || typeof value !== "object" || !("assets" in value) || !Array.isArray(value.assets))
    throw new Error("Invalid GitHub release metadata")
  const asset: unknown = value.assets.find(
    (entry: unknown) =>
      entry && typeof entry === "object" && "name" in entry && entry.name === name,
  )
  if (
    !asset ||
    typeof asset !== "object" ||
    !("url" in asset) ||
    typeof asset.url !== "string" ||
    !/^https:\/\/api\.github\.com\/repos\/[\w.-]+\/[\w.-]+\/releases\/assets\/\d+$/.test(asset.url)
  )
    throw new Error(`Missing GitHub release asset: ${name}`)
  return asset.url
}

async function authenticatedRelease(
  url: string,
  options: ReleaseDownloadOptions,
): Promise<Response> {
  const match = releasePattern.exec(url)
  if (!match || !options.token) return (options.fetch ?? fetch)(url, { signal: options.signal })
  const [, owner, repository, tag, name] = match
  const metadata = await assetResponse(
    `https://api.github.com/repos/${owner}/${repository}/releases/tags/${tag}`,
    "application/vnd.github+json",
    options,
  )
  if (!metadata.ok)
    throw new Error(`GitHub release metadata failed: HTTP ${metadata.status} ${url}`)
  const asset = findAsset(await metadata.json(), decodeURIComponent(name!))
  const response = await assetResponse(asset, "application/octet-stream", options)
  if (!response.ok) throw new Error(`GitHub release asset failed: HTTP ${response.status} ${url}`)
  return response
}

const HANDLE_READ_CHUNK_BYTES = 64 * 1024
const FS_ERROR_CODE = {
  ENOENT: "ENOENT",
} as const

function fsErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

function handleResponse(handle: FileHandle): Response {
  let position = 0
  let closed = false
  const closeOnce = async (): Promise<void> => {
    if (closed) return
    closed = true
    await handle.close()
  }
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = Buffer.allocUnsafe(HANDLE_READ_CHUNK_BYTES)
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
          if (bytesRead === 0) {
            await closeOnce()
            controller.close()
            return
          }
          position += bytesRead
          controller.enqueue(chunk.subarray(0, bytesRead))
        } catch (error) {
          await closeOnce()
          controller.error(error)
        }
      },
      async cancel() {
        await closeOnce()
      },
    }),
  )
}

/** Comes back only when it has closed the file, also after a failure. A file that opens later would empty what the next try has written. */
export async function saveReleaseResponse(path: string, response: Response): Promise<void> {
  if (!response.body) throw new Error("Release download has no body")
  const file = createWriteStream(path)
  const closed = new Promise<void>((resolve) => file.once("close", resolve))
  try {
    await pipeline(response.body, file)
  } finally {
    await closed
  }
}

async function handleSha256(handle: FileHandle): Promise<string> {
  const hash = createHash("sha256")
  const chunk = Buffer.allocUnsafe(HANDLE_READ_CHUNK_BYTES)
  let position = 0
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
    if (bytesRead === 0) break
    hash.update(chunk.subarray(0, bytesRead))
    position += bytesRead
  }
  return hash.digest("hex")
}

async function verifyStreamDigest(
  response: Response,
  expectedSha256: string,
  url: string,
): Promise<Response> {
  const bytes = new Uint8Array(await response.arrayBuffer())
  const actual = createHash("sha256").update(bytes).digest("hex")
  if (actual !== expectedSha256) {
    throw new Error(
      `Release download SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`,
    )
  }
  return new Response(bytes, { status: response.status, headers: response.headers })
}

async function readCachedRelease(
  path: string,
  url: string,
  expectedSha256: string | undefined,
): Promise<Response | undefined> {
  let openHandle: FileHandle | undefined
  try {
    openHandle = await open(path, "r")
  } catch (error) {
    if (fsErrorCode(error) === FS_ERROR_CODE.ENOENT) return undefined
    throw error
  }
  try {
    if (!expectedSha256 || (await handleSha256(openHandle)) === expectedSha256) {
      const verified = openHandle
      openHandle = undefined
      console.error(`GitHub release cache hit: ${url}`)
      return handleResponse(verified)
    }
    await openHandle.close()
    openHandle = undefined
    // Leave path intact rather than unlinking so a concurrent verified rename is never deleted.
    console.error(`GitHub release cache digest mismatch; refreshing: ${url}`)
    return undefined
  } catch (error) {
    if (openHandle) await openHandle.close()
    throw error
  }
}

async function stageAndPublishRelease(
  cacheDir: string,
  path: string,
  url: string,
  response: Response,
  selected: ReleaseDownloadOptions,
): Promise<Response> {
  await mkdir(cacheDir, { recursive: true })
  const stage = await mkdtemp(join(cacheDir, ".download-"))
  let handle: FileHandle | undefined
  try {
    const stagedAsset = join(stage, "asset")
    await saveReleaseResponse(stagedAsset, response)
    handle = await open(stagedAsset, "r")
    if (selected.expectedSha256) {
      const actual = await handleSha256(handle)
      if (actual !== selected.expectedSha256) {
        throw new Error(
          `Release download SHA-256 mismatch for ${url}: expected ${selected.expectedSha256}, got ${actual}`,
        )
      }
    }
    await rename(stagedAsset, path)
    const verified = handle
    handle = undefined
    console.error(
      `GitHub release ${selected.token ? "authenticated API" : "public"} download: ${url}`,
    )
    return handleResponse(verified)
  } finally {
    if (handle) await handle.close()
    await rm(stage, { recursive: true, force: true })
  }
}

export async function releaseDownload(
  url: string,
  options: ReleaseDownloadOptions = {},
): Promise<Response> {
  const env = options.env ?? process.env
  const selected = {
    token: env.GITHUB_ACTIONS === "true" ? env.GITHUB_TOKEN : undefined,
    cache: env.CI_RELEASE_CACHE ?? options.localCache,
    ...options,
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 180_000),
  }
  // A pinned GitHub tag archive can share the verified cache, without release API credentials.
  const archive = selected.expectedSha256 && tagArchivePattern.test(url)
  if (!releasePattern.test(url) && !archive) {
    const response = await (selected.fetch ?? fetch)(url, { signal: selected.signal })
    if (!response.ok || !selected.expectedSha256) return response
    return verifyStreamDigest(response, selected.expectedSha256, url)
  }
  const key = releaseCacheKey(url)
  const path = selected.cache ? join(selected.cache, key) : undefined
  const cached = path ? await readCachedRelease(path, url, selected.expectedSha256) : undefined
  if (cached) return cached
  if (!archive && env.GITHUB_ACTIONS === "true" && !selected.token)
    throw new Error("CI GitHub release downloads require GITHUB_TOKEN")
  const transport = archive ? { ...selected, token: undefined } : selected
  const response = await authenticatedRelease(url, transport)
  if (!response.ok) return response
  if (!selected.cache || !path) {
    return selected.expectedSha256
      ? verifyStreamDigest(response, selected.expectedSha256, url)
      : response
  }
  return stageAndPublishRelease(selected.cache, path, url, response, transport)
}

// Node resolves links in `import.meta.url` but not in `process.argv[1]`, and installers link packages.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [url, destination, timeout, expectedSha256] = process.argv.slice(2)
  if (!url || !destination)
    throw new Error("Usage: ci-release-download.ts URL DESTINATION [TIMEOUT_MS] [EXPECTED_SHA256]")
  const response = await releaseDownload(url, {
    ...(timeout ? { timeoutMs: Number(timeout) } : {}),
    ...(expectedSha256 ? { expectedSha256 } : {}),
  })
  if (!response.ok) throw new Error(`Release download failed: HTTP ${response.status} ${url}`)
  await saveReleaseResponse(destination, response)
}
