/**
 * Git smart HTTP URLs: /<owner>/<repo>[.git]/info/refs?service=…, /<owner>/<repo>[.git]/git-upload-pack and
 * /<owner>/<repo>[.git]/git-receive-pack. They share the first URL segments with web pages (/<owner>/<repo>), so the
 * server routes them by this exact shape (server/index.ts) before falling back to the web app.
 */
export const GIT_HTTP_PATH = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

export type GitHttpEndpoint = "info/refs" | "git-upload-pack" | "git-receive-pack";

export function parseGitHttpPath(pathname: string): { owner: string; repo: string; endpoint: GitHttpEndpoint } | null {
  const match = GIT_HTTP_PATH.exec(pathname);
  if (!match) return null;
  let owner: string, repo: string;
  try {
    owner = decodeURIComponent(match[1]!);
    repo = decodeURIComponent(match[2]!);
  } catch {
    return null;
  }
  return { owner, repo, endpoint: match[3] as GitHttpEndpoint };
}

export function isGitHttpPath(pathname: string): boolean {
  return GIT_HTTP_PATH.test(pathname);
}
