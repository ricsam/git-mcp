/**
 * How a file of a repository is served by the raw route. Repository content is untrusted and comes from the
 * application origin, so nothing is ever rendered: only images (not SVG), audio, video, PDF and plain text are shown
 * inline, active types (HTML, SVG, XML, scripts, styles) as `text/plain` source, everything else is a download.
 */

const BY_EXTENSION: Record<string, string> = {
  // text and markup
  txt: "text/plain", text: "text/plain", log: "text/plain", md: "text/markdown", markdown: "text/markdown", mdx: "text/markdown",
  rst: "text/x-rst", adoc: "text/plain", org: "text/plain", csv: "text/csv", tsv: "text/tab-separated-values",
  html: "text/html", htm: "text/html", xhtml: "application/xhtml+xml", css: "text/css", scss: "text/plain", sass: "text/plain", less: "text/plain",
  xml: "application/xml", xsl: "application/xml", xslt: "application/xml", svg: "image/svg+xml", json: "application/json", jsonc: "application/json",
  json5: "application/json", jsonl: "application/x-ndjson", ndjson: "application/x-ndjson", yaml: "application/yaml", yml: "application/yaml",
  toml: "application/toml", ini: "text/plain", conf: "text/plain", cfg: "text/plain", properties: "text/plain", env: "text/plain",
  sql: "application/sql", tex: "application/x-tex", bib: "text/plain", diff: "text/plain", patch: "text/plain", lock: "text/plain",
  // source code
  js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript", jsx: "text/javascript", ts: "text/typescript", mts: "text/typescript",
  cts: "text/typescript", tsx: "text/typescript", py: "text/x-python", rb: "text/x-ruby", go: "text/x-go", rs: "text/x-rust", java: "text/x-java",
  kt: "text/x-kotlin", kts: "text/x-kotlin", swift: "text/x-swift", c: "text/x-c", h: "text/x-c", cpp: "text/x-c++", cc: "text/x-c++", cxx: "text/x-c++",
  hpp: "text/x-c++", cs: "text/x-csharp", php: "text/x-php", sh: "text/x-shellscript", bash: "text/x-shellscript", zsh: "text/x-shellscript",
  fish: "text/x-shellscript", ps1: "text/plain", bat: "text/plain", cmd: "text/plain", lua: "text/x-lua", pl: "text/x-perl", pm: "text/x-perl",
  r: "text/x-r", scala: "text/x-scala", dart: "text/x-dart", vue: "text/plain", svelte: "text/plain", astro: "text/plain", graphql: "text/plain",
  gql: "text/plain", proto: "text/plain", tf: "text/plain", hcl: "text/plain", nix: "text/plain", ex: "text/plain", exs: "text/plain",
  erl: "text/plain", hs: "text/plain", ml: "text/plain", clj: "text/plain", zig: "text/plain", sol: "text/plain", gradle: "text/plain",
  makefile: "text/plain", mk: "text/plain", cmake: "text/plain", dockerfile: "text/plain", gitignore: "text/plain", gitattributes: "text/plain",
  editorconfig: "text/plain", npmrc: "text/plain",
  // documents
  pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet", odp: "application/vnd.oasis.opendocument.presentation", epub: "application/epub+zip",
  // images
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp",
  ico: "image/x-icon", tif: "image/tiff", tiff: "image/tiff", heic: "image/heic",
  // audio and video
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac", opus: "audio/opus",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", avi: "video/x-msvideo", ogv: "video/ogg",
  // archives and binaries
  zip: "application/zip", gz: "application/gzip", tgz: "application/gzip", tar: "application/x-tar", bz2: "application/x-bzip2",
  xz: "application/x-xz", "7z": "application/x-7z-compressed", rar: "application/vnd.rar", wasm: "application/wasm", woff: "font/woff",
  woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", jar: "application/java-archive", exe: "application/vnd.microsoft.portable-executable",
  dll: "application/vnd.microsoft.portable-executable", so: "application/octet-stream", dylib: "application/octet-stream", bin: "application/octet-stream",
};

