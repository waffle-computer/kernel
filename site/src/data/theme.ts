// Shiki theme in the page palette: keywords soft ice, strings mint, calls warm butter.
export const codeTheme = {
  name: "waffle-night",
  type: "dark" as const,
  colors: { "editor.background": "#11131a", "editor.foreground": "#dcdfea" },
  settings: [
    { settings: { foreground: "#dcdfea", background: "#11131a" } },
    { scope: ["comment"], settings: { foreground: "#a9adbf" } },
    {
      scope: ["keyword", "storage", "storage.type", "keyword.control", "keyword.operator.new"],
      settings: { foreground: "#9dcaff" },
    },
    {
      scope: ["string", "string.quoted", "string punctuation.definition.string"],
      settings: { foreground: "#58e0a7" },
    },
    {
      scope: [
        "entity.name.function",
        "support.function",
        "meta.function-call entity.name.function",
        "entity.name.type",
        "support.class",
      ],
      settings: { foreground: "#ffc53d" },
    },
    {
      scope: ["punctuation", "meta.brace", "keyword.operator", "variable", "support.variable"],
      settings: { foreground: "#dcdfea" },
    },
  ],
}
