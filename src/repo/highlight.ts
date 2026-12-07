/**
 * Lazy syntax highlighting with shiki's fine-grained core: the engine, themes and each language load on demand as
 * separate chunks. Returns tokens (never HTML), so repository content is rendered as React text.
 * Exports: languageFor(path), highlightLines(code, lang) → Promise<HlToken[][] | null>, HlToken.
 */
import type { HighlighterCore, LanguageRegistration } from "shiki/core";

export interface HlToken {
  content: string;
  /** Light color and dark color. */
  color?: string;
  dark?: string;
  fontStyle?: number;
}

type Loader = () => Promise<{ default: LanguageRegistration[] }>;

const LANGS: Record<string, Loader> = {
  typescript: () => import("@shikijs/langs/typescript"),
  tsx: () => import("@shikijs/langs/tsx"),
  javascript: () => import("@shikijs/langs/javascript"),
  jsx: () => import("@shikijs/langs/jsx"),
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  markdown: () => import("@shikijs/langs/markdown"),
  css: () => import("@shikijs/langs/css"),
  scss: () => import("@shikijs/langs/scss"),
  html: () => import("@shikijs/langs/html"),
  xml: () => import("@shikijs/langs/xml"),
  yaml: () => import("@shikijs/langs/yaml"),
  toml: () => import("@shikijs/langs/toml"),
  python: () => import("@shikijs/langs/python"),
  go: () => import("@shikijs/langs/go"),
  rust: () => import("@shikijs/langs/rust"),
  java: () => import("@shikijs/langs/java"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  swift: () => import("@shikijs/langs/swift"),
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"),
  php: () => import("@shikijs/langs/php"),
  ruby: () => import("@shikijs/langs/ruby"),
  shellscript: () => import("@shikijs/langs/shellscript"),
  sql: () => import("@shikijs/langs/sql"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
  makefile: () => import("@shikijs/langs/make"),
  ini: () => import("@shikijs/langs/ini"),
  diff: () => import("@shikijs/langs/diff"),
  lua: () => import("@shikijs/langs/lua"),
  vue: () => import("@shikijs/langs/vue"),
  svelte: () => import("@shikijs/langs/svelte"),
  graphql: () => import("@shikijs/langs/graphql"),
  hcl: () => import("@shikijs/langs/hcl"),
  elixir: () => import("@shikijs/langs/elixir"),
  haskell: () => import("@shikijs/langs/haskell"),
  scala: () => import("@shikijs/langs/scala"),
  dart: () => import("@shikijs/langs/dart"),
  proto: () => import("@shikijs/langs/proto"),
};

const EXT: Record<string, string> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx", js: "javascript", mjs: "javascript", cjs: "javascript",
  jsx: "jsx", json: "json", jsonc: "jsonc", json5: "jsonc", md: "markdown", markdown: "markdown", mdx: "markdown", css: "css",
  scss: "scss", sass: "scss", html: "html", htm: "html", xml: "xml", svg: "xml", plist: "xml", yml: "yaml", yaml: "yaml",
  toml: "toml", py: "python", pyi: "python", go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", cs: "csharp", php: "php", rb: "ruby",
  sh: "shellscript", bash: "shellscript", zsh: "shellscript", sql: "sql", ini: "ini", cfg: "ini", conf: "ini", diff: "diff",
  patch: "diff", lua: "lua", vue: "vue", svelte: "svelte", graphql: "graphql", gql: "graphql", tf: "hcl", hcl: "hcl",
  ex: "elixir", exs: "elixir", hs: "haskell", scala: "scala", dart: "dart", proto: "proto", mk: "makefile",
};

const NAMES: Record<string, string> = {
  dockerfile: "dockerfile", makefile: "makefile", gnumakefile: "makefile", ".bashrc": "shellscript", ".zshrc": "shellscript",
  ".profile": "shellscript", ".gitconfig": "ini", ".editorconfig": "ini", "tsconfig.json": "jsonc", gemfile: "ruby", rakefile: "ruby",
};

export function languageFor(path: string): string | null {
  const name = (path.split("/").pop() ?? "").toLowerCase();
  if (NAMES[name]) return NAMES[name]!;
  if (name.startsWith("dockerfile")) return "dockerfile";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return EXT[name.slice(dot + 1)] ?? null;
}

let hl: Promise<HighlighterCore> | null = null;
const loaded = new Map<string, Promise<void>>();

function highlighter() {
  hl ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark] = await Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("@shikijs/themes/github-light"),
      import("@shikijs/themes/github-dark"),
    ]);
    return createHighlighterCore({ themes: [light.default, dark.default], langs: [], engine: createJavaScriptRegexEngine() });
  })();
  return hl;
}

/** Bounded: larger inputs are left plain. */
const MAX_CHARS = 400_000;

export async function highlightLines(code: string, lang: string | null): Promise<HlToken[][] | null> {
  if (!lang || !LANGS[lang] || code.length > MAX_CHARS) return null;
  try {
    const h = await highlighter();
    if (!loaded.has(lang)) loaded.set(lang, LANGS[lang]!().then((m) => h.loadLanguage(...m.default)));
    await loaded.get(lang);
    const res = h.codeToTokens(code, { lang, themes: { light: "github-light", dark: "github-dark" }, defaultColor: false });
    return res.tokens.map((line) =>
      line.map((t) => ({ content: t.content, color: t.htmlStyle?.["--shiki-light"], dark: t.htmlStyle?.["--shiki-dark"], fontStyle: t.fontStyle })),
    );
  } catch {
    return null;
  }
}