/** Names without a (known) extension that hold plain text. */
const TEXT_NAMES = new Set([
  "makefile", "gnumakefile", "dockerfile", "license", "licence", "readme", "changelog", "changes", "authors", "contributors", "maintainers", "notice",
  "copying", "copyright", "version", "gemfile", "rakefile", "procfile", "codeowners", "jenkinsfile", "vagrantfile", "brewfile", "justfile",
  ".gitignore", ".gitattributes", ".gitmodules", ".dockerignore", ".editorconfig", ".env", ".npmrc", ".prettierrc", ".eslintrc", ".babelrc", ".bashrc",
]);

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 || dot === name.length - 1 ? "" : name.slice(dot + 1).toLowerCase();
}

/** The MIME type implied by a file name, or null when it is unknown. */
export function guessMime(name: string): string | null {
  const base = name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;
  const ext = extensionOf(base);
  if (ext && BY_EXTENSION[ext]) return BY_EXTENSION[ext]!;
  if (TEXT_NAMES.has(base.toLowerCase())) return "text/plain";
  return null;
}

/** Types whose content can run or restyle the page when a browser renders it: shown as plain-text source instead. */
const ACTIVE = new Set([
  "text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml", "text/javascript", "application/javascript",
  "application/x-javascript", "text/ecmascript", "application/ecmascript", "text/css", "application/x-shockwave-flash",
  "text/x-component", "application/hta", "text/vbscript",
]);

const TEXT_APPLICATION = new Set([
  "application/json", "application/x-ndjson", "application/yaml", "application/x-yaml", "application/toml", "application/sql", "application/x-tex",
  "application/x-sh", "application/x-shellscript", "application/x-httpd-php", "application/graphql", "application/ld+json", "application/typescript",
]);

export type ContentClass = "image" | "audio" | "video" | "pdf" | "text" | "active" | "other";

export function classify(mime: string | null): ContentClass {
  if (!mime) return "other";
  const type = mime.toLowerCase();
  if (ACTIVE.has(type) || type.endsWith("+xml")) return "active";
  if (type === "application/pdf") return "pdf";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("text/") || TEXT_APPLICATION.has(type) || type.endsWith("+json")) return "text";
  return "other";
}

export interface ServingPlan {
  contentType: string;
  disposition: "inline" | "attachment";
  /** PDF viewers cannot run inside a sandboxed document, so PDFs get the policy without `sandbox`. */
  sandbox: boolean;
}

/**
 * Decides how to serve a file. Inline only for images (not SVG), audio, video, PDF and plain text; HTML, SVG, XML,
 * scripts and styles are shown as `text/plain` source; every other type, and every request with `download`, is an
 * attachment (active types as application/octet-stream).
 */
export function servingPlan(name: string, download: boolean): ServingPlan {
  const mime = guessMime(name);
  const kind = classify(mime);
  if (download) {
    // Downloads are never rendered, but keep their type where it is harmless; active types become opaque bytes.
    const contentType = kind === "active" ? "application/octet-stream" : kind === "text" ? "text/plain; charset=utf-8" : (mime ?? "application/octet-stream");
    return { contentType, disposition: "attachment", sandbox: true };
  }
  switch (kind) {
    case "image":
    case "audio":
    case "video":
      return { contentType: mime!, disposition: "inline", sandbox: true };
    case "pdf":
      return { contentType: mime!, disposition: "inline", sandbox: false };
    case "text":
    case "active":
      return { contentType: "text/plain; charset=utf-8", disposition: "inline", sandbox: true };
    default:
      return { contentType: "application/octet-stream", disposition: "attachment", sandbox: true };
  }
}

export const CONTENT_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";
/** PDF viewers cannot run inside a sandboxed document. */
export const PDF_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

const encodeRfc5987 = (value: string) => encodeURIComponent(value).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

/** Content-Disposition with an ASCII fallback and the RFC 6266 / 5987 UTF-8 `filename*`. */
export function contentDisposition(type: "inline" | "attachment", filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\%;]/g, "_");
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(filename)}`;
}

/** Headers every response carrying repository content must have. */
export function contentHeaders(sandbox = true): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Content-Security-Policy": sandbox ? CONTENT_CSP : PDF_CSP,
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-cache",
    Vary: "Cookie, Authorization",
  };
}
