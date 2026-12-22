"use client";

/**
 * Client plumbing for the launch-flow exit guard.
 *
 * While a launch deployment is in flight or the one-time genesis API key has
 * not been copied yet, leaving `/launch` loses wallet-signed work or an
 * unrecoverable credential. The hook:
 *
 *   - registers/removes a `beforeunload` listener for tab closes and reloads,
 *   - intercepts in-app anchor navigation (including Next.js `<Link>` renders
 *     an `<a>`) away from `/launch` with a translated confirmation, and
 *   - exposes `guardedNavigate(href)` so in-page `router.push` callers ask the
 *     same confirmation before navigating.
 *
 * Guard decisions come from `lib/launch-exit-guard.ts`; copy comes from the
 * shared i18n catalogue (`launch.exitGuard.*` keys), never from this module.
 */

import { useCallback, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import {
  confirmLaunchExit,
  navigationLeavesLaunch,
  shouldGuardLaunchExit,
  type LaunchExitState,
} from "@/lib/launch-exit-guard";

export interface UseLaunchExitGuardOptions {
  /** Launch-page flags; the guard derives its activity from these. */
  state: LaunchExitState;
  /** Locale input for the confirmation copy; fails closed to English. */
  locale?: unknown;
  /** Route the guard protects. */
  launchPath?: string;
}

function findAnchor(event: MouseEvent): HTMLAnchorElement | null {
  for (const node of event.composedPath()) {
    if (node instanceof HTMLAnchorElement) return node;
  }
  const target = event.target;
  if (target instanceof Element) return target.closest("a");
  return null;
}

export function useLaunchExitGuard({
  state,
  locale,
  launchPath = "/launch",
}: UseLaunchExitGuardOptions) {
  const router = useRouter();

  // Latest-render snapshots so listeners bound once per guard toggle never
  // read stale flags. Synced in an effect (never during render).
  const stateRef = useRef(state);
  const optionsRef = useRef({ locale, launchPath });
  useEffect(() => {
    stateRef.current = state;
    optionsRef.current = { locale, launchPath };
  });

  const active = shouldGuardLaunchExit(state);

  useEffect(() => {
    if (!active) return;

    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };

    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const anchor = findAnchor(event);
      if (!anchor) return;
      if (anchor.target && anchor.target !== "_self") return;
      if (anchor.hasAttribute("download")) return;
      const href = anchor.getAttribute("href");
      const { locale: currentLocale, launchPath: currentPath } =
        optionsRef.current;
      if (!navigationLeavesLaunch(href, currentPath)) return;
      const proceed = confirmLaunchExit(
        stateRef.current,
        window.confirm.bind(window),
        currentLocale,
      );
      if (!proceed) event.preventDefault();
    };

    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [active]);

  /** `router.push` that asks the guard confirmation when leaving the flow. */
  const guardedNavigate = useCallback(
    (href: string) => {
      const { locale: currentLocale, launchPath: currentPath } =
        optionsRef.current;
      const leaves = navigationLeavesLaunch(href, currentPath);
      const proceed =
        !leaves ||
        confirmLaunchExit(
          stateRef.current,
          window.confirm.bind(window),
          currentLocale,
        );
      if (proceed) router.push(href);
    },
    [router],
  );

  return { active, guardedNavigate };
}
