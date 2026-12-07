/** Browsing tools: branches, tags, directories, files, code search, history and comparisons. */
import { z } from "zod";
import type { BlameResponse, BlobResponse, Branch, CodeSearchResult, Commit, CommitDetail, CompareResult, Page, Tag, TreeEntry, TreeResponse } from "../../../shared/types";
import { SHORT_SHA_PATTERN } from "../../../shared/refs";
import { branchLine, commitFacts, commitLine, commitMessage, searchLines, tagLine, treeLines } from "../render";
import { RestError } from "../rest";
import {
  MAX_IMAGE_BYTES,
  clipLines,
  day,
  formatBytes,
  numberLines,
  oneLine,
  plural,
  readBody,
  splitContent,
  untrusted,
} from "../text";
import {
  READ_ONLY,
  type RepoAddress,
  type ToolContext,
  ToolInputError,
  UNTRUSTED_DESCRIPTION,
  cursorField,
  line,
  defineTool,
  limitField,
  pageFooter,
  parseRepo,
  pathField,
  refField,
  repoField,
} from "./common";
import { diffSection } from "./diff";

/** Text in one read_file result is at most this long (the client's own limits are lower still). */
export const MAX_FILE_CHARS = 50_000;
export const DEFAULT_FILE_LINES = 2000;
/** The most of a very large text file read through the raw endpoint. */
export const MAX_SCAN_BYTES = 4 * 1024 * 1024;
/** Files in another text encoding are shown (lossily) up to this size. */
export const LOSSY_MAX_BYTES = 1024 * 1024;
const MAX_TREE_ENTRIES = 400;
const MAX_TREE_REQUESTS = 40;

const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

const isEmptyRepo = (error: unknown) => error instanceof RestError && error.code === "not_found" && (error.details as { empty?: boolean } | undefined)?.empty === true;

const refLabel = (ref: { name: string; kind: string; sha: string }) => (ref.kind === "commit" ? `commit ${ref.sha.slice(0, 7)}` : `${ref.name} (${ref.sha.slice(0, 7)})`);

/** The text of a file that is not valid UTF-8 but looks like text (no NUL bytes, few undecodable characters), or null. */
async function lossyText(ctx: ToolContext, address: RepoAddress, blob: BlobResponse): Promise<string | null> {
  let raw: { bytes: Uint8Array; complete: boolean };
  try {
    raw = await readBody(await ctx.rest.request("GET", `${address.api}/raw`, { query: { ref: blob.ref.sha, path: blob.path } }), LOSSY_MAX_BYTES);
  } catch (error) {
    if (error instanceof RestError) return null; // the file stays "binary" for the model
    throw error;
  }
  if (!raw.complete || raw.bytes.includes(0)) return null;
  const text = new TextDecoder("utf-8").decode(raw.bytes);
  const bad = text.match(/\uFFFD/g)?.length ?? 0;
  return bad <= 3 || bad <= text.length * 0.1 ? text : null;
}

async function listTree(ctx: ToolContext, address: RepoAddress, ref: string | undefined, path: string | undefined): Promise<TreeResponse> {
  return ctx.rest.json<TreeResponse>("GET", `${address.api}/tree`, { query: { ref, path } });
}

/** A 40-character SHA, or the SHA of the commit a branch or tag points to (the commit route takes SHAs). */
async function commitSha(ctx: ToolContext, address: RepoAddress, rev: string): Promise<string> {
  if (SHORT_SHA_PATTERN.test(rev)) return rev.toLowerCase();
  const page = await ctx.rest.json<Page<Commit>>("GET", `${address.api}/commits`, { query: { ref: rev, limit: 1 } });
  const commit = page.items[0];
  if (!commit) throw new RestError(404, "not_found", "Ref not found");
  return commit.sha;
}

