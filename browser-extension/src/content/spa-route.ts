export type AiStudioRouteKind = "apps-landing" | "apps-concrete" | "playground" | "other";

export function normalizePath(rawPathOrHref: string): string {
  let pathname = String(rawPathOrHref || "").trim();
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      // Keep raw fallback
    }
  }
  pathname = pathname.split(/[?#]/, 1)[0] || "/";
  pathname = pathname.replace(/^\/u\/\d+(?=\/)/i, "");
  if (pathname.length > 1) {
    pathname = pathname.replace(/\/+$/, "");
  }
  return pathname || "/";
}

export function classifyAiStudioRoute(pathOrHref: string): AiStudioRouteKind {
  const p = normalizePath(pathOrHref);
  if (/^\/(?:app\/)?apps$/i.test(p)) return "apps-landing";
  if (/^\/(?:app\/)?apps\/[^/]+/i.test(p)) return "apps-concrete";
  if (/^\/(?:app\/)?prompts(?:\/|$)/i.test(p)) return "playground";
  return "other";
}

export function isBuildRoute(pathOrHref: string): boolean {
  const kind = classifyAiStudioRoute(pathOrHref);
  return kind === "apps-landing" || kind === "apps-concrete";
}

export interface RouteChangeEvent {
  prevHref: string;
  nextHref: string;
  prevPath: string;
  nextPath: string;
  prevKind: AiStudioRouteKind;
  nextKind: AiStudioRouteKind;
}

export class SpaRouteWatcher {
  private lastHref: string;
  private listeners = new Set<(event: RouteChangeEvent) => void>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private popHandler: () => void;
  private origPushState: History["pushState"] | null = null;
  private origReplaceState: History["replaceState"] | null = null;

  constructor(private win: Window = window) {
    this.lastHref = win.location.href;
    this.popHandler = () => this.check();
  }

  onChange(listener: (event: RouteChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.pollTimer !== null) return;
    this.win.addEventListener("popstate", this.popHandler);
    this.win.addEventListener("hashchange", this.popHandler);

    try {
      this.origPushState = this.win.history.pushState.bind(this.win.history);
      this.origReplaceState = this.win.history.replaceState.bind(this.win.history);
      const origPush = this.origPushState;
      const origReplace = this.origReplaceState;
      this.win.history.pushState = (...args) => {
        origPush(...args);
        this.check();
      };
      this.win.history.replaceState = (...args) => {
        origReplace(...args);
        this.check();
      };
    } catch {
      // Isolated world or restricted history
    }

    this.pollTimer = setInterval(() => this.check(), 350);
  }

  stop(): void {
    this.win.removeEventListener("popstate", this.popHandler);
    this.win.removeEventListener("hashchange", this.popHandler);
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    try {
      if (this.origPushState) this.win.history.pushState = this.origPushState;
      if (this.origReplaceState) this.win.history.replaceState = this.origReplaceState;
    } catch {}
  }

  check(): void {
    const nextHref = this.win.location.href;
    if (nextHref === this.lastHref) return;
    const prevHref = this.lastHref;
    this.lastHref = nextHref;
    const prevPath = normalizePath(prevHref);
    const nextPath = normalizePath(nextHref);
    if (prevPath === nextPath) return;

    const event: RouteChangeEvent = {
      prevHref,
      nextHref,
      prevPath,
      nextPath,
      prevKind: classifyAiStudioRoute(prevPath),
      nextKind: classifyAiStudioRoute(nextPath),
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {}
    }
  }
}
