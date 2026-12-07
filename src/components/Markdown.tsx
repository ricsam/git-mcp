/**
 * Safe Markdown rendering (react-markdown + remark-gfm). Raw HTML is never rendered (skipHtml), links are limited to
 * http(s), mailto, relative and anchor URLs, and external links open with rel="noopener noreferrer nofollow".
 * Exports: Markdown({ children, className, transformLink?, transformImage? }), safeUrl(url).
 * transformLink/transformImage let repository pages rewrite relative URLs (e.g. to /:owner/:repo/blob/… or raw).
 */
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "../lib/format";

export function safeUrl(url: string): string {
  const u = defaultUrlTransform(url);
  if (!u) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) && !/^(https?|mailto):/i.test(u)) return "";
  return u;
}

export function Markdown({
  children,
  className,
  transformLink,
  transformImage,
}: {
  children: string;
  className?: string;
  transformLink?: (href: string) => string;
  transformImage?: (src: string) => string;
}) {
  return (
    <div className={cn("markdown text-sm leading-relaxed break-words", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={(url, key) => {
          const safe = safeUrl(url);
          if (!safe) return "";
          if (key === "src" && transformImage) return transformImage(safe);
          if (key === "href" && transformLink) return transformLink(safe);
          return safe;
        }}
        components={{
          a: ({ href, children, node: _n, ...rest }) => {
            const external = !!href && /^https?:/i.test(href);
            return (
              <a href={href || undefined} {...rest} {...(external ? { target: "_blank", rel: "noopener noreferrer nofollow" } : {})}>
                {children}
              </a>
            );
          },
          img: ({ src, alt, node: _n }) => (src ? <img src={typeof src === "string" ? src : undefined} alt={alt ?? ""} loading="lazy" referrerPolicy="no-referrer" /> : null),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
