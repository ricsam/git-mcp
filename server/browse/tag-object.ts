/** Annotated tag objects, written with `git mktag` (no working tree and no `git tag`, so the ref can move compare-and-swap). */
import type { RepoGit } from "../git/read";
import type { Identity } from "../git/store";

const CRUD = /[\u0000-\u0020.,:;<>"\\']/;

/**
 * A name or email as git itself writes it into commit and tag headers: no angle brackets or line breaks inside, and no
 * "crud" (spaces, dots, commas, quotes, …) at either end. Empty when nothing is left.
 */
export function gitIdentPart(value: string): string {
  const cleaned = value.replace(/[<>\r\n\u0000]/g, "");
  let start = 0;
  let end = cleaned.length;
  while (start < end && CRUD.test(cleaned[start]!)) start++;
  while (end > start && CRUD.test(cleaned[end - 1]!)) end--;
  return cleaned.slice(start, end);
}

export interface TagInput {
  /** The commit SHA the tag points to. */
  object: string;
  name: string;
  tagger: Identity;
  message: string;
}

/** Writes a tag object for a commit and returns its SHA. */
export async function mktag(git: RepoGit, input: TagInput): Promise<string> {
  const when = Math.floor((input.tagger.date ?? new Date()).getTime() / 1000);
  const message = input.message.replace(/\r\n/g, "\n");
  const body =
    `object ${input.object}\ntype commit\ntag ${input.name}\n` +
    `tagger ${gitIdentPart(input.tagger.name) || "unknown"} <${gitIdentPart(input.tagger.email).replace(/\s/g, "")}> ${when} +0000\n\n` +
    (message.endsWith("\n") ? message : `${message}\n`);
  return (await git.git.text(["mktag"], { gitDir: git.gitDir, input: body })).trim();
}
