function copyControl(container: HTMLElement): () => void {
  const button = container.querySelector("button")!
  const label = button.getAttribute("aria-label")!
  const caption = button.querySelector("span")!
  const status = container.querySelector<HTMLElement>("[data-copy-status]")!
  let timer: number | undefined
  let revision = 0
  const reset = () => {
    revision++
    clearTimeout(timer)
    caption.textContent = "Copy"
    status.textContent = ""
    button.setAttribute("aria-label", label)
  }
  button.hidden = false
  async function copy(): Promise<void> {
    reset()
    const pending = revision
    const text = container.querySelector("code")!.textContent!
    let copied = false
    try {
      await navigator.clipboard.writeText(text)
      copied = true
    } catch {
      // Clipboard access depends on permissions and a secure context.
    }
    if (pending !== revision) return
    const result = copied ? "Copied" : "Select code"
    caption.textContent = result
    button.setAttribute("aria-label", result)
    status.textContent = copied ? "Copied to clipboard." : "Select the code and copy it manually."
    timer = window.setTimeout(reset, 2500)
  }
  button.addEventListener("click", () => void copy())
  return reset
}

function startGroup(shell: HTMLElement): void {
  const list = shell.querySelector<HTMLElement>(".code-tabs")!
  const indicator = list.querySelector<HTMLElement>(".code-tabs__ind")!
  const tabs = Array.from(list.querySelectorAll("button"))
  const panels = Array.from(shell.querySelectorAll<HTMLElement>(".code"))
  const reset = panels.map(copyControl)
  let selected = 0
  const position = (animate = false) => {
    const tab = tabs[selected]!
    const previous = indicator.style.transform
    const transform = `translate(${tab.offsetLeft}px,${tab.offsetTop}px)`
    indicator.style.transform = transform
    indicator.style.width = `${tab.offsetWidth}px`
    indicator.style.height = `${tab.offsetHeight}px`
    for (const effect of indicator.getAnimations()) effect.cancel()
    if (!animate || matchMedia("(prefers-reduced-motion: reduce)").matches) return
    indicator.animate([{ transform: previous }, { transform }], {
      duration: 180,
      easing: "cubic-bezier(0.23, 1, 0.32, 1)",
    })
  }
  const select = (next: number, animate = false) => {
    reset[selected]!()
    selected = next
    for (const [index, tab] of tabs.entries()) {
      const active = index === selected
      tab.setAttribute("aria-selected", String(active))
      tab.tabIndex = active ? 0 : -1
      panels[index]!.hidden = !active
    }
    position(animate)
  }
  for (const [index, tab] of tabs.entries()) {
    const panel = panels[index]!
    panel.setAttribute("role", "tabpanel")
    panel.setAttribute("aria-labelledby", tab.id)
    tab.addEventListener("click", (event) => select(index, event.detail > 0))
    tab.addEventListener("keydown", (event) => {
      const next = adjacent(event.key, index, tabs.length)
      if (next === undefined) return
      event.preventDefault()
      select(next)
      tabs[next]!.focus()
    })
  }
  list.hidden = false
  select(0)
  window.addEventListener("resize", () => position())
  void document.fonts.ready.then(() => position())
}

function adjacent(key: string, index: number, length: number): number | undefined {
  if (key === "Home") return 0
  if (key === "End") return length - 1
  if (key === "ArrowRight") return (index + 1) % length
  if (key === "ArrowLeft") return (index + length - 1) % length
  return undefined
}

export function startTabs(): void {
  for (const shell of document.querySelectorAll<HTMLElement>(".code-shell")) startGroup(shell)
  copyControl(document.querySelector<HTMLElement>(".api__install")!)
}

function applyFilter(
  buttons: NodeListOf<HTMLButtonElement>,
  rows: NodeListOf<HTMLElement>,
  count: HTMLElement,
  active: HTMLButtonElement,
): void {
  const filter = active.dataset.filter
  for (const item of buttons) item.setAttribute("aria-pressed", String(active === item))
  let shown = 0
  for (const row of rows) {
    row.hidden = Boolean(filter) && row.dataset.group !== filter
    if (!row.hidden) shown++
  }
  count.textContent = `${shown} of ${rows.length} entries`
}

export function startUserlandFilter(): void {
  const filters = document.querySelector<HTMLElement>(".filters")!
  const buttons = filters.querySelectorAll("button")
  const rows = document.querySelectorAll<HTMLElement>("#bom li")
  const count = document.querySelector<HTMLElement>("[data-bom-count]")!
  filters.hidden = false
  for (const button of buttons) {
    button.addEventListener("click", () => applyFilter(buttons, rows, count, button))
  }
}
