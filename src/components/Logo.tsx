import { GitMerge } from "lucide-react";
import { cn } from "../lib/format";

/** The product mark: a rounded accent square with a merge glyph. */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-lg bg-accent-solid text-white [&_svg]:size-[60%]", className)} aria-hidden>
      <GitMerge />
    </span>
  );
}
