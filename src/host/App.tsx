import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { host, type BackpacksList, type HostErrorPayload } from './bridge';
import { BackpacksPane } from './BackpacksPane';
import {savedPageGroups, type SavedPage} from './savedPageGroups';
import { installChromeFocusPolicy } from './chromeFocusPolicy';
import { BackpackSidebar } from './BackpackSidebar';
import { SettingsPane } from './SettingsPane';
import { EmptyBackpackWarning } from './EmptyBackpackWarning';
import { WorkspaceDock, type OpenWorkspaceProject } from './WorkspaceDock';
import { usePageWindowDrag } from './usePageWindowDrag';
import {useHostWindowDrag} from './useHostWindowDrag';
import {
  activateWorkspaceSurface,
  closeWorkspaceSurface,
  createWorkspaceTopology,
  moveWorkspaceSurface,
  reorderWorkspaceGroup,
  setWorkspaceLayoutRoot,
  workspaceLayoutEqual,
  splitWorkspaceGroup,
  splitWorkspaceSurfaceAtTarget,
} from '@shared/workspaceTopology';

type BasicView = 'backpacks' | 'settings';

const VIEW_LABEL: Record<BasicView, string> = {
  backpacks: 'Backpacks',
  settings: 'Settings',
};

function closeTopologySurface(topology: ReturnType<typeof createWorkspaceTopology>, surfaceId: string) {
  return topology.surfaces.some((surface) => surface.surfaceId === surfaceId)
    ? closeWorkspaceSurface(topology, surfaceId)
    : topology;
}


