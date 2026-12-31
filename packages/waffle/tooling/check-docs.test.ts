import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { checkDocs } from "../scripts/check-docs.ts"

function check(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "waffle-docs-"))
  try {
    const sources = { "README.md": "", "docs/README.md": "", ...files }
    for (const [path, source] of Object.entries(sources)) {
      const file = join(root, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, source)
    }
    return checkDocs(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("checks GitHub slugs per page, including repeated, formatted and non-ASCII headings", () => {
  expect(
    check({
      "README.md": "[guide](docs/#run-io) [topic](docs/a%20b.md?plain=1#caf%C3%A9--api-1)",
      "docs/README.md": "## Run `I/O`\n\n[topic][id]\n\n[id]: <a b.md#café--api>",
      "docs/a b.md": "# Café & **API**\n\nCafé & [API](README.md)\n---\n\n[here](#café--api)",
    }),
  ).toEqual([])
})

test("reports missing files, images, reference targets and local or cross-page headings", () => {
  expect(
    check({
      "README.md":
        "[bad](docs/broken.md) ![diagram](missing.svg) [bad heading](docs/README.md#gone)",
      "docs/README.md":
        "[guide](guide/install.md) [local](#missing) [ref][target]\n\n[target]: typo.md",
      "docs/guide/install.md": "[bad](../../README.md#unknown) [invalid](%zz.md)",
    }),
  ).toEqual([
    'README.md: broken link "docs/broken.md"',
    'README.md: broken link "missing.svg"',
    'README.md: missing heading "docs/README.md#gone"',
    'docs/README.md: missing heading "#missing"',
    'docs/README.md: broken link "typo.md"',
    'docs/guide/install.md: missing heading "../../README.md#unknown"',
    'docs/guide/install.md: broken link "%zz.md"',
  ])
})

test("skips example Markdown and external URLs, and never counts example headings", () => {
  expect(
    check({
      "README.md": [
        "[web](https://example.org/a#b) [cdn](//example.org/) [email](mailto:a@example.org)",
        "`[missing](lost.md)`",
        "~~~md",
        "# Example",
        "[lost](no.md)",
        "~~~",
        "```",
        "# Example",
        "```",
        "[real](#example)",
      ].join("\n"),
    }),
  ).toEqual(['README.md: missing heading "#example"'])
})

test("checks public text including paths in examples without matching 'on the machine'", () => {
  const terms = [
    "Heavy-job queue",
    "c4d2",
    "On the Mac",
    "The owner selected",
    "OWNER-approved",
    "managing chat",
    "reserved Mac",
  ]
  expect(
    check({
      "README.md": "On the machine\n`/Users/shaul/tmp`",
      "docs/nested/test.md": terms.join("\n"),
      "docs/README.md":
        "```sh\ncd /home/test-user.1/project\n```\n[test](nested/test.md) site/src/scripts/home/tool.ts",
    }),
  ).toEqual(
    [
      'README.md:2: internal text "/Users/shaul"',
      'docs/README.md:2: internal text "/home/test-user.1"',
    ].concat(terms.map((term, i) => `docs/nested/test.md:${i + 1}: internal text "${term}"`)),
  )
})

test("follows links through directory indexes, listings and cycles", () => {
  expect(
    check({
      "docs/README.md": "[guide](guide/) [decisions](adr/)",
      "docs/guide/README.md": "[topic](../topic.md)",
      "docs/topic.md": "[guide](guide/)",
      "docs/adr/001.md": "# First decision",
    }),
  ).toEqual([])
})

test("a root README link and a disconnected cycle do not make pages reachable", () => {
  expect(
    check({
      "README.md": "[a](docs/a.md)",
      "docs/a.md": "[b](b.md)",
      "docs/b.md": "[a](a.md)",
    }),
  ).toEqual([
    "docs/a.md: unreachable from docs/README.md",
    "docs/b.md: unreachable from docs/README.md",
  ])
})

test("rejects empty fragments and links to plans even when the files exist", () => {
  expect(
    check({
      "README.md": "[plan](/plans/a.md) [bad](#)",
      "docs/README.md": "[plan](../%70lans/a.md) [plans](../plans/)",
      "plans/a.md": "# Plan",
    }),
  ).toEqual([
    'README.md: broken link "/plans/a.md"',
    'README.md: broken link "#"',
    'docs/README.md: broken link "../%70lans/a.md"',
    'docs/README.md: broken link "../plans/"',
  ])
})

test("finds who decided something, and leaves owners of files and other paths alone", () => {
  expect(
    check({
      "README.md": "[docs](docs/README.md)",
      "docs/README.md":
        "The owner of `/work/reports.csv` may write it. It has (owner, group, mode).",
      "plans/a.md": "Approved (owner, 2026-11-02).\n\nThe headline is the owner's choice.",
    }),
  ).toEqual([
    'plans/a.md:1: internal text "(owner, 2026-"',
    'plans/a.md:3: internal text "owner\'s choice"',
  ])
})

test("checks the contributor pages, and plans only for text about our machines", () => {
  expect(
    check({
      "CONTRIBUTING.md": "[gone](docs/gone.md)",
      "AGENTS.md": "Use the heavy runner.",
      "plans/a.md": "[gone](gone.md)\n\nSee /work/reports/a.md.",
    }),
  ).toEqual([
    'AGENTS.md:1: internal text "heavy runner"',
    'plans/a.md:3: internal text "/work/reports"',
    'CONTRIBUTING.md: broken link "docs/gone.md"',
  ])
})
