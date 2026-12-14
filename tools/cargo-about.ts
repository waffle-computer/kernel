import { execFileSync } from "node:child_process"
import { join, resolve } from "node:path"
import { type releaseDownload, saveReleaseResponse } from "./ci-release-download.ts"

const version = "0.9.3"
const cargoAbout = `cargo-about-${version}-x86_64-unknown-linux-musl`
const expectedSha256 = "3ad1e94ea1e63d69d1961f4fb15ccbbe9575d906111f96d2cb4dce6df48f71b4"
const policy = resolve(import.meta.dir, "../packages/waffle-relay/server")

/** Share the license policy and verified tool, but resolve each binary's own Cargo graph. */
export async function dependencyLicenses(
  directory: string,
  crate: string,
  targets: readonly string[],
  download: typeof releaseDownload,
): Promise<string> {
  const archive = join(directory, "cargo-about.tar.gz")
  const response = await download(
    `https://github.com/EmbarkStudios/cargo-about/releases/download/${version}/${cargoAbout}.tar.gz`,
    { expectedSha256 },
  )
  if (!response.ok) throw new Error(`cargo-about download failed: HTTP ${response.status}`)
  await saveReleaseResponse(archive, response)
  execFileSync("tar", ["-xf", archive, "-C", directory, `${cargoAbout}/cargo-about`])

  const licenses = join(directory, "dependency-licenses.txt")
  execFileSync(
    join(directory, cargoAbout, "cargo-about"),
    [
      "generate",
      "--locked",
      "--fail",
      "--config",
      join(policy, "about.toml"),
      "--output-file",
      licenses,
      ...targets.flatMap((target) => ["--target", target]),
      join(policy, "licenses.hbs"),
    ],
    { cwd: crate, stdio: "inherit" },
  )
  return licenses
}
