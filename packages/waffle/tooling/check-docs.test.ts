import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { checkDocs } from "../scripts/check-docs.ts"

function check(files: Record<string, string>, checkOrphans = false) {
  const root = mkdtempSync(join(tmpdir(), "waffle-docs-"))
  try {
    const sources = { "README.md": "", "docs/README.md": "", ...files }
    for (const [path, source] of Object.entries(sources)) {
      const file = join(root, path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, source)
    }
    return checkDocs(root, checkOrphans)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("checks GitHub slugs per page, including repeated, formatted and non-ASCII headings", () => {
  expect(
    check(
      {
        "README.md": "[guide](docs/#run-io) [topic](docs/a%20b.md?plain=1#caf%C3%A9--api-1)",
        "docs/README.md": "## Run `I/O`\n\n[topic][id]\n\n[id]: <a b.md#café--api>",
        "docs/a b.md": "# Café & **API**\n\nCafé & [API](README.md)\n---\n\n[here](#café--api)",
      },
      true,
    ),
  ).toEqual([])
})

test("reports missing files, images, reference targets and local or cross-page headings", () => {
  expect(
    check({
      "README.md":
        "[bad](docs/broken.md) ![diagram](missing.svg) [bad heading](docs/README.md#gone)",
      "docs/README.md": "[local](#missing) [ref][target]\n\n[target]: typo.md",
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
      "docs/README.md": "```sh\ncd /home/shaul\n```",
    }),
  ).toEqual(
    [
      'README.md:2: internal text "/Users/shaul"',
      'docs/README.md:2: internal text "/home/shaul"',
    ].concat(terms.map((term, i) => `docs/nested/test.md:${i + 1}: internal text "${term}"`)),
  )
})

test("only the optional orphan check requires a direct link from the docs index", () => {
  const files = {
    "README.md": "[unlisted](docs/topic.md)",
    "docs/README.md": "[guide](./guide/intro.md#start)",
    "docs/guide/intro.md": "# Start\n\n[topic](../topic.md)",
    "docs/topic.md": "# Topic",
  }
  expect(check(files)).toEqual([])
  expect(check(files, true)).toEqual(["docs/topic.md: missing from docs/README.md"])
})
