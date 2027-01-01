// The published browser client in a page, and a server that allows the page.
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { launch, scratchRoot, type ServerSpec } from "../launcher.ts"
import { onTeardown } from "./rows.ts"
import { mint } from "./token.ts"
import { wtPage } from "./webtransport.ts"

/** A page serving the client bundle at /client.js, and a server that allows the page. */
export async function setup(spec: Omit<ServerSpec, "origins">) {
  const scratch = mkdtempSync(join(scratchRoot(), "relay-client-"))
  onTeardown(async () => rmSync(scratch, { recursive: true, force: true }))
  const bundle = join(scratch, "client.js")
  execFileSync(
    "bun",
    [
      "build",
      resolve(import.meta.dirname, "../../src/tcp-client.ts"),
      "--target=browser",
      `--outfile=${bundle}`,
    ],
    { stdio: "pipe" },
  )
  const page = await wtPage({ files: { "/client.js": bundle } })
  const server = await launch({ ...spec, origins: [page.origin] })
  return { page, server, token: mint(server.secret) }
}
