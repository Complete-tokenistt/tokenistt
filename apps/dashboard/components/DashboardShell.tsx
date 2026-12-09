"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { NAV_GROUPS, SECTION_META } from "@/lib/navConfig";
import Tour from "@/components/Tour";
import TokenisttBrand from "@/components/TokenisttBrand";
import { buildTourSteps } from "@/lib/tourSteps";
import { IconBell, IconHelp, IconMoon, IconRocket, IconSun } from "@/components/icons";

const THEME_KEY = "tokenistt-dash-theme";
const WORKSPACE = "workspace";
const FIRST_NAME = "there";

type DashboardCtx = {
  workspace: string;
  firstName: string;
  notify: (message: string) => void;
  user: { email: string; role: string } | null;
};
const DashboardContext = createContext<DashboardCtx>({
  workspace: WORKSPACE,
  firstName: FIRST_NAME,
  notify: () => {},
  user: null,
});
export const useDashboard = () => useContext(DashboardContext);

function getInitialTheme(): "light" | "dark" {
  if (typeof window === "undefined") return "dark";
  const stored = window.localStorage.getItem(THEME_KEY);
  if (stored === "light" || stored === "dark") return stored;
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export default function DashboardShell({ children }: { children: ReactNode }) {
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("dark");
  const [toasts, setToasts] = useState<{ id: number; message: string }[]>([]);
  const [tourOpen, setTourOpen] = useState(false);
  const pathname = usePathname();

  useEffect(() => { setTheme(getInitialTheme()); }, []);

  const safePathname = pathname ?? "/";
  const [user, setUser] = useState<{ email: string; role: string } | null>(null);
  const [openMode, setOpenMode] = useState(false);
  const [exhibition, setExhibition] = useState(false);

  useEffect(() => {
    fetch("/api/auth/me")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.authenticated && data.user) {
          setUser(data.user);
          setOpenMode(!!data.open);
          setExhibition(!!data.exhibition);
        } else {
          setUser(null);
          setExhibition(false);
        }
      })
      .catch(() => {});
  }, [safePathname]);

  async function handleSignOut() {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
      localStorage.removeItem("tokenistt_token");
      localStorage.removeItem("tokenistt_user");
      window.location.href = "/login";
    } catch {
      window.location.href = "/login";
    }
  }

  if (safePathname === "/login") {
    return (
      <DashboardContext.Provider value={{
        workspace: WORKSPACE,
        firstName: FIRST_NAME,
        notify,
        user,
      }}>
        <div className="dash-shell" data-theme={theme} style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "100vh" }}>
          {children}
        </div>
      </DashboardContext.Provider>
    );
  }

  if (safePathname === "/docs" || safePathname.startsWith("/docs/")) {
    return (
      <div className="dash-shell" data-theme={theme}>
        {children}
      </div>
    );
  }

  const meta = safePathname === "/cli/connect"
    ? { title: "Connect Tokenistt CLI", desc: "Approve this device to connect your terminal and dashboard." }
    : SECTION_META[safePathname] || SECTION_META["/"];
  const activeGroup = NAV_GROUPS.find(group => group.items.some(item => item.href === safePathname));
  const currentItem = activeGroup?.items.find(item => item.href === safePathname);
  function toggleTheme() {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    window.localStorage.setItem(THEME_KEY, next);
  }

  function notify(message: string) {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, message }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3200);
  }

  function closeTour() {
    setTourOpen(false);
  }

  return (
    <DashboardContext.Provider value={{
      workspace: user?.email ? user.email.split("@")[0] : WORKSPACE,
      firstName: user?.email ? user.email.split("@")[0] : FIRST_NAME,
      notify,
      user,
    }}>
      <div className="dash-shell" data-theme={theme}>
        <div className="dash-topbar">
          <div className="dash-topbar-inner">
            <button type="button" className="dash-mobile-toggle" onClick={() => setMobileNavOpen((v) => !v)} aria-label="Toggle navigation" aria-expanded={mobileNavOpen}>
              <span /><span /><span />
            </button>

            <div className="dash-topbar-crumb" data-tour="tour-crumb">
              <span className="mono dash-topbar-workspace">{exhibition ? "Demo workspace" : user?.email ? user.email.split("@")[0] : "Workspace"}</span>
              <span className="dash-topbar-sep">/</span>
              <span className="mono dash-topbar-section">{meta.title}</span>
            </div>

            <div className="dash-topbar-actions">
              {openMode ? null : user ? (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="tag mono" style={{ color: "var(--violet)", background: "oklch(0.55 0.20 295 / 0.12)", border: "1px solid var(--line-soft)" }}>
                    {user.email} ({user.role})
                  </span>
                  <button
                    type="button"
                    onClick={handleSignOut}
                    className="btn btn-ghost btn-sm mono"
                    style={{ fontSize: 12, padding: "4px 8px" }}
                  >
                    Sign out
                  </button>
                </div>
              ) : (
                <Link href="/login" className="btn btn-violet btn-sm">
                  Sign in
                </Link>
              )}
              <Link href="/onboarding" className="btn btn-ghost btn-sm" data-tour="tour-getstarted">
                <IconRocket />
                Get started
              </Link>
              <Link href="/docs" className="btn btn-ghost btn-sm">
                Docs
              </Link>
              <button type="button" className="dash-icon-btn" aria-label="Take a tour" title="Take a tour" onClick={() => setTourOpen(true)}>
                <IconHelp />
              </button>
              <Link href="/alerts" className="dash-icon-btn" aria-label="Alerts">
                <IconBell />
              </Link>
              <button
                type="button"
                className="dash-theme-toggle"
                onClick={toggleTheme}
                aria-label={theme === "light" ? "Switch to dark theme" : "Switch to light theme"}
                title={theme === "light" ? "Switch to dark theme" : "Switch to light theme"}
                data-tour="tour-theme"
              >
                {theme === "light" ? <IconMoon /> : <IconSun />}
              </button>
            </div>
          </div>
        </div>


        <div className="dash-body">
          <aside className={`dash-sidebar${mobileNavOpen ? " open" : ""}`}>
            <nav className="dash-sidebar-scroll" aria-label="Workspace">
              <Link href="/" className="dash-product-name" onClick={() => setMobileNavOpen(false)}><TokenisttBrand /></Link>
              {NAV_GROUPS.map(group => {
                const home = group.items[0];
                const active = group === activeGroup;
                return (
                  <Link key={group.label} href={home.href} data-tour={`tour-group-${group.label}`}
                    className={`dash-nav-item${active ? " active" : ""}`}
                    aria-current={active ? "location" : undefined}
                    onClick={() => setMobileNavOpen(false)}>
                    <home.icon />
                    <span>{group.label}</span>
                  </Link>
                );
              })}
            </nav>
            <div className="dash-sidebar-foot" data-tour="tour-plancard">
              <Link className="dash-nav-item" href="/docs">Documentation</Link>
              <Link className="dash-nav-item" href="/onboarding">{exhibition ? "Exhibition walkthrough" : "Get started"}</Link>
            </div>
          </aside>

          {mobileNavOpen && <div className="dash-sidebar-backdrop" onClick={() => setMobileNavOpen(false)} />}

          <main className="dash-main">
            <div className="dash-page-head">
              <div className="dash-page-head-row">
                <div>
                  <h1 className="dash-page-title">{currentItem?.label ?? meta.title}</h1>
                  <p className="dash-page-desc">{meta.desc}</p>
                </div>
              </div>
            </div>

            {activeGroup && activeGroup.items.length > 1 && (
              <nav className="dash-view-nav" aria-label={activeGroup.label}>
                {activeGroup.items.map(item => (
                  <Link key={item.href} href={item.href} aria-current={item.href === safePathname ? "page" : undefined}>
                    {item.label}
                  </Link>
                ))}
              </nav>
            )}
            {children}
          </main>
        </div>

        <div className="dash-toast-stack" role="status">
          {toasts.map((t) => (
            <div key={t.id} className="dash-toast mono">✓ {t.message}</div>
          ))}
        </div>

        {tourOpen && <Tour steps={buildTourSteps()} onFinish={closeTour} />}
      </div>
    </DashboardContext.Provider>
  );
}
