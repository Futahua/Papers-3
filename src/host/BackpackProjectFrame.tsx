import React, { useLayoutEffect, useRef } from 'react';

import { host } from './bridge';

/**
 * The project is composed by main as a transparent WebContentsView. Keeping a
 * renderer-owned placeholder preserves the host layout while avoiding the
 * opaque OOPIF surface Chromium creates for a cross-origin iframe.
 */
export function BackpackProjectFrame(props: {
  url: string;
  /** The logical surface this frame shows. Main verifies it; it is never
   * inferred from "the window's only surface". */
  surfaceId: string | null;
  visible?: boolean;
  occluded?: boolean;
  /** Dockview group's .dv-content-container — always reflects live header
   * visibility even when Dockview's .dv-render-overlay PositionCache is stale. */
  anchorElement?: HTMLElement | null;
}): React.JSX.Element {
  const { url, surfaceId, visible = true, occluded = false, anchorElement = null } = props;
  const frameRef = useRef<HTMLElement | null>(null);
  const occludedRef = useRef(occluded);
  occludedRef.current = occluded;
  const syncBoundsRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    if (!surfaceId) return undefined;
    const frame = frameRef.current;
    if (!frame) return undefined;
    // A restored logical project surface is live even before its tab is first
    // selected. Start that renderer without composing it, matching the state of
    // a tab that was visited once and then concealed. Background project work
    // (for example an elected document writer) must not depend on whether the
    // user happened to click the tab since Papers launched.
    if (!visible) {
      void host().backpackProject.showSurface(surfaceId, url, false);
      return () => { void host().backpackProject.hideSurface(surfaceId); };
    }
    const syncBounds = (): void => {
      const target = anchorElement && anchorElement.isConnected ? anchorElement : frame;
      const rect = target.getBoundingClientRect();
      const splitInset = target === anchorElement && Boolean(target.closest('.workspace-dock[data-split]')) ? 4 : 0;
      void host().backpackProject.setSurfaceBounds(surfaceId, {
        x: Math.max(0, Math.round(rect.x + splitInset)),
        y: Math.max(0, Math.round(rect.y + splitInset)),
        width: occludedRef.current ? 0 : Math.max(0, Math.round(rect.width - splitInset * 2)),
        height: occludedRef.current ? 0 : Math.max(0, Math.round(rect.height - splitInset * 2)),
      });
    };
    syncBoundsRef.current = syncBounds;
    syncBounds();
    const observer = new ResizeObserver(syncBounds);
    observer.observe(frame);
    if (anchorElement && anchorElement !== frame) observer.observe(anchorElement);
    window.addEventListener('resize', syncBounds);
    void host().backpackProject.showSurface(surfaceId, url, true).then(syncBounds);
    return () => {
      window.removeEventListener('resize', syncBounds);
      observer.disconnect();
      syncBoundsRef.current = null;
      void host().backpackProject.hideSurface(surfaceId);
    };
  }, [surfaceId, url, visible, anchorElement]);

  useLayoutEffect(() => { syncBoundsRef.current?.(); }, [occluded]);

  return <section ref={frameRef} className="backpack-project-frame" aria-label="Backpack project" />;
}
