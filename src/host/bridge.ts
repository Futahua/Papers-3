/**
 * Typed access to the host preload bridge.
 */
import type {
  AgentRunSnapshot,
  BackpackSummary,
  PendingPermissionPrompt,
  ProgramManifest,
  ProgramStatus,
  ShelfContribution,
} from '@shared/types';
import type { WorkspaceTopologyV1 } from '@shared/workspaceTopology';

export interface BackpacksList {
  backpacks: BackpackSummary[];
  activeBackpackId: string | null;
}

export interface CatalogInfo {
  programs: ProgramManifest[];
  issues: { directory: string; problem: string }[];
  statuses: ProgramStatus[];
  activeProgramId: string | null;
}

export interface InvocationPreviewPayload {
  previewId: string;
  runId: string;
  invocation: import('@shared/types').AgentInvocation;
  composedPrompt: string;
  disclosures: string[];
}

export interface SaveStatusPayload {
  status: 'idle' | 'saving' | 'saved' | 'error';
  detail: string | null;
}
export type HostOverlayOwner = 'picker' | 'workspace-drag' | 'workspace-resize' | 'window-drag' | 'legacy';

export interface HostErrorPayload {
  component: string;
  what: string;
  known: string;
  intact: string;
  retryUseful: boolean;
  inspect: string;
  recover: string;
}

/** Which build Papers is, and where it runs from. See `src/main/buildIdentity.ts`. */
export interface BuildIdentity {
  version: string;
  /** Short git commit, or `unknown` for a build made before commit stamping. */
  commit: string;
  branch: string;
  builtAt: string;
  packaged: boolean;
  installDir: string;
  dataDir: string;
  machine: string;
  /** One short line, e.g. `1.0.0 · a1b2c3d · MINH-DESKTOP`. */
  summary: string;
}

/** Where Papers is in checking for, downloading, or holding a newer version. */
export type UpdateStage = 'idle' | 'checking' | 'downloading' | 'ready' | 'unavailable';

export interface UpdateState {
  stage: UpdateStage;
  version?: string;
  percent?: number;
  detail?: string;
}