export function App(): React.JSX.Element {
  useEffect(() => installChromeFocusPolicy(document), []);
  const [backpacks, setBackpacks] = useState<BackpacksList>({ backpacks: [], activeBackpackId: null });
  const [view, setView] = useState<BasicView>('backpacks');
  const [basicOpen, setBasicOpen] = useState(false);
  const [reloading,setReloading]=useState(false);
  const [reloadError,setReloadError]=useState('');
  const [cleaning,setCleaning]=useState(false);
  const discardDeadWindows=()=>{if(cleaning)return;setCleaning(true);setReloadError('');void host().app.discardDeadWindows().catch(error=>setReloadError(String(error))).finally(()=>setCleaning(false));};
  const reloadPapers=()=>{setReloading(true);setReloadError('');void host().app.reload().catch(error=>{setReloading(false);setReloadError(String(error));});};
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [workspaceOverlayActive, setWorkspaceOverlayActive] = useState(false);
  const [splitNotice, setSplitNotice] = useState<{ id: number; message: string } | null>(null);
  const sidebarCloseTimer = useRef<number | null>(null);
  const cancelSidebarClose = useCallback((): void => {
    if (sidebarCloseTimer.current === null) return;
    window.clearTimeout(sidebarCloseTimer.current);
    sidebarCloseTimer.current = null;
  }, []);
  const scheduleSidebarClose = useCallback((): void => {
    cancelSidebarClose();
    sidebarCloseTimer.current = window.setTimeout(() => {
      sidebarCloseTimer.current = null;
      setSidebarOpen(false);
    }, 240);
  }, [cancelSidebarClose]);
  useEffect(() => () => cancelSidebarClose(), [cancelSidebarClose]);
  const navigationQueue = useRef(Promise.resolve());
  const [navigationBusy, setNavigationBusy] = useState(false);
  const [entered, setEntered] = useState<string | null>(null);
  const [projectUrl, setProjectUrl] = useState<string | null>(null);
  const [openProjects, setOpenProjects] = useState<OpenWorkspaceProject[]>([]);
  const openProjectsRef = useRef<OpenWorkspaceProject[]>([]);
  openProjectsRef.current = openProjects;
  const [workspaceTopology, setWorkspaceTopology] = useState(createWorkspaceTopology);
  const [hydrationReady, setHydrationReady] = useState(false);
  const topologyCommitArmed = useRef(false);
  // Track the exact object supplied by main. If a local interaction is
  // batched with an external update, the newer local topology must still be
  // persisted rather than being mistaken for the restore itself.
  const externallyRestoredTopology = useRef<ReturnType<typeof createWorkspaceTopology> | null>(null);
  /**
   * The logical surface this window is showing.
   *
   * Held here purely so the renderer can name its own target: main verifies
   * what we pass and never invents it, so a window with no open surface simply
   * has nothing to act on.
   */
  const [surfaceId, setSurfaceId] = useState<string | null>(null);
  /** Read inside subscriptions that outlive a render. */
  const surfaceIdRef = useRef<string | null>(null);
  surfaceIdRef.current = surfaceId;
  const [hostErrors, setHostErrors] = useState<HostErrorPayload[]>([]);
  const [cleanMode, setCleanMode] = useState(false);
  const basicRef = useRef<HTMLDivElement | null>(null);

  const refreshBackpacks = useCallback(async () => {
    setBackpacks(await host().backpacks.list());
  }, []);

  const toggleCleanMode = useCallback(() => {
    const next = !cleanMode;
    setCleanMode(next);
    document.documentElement.dataset.cleanMode = String(next);
    if (next) {
      setBasicOpen(false);
      setSidebarOpen(false);
      setWindowMenuOpen(false);
    }
    void host().settings.setCleanMode(next).catch(() => undefined);
  }, [cleanMode]);

  useEffect(() => {
    void host().settings.get().then((settings) => {
      document.documentElement.dataset.transparentWindow = String(settings.transparentWindow);
      const nextClean = Boolean(settings.cleanMode);
      setCleanMode(nextClean);
      document.documentElement.dataset.cleanMode = String(nextClean);
    }).catch(() => undefined);
  }, [hydrationReady]);

  useEffect(() => {
    if (!hydrationReady || (!topologyCommitArmed.current && workspaceTopology.surfaces.length === 0)) return;
    if (externallyRestoredTopology.current === workspaceTopology) {
      externallyRestoredTopology.current = null;
      return;
    }
    externallyRestoredTopology.current = null;
    void host().layout.commitWorkspaceTopology(workspaceTopology).catch(() => {
      // Main may reject a renderer layout commit while a cross-window
      // mutation owns the lock. Rehydrate the canonical snapshot immediately
      // so a speculative Dockview drag cannot remain renderer-only.
      void host().layout.refreshWorkspaceTopology().catch(() => undefined);
      setSplitNotice({ id: Date.now(), message: 'Split cancelled — workspace changed; the canonical layout was restored' });
    });
  }, [hydrationReady, workspaceTopology]);

  useEffect(() => {
    const bridge = host();
    void bridge.backpacks.list().then(setBackpacks).catch(() => undefined);
    const subs = [
      bridge.events.onBackpacksChanged(setBackpacks),
      bridge.events.onBackpackProjectCloseRequest((payload) => {
        if (!payload?.surfaceId) return;
        // Another window may archive/remove the Backpack while this renderer
        // is showing it. Main already retired the exact surface; synchronize
        // every tab, including an inactive one whose panel is unmounted.
        setOpenProjects((projects) => {
          const remaining = projects.filter((project) => project.surfaceId !== payload.surfaceId);
          return remaining;
        });
        setWorkspaceTopology((topology) => closeTopologySurface(topology, payload.surfaceId));
      }),
      bridge.events.onWorkspaceTopology((topology) => {
        topologyCommitArmed.current = true;
        externallyRestoredTopology.current = topology;
        setWorkspaceTopology(topology);
        const focused = topology.groups.find((group) => group.groupId === topology.focusedGroupId);
        const nextSurfaceId = focused?.activeSurfaceId ?? null;
        const activeProject = openProjectsRef.current.find((project) => project.surfaceId === nextSurfaceId) ?? null;
        setSurfaceId(nextSurfaceId);
        setProjectUrl(activeProject?.url ?? null);
        setEntered(activeProject?.projectId ?? null);
      }),
      bridge.events.onWorkspaceProjectOpened(({ project, topology }) => {
        topologyCommitArmed.current = true;
        openProjectsRef.current = [
          ...openProjectsRef.current.filter((candidate) => candidate.surfaceId !== project.surfaceId),
          project,
        ];
        setOpenProjects(openProjectsRef.current);
        externallyRestoredTopology.current = topology;
        setWorkspaceTopology(topology);
        setSurfaceId(project.surfaceId);
        setProjectUrl(project.url);
        setEntered(project.projectId);
      }),
      bridge.events.onWorkspaceProjectReplaced(({ previousSurfaceId, project, topology }) => {
        topologyCommitArmed.current = true;
        externallyRestoredTopology.current = topology;
        openProjectsRef.current = openProjectsRef.current.map((candidate) =>
          candidate.surfaceId === previousSurfaceId ? project : candidate);
        setOpenProjects(openProjectsRef.current);
        setWorkspaceTopology(topology);
        const inline=topology.surfaces.find(surface=>surface.surfaceId===project.surfaceId)?.inlineParentKey;
        const focused=topology.groups.find(group=>group.groupId===topology.focusedGroupId);
        const active=inline?openProjectsRef.current.find(surface=>surface.surfaceId===focused?.activeSurfaceId)??project:project;
        surfaceIdRef.current = active.surfaceId;
        setSurfaceId(active.surfaceId);
        setProjectUrl(active.url);
        setEntered(active.projectId);
      }),
      bridge.events.onWorkspaceHydrated(({ projects, topology }) => {
        topologyCommitArmed.current = true;
        openProjectsRef.current = projects;
        setOpenProjects(projects);
        externallyRestoredTopology.current = topology;
        setWorkspaceTopology(topology);
        const focused = topology.groups.find((group) => group.groupId === topology.focusedGroupId);
        const active = projects.find((project) => project.surfaceId === focused?.activeSurfaceId) ?? null;
        setSurfaceId(active?.surfaceId ?? null);
        setProjectUrl(active?.url ?? null);
        setEntered(active?.projectId ?? null);
      }),
      bridge.events.onWorkspaceLayoutLoaded(({ projects, topology }) => {
        // The main-process replacement transaction has already validated and
        // committed the canonical topology. Consume its complete descriptor
        // set before Dockview derives any native presentation; this is the
        // same externally-restored boundary used by startup hydration.
        topologyCommitArmed.current = true;
        openProjectsRef.current = projects;
        setOpenProjects(projects);
        externallyRestoredTopology.current = topology;
        setWorkspaceTopology(topology);
        const focused = topology.groups.find((group) => group.groupId === topology.focusedGroupId);
        const active = projects.find((project) => project.surfaceId === focused?.activeSurfaceId) ?? null;
        setSurfaceId(active?.surfaceId ?? null);
        setProjectUrl(active?.url ?? null);
        setEntered(active?.projectId ?? null);
      }),
      bridge.events.onWorkspaceSurfaceMoved(({ projects, topology }) => {
        // Cross-window handoff is a complete renderer projection, not a
        // topology-only delta: descriptors and topology are separate state in
        // App and must converge together before Dockview/native presentation.
        topologyCommitArmed.current = true;
        openProjectsRef.current = projects;
        setOpenProjects(projects);
        externallyRestoredTopology.current = topology;
        setWorkspaceTopology(topology);
        const focused = topology.groups.find((group) => group.groupId === topology.focusedGroupId);
        const active = projects.find((project) => project.surfaceId === focused?.activeSurfaceId) ?? null;
        setSurfaceId(active?.surfaceId ?? null);
        setProjectUrl(active?.url ?? null);
        setEntered(active?.projectId ?? null);
      }),
      bridge.events.onWorkspaceProjectTitle(({ surfaceId: changedSurfaceId, title }) => {
        setOpenProjects((projects) => projects.map((project) => project.surfaceId === changedSurfaceId
          ? { ...project, title }
          : project));
        setWorkspaceTopology((topology) => ({
          ...topology,
          surfaces: topology.surfaces.map((surface) => surface.surfaceId === changedSurfaceId
            ? { ...surface, title }
            : surface),
        }));
      }),
      bridge.events.onWorkspaceProjectIcon(({ surfaceId: changedSurfaceId, icon }) => {
        setOpenProjects((projects) => projects.map((project) => project.surfaceId === changedSurfaceId
          ? { ...project, icon }
          : project));
      }),
      bridge.events.onHostError((e) => setHostErrors((prev) => [...prev, e])),
      bridge.events.onCleanModeChanged(({ enabled }) => {
        const next = Boolean(enabled);
        setCleanMode(next);
        document.documentElement.dataset.cleanMode = String(next);
        if (next) {
          setBasicOpen(false);
          setSidebarOpen(false);
          setWindowMenuOpen(false);
        }
        requestAnimationFrame(() => {
          window.dispatchEvent(new Event('resize'));
        });
        window.setTimeout(() => {
          window.dispatchEvent(new Event('resize'));
        }, 60);
      }),
    ];
    void bridge.layout.hydrateStartupWorkspace()
      .catch((caught) => setHostErrors((previous) => [...previous, {
        component: 'Backpack', what: 'Startup workspace could not be restored.',
        known: String(caught instanceof Error ? caught.message : caught),
        intact: 'Saved workspace data and Backpack files were not changed.', retryUseful: true,
        inspect: 'Open Backpacks and retry manually.', recover: 'Papers remains available at the Backpack list.',
      }]))
      .finally(() => setHydrationReady(true));
    return () => subs.forEach((unsub) => unsub());
  }, [refreshBackpacks]);

  // Match the native window-controls overlay to the active Papers theme, and
  // follow the system light/dark preference so the title bar always reads as
  // part of Papers. Papers ships a warm-paper light theme today; if a dark
  // theme is added this simply follows it.
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = (): void => {
      const styles = getComputedStyle(document.documentElement);
      const bar = styles.getPropertyValue('--titlebar-bg').trim() || '#efede7';
      const symbol = styles.getPropertyValue('--titlebar-symbol').trim() || '#20201e';
      void host().layout.setTitleBarOverlay(bar, symbol).catch(() => undefined);
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, []);

  const [savedPages,setSavedPages]=useState<SavedPage[]>([]);
  const [windowMenuOpen,setWindowMenuOpen]=useState(false);
  const pageMoveError = useCallback((message: string): void => setSplitNotice({id:Date.now(),message}), []);
  usePageWindowDrag(openProjects.map(page=>page.surfaceId),pageMoveError);
  const refreshWindows=useCallback(async():Promise<void>=>{setSavedPages(await host().app.pages());},[]);
  const savedMoved=useCallback(()=>{setWindowMenuOpen(false);void refreshWindows();},[refreshWindows]);
  useHostWindowDrag(pageMoveError,savedMoved);

  const createNewWindow = useCallback((): void => {
    void host().app.newWindow().catch((caught) => {
      setHostErrors((previous) => [
        ...previous,
        {
          component: 'Papers',
          what: 'A new Papers window could not be opened.',
          known: String(caught instanceof Error ? caught.message : caught),
          intact: 'The current window and its Backpacks were not changed.',
          retryUseful: true,
          inspect: 'The current Papers window remains available.',
          recover: 'Try New Window again.',
        },
      ]);
    });
  }, []);


  useEffect(() => {
    void host().layout.setOverlayActive(basicOpen || entered !== null);
  }, [basicOpen, entered]);

  // Native project and browser views can cover visible host controls regardless
  // of CSS z-index. Both full Basic pages and the sidebar need the host raised;
  // release this lease only when the workspace is actually showing.
  useEffect(() => {
    const hostPageVisible = sidebarOpen || basicOpen || windowMenuOpen || entered === null || projectUrl === null || view === 'settings';
    void host().layout.setHostOverlayActive(hostPageVisible, 'picker').catch(() => undefined);
  }, [sidebarOpen, basicOpen, windowMenuOpen, entered, projectUrl, view]);

  useEffect(() => {
    void host().layout.setHostOverlayActive(workspaceOverlayActive, 'workspace-drag').catch(() => undefined);
  }, [workspaceOverlayActive]);

  const setWorkspaceOverlayFromDock = useCallback((active: boolean, owner: 'picker' | 'workspace-drag' | 'workspace-resize' | 'window-drag' | 'legacy' = 'workspace-drag'): Promise<void> => {
    if (owner === 'workspace-drag') setWorkspaceOverlayActive(active);
    // A drag needs an acknowledgement that Electron has raised the host
    // child view before its preview may become armed. Native ownership is
    // tracked by owner token in main, so releasing this lease cannot lower the
    // host while the picker or a status overlay still owns it.
    return host().layout.setHostOverlayActive(active, owner);
  }, []);

  // Dismiss the Basic menu on outside click.
  useEffect(() => {
    if (!basicOpen) return;
    const onClick = (event: MouseEvent): void => {
      if (basicRef.current && !basicRef.current.contains(event.target as Node)) {
        setBasicOpen(false);
      }
    };
    window.addEventListener('mousedown', onClick);
    return () => window.removeEventListener('mousedown', onClick);
  }, [basicOpen]);


  const enteredBackpack = useMemo(
    () => (entered ? backpacks.backpacks.find((b) => b.id === entered) ?? null : null),
    [entered, backpacks],
  );

  const goto = (next: BasicView): void => {
    setView(next);
    setBasicOpen(false);
    setSidebarOpen(false);
  };

  const enterBackpack = (id: string, newTab = false): void => {
    setSidebarOpen(false);
    setBasicOpen(false);
    setView('backpacks');
    navigationQueue.current = navigationQueue.current.then(async () => {
      setNavigationBusy(true);
      try {
        const active = openProjectsRef.current.find((project) => project.surfaceId === surfaceIdRef.current);
        if (!newTab && active?.projectId === id) {
          setProjectUrl(active.url);
          setEntered(id);
          await host().backpackProject.activateSurface(active.surfaceId);
          return;
        }
        if (!newTab && active) {
          const project = await host().backpackProject.replace(active.surfaceId, id);
          if (!project) { setEntered(id); setProjectUrl(null); }
          return;
        }
        const project = await host().backpackProject.open(id);
        if (!project) return;
      } finally {
        setNavigationBusy(false);
      }
    }).catch((caught) => setHostErrors((previous) => [...previous, {
      component: 'Backpack',
      what: 'The independent Backpack project could not be opened.',
      known: String(caught instanceof Error ? caught.message : caught),
      intact: 'The Backpack record and project files were not changed.',
      retryUseful: true,
      inspect: 'Return to Backpacks and enter it again.',
      recover: 'The independent project remains outside Papers.',
    }]));
  };

  const leaveEnteredBackpack = useCallback((): void => {
    // Dismissing an empty Backpack returns to the picker without retiring
    // the working tab that was selected before this navigation attempt.
    setProjectUrl(null);
    setEntered(null);
  }, []);

  const activateWorkspaceProject = useCallback((nextSurfaceId: string): void => {
    const project = openProjects.find((candidate) => candidate.surfaceId === nextSurfaceId);
    if (!project) return;
    setSurfaceId(project.surfaceId);
    setProjectUrl(project.url);
    setEntered(project.projectId);
    setWorkspaceTopology((topology) => activateWorkspaceSurface(topology, project.surfaceId));
    void host().backpackProject.activateSurface(project.surfaceId).catch(() => undefined);
  }, [openProjects]);

  const closeWorkspaceProject = useCallback((closingSurfaceId: string): void => {
    // Main owns the complete terminal-close transaction and emits canonical
    // topology before the cleanup event; the renderer must not pick a second
    // successor or locally commit a competing topology.
    void host().backpackProject.close(closingSurfaceId).catch(() => undefined);
  }, []);

  const splitWorkspaceProject = useCallback((splitSurfaceId: string, direction: 'right' | 'down', position: 'before' | 'after' = 'after', targetGroupId?: string): string => {
    const newGroupId = `group-${splitSurfaceId}-${crypto.randomUUID()}`;
    setWorkspaceTopology((topology) => {
      const source = topology.groups.find((group) => group.surfaceIds.includes(splitSurfaceId));
      if (!source || (source.surfaceIds.length < 2 && !targetGroupId)) return topology;
      return targetGroupId && targetGroupId !== source.groupId
        ? splitWorkspaceSurfaceAtTarget(topology, {
            sourceGroupId: source.groupId,
            targetGroupId,
            newGroupId,
            surfaceId: splitSurfaceId,
            orientation: direction === 'right' ? 'horizontal' : 'vertical',
            position,
          })
        : splitWorkspaceGroup(topology, {
            groupId: source.groupId,
            newGroupId,
            surfaceId: splitSurfaceId,
            orientation: direction === 'right' ? 'horizontal' : 'vertical',
            position,
          });
    });
    return newGroupId;
  }, []);

  const moveWorkspaceProject = useCallback((movedSurfaceId: string, targetGroupId: string, targetIndex: number): void => {
    setWorkspaceTopology((topology) => moveWorkspaceSurface(topology, movedSurfaceId, targetGroupId, targetIndex));
  }, []);

  const commitWorkspaceLayout = useCallback((snapshot: {
    groups: Array<{ groupId: string; surfaceIds: string[] }>;
    root?: import('@shared/workspaceTopology').WorkspaceLayoutNode;
    rootWeights?: number[];
  }): void => {
    setWorkspaceTopology((current) => {
      let next = current;
      for (const group of snapshot.groups) {
        const existing = next.groups.find((candidate) => candidate.groupId === group.groupId);
        if (!existing || existing.surfaceIds.length !== group.surfaceIds.length) continue;
        // Dockview may finish a layout callback after main has moved/replaced a
        // page. Equal counts do not make that older membership a valid reorder.
        // Keep canonical membership; a stale presentation must not throw from
        // React's state updater and unmount the entire Papers window.
        if (new Set(group.surfaceIds).size !== group.surfaceIds.length
          || group.surfaceIds.some((surface) => !existing.surfaceIds.includes(surface))) continue;
        if (existing.surfaceIds.every((surface, index) => surface === group.surfaceIds[index])) continue;
        next = reorderWorkspaceGroup(next, group.groupId, group.surfaceIds);
      }
      let rootApplied = false;
      if (snapshot.root) {
        if (!workspaceLayoutEqual(next.root, snapshot.root)) {
          try { next = setWorkspaceLayoutRoot(next, snapshot.root); rootApplied = true; } catch { /* use the direct two-pane fallback below */ }
        } else {
          rootApplied = true;
        }
      }
      if ((!snapshot.root || !rootApplied) && snapshot.rootWeights && next.root.kind === 'split') {
        const unchanged = next.root.weights.length === snapshot.rootWeights.length
          && next.root.weights.every((weight, index) => Math.abs(weight - (snapshot.rootWeights?.[index] ?? 0)) < 0.001);
        if (!unchanged) {
          const total = snapshot.rootWeights.reduce((sum, weight) => sum + weight, 0);
          if (total > 0 && snapshot.rootWeights.every((weight) => Number.isFinite(weight) && weight > 0)) {
            next = { ...next, root: { ...next.root, weights: snapshot.rootWeights.map((weight) => weight / total) } };
          }
        }
      }
      return next;
    });
  }, []);

  const openBasicOrReturnToBackpacks = (): void => {
    cancelSidebarClose();
    if (entered !== null) {
      setBasicOpen(false);
      setSidebarOpen((open) => !open);
      return;
    }

    setSidebarOpen(false);
    setBasicOpen((open) => !open);
  };

  return (
    <div className={`app${cleanMode ? ' clean-mode' : ''}${sidebarOpen ? ' backpack-sidebar-open' : ''}${openProjects.length > 0 && entered !== null && projectUrl !== null ? ' workspace-title-tabs' : ''}`}>
      {/* Host controls share the workspace tab row. In Basic views the same
          controls retain their ordinary draggable title strip. Native window
          controls are painted by the OS in the reserved top-right inset. */}
      <header className="titlebar">
        <div className="titlebar-left" ref={basicRef}
          onMouseEnter={cancelSidebarClose}
          onMouseLeave={scheduleSidebarClose}
          onKeyDown={(event) => { if (event.key === 'Escape') { setSidebarOpen(false); setBasicOpen(false); } }}>
          <button
            draggable data-window-grip
            className={`pill-button${basicOpen ? ' active' : ''}`}
            aria-haspopup={basicOpen ? 'menu' : undefined}
            aria-controls={basicOpen ? 'basic-menu' : sidebarOpen ? 'backpack-sidebar' : undefined}
            aria-expanded={basicOpen || sidebarOpen}
            aria-label={
              entered === null
                ? `${VIEW_LABEL[view]} — open Basic menu`
                : 'Backpacks — choose Backpack'
            }
            onClick={openBasicOrReturnToBackpacks}
          >
            {VIEW_LABEL[view]}
          </button>
          {sidebarOpen && <BackpackSidebar list={backpacks} activeId={entered} onEnter={enterBackpack} onSettings={() => goto('settings')}
            cleanMode={cleanMode} onToggleCleanMode={toggleCleanMode}
            onMouseEnter={cancelSidebarClose} onMouseLeave={scheduleSidebarClose} onReload={reloadPapers} reloading={reloading} reloadError={reloadError} onDiscardDeadWindows={discardDeadWindows} cleaning={cleaning} />}
          {basicOpen && (
            <div id="basic-menu" className="basic-menu" role="menu">
              <p className="eyebrow">Basic</p>
              <button
                className={`basic-row${view === 'backpacks' ? ' active' : ''}`}
                role="menuitem"
                onClick={() => goto('backpacks')}
              >
                <span className="glyph">▤</span>
                <span className="copy">
                  <strong>Backpacks</strong>
                  <small>Named machine-wide environments.</small>
                </span>
                <span className="row-value">{backpacks.backpacks.filter((b) => !b.archived).length}</span>
              </button>
              <button
                className={`basic-row${view === 'settings' ? ' active' : ''}`}
                role="menuitem"
                onClick={() => goto('settings')}
              >
                <span className="glyph">◐</span>
                <span className="copy">
                  <strong>Settings</strong>
                  <small>Papers application settings.</small>
                </span>
              </button>
              <button
                className={`basic-row${cleanMode ? ' active' : ''}`}
                role="menuitem"
                onClick={toggleCleanMode}
              >
                <span className="glyph">▢</span>
                <span className="copy">
                  <strong>Clean mode</strong>
                  <small>Hide the top strip and window controls across all windows.</small>
                </span>
                <span className="row-value">F11</span>
              </button>
              <button className="basic-row" role="menuitem" disabled={reloading} onClick={reloadPapers}><span className="glyph">↻</span><span className="copy"><strong>{reloading?'Saving and reloading…':'Reload Papers'}</strong><small>Keep your pages and layouts.</small></span></button>
              <button className="basic-row" role="menuitem" disabled={cleaning||reloading} onClick={discardDeadWindows}><span className="glyph">×</span><span className="copy"><strong>{cleaning?'Cleaning…':'Discard dead windows'}</strong><small>Remove unavailable tabs. Keep panes and their sizes.</small></span></button>
              {reloadError&&<p role="alert">{reloadError}</p>}
            </div>
          )}
        </div>

        <div className="titlebar-drag" />

        <div className="titlebar-actions">
          <div className="titlebar-menu-wrap">
            <button type="button" className="titlebar-icon-button" aria-label="Pages" title="Saved pages"
              onClick={() => { setWindowMenuOpen(!windowMenuOpen); void refreshWindows(); }}>▾</button>
            {windowMenuOpen && <div className="basic-menu pages-menu" role="menu">
              {savedPageGroups(savedPages).map(group=><div key={group.id} className="saved-page-group" role="group" aria-label="Pages that reopen together" style={{'--branch-color':`hsl(${group.hue} 45% 65%)`} as React.CSSProperties}>
              {group.pages.map(page=><div key={page.key} className="saved-page-row">
                <button draggable data-saved-page={page.key} type="button" role="menuitem" title={page.windowId===null?'Reopen saved page':'Show page'} onClick={()=>{void host().app.showPage(page.key).then(()=>setWindowMenuOpen(false)).catch(error=>setSplitNotice({id:Date.now(),message:'Page could not reopen: '+String(error)}));}}>{page.title}{page.windowId===null?' · saved':''}</button>
                <button type="button" aria-label={'Close saved page '+page.title} title="Close page" onClick={()=>{void host().app.closePage(page.key).then(refreshWindows);}}>×</button>
              </div>)}</div>)}
              {!savedPages.some(page=>page.windowId===null)&&<p className="saved-pages-empty">No closed pages</p>}
            </div>}
          </div>
          <button
            type="button"
            className="titlebar-icon-button"
            aria-label="New window"
            title="New window"
            onClick={createNewWindow}
          >
            ⊞
          </button>
          <div className="titlebar-window-controls">
            <button
              type="button"
              className="titlebar-window-control"
              aria-label="Minimize"
              title="Minimize"
              onClick={() => void host().app.windowControl('minimize')}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <path d="M1 5.5h8" stroke="currentColor" strokeWidth="1.1" />
              </svg>
            </button>
            <button
              type="button"
              className="titlebar-window-control"
              aria-label="Maximize"
              title="Maximize"
              onClick={() => void host().app.windowControl('toggle-maximize')}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.1" />
              </svg>
            </button>
            <button
              type="button"
              className="titlebar-window-control titlebar-window-control-close"
              aria-label="Close"
              title="Close"
              onClick={() => void host().app.windowControl('close')}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.1" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      {view === 'backpacks' && entered === null && (
        <BackpacksPane list={backpacks} onChanged={refreshBackpacks} onEnter={enterBackpack} />
      )}
      {view === 'settings' && <section className="settings-overlay" aria-label="Papers Settings"><button type="button" className="secondary settings-return" onClick={() => goto('backpacks')}>Back to workspace</button><SettingsPane /></section>}

      {openProjects.length > 0 && entered !== null && projectUrl !== null && (
        <WorkspaceDock
          cleanMode={cleanMode}
          projects={openProjects}
          topology={workspaceTopology}
          activeSurfaceId={surfaceId}
          onActivate={activateWorkspaceProject}
          onClose={closeWorkspaceProject}
          onSplit={splitWorkspaceProject}
          onMove={moveWorkspaceProject}
          onOverlayActiveChange={setWorkspaceOverlayFromDock}
          splitNotice={splitNotice}
          onCommitLayout={commitWorkspaceLayout}
          interactionDisabled={navigationBusy}
        />
      )}

      {enteredBackpack && !projectUrl &&
        (
          <EmptyBackpackWarning
            backpackName={enteredBackpack.name}
            onDismiss={leaveEnteredBackpack}
          />
        )}

      {hostErrors.length > 0 && hostErrors[0] && (
        <div className="error-banner">
          <div className="content">
            <div className="title">
              {hostErrors[0].component}: {hostErrors[0].what}
            </div>
            <div className="detail">{hostErrors[0].known}</div>
            <div className="detail">Intact: {hostErrors[0].intact}</div>
            <div className="detail">Recover: {hostErrors[0].recover}</div>
          </div>
          <button className="secondary" onClick={() => setHostErrors((prev) => prev.slice(1))}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
