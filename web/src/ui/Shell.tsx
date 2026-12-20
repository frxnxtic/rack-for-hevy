import type { ComponentChildren } from "preact";
import { navigate } from "../main";

/** Public repository, set at submission time. */
export const REPO_URL = "https://github.com/frxnxtic/rack-for-hevy";

function Mark() {
  return (
    <svg width="22" height="22" viewBox="0 0 64 64" aria-hidden="true">
      <g fill="none" stroke="var(--accent)" stroke-width="6" stroke-linecap="round">
        <path d="M20 12v40M20 12h15a10 10 0 0 1 0 20H20M33 32l11 20" />
      </g>
    </svg>
  );
}

export function Link({ href, children, class: cls, current }: { href: string; children: ComponentChildren; class?: string; current?: boolean }) {
  return (
    <a
      href={href}
      class={cls}
      aria-current={current ? "page" : undefined}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}

export function Brand() {
  return (
    <Link href="/" class="brand wide">
      <Mark />
      <span>Rack</span>
      <span class="brand-for">for Hevy</span>
    </Link>
  );
}

export function Footer() {
  return (
    <footer class="footer small faint">
      <p>Independent companion for Hevy. Not affiliated with Hevy Studios. Rack is not made, endorsed or supported by Hevy.</p>
      <p>
        <Link href="/privacy">Data &amp; privacy</Link>
        {REPO_URL && <><span aria-hidden="true"> · </span><a href={REPO_URL} rel="noopener">Source</a></>}
      </p>
    </footer>
  );
}

const TABS = [
  { href: "/app", label: "Changes" },
  { href: "/app/gym", label: "My gym" },
  { href: "/app/settings", label: "Settings" },
];

export function AppShell({ children, wide }: { children: ComponentChildren; wide?: boolean }) {
  const here = location.pathname.replace(/\/+$/, "");
  return (
    <div class="page">
      <header class="appbar">
        <Brand />
        <nav class="tabs" aria-label="Sections">
          {TABS.map((t) => (
            <Link key={t.href} href={t.href} class="tab" current={here === t.href}>{t.label}</Link>
          ))}
        </nav>
      </header>
      <main class={wide ? "main" : "main stack"}>{children}</main>
      <Footer />
    </div>
  );
}
