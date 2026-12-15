export const SITE_HOME = "https://waffleos.dev/"
export const GITHUB = "https://github.com/waffle-computer/kernel"
export const BUILD_RECIPES_URL = "https://github.com/waffle-computer/build-recipes"
export const DOCS = `${GITHUB}/blob/main/docs`
export const START = `${DOCS}/getting-started.md`
export const WAFFLE_OS_URL = "https://github.com/waffle-computer/os"
export const SOCIAL_CARD = new URL("og.png", SITE_HOME).href
export const PROJECTS = {
  "Waffle OS": WAFFLE_OS_URL,
  "Bash Web": "https://github.com/waffle-computer/bash-web",
  "Bun in the browser": "https://bun.waffleos.dev/",
  Sprockt: "https://sprockt.dev/",
} as const