export const browseTools = [
  defineTool({
    name: "list_branches",
    title: "List branches",
    description:
      "List a repository's branches: the default branch first, then by most recent commit, each with its latest commit and whether a branch protection rule matches it. aheadBehind adds how far each branch is ahead of and behind the default branch (slower). Find a branch by part of its name with query." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      repo: repoField,
      query: line(200).optional().describe("Only branches whose name contains this text."),
      aheadBehind: z.boolean().optional().describe("Also compute commits ahead of / behind the default branch."),
      limit: limitField(),
      cursor: cursorField,
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const page = await ctx.rest.json<Page<Branch>>("GET", `${address.api}/branches`, { query: { q: input.query, aheadBehind: input.aheadBehind ? "1" : undefined, cursor: input.cursor, limit: input.limit } });
      const header = `Branches of ${address.fullName}: ${page.items.length}${page.nextCursor ? " on this page" : ""}${input.query ? ` matching "${oneLine(input.query, 80)}"` : ""}.`;
      const text = page.items.length ? [header, "", untrusted(page.items.map(branchLine).join("\n")), "", pageFooter(page.nextCursor, "branches")] : [`${header} None${input.query ? "" : " (the repository is empty)"}.`];
      return {
        text: text.join("\n"),
        data: {
          branches: page.items.map((branch) => ({
            name: branch.name,
            sha: branch.commit.sha,
            default: branch.isDefault || undefined,
            protected: branch.protected || undefined,
            ahead: branch.aheadBehind?.ahead,
            behind: branch.aheadBehind?.behind,
          })),
          nextCursor: page.nextCursor,
        },
      };
    },
  }),

  defineTool({
    name: "list_tags",
    title: "List tags",
    description: "List a repository's tags, newest commit first, with the commit each points to and the message of annotated tags." + UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: { repo: repoField, limit: limitField(), cursor: cursorField },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const page = await ctx.rest.json<Page<Tag>>("GET", `${address.api}/tags`, { query: { cursor: input.cursor, limit: input.limit } });
      const header = `Tags of ${address.fullName}: ${page.items.length}${page.nextCursor ? " on this page" : ""}.`;
      const text = page.items.length ? [header, "", untrusted(page.items.map(tagLine).join("\n")), "", pageFooter(page.nextCursor, "tags")] : [`${header} None.`];
      return { text: text.join("\n"), data: { tags: page.items.map((tag) => ({ name: tag.name, sha: tag.commit.sha, annotated: tag.annotation ? true : undefined })), nextCursor: page.nextCursor } };
    },
  }),

  defineTool({
    name: "list_directory",
    title: "List a directory",
    description:
      "List the files and directories at a path of a repository (default: the root of the default branch) as an indented tree with file sizes; directories come first. depth 2 or 3 also lists subdirectories (bounded; list a subdirectory to go further). Reports a README in the directory. Use read_file to read a file." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      repo: repoField,
      ref: refField.optional(),
      path: pathField.optional(),
      depth: z.coerce.number().int().min(1).max(3).optional().describe("How many levels to list (default 1)."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      let first: TreeResponse;
      try {
        first = await listTree(ctx, address, input.ref, input.path);
      } catch (error) {
        if (isEmptyRepo(error)) return { text: `${address.fullName} is empty: it has no commits yet, so there is nothing to list. commit_files can create the first commit (needs write access).`, data: { repo: address.fullName, empty: true } };
        throw error;
      }
      const depth = input.depth ?? 1;
      const lines: string[] = [];
      const flat: { path: string; type: TreeEntry["type"]; size: number | null }[] = [];
      let requests = 1;
      let cut = false;
      const walk = async (tree: TreeResponse, level: number): Promise<void> => {
        for (const entry of tree.entries) {
          if (flat.length >= MAX_TREE_ENTRIES) {
            cut = true;
            return;
          }
          lines.push(...treeLines([entry], level - 1));
          flat.push({ path: entry.path, type: entry.type, size: entry.size });
          if (entry.type === "tree" && level < depth) {
            if (requests >= MAX_TREE_REQUESTS) {
              cut = true;
              continue;
            }
            requests++;
            await walk(await listTree(ctx, address, tree.ref.sha, entry.path), level + 1);
            if (cut && flat.length >= MAX_TREE_ENTRIES) return;
          }
        }
      };
      await walk(first, 1);
      const where = first.path ? `/${first.path}` : "/";
      const header = `${address.fullName} @ ${refLabel(first.ref)}, directory ${where}: ${plural(first.entries.length, "entry", "entries")}${depth > 1 ? ` (${flat.length} listed down to depth ${depth})` : ""}.`;
      const text = [header, "", lines.length ? untrusted(lines.join("\n")) : "The directory is empty."];
      if (cut) text.push("", `The listing was cut after ${flat.length} entries: list a subdirectory (path=…) to see more.`);
      if (first.readme) text.push("", `README: ${first.readme.path} (read it with read_file).`);
      return {
        text: text.join("\n"),
        data: { repo: address.fullName, ref: { name: first.ref.name, kind: first.ref.kind, sha: first.ref.sha }, path: first.path, entries: flat.map((entry) => ({ path: entry.path, type: entry.type, size: entry.size ?? undefined })), truncated: cut || undefined, readme: first.readme?.path },
      };
    },
  }),

  defineTool({
    name: "read_file",
    title: "Read a file",
    description:
      `Read a text file of a repository at a ref (default: the default branch). Lines come back numbered; ${DEFAULT_FILE_LINES} lines or about ${MAX_FILE_CHARS / 1000} KB at a time: when the file is longer, the result says which line to continue at (startLine). Choose a window with startLine and endLine (1-based, inclusive). Small images (PNG, JPEG, GIF, WebP) are returned as images; other binary files are only described. Notes line endings (CRLF) so you can keep them when you change the file with commit_files.` +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      repo: repoField,
      path: pathField.min(1).describe("Path of the file, relative to the repository root."),
      ref: refField.optional(),
      startLine: z.coerce.number().int().min(1).optional().describe("First line to return (default 1)."),
      endLine: z.coerce.number().int().min(1).optional().describe(`Last line to return, inclusive (default: ${DEFAULT_FILE_LINES - 1} lines after startLine).`),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      if (input.endLine !== undefined && input.startLine !== undefined && input.endLine < input.startLine) throw new ToolInputError("endLine must not be smaller than startLine");
      let blob: BlobResponse;
      try {
        blob = await ctx.rest.json<BlobResponse>("GET", `${address.api}/blob`, { query: { ref: input.ref, path: input.path } });
      } catch (error) {
        if (error instanceof RestError && error.code === "not_found" && !isEmptyRepo(error)) throw new RestError(error.status, error.code, `${error.message}. If ${input.path} is a directory, use list_directory.`, error.details);
        throw error;
      }
      const where = `${address.fullName} @ ${refLabel(blob.ref)} — ${blob.path}`;
      const meta = { repo: address.fullName, ref: { name: blob.ref.name, kind: blob.ref.kind, sha: blob.ref.sha }, path: blob.path, blobSha: blob.sha, size: blob.size };
      const url = ctx.urls.blob(address.fullName, blob.ref.kind === "commit" ? blob.ref.sha : blob.ref.name, blob.path);

      if (blob.symlinkTarget !== null) return { text: `${where}\nThis is a symbolic link to ${untrusted(blob.symlinkTarget)}\nRead the target with read_file path=<resolved path>.`, data: { ...meta, symlinkTarget: blob.symlinkTarget } };

      let content = blob.content;
      let scanned: { cutAtBytes: number } | null = null;
      let lossy = false;
      if (blob.binary) {
        const extension = blob.path.split(".").pop()?.toLowerCase() ?? "";
        const mimeType = IMAGE_TYPES[extension];
        if (mimeType && blob.size <= MAX_IMAGE_BYTES) {
          const raw = await readBody(await ctx.rest.request("GET", `${address.api}/raw`, { query: { ref: blob.ref.sha, path: blob.path } }), MAX_IMAGE_BYTES);
          if (raw.complete) return { text: `${where}\nImage (${mimeType}, ${formatBytes(blob.size)}), shown below.\nWeb: ${url}`, data: { ...meta, image: true }, images: [{ data: Buffer.from(raw.bytes).toString("base64"), mimeType }] };
        }
        // Text in another encoding (Latin-1, …) is not valid UTF-8 but has no NUL bytes and mostly decodable characters.
        const decoded = blob.size <= LOSSY_MAX_BYTES ? await lossyText(ctx, address, blob) : null;
        if (decoded === null) return { text: `${where}\nBinary file (${formatBytes(blob.size)}); its bytes are not returned. View it in the web app: ${url}`, data: { ...meta, binary: true } };
        content = decoded;
        lossy = true;
      } else if (content === null || blob.truncated) {
        // Larger than the blob endpoint's text limit: read what we can from the raw bytes.
        const raw = await readBody(await ctx.rest.request("GET", `${address.api}/raw`, { query: { ref: blob.ref.sha, path: blob.path } }), MAX_SCAN_BYTES);
        let text = new TextDecoder("utf-8").decode(raw.bytes);
        if (!raw.complete) {
          // Drop the line the cut falls in: only whole lines are shown.
          const lastBreak = text.lastIndexOf("\n");
          text = lastBreak >= 0 ? text.slice(0, lastBreak + 1) : "";
          scanned = { cutAtBytes: MAX_SCAN_BYTES };
        }
        content = text;
      }
      if (content === null) content = "";
      const split = splitContent(content);
      const total = split.lines.length;
      const notes: string[] = [];
      if (lossy) notes.push("The file is not valid UTF-8 (probably another encoding such as Latin-1): invalid bytes are shown as U+FFFD (�). Do not rewrite it with commit_files, that would change its encoding.");
      if (split.lineEnding !== "lf") notes.push(`Line endings: ${split.lineEnding === "crlf" ? "CRLF (\\r\\n); keep them when you rewrite this file" : "mixed LF and CRLF"}.`);
      if (blob.lfs) notes.push(`This is a Git LFS pointer (object ${blob.lfs.oid.slice(0, 12)}…, ${formatBytes(blob.lfs.size)}); the real file is stored in LFS and is not served here.`);
      if (blob.mode === "100755") notes.push("The file is executable.");
      if (total === 0) return { text: [where, `The file is empty (${formatBytes(blob.size)}).`, ...notes].join("\n"), data: { ...meta, totalLines: 0 } };
      const start = input.startLine ?? 1;
      if (start > total)
        return {
          text: [where, scanned ? `Only the first ${formatBytes(scanned.cutAtBytes)} (${plural(total, "line")}) of this ${formatBytes(blob.size)} file can be read through MCP; startLine=${start} is beyond that.` : `The file has ${plural(total, "line")}; startLine=${start} is past the end. Use startLine between 1 and ${total}.`].join("\n"),
          data: { ...meta, totalLines: total },
        };
      const requestedEnd = Math.min(total, input.endLine ?? start + DEFAULT_FILE_LINES - 1);
      const width = String(requestedEnd).length;
      const numbered = numberLines(split.lines.slice(start - 1, requestedEnd), start, width).split("\n");
      const clipped = clipLines(numbered, MAX_FILE_CHARS);
      const end = start + clipped.lines.length - 1;
      const size = scanned ? `the first ${plural(total, "line")} of a ${formatBytes(blob.size)} file` : `${plural(total, "line")}, ${formatBytes(blob.size)}${blob.size > 0 && !split.endsWithNewline ? ", no newline at the end" : ""}`;
      const header = `${where} — ${size}; showing lines ${start}–${end}${end < total ? ` of ${total}` : ""}.`;
      const text = [header, ...notes, "", untrusted(clipped.lines.join("\n"))];
      const more = end < total;
      if (more) text.push("", `${clipped.clipped && end < requestedEnd ? "The size limit of one result was reached. " : ""}To continue, read_file again with startLine=${end + 1}.`);
      if (scanned) text.push("", `This file is ${formatBytes(blob.size)}: only its first ${formatBytes(scanned.cutAtBytes)} can be read through MCP. Use the web app or a clone for the rest.`);
      return { text: text.join("\n"), data: { ...meta, totalLines: total, startLine: start, endLine: end, nextStartLine: more ? end + 1 : undefined, lineEnding: split.lineEnding, lfs: blob.lfs ?? undefined } };
    },
  }),

  defineTool({
    name: "blame",
    title: "Who wrote each line",
    description:
      "Show who last changed each line of a text file: the file's lines grouped by the commit that introduced them (short SHA, date, author, subject). Use it to find out why a line is the way it is, then get_commit for the whole change. Shows 200 lines at a time; startLine and endLine pick the window." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      repo: repoField,
      path: pathField.min(1).describe("Path of the file."),
      ref: refField.optional(),
      startLine: z.coerce.number().int().min(1).optional().describe("First line to show (default 1)."),
      endLine: z.coerce.number().int().min(1).optional().describe("Last line to show (default: 199 lines after startLine)."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      if (input.endLine !== undefined && input.startLine !== undefined && input.endLine < input.startLine) throw new ToolInputError("endLine must not be smaller than startLine");
      const blame = await ctx.rest.json<BlameResponse>("GET", `${address.api}/blame`, { query: { ref: input.ref, path: input.path } });
      const total = blame.lines.length;
      const start = input.startLine ?? 1;
      const where = `${address.fullName} @ ${refLabel(blame.ref)} — ${blame.path}`;
      if (start > total) return { text: `${where}\nThe file has ${plural(total, "line")}; startLine=${start} is past the end.`, data: { repo: address.fullName, path: blame.path, totalLines: total } };
      const end = Math.min(total, input.endLine ?? start + 199);
      const width = String(end).length;
      const out: string[] = [];
      for (const range of blame.ranges) {
        const first = Math.max(range.startLine, start);
        const last = Math.min(range.startLine + range.lineCount - 1, end);
        if (first > last) continue;
        const commit = range.commit;
        out.push(`${commit.shortSha} ${day(commit.author.date)} ${oneLine(commit.author.name, 40)} — ${oneLine(commit.subject, 100)}`);
        out.push(numberLines(blame.lines.slice(first - 1, last), first, width).split("\n").map((row) => `  ${row}`).join("\n"));
      }
      const clipped = clipLines(out.join("\n").split("\n"), MAX_FILE_CHARS);
      const shown = clipped.clipped ? clipped.lines.length : out.join("\n").split("\n").length;
      const text = [`${where} — blame of lines ${start}–${end} of ${total}.`, "", untrusted(clipped.lines.join("\n"))];
      if (clipped.clipped) text.push("", `The size limit of one result was reached after ${shown} rows: ask for a smaller window with startLine and endLine.`);
      else if (end < total) text.push("", `To continue, call blame again with startLine=${end + 1}.`);
      return { text: text.join("\n"), data: { repo: address.fullName, ref: { name: blame.ref.name, sha: blame.ref.sha }, path: blame.path, totalLines: total, startLine: start, endLine: end, nextStartLine: end < total && !clipped.clipped ? end + 1 : undefined } };
    },
  }),

  defineTool({
    name: "search_code",
    title: "Search code",
    description:
      "Search file contents for a literal, case-insensitive text (not a regular expression). With repo: that repository at ref (default: its default branch), optionally under path. Without repo: the default branches of every repository the user can read (the most recently pushed first; the search is bounded, so results may be incomplete). Returns file, line number and the matching line. Then read_file for context." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      query: line(200).describe("The text to look for (one line)."),
      repo: repoField.optional().describe("Limit the search to this repository (owner/name). Without it all readable repositories are searched."),
      ref: refField.optional().describe("With repo: the branch, tag or commit to search (default: the default branch)."),
      path: pathField.optional().describe("With repo: only search under this path."),
      limit: limitField(100, 30),
    },
    async run(input, ctx) {
      if (!input.repo && (input.ref !== undefined || input.path !== undefined)) throw new ToolInputError("ref and path need repo: they only apply to the search in one repository");
      const address = input.repo ? parseRepo(input.repo, ctx.baseUrl) : null;
      const result = address
        ? await ctx.rest.json<CodeSearchResult>("GET", `${address.api}/search`, { query: { q: input.query, ref: input.ref, path: input.path, limit: input.limit } })
        : await ctx.rest.json<CodeSearchResult>("GET", "/api/search/code", { query: { q: input.query, limit: input.limit } });
      const scope = address ? `${address.fullName}${input.ref ? ` @ ${input.ref}` : ""}${input.path ? ` under ${input.path}` : ""}` : "all repositories you can read";
      const header = `${plural(result.hits.length, "match", "matches")} for "${oneLine(input.query, 100)}" in ${scope}${result.truncated ? " (more exist)" : ""}.`;
      const text = [header];
      if (result.hits.length) text.push("", untrusted(searchLines(result.hits, !address).join("\n")));
      if (result.truncated) text.push("", address ? "More matches exist than were returned: narrow the query, set path, or raise limit." : "The search was cut short (limits on matches, repositories or time): narrow the query or search one repository with repo.");
      if (result.hits.length) text.push("", "read_file shows a file with line numbers (startLine/endLine to jump to a match).");
      return { text: text.join("\n"), data: { hits: result.hits.map((hit) => ({ repo: hit.repo.fullName, ref: hit.ref, path: hit.path, line: hit.line })), truncated: result.truncated } };
    },
  }),

  defineTool({
    name: "list_commits",
    title: "List commits",
    description:
      "List the commit history reachable from a ref (default: the default branch), newest first; restrict it to a path (a file or directory), an author (name or email text) or a date range. Each line has the short SHA, date, author and subject. Use get_commit for one commit's message and changes." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      repo: repoField,
      ref: refField.optional(),
      path: pathField.optional().describe("Only commits that changed this file or directory."),
      author: line(200).optional().describe("Only commits whose author name or email contains this text."),
      since: line(100).optional().describe("Only commits after this date (ISO 8601, e.g. 2026-01-31)."),
      until: line(100).optional().describe("Only commits before this date (ISO 8601)."),
      limit: limitField(100, 30),
      cursor: cursorField,
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      let page: Page<Commit>;
      try {
        page = await ctx.rest.json<Page<Commit>>("GET", `${address.api}/commits`, { query: { ref: input.ref, path: input.path, author: input.author, since: input.since, until: input.until, cursor: input.cursor, limit: input.limit } });
      } catch (error) {
        if (isEmptyRepo(error)) return { text: `${address.fullName} is empty: it has no commits yet. commit_files can create the first commit (needs write access).`, data: { repo: address.fullName, empty: true, commits: [], nextCursor: null } };
        throw error;
      }
      const scope = [input.ref ?? "the default branch", input.path ? `touching ${input.path}` : null, input.author ? `by "${oneLine(input.author, 60)}"` : null].filter(Boolean).join(", ");
      const header = `Commits of ${address.fullName} (${scope}): ${page.items.length}${page.nextCursor ? " on this page" : ""}.`;
      const text = page.items.length ? [header, "", untrusted(page.items.map(commitLine).join("\n")), "", pageFooter(page.nextCursor, "commits"), "get_commit shows one commit in full."] : [`${header} None.`];
      return { text: text.join("\n"), data: { commits: page.items.map((commit) => ({ sha: commit.sha, subject: commit.subject, author: commit.author.name, date: commit.author.date })), nextCursor: page.nextCursor } };
    },
  }),

  defineTool({
    name: "get_commit",
    title: "Show a commit",
    description:
      "Show one commit: author, date, parents, the full message, the branches containing it and the changes as a unified patch (an overview of every file first). Large patches are cut with a note: fetch one file's patch with path, or only the file list with patch=false. Takes a commit SHA (full or abbreviated); a branch or tag name shows its latest commit." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      repo: repoField,
      sha: line(300).describe("Commit SHA, full or abbreviated (a branch or tag name works too)."),
      path: pathField.optional().describe("Only the changes to this file (the patch is shown even when the commit is large)."),
      patch: z.boolean().optional().describe("false: only the list of changed files, no patches."),
      ignoreWhitespace: z.boolean().optional().describe("Ignore whitespace changes."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const sha = await commitSha(ctx, address, input.sha);
      const detail = await ctx.rest.json<CommitDetail>("GET", `${address.api}/commits/${encodeURIComponent(sha)}`, { query: { path: input.path, w: input.ignoreWhitespace ? "1" : undefined } });
      const diff = diffSection(detail.diff, { patch: input.patch });
      const text = [commitFacts(detail.commit, ctx.urls, address.fullName, detail.branches), "", "Message:", untrusted(commitMessage(detail.commit)), "", ...diff.lines];
      return {
        text: text.join("\n"),
        data: { repo: address.fullName, sha: detail.commit.sha, subject: detail.commit.subject, author: detail.commit.author.name, date: detail.commit.author.date, parents: detail.commit.parents, branches: detail.branches, ...diff.data },
      };
    },
  }),

  defineTool({
    name: "compare",
    title: "Compare two refs",
    description:
      "Compare two refs of a repository: how many commits head is ahead of and behind base, the commits head adds (oldest first) and the changes merging head into base would bring (the diff from their merge base, like git diff base...head). headRepo compares against a branch of a fork. Use it to preview a merge or pull request before create_change." +
      UNTRUSTED_DESCRIPTION,
    write: false,
    annotations: READ_ONLY,
    input: {
      repo: repoField,
      base: refField.describe("The base: a branch, tag or commit, usually the target branch (for example main)."),
      head: refField.describe("The head: the branch, tag or commit with the changes."),
      headRepo: repoField.optional().describe("A readable fork of this repository (or of the same project) that holds head, as owner/name. Default: the same repository."),
      patch: z.boolean().optional().describe("false: only the commits and the list of changed files, no patches."),
      ignoreWhitespace: z.boolean().optional().describe("Ignore whitespace changes."),
    },
    async run(input, ctx) {
      const address = parseRepo(input.repo, ctx.baseUrl);
      const headRepo = input.headRepo ? parseRepo(input.headRepo, ctx.baseUrl).fullName : undefined;
      const result = await ctx.rest.json<CompareResult>("GET", `${address.api}/compare`, { query: { base: input.base, head: input.head, headRepo, w: input.ignoreWhitespace ? "1" : undefined } });
      const diff = diffSection(result.diff, { patch: input.patch });
      const lines = [
        `Comparing ${address.fullName} ${refLabel(result.base)} ← ${headRepo ?? address.fullName} ${refLabel(result.head)}: head is ${plural(result.aheadBy, "commit")} ahead and ${plural(result.behindBy, "commit")} behind${result.mergeBase ? `; merge base ${result.mergeBase.slice(0, 7)}` : "; no common history"}.`,
      ];
      if (result.commits.length) lines.push("", `Commits head adds (${result.commits.length}${result.commitsTruncated ? ", more not shown" : ""}, oldest first):`, untrusted(result.commits.map(commitLine).join("\n")));
      lines.push("", ...diff.lines);
      if (result.aheadBy > 0 && !headRepo) lines.push("", `To propose these changes: create_change with repo=${address.fullName}, sourceBranch=${input.head}, targetBranch=${input.base}.`);
      return {
        text: lines.join("\n"),
        data: { base: { name: result.base.name, sha: result.base.sha }, head: { name: result.head.name, sha: result.head.sha }, mergeBase: result.mergeBase, aheadBy: result.aheadBy, behindBy: result.behindBy, commits: result.commits.map((commit) => ({ sha: commit.sha, subject: commit.subject })), ...diff.data },
      };
    },
  }),
];

