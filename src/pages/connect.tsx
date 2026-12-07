import { Bot, Globe, KeyRound, Terminal } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { API_TOKEN_PREFIX, PRODUCT_NAME } from "../../shared/brand";
import { useConfig, useMeOptional } from "../lib/queries";
import { Card, CodeBlock, Container, CopyButton, Input, PageLoader, Tabs, TabPanel } from "../components/ui";

/** ssh://user@host[:port]/owner/repo.git, or the scp-like form user@host:owner/repo.git on port 22. */
export function sshCloneUrls(ssh: { host: string; port: number; user: string }, path: string) {
  const url = `ssh://${ssh.user}@${ssh.host}${ssh.port === 22 ? "" : `:${ssh.port}`}/${path}.git`;
  const scp = ssh.port === 22 ? `${ssh.user}@${ssh.host}:${path}.git` : null;
  return { url, scp };
}

export function ConnectPage() {
  const config = useConfig().data;
  const me = useMeOptional().data;
  const [tab, setTab] = useState("claude");
  if (!config) return <PageLoader />;
  const base = config.baseUrl.replace(/\/$/, "");
  const mcpUrl = `${base}/mcp`;
  const host = new URL(base).host;
  const example = me ? `${me.user.handle}/<repo>` : "<owner>/<repo>";
  const ssh = config.ssh;
  const sshUrls = ssh ? sshCloneUrls(ssh, example) : null;
  return (
    <Container className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Connect git &amp; MCP</h1>
        <p className="mt-1 text-sm text-muted">Clone and push over HTTPS{ssh ? " or SSH" : ""}, and let AI agents work with {PRODUCT_NAME} through MCP.</p>
      </div>

      <Card title={<span className="flex items-center gap-2"><Globe className="size-4" />Git over HTTPS</span>} description="Sign in with a personal access token as the password (any username).">
        <div className="space-y-3 text-sm text-fg2">
          <ol className="list-decimal space-y-2 pl-5">
            <li>
              Create a token with the <b>write</b> scope (to push) under{" "}
              <Link to="/settings/tokens" className="text-accent underline">
                Settings → Access tokens
              </Link>
              . Tokens start with <code className="font-mono">{API_TOKEN_PREFIX}</code>.
            </li>
            <li>Store credentials so git asks only once:</li>
          </ol>
          <CodeBlock label="Credential helper (pick one)" code={`git config --global credential.helper store         # plain file ~/.git-credentials\ngit config --global credential.helper osxkeychain   # macOS\ngit config --global credential.helper manager       # Git Credential Manager (Windows, Linux)`} />
          <CodeBlock label="Clone" code={`git clone ${base}/${example}.git\n# Username: anything (e.g. ${me?.user.handle ?? "git"})  Password: your token`} />
          <CodeBlock label="Non-interactive (CI)" code={`git clone https://oauth2:$GIT_MCP_TOKEN@${host}/${example}.git`} />
        </div>
      </Card>

      {ssh && sshUrls && (
        <Card title={<span className="flex items-center gap-2"><Terminal className="size-4" />Git over SSH</span>} description="Authenticate with a public key registered in your settings.">
          <div className="space-y-3 text-sm text-fg2">
            <p>
              Add your public key under{" "}
              <Link to="/settings/ssh-keys" className="text-accent underline">
                Settings → SSH keys
              </Link>
              , then clone:
            </p>
            <CodeBlock label="Clone" code={[`git clone ${sshUrls.url}`, ...(sshUrls.scp ? [`git clone ${sshUrls.scp}`] : [])].join("\n")} />
            <CodeBlock label="Test your key" code={`ssh -T ${ssh.port === 22 ? "" : `-p ${ssh.port} `}${ssh.user}@${ssh.host}`} />
            {ssh.hostKeyFingerprints.length > 0 && (
              <div>
                <p className="mb-1.5">The first time you connect, check that the server's host key matches one of these fingerprints:</p>
                <ul className="space-y-1 rounded-lg border border-line bg-subtle p-3 font-mono text-xs break-all">
                  {ssh.hostKeyFingerprints.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </Card>
      )}

      <Card title={<span className="flex items-center gap-2"><Bot className="size-4" />MCP server</span>} description="A Streamable HTTP MCP endpoint. Agents see exactly the repositories you can see; sign in with OAuth or a token.">
        <div className="space-y-4">
          <div className="flex gap-2">
            <Input readOnly value={mcpUrl} className="font-mono" aria-label="MCP server URL" onFocus={(e) => e.target.select()} />
            <CopyButton text={mcpUrl} label="Copy URL" />
          </div>
          <Tabs
            value={tab}
            onValueChange={setTab}
            tabs={[
              { value: "claude", label: "Claude Code" },
              { value: "other", label: "Other clients" },
              { value: "token", label: "Bearer token" },
            ]}
          >
            <TabPanel value="claude" className="space-y-3 pt-4 text-sm">
              <CodeBlock code={`claude mcp add --transport http git-mcp ${mcpUrl}`} />
              <p className="text-muted">
                Then run <code className="font-mono">/mcp</code> in Claude Code and choose the server: your browser opens to sign in and approve read-only or read-and-write access.
              </p>
            </TabPanel>
            <TabPanel value="other" className="space-y-3 pt-4 text-sm text-fg2">
              <p>Any MCP client with Streamable HTTP and OAuth support (Cursor, VS Code, Claude Desktop, r5d, …) can connect: add a remote/HTTP server with the URL above and sign in when asked.</p>
              <CodeBlock label="Typical JSON configuration" code={JSON.stringify({ mcpServers: { "git-mcp": { type: "http", url: mcpUrl } } }, null, 2)} />
            </TabPanel>
            <TabPanel value="token" className="space-y-3 pt-4 text-sm text-fg2">
              <p>
                For clients without OAuth, create a{" "}
                <Link to="/settings/tokens" className="text-accent underline">
                  personal access token
                </Link>{" "}
                (read for browsing, write to commit and open merge requests) and send it as a header:
              </p>
              <CodeBlock code={JSON.stringify({ mcpServers: { "git-mcp": { type: "http", url: mcpUrl, headers: { Authorization: "Bearer <token>" } } } }, null, 2)} />
            </TabPanel>
          </Tabs>
          <p className="flex items-center gap-1.5 text-xs text-muted">
            <KeyRound className="size-3.5" />
            Manage connected agents under{" "}
            <Link to="/settings/apps" className="text-accent underline">
              Settings → Authorized apps
            </Link>
            .
          </p>
        </div>
      </Card>
    </Container>
  );
}
