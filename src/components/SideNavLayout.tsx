import type { ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { cn } from "../lib/format";
import { Container } from "./ui";

/** Settings-style page: a title, a vertical section nav (horizontal on small screens) and the content. */
export function SideNavLayout({ title, items, children }: { title: ReactNode; items: { to: string; label: ReactNode; icon?: ReactNode; end?: boolean }[]; children: ReactNode }) {
  return (
    <Container>
      <h1 className="mb-5 text-xl font-semibold">{title}</h1>
      <div className="grid gap-6 md:grid-cols-[210px_minmax(0,1fr)]">
        <nav aria-label="Sections" className="-mx-1 flex gap-1 overflow-x-auto md:mx-0 md:flex-col">
          {items.map((i) => (
            <NavLink
              key={i.to}
              to={i.to}
              end={i.end ?? true}
              className={({ isActive }) =>
                cn(
                  "flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm whitespace-nowrap text-fg2 hover:bg-hover hover:text-fg [&_svg]:size-4 [&_svg]:text-muted",
                  isActive && "bg-selected font-medium text-accent hover:bg-selected [&_svg]:text-accent",
                )
              }
            >
              {i.icon}
              {i.label}
            </NavLink>
          ))}
        </nav>
        <div className="min-w-0 space-y-6">{children}</div>
      </div>
    </Container>
  );
}