interface HostBridge {
  /** True only when launched with PAPERS_ENABLE_FIXTURES=1 (historical demos). */
  fixtureMode: boolean;
  app: {
    /** Identify this build so two machines can be compared. */
    buildIdentity(): Promise<BuildIdentity>;
    updateStatus(): Promise<UpdateState>;
    checkForUpdate(): Promise<UpdateState>;
    /** Restart into the downloaded update; only acts once stage is `ready`. */
    installUpdate(): Promise<void>;
    /** Create one fresh secondary Papers window. */
    reload(): Promise<void>;
    discardDeadWindows(): Promise<number>;
    newWindow(): Promise<void>;
    windows(): Promise<Array<{windowId:number;title:string;groupId:string;current:boolean}>>;
    pages(): Promise<Array<{key:string;title:string;windowId:number|null;current:boolean;workspaceId?:string}>>;
    closePage(key:string): Promise<void>;
    adoptPage(surfaceId:string): Promise<unknown>;
    detachPage(surfaceId:string): Promise<unknown>;
    showPage(key:string): Promise<void>;
    pageDrag(active:boolean,pageId?:string,groupTarget?:boolean):Promise<void>;
    windowDrag(active:boolean,key?:string,cancelled?:boolean):Promise<void>;
    windowDragState():Promise<{sourceId:number;key?:string}|null>;
    swapWindow(sourceId:number,commit:boolean):Promise<{ok:boolean;error?:string}>;
    dropSavedPage(key:string,groupId:string,side:string,commit:boolean):Promise<{ok:boolean;error?:string}>;
    windowControl(action: 'minimize' | 'toggle-maximize' | 'close'): Promise<void>;
  };
  backpacks: {
    list(): Promise<BackpacksList>;
    /**
     * Name-only creation. Papers creates no folder, cover, canvas or context.
     * `type` is passed only by historical fixtures; production omits it.
     */
    create(name: string, type?: string): Promise<BackpackSummary>;
    rename(id: string, name: string): Promise<void>;
    setArchived(id: string, archived: boolean): Promise<void>;
    remove(id: string): Promise<void>;
    enter(id: string): Promise<{ backpack: BackpackSummary }>;
    leave(): Promise<void>;
    /** The Backpack THIS window may reopen on startup, or null. Only the
     * first window at launch has one: a window opened later starts fresh
     * rather than duplicating the most recently used Backpack. */
    startupRestore(): Promise<string | null>;
  };
  /** Host seam for an independently maintained, machine-bound Backpack project. */
  backpackProject: {
    /** Opening allocates the logical surface and returns its id. Every later
     * operation on that view names the id explicitly: main never infers the
     * target from "the window's only surface". */
    open(id: string): Promise<{ url: string; surfaceId: string } | null>;
    replace(surfaceId: string, id: string): Promise<{ url: string; surfaceId: string } | null>;
    close(surfaceId: string): Promise<void>;
    /** Focus this already-open logical surface in its owning Papers window. */
    activateSurface(surfaceId: string): Promise<void>;
    /** Ensure this logical project's renderer is alive. `present:false` keeps
     * the native view out of composition while preserving the same live
     * renderer an already-visited hidden tab would retain. */
    showSurface(surfaceId: string, url: string, present?: boolean): Promise<void>;
    setSurfaceBounds(surfaceId: string, bounds: { x: number; y: number; width: number; height: number }): Promise<void>;
    hideSurface(surfaceId: string): Promise<void>;
    // Project-scoped operations live on the project frame's own bridge; the
    // host renderer cannot act on a project without naming a surface.
  };
  programs: {
    catalog(): Promise<CatalogInfo>;
    start(programId: string): Promise<void>;
    stop(): Promise<void>;
    restart(programId: string): Promise<void>;
    clearQuarantine(programId: string): Promise<void>;
    invokeCommand(commandId: string): Promise<void>;
  };
  layout: {
    hydrateStartupWorkspace(): Promise<{ hydrated: boolean }>;
    list(): Promise<Array<{
      layoutId: string; name: string; topology: WorkspaceTopologyV1; createdAt: string; updatedAt: string;
    }>>;
    save(name: string): Promise<{
      layoutId: string; name: string; topology: WorkspaceTopologyV1; createdAt: string; updatedAt: string;
    }>;
    load(layoutId: string): Promise<{ windowId: number; layoutId: string; topology: WorkspaceTopologyV1 }>;
    setProgramBounds(bounds: { x: number; y: number; width: number; height: number }): Promise<void>;
    setOverlayActive(active: boolean): Promise<void>;
    setHostOverlayActive(active: boolean, owner?: HostOverlayOwner): Promise<void>;
    setTitleBarOverlay(color: string, symbolColor: string): Promise<void>;
    commitWorkspaceTopology(topology: WorkspaceTopologyV1): Promise<void>;
    refreshWorkspaceTopology(): Promise<void>;
    moveSurfaceToWindow(target: {
      surfaceId: string;
      targetWindowId: number;
      targetGroupId: string;
      targetIndex: number;
    }): Promise<unknown>;
  };
  settings: {
    get(): Promise<{
      transparentWindow: boolean;
      cleanMode?: boolean;
      windowBounds?: { x: number; y: number; width: number; height: number };
    }>;
    setTransparentWindow(enabled: boolean): Promise<void>;
    setCleanMode(enabled: boolean): Promise<boolean>;
    saveWindowBounds(): Promise<{ x: number; y: number; width: number; height: number } | null>;
    clearWindowBounds(): Promise<void>;
  };
  devices: {
    status(): Promise<{ owner: { id: string; name: string } | null; address: string | null; error: string | null; clientError: string | null; incoming: Array<{ id: string; name: string; address: string }>; devices: Array<{ id: string; name: string; pairedAt: number; folders: string[] }> }>;
    pair(address: string, code: string): Promise<unknown>;
    invite(canWrite?: boolean,shareProxima?:boolean,shareFiles?:boolean): Promise<{ code: string; expiresAt: number; address: string | null; owner: { id: string; name: string } } | null>;
    revoke(id: string): Promise<unknown>;
  };
  permissions: {
    list(): Promise<
      { backpackId: string; programId: string; capability: string; grantedAt: string }[]
    >;
    revoke(backpackId: string, programId: string, capability: string): Promise<boolean>;
    respond(promptId: string, decision: string): Promise<void>;
  };
  events: {
    onBackpacksChanged(cb: (p: BackpacksList) => void): () => void;
    /** The project frame asked Papers to leave it. Carries the exact surface,
     * so a window holding several does not close the wrong one. */
    onBackpackProjectCloseRequest(cb: (payload: { surfaceId: string }) => void): () => void;
    onWorkspaceTopology(cb: (topology: WorkspaceTopologyV1) => void): () => void;
    onWorkspaceProjectOpened(cb: (payload: {
      project: { surfaceId: string; projectId: string; title: string; url: string };
      topology: WorkspaceTopologyV1;
    }) => void): () => void;
    onWorkspaceHydrated(cb: (payload: {
      projects: Array<{ surfaceId: string; projectId: string; title: string; url: string }>;
      topology: WorkspaceTopologyV1;
    }) => void): () => void;
    onWorkspaceProjectReplaced(cb: (payload: {
      previousSurfaceId: string;
      project: { surfaceId: string; projectId: string; title: string; url: string };
      topology: WorkspaceTopologyV1;
    }) => void): () => void;
    onWorkspaceLayoutLoaded(cb: (payload: {
      layoutId: string;
      projects: Array<{ surfaceId: string; projectId: string; title: string; url: string }>;
      topology: WorkspaceTopologyV1;
    }) => void): () => void;
    onWorkspaceSurfaceMoved(cb: (payload: {
      surfaceId: string;
      sourceWindowId: number;
      targetWindowId: number;
      projects: Array<{ surfaceId: string; projectId: string; title: string; url: string }>;
      topology: WorkspaceTopologyV1;
      compensating?: boolean;
    }) => void): () => void;
    onWorkspaceProjectTitle(cb: (payload: { surfaceId: string; title: string }) => void): () => void;
    onWorkspaceProjectIcon(cb: (payload: { surfaceId: string; icon: string | null }) => void): () => void;
    onProgramStatus(cb: (p: ProgramStatus) => void): () => void;
    onShelfChanged(cb: (p: ShelfContribution[]) => void): () => void;
    onSaveStatus(cb: (p: SaveStatusPayload) => void): () => void;
    onPermissionPrompt(cb: (p: PendingPermissionPrompt) => void): () => void;
    onMoveRejected(cb:(item:{key?:string;surfaceId?:string;window?:boolean})=>void):()=>void;
    onHostError(cb: (p: HostErrorPayload) => void): () => void;
    onUpdateStatus(cb: (p: UpdateState) => void): () => void;
    onCleanModeChanged(cb: (p: { enabled: boolean }) => void): () => void;
  };
}

declare global {
  interface Window {
    papersHost: HostBridge;
  }
}

export const host = (): HostBridge => window.papersHost as unknown as HostBridge;
