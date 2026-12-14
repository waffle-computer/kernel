export function startMenu(): void {
  const menu = document.querySelector<HTMLButtonElement>("#menu")!
  const links = document.querySelector<HTMLElement>("#links")!
  const narrow = matchMedia("(max-width: 959px)")
  const show = (open: boolean) => {
    menu.hidden = !narrow.matches
    menu.setAttribute("aria-expanded", String(open))
    menu.textContent = open ? "Close" : "Menu"
    links.hidden = narrow.matches && !open
  }
  menu.addEventListener("click", () => show(links.hidden))
  document.addEventListener("click", (event) => {
    if (menu.hidden) return
    if (event.target !== menu && !links.hidden) show(false)
  })
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || menu.hidden || links.hidden) return
    show(false)
    menu.focus()
  })
  document.addEventListener("focusin", (event) => {
    if (menu.hidden) return
    if (event.target instanceof Node && !menu.closest("header")!.contains(event.target)) show(false)
  })
  narrow.addEventListener("change", () => show(false))
  show(false)
}
