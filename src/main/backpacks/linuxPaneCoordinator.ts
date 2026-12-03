/**
 * In-process Linux Pane Coordinator backed by `papers-x11d` for X11 window operations.
 *
 * Implements the exact JSON-RPC `NativePaneSnapshot` layout/tab/split/panel contract
 * expected by `nativePaneBridge.ts`, As you Go (`coordinated-window-slices.js`),
 * and Proxima (`blob-pane-coordinator.js` / `blob-pane-layout.js`), while delegating
 * actual X11 window positioning, activation, minimization, and restoration to
 * `papers-x11d --pane-coordinator`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { resolveLinuxX11DaemonPath } from '../windows/linuxX11Daemon';
import type { NativePaneSnapshot, PaneRect, PaneReply } from './nativePaneBridge';

type TreeNode =
  | { id: string }
  | { axis: 'x' | 'y'; ratio: number; first: TreeNode; second: TreeNode };

interface TabState {
  id: string;
  kind: 'native' | 'document' | 'dormant';
  title?: string;
  handle?: number;
  pid?: number;
  preview?: { Id?: string; Path?: string; Name?: string; PageKey?: string; TabStyle?: string };
}

interface GroupState {
  id: string;
  selected: string | null;
  presentation: 'normal' | 'minimized' | 'maximized';
  tabs: TabState[];
}

interface ScopeState {
  key: string;
  binding: string;
  bindingGeneration: number;
  stateRevision: number;
  geometryRevision: number;
  viewport: PaneRect;
  headerHeight: number;
  presented: boolean;
  tree: TreeNode;
  groups: Map<string, GroupState>;
  protectedPanelsMigrated: boolean;
}

const MIN_PANE_W = 140;
const MIN_PANE_H = 80;
const MINIMIZED_STRIP_W = 32;
const MINIMIZED_STRIP_H = 32;

function isSplit(node: TreeNode): node is { axis: 'x' | 'y'; ratio: number; first: TreeNode; second: TreeNode } {
  return 'axis' in node;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function collectLeafIds(node: TreeNode, out: string[] = []): string[] {
  if (isSplit(node)) {
    collectLeafIds(node.first, out);
    collectLeafIds(node.second, out);
  } else {
    out.push(node.id);
  }
  return out;
}

function replaceLeaf(node: TreeNode, targetId: string, replacement: TreeNode): TreeNode {
  if (!isSplit(node)) return node.id === targetId ? replacement : node;
  return {
    ...node,
    first: replaceLeaf(node.first, targetId, replacement),
    second: replaceLeaf(node.second, targetId, replacement),
  };
}

function removeLeaf(node: TreeNode, targetId: string): TreeNode | null {
  if (!isSplit(node)) return node.id === targetId ? null : node;
  const f = removeLeaf(node.first, targetId);
  const s = removeLeaf(node.second, targetId);
  if (!f) return s;
  if (!s) return f;
  return { ...node, first: f, second: s };
}

function swapLeaves(node: TreeNode, a: string, b: string): TreeNode {
  if (!isSplit(node)) {
    if (node.id === a) return { id: b };
    if (node.id === b) return { id: a };
    return node;
  }
  return { ...node, first: swapLeaves(node.first, a, b), second: swapLeaves(node.second, a, b) };
}

function containsLeaf(node: TreeNode, targetId: string): boolean {
  if (!isSplit(node)) return node.id === targetId;
  return containsLeaf(node.first, targetId) || containsLeaf(node.second, targetId);
}

function isTreeMinimized(node: TreeNode, groups: Map<string, GroupState>): boolean {
  if (!isSplit(node)) return groups.get(node.id)?.presentation === 'minimized';
  return isTreeMinimized(node.first, groups) && isTreeMinimized(node.second, groups);
}

function computeSlots(
  node: TreeNode,
  box: PaneRect,
  groups: Map<string, GroupState>,
  out: Map<string, PaneRect>,
): void {
  if (!isSplit(node)) {
    out.set(node.id, {
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.max(1, Math.round(box.width)),
      height: Math.max(1, Math.round(box.height)),
    });
    return;
  }
  const firstMin = isTreeMinimized(node.first, groups);
  const secondMin = isTreeMinimized(node.second, groups);
  const ratio = clamp(Number.isFinite(node.ratio) ? node.ratio : 0.5, 0.1, 0.9);
  if (node.axis === 'x') {
    let w1: number;
    if (firstMin && !secondMin) w1 = Math.min(MINIMIZED_STRIP_W, Math.max(1, box.width - 1));
    else if (secondMin && !firstMin) w1 = Math.max(1, box.width - MINIMIZED_STRIP_W);
    else w1 = Math.round(box.width * ratio);
    const w2 = Math.max(1, box.width - w1);
    computeSlots(node.first, { x: box.x, y: box.y, width: w1, height: box.height }, groups, out);
    computeSlots(node.second, { x: box.x + w1, y: box.y, width: w2, height: box.height }, groups, out);
  } else {
    let h1: number;
    if (firstMin && !secondMin) h1 = Math.min(MINIMIZED_STRIP_H, Math.max(1, box.height - 1));
    else if (secondMin && !firstMin) h1 = Math.max(1, box.height - MINIMIZED_STRIP_H);
    else h1 = Math.round(box.height * ratio);
    const h2 = Math.max(1, box.height - h1);
    computeSlots(node.first, { x: box.x, y: box.y, width: box.width, height: h1 }, groups, out);
    computeSlots(node.second, { x: box.x, y: box.y + h1, width: box.width, height: h2 }, groups, out);
  }
}

function adjustEdgeRatio(
  node: TreeNode,
  box: PaneRect,
  groupId: string,
  edge: 'left' | 'right' | 'top' | 'bottom',
  absPos: number,
  groups: Map<string, GroupState>,
): boolean {
  if (!isSplit(node)) return false;
  const inFirst = containsLeaf(node.first, groupId);
  const inSecond = containsLeaf(node.second, groupId);
  if (!inFirst && !inSecond) return false;

  const wantAxis = edge === 'left' || edge === 'right' ? 'x' : 'y';
  const firstMin = isTreeMinimized(node.first, groups);
  const secondMin = isTreeMinimized(node.second, groups);
  const ratio = clamp(Number.isFinite(node.ratio) ? node.ratio : 0.5, 0.1, 0.9);
  const childBox = (): PaneRect => {
    if (node.axis === 'x') {
      let w1: number;
      if (firstMin && !secondMin) w1 = Math.min(MINIMIZED_STRIP_W, Math.max(1, box.width - 1));
      else if (secondMin && !firstMin) w1 = Math.max(1, box.width - MINIMIZED_STRIP_W);
      else w1 = Math.round(box.width * ratio);
      return inFirst
        ? { x: box.x, y: box.y, width: w1, height: box.height }
        : { x: box.x + w1, y: box.y, width: Math.max(1, box.width - w1), height: box.height };
    }
    let h1: number;
    if (firstMin && !secondMin) h1 = Math.min(MINIMIZED_STRIP_H, Math.max(1, box.height - 1));
    else if (secondMin && !firstMin) h1 = Math.max(1, box.height - MINIMIZED_STRIP_H);
    else h1 = Math.round(box.height * ratio);
    return inFirst
      ? { x: box.x, y: box.y, width: box.width, height: h1 }
      : { x: box.x, y: box.y + h1, width: box.width, height: Math.max(1, box.height - h1) };
  };

  // Prefer the innermost matching split first.
  const sub = inFirst ? node.first : node.second;
  if (adjustEdgeRatio(sub, childBox(), groupId, edge, absPos, groups)) return true;

  if (node.axis !== wantAxis) return false;
  if ((firstMin && !secondMin) || (secondMin && !firstMin)) return false;
  if ((edge === 'right' || edge === 'bottom') && !inFirst) return false;
  if ((edge === 'left' || edge === 'top') && !inSecond) return false;

  const span = node.axis === 'x' ? box.width : box.height;
  const origin = node.axis === 'x' ? box.x : box.y;
  if (span <= 1) return false;
  node.ratio = clamp((absPos - origin) / span, 0.12, 0.88);
  return true;
}

export interface LinuxPaneCoordinator {
  handle(data: Record<string, unknown>): Promise<PaneReply>;
  dispose(): void;
}

export function createLinuxPaneCoordinator(
  parentHwnd: string,
  cacheDirectory: string,
  onSnapshot?: (scopeKey: string, snapshot: NativePaneSnapshot) => void,
): LinuxPaneCoordinator {
  const scopes = new Map<string, ScopeState>();
  let x11Child: ChildProcessWithoutNullStreams | null = null;
  let x11Pending = new Map<string, (reply: Record<string, unknown>) => void>();
  let x11ReqSeq = 0;

  function ensureX11(): ChildProcessWithoutNullStreams | null {
    if (x11Child && !x11Child.killed && x11Child.exitCode === null) return x11Child;
    const bin = resolveLinuxX11DaemonPath();
    if (!bin) return null;
    try {
      const child = spawn(bin, ['--pane-coordinator', parentHwnd, String(process.pid), cacheDirectory], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      x11Child = child;
      createInterface({ input: child.stdout }).on('line', line => {
        try {
          const msg = JSON.parse(line) as { id?: string; event?: string } & Record<string, unknown>;
          if (msg.event === 'shift-hover') {
            handleShiftHover(Boolean(msg.active), Number(msg.x), Number(msg.y));
            return;
          }
          if (msg.event === 'shift-drop') {
            void handleShiftDrop(
              Number(msg.handle),
              Number(msg.pid),
              Number(msg.x),
              Number(msg.y),
              typeof msg.title === 'string' ? msg.title : undefined,
            );
            return;
          }
          if (msg.event === 'native-resize') {
            void handleNativeResize(
              typeof msg.scope === 'string' ? msg.scope : '',
              Number(msg.handle),
              {
                x: Number(msg.x),
                y: Number(msg.y),
                width: Number(msg.width),
                height: Number(msg.height),
              },
              msg.dragging === true,
            );
            return;
          }
          if (msg.id && x11Pending.has(msg.id)) {
            const resolve = x11Pending.get(msg.id)!;
            x11Pending.delete(msg.id);
            resolve(msg);
          }
        } catch { /* ignore */ }
      });
      child.on('exit', () => {
        if (x11Child === child) x11Child = null;
        for (const resolve of x11Pending.values()) resolve({ ok: false });
        x11Pending.clear();
      });
      child.stderr.on('data', () => {});
      return child;
    } catch {
      return null;
    }
  }

  function x11Send(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = ensureX11();
    if (!child) return Promise.resolve({ ok: false });
    const id = `lx-${++x11ReqSeq}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => { x11Pending.delete(id); resolve({ ok: false }); }, 3000);
      x11Pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(JSON.stringify({ ...payload, id }) + '\n', err => {
        if (err) { clearTimeout(timer); x11Pending.delete(id); resolve({ ok: false }); }
      });
    });
  }

  function persistScope(scope: ScopeState): void {
    try {
      fs.mkdirSync(cacheDirectory, { recursive: true });
      const file = path.join(cacheDirectory, `pane-mount-${scope.key}.json`);
      const data = {
        Version: 1,
        HeaderHeight: scope.headerHeight,
        ProtectedPanelsMigrated: scope.protectedPanelsMigrated,
        Root: scope.tree,
        Groups: [...scope.groups.values()].map(g => ({
          id: g.id,
          selected: g.selected,
          presentation: g.presentation,
          tabs: g.tabs.filter(t => t.kind === 'document'),
        })),
      };
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
      fs.renameSync(tmp, file);
    } catch { /* best-effort persistence */ }
  }

  function loadPersistedScope(key: string): { tree: TreeNode; groups: Map<string, GroupState>; migrated: boolean } | null {
    try {
      const file = path.join(cacheDirectory, `pane-mount-${key}.json`);
      if (!fs.existsSync(file)) return null;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        Root?: TreeNode;
        Groups?: Array<{ id: string; selected?: string | null; presentation?: string; tabs?: TabState[] }>;
        ProtectedPanelsMigrated?: boolean;
      };
      if (!raw?.Root || !Array.isArray(raw.Groups) || raw.Groups.length === 0) return null;
      const groups = new Map<string, GroupState>();
      for (const g of raw.Groups) {
        if (!g?.id) continue;
        const tabs: TabState[] = Array.isArray(g.tabs)
          ? g.tabs.filter(t => t && typeof t.id === 'string' && t.kind === 'document')
          : [];
        const selected = g.selected && tabs.some(t => t.id === g.selected) ? g.selected : (tabs[0]?.id ?? null);
        const pres = g.presentation === 'minimized' || g.presentation === 'maximized' ? g.presentation : 'normal';
        groups.set(g.id, { id: g.id, selected, presentation: pres, tabs });
      }
      const leafIds = collectLeafIds(raw.Root);
      if (leafIds.length === 0 || leafIds.some(id => !groups.has(id))) return null;
      return { tree: raw.Root, groups, migrated: Boolean(raw.ProtectedPanelsMigrated) };
    } catch {
      return null;
    }
  }

  function buildSnapshot(scope: ScopeState): NativePaneSnapshot {
    const slots = new Map<string, PaneRect>();
    const maximized = [...scope.groups.values()].find(g => g.presentation === 'maximized');
    if (maximized) {
      for (const id of collectLeafIds(scope.tree)) {
        slots.set(id, { ...scope.viewport });
      }
    } else {
      computeSlots(scope.tree, scope.viewport, scope.groups, slots);
    }
    const header = Math.max(0, scope.headerHeight);
    const leafOrder = collectLeafIds(scope.tree);
    const groups = leafOrder.map(id => {
      const g = scope.groups.get(id) ?? { id, selected: null, presentation: 'normal' as const, tabs: [] };
      const slot = slots.get(id) ?? { ...scope.viewport };
      const content: PaneRect = {
        x: slot.x,
        y: slot.y + header,
        width: Math.max(1, slot.width),
        height: Math.max(1, slot.height - header),
      };
      return {
        id: g.id,
        selected: g.selected,
        presentation: g.presentation,
        slot,
        content,
        tabs: g.tabs.map(t => ({
          id: t.id,
          kind: t.kind,
          active: t.id === g.selected,
          ...(t.title ? { title: t.title } : {}),
          ...(t.handle !== undefined ? { handle: t.handle } : {}),
          ...(t.pid !== undefined ? { pid: t.pid } : {}),
          ...(t.preview ? { preview: t.preview } : {}),
        })),
      };
    });
    return {
      binding: scope.binding,
      bindingGeneration: scope.bindingGeneration,
      stateRevision: scope.stateRevision,
      geometryRevision: scope.geometryRevision,
      viewport: { ...scope.viewport },
      tree: scope.tree,
      presented: scope.presented,
      groups,
    };
  }

  async function syncNativeWindows(scope: ScopeState, snapshot: NativePaneSnapshot, skipHandle?: number): Promise<boolean> {
    const maximized = snapshot.groups.find(g => g.presentation === 'maximized')?.id;
    let titleUpdated = false;
    // Hide inactive or non-presented native windows first so they don't cover active ones.
    for (const g of snapshot.groups) {
      const groupVisible = scope.presented && g.presentation !== 'minimized' && (!maximized || maximized === g.id);
      for (const tab of g.tabs) {
        if (tab.kind !== 'native' || !tab.handle) continue;
        if (!groupVisible || !tab.active) {
          await x11Send({ op: 'hide', scope: scope.key, handle: tab.handle });
        }
      }
    }
    for (const g of snapshot.groups) {
      const groupVisible = scope.presented && g.presentation !== 'minimized' && (!maximized || maximized === g.id);
      for (const tab of g.tabs) {
        if (tab.kind !== 'native' || !tab.handle) continue;
        if (groupVisible && tab.active) {
          if (skipHandle && tab.handle === skipHandle) continue;
          const reply = await x11Send({ op: 'attach', scope: scope.key, handle: tab.handle, rect: g.content });
          if (typeof reply.title === 'string' && reply.title.trim()) {
            const stateTab = scope.groups.get(g.id)?.tabs.find(t => t.id === tab.id);
            if (stateTab && stateTab.title !== reply.title.trim()) {
              stateTab.title = reply.title.trim();
              titleUpdated = true;
            }
          }
        }
      }
    }
    return titleUpdated;
  }

  function findTabGroup(scope: ScopeState, tabId: string): GroupState | undefined {
    for (const g of scope.groups.values()) {
      if (g.tabs.some(t => t.id === tabId)) return g;
    }
    return undefined;
  }

  function ensureSelection(g: GroupState): void {
    if (g.selected && g.tabs.some(t => t.id === g.selected)) return;
    g.selected = g.tabs[0]?.id ?? null;
  }

  let nativeResizeBusy = false;
  async function handleNativeResize(scopeKey: string, handle: number, rect: PaneRect, dragging: boolean): Promise<void> {
    if (!Number.isSafeInteger(handle) || handle <= 0 || rect.width <= 0 || rect.height <= 0) return;
    if (nativeResizeBusy && dragging) return;
    nativeResizeBusy = true;
    try {
      let targetScope: ScopeState | undefined = scopeKey ? scopes.get(scopeKey) : undefined;
      let targetGroup: GroupState | undefined;
      const findInScope = (sc: ScopeState): GroupState | undefined => {
        for (const g of sc.groups.values()) {
          const sel = g.tabs.find(t => t.id === g.selected);
          if (sel && sel.kind === 'native' && sel.handle === handle) return g;
        }
        return undefined;
      };
      if (targetScope) targetGroup = findInScope(targetScope);
      if (!targetGroup) {
        for (const sc of scopes.values()) {
          const g = findInScope(sc);
          if (g) { targetScope = sc; targetGroup = g; break; }
        }
      }
      if (!targetScope || !targetGroup || !targetScope.presented || targetGroup.presentation !== 'normal') return;

      const before = buildSnapshot(targetScope);
      const oldGroup = before.groups.find(g => g.id === targetGroup!.id);
      if (!oldGroup) return;
      const oldC = oldGroup.content;
      const dLeft = Math.abs(rect.x - oldC.x);
      const dRight = Math.abs((rect.x + rect.width) - (oldC.x + oldC.width));
      const dTop = Math.abs(rect.y - oldC.y);
      const dBottom = Math.abs((rect.y + rect.height) - (oldC.y + oldC.height));

      let changed = false;
      if (dLeft >= 3 || dRight >= 3) {
        if (dLeft >= dRight) {
          changed = adjustEdgeRatio(targetScope.tree, targetScope.viewport, targetGroup.id, 'left', rect.x, targetScope.groups) || changed;
        } else {
          changed = adjustEdgeRatio(targetScope.tree, targetScope.viewport, targetGroup.id, 'right', rect.x + rect.width, targetScope.groups) || changed;
        }
      }
      if (dTop >= 3 || dBottom >= 3) {
        if (dTop >= dBottom) {
          changed = adjustEdgeRatio(targetScope.tree, targetScope.viewport, targetGroup.id, 'top', rect.y - targetScope.headerHeight, targetScope.groups) || changed;
        } else {
          changed = adjustEdgeRatio(targetScope.tree, targetScope.viewport, targetGroup.id, 'bottom', rect.y + rect.height, targetScope.groups) || changed;
        }
      }

      if (!changed && dragging) return;
      targetScope.geometryRevision += 1;
      targetScope.stateRevision += 1;
      if (!dragging) persistScope(targetScope);
      const after = buildSnapshot(targetScope);
      await syncNativeWindows(targetScope, after, dragging ? handle : undefined);
      onSnapshot?.(targetScope.key, after);
    } finally {
      nativeResizeBusy = false;
    }
  }

  function handleShiftHover(active: boolean, x: number, y: number): void {
    if (!active || !Number.isFinite(x) || !Number.isFinite(y)) {
      void x11Send({ op: 'drop-preview', visible: false });
      return;
    }
    for (const sc of scopes.values()) {
      if (!sc.presented) continue;
      const snap = buildSnapshot(sc);
      const maximized = snap.groups.find(g => g.presentation === 'maximized')?.id;
      for (const g of snap.groups) {
        if (g.presentation === 'minimized') continue;
        if (maximized && g.id !== maximized) continue;
        const r = g.slot;
        if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) {
          void x11Send({ op: 'drop-preview', visible: true, rect: r });
          return;
        }
      }
    }
    void x11Send({ op: 'drop-preview', visible: false });
  }

  async function handleShiftDrop(handle: number, pid: number, x: number, y: number, title?: string): Promise<void> {
    void x11Send({ op: 'drop-preview', visible: false });
    if (!Number.isSafeInteger(handle) || handle <= 0 || !Number.isFinite(x) || !Number.isFinite(y)) return;
    console.log(`[linux-pane] shift-drop handle=${handle} pid=${pid} local=(${x},${y}) title=${title ?? ''}`);
    const tabId = `tab-${handle}`;
    let srcScope: ScopeState | undefined;
    let srcGroup: GroupState | undefined;
    for (const sc of scopes.values()) {
      const g = findTabGroup(sc, tabId);
      if (g) { srcScope = sc; srcGroup = g; break; }
    }
    let dstScope: ScopeState | undefined;
    let dstGroupId: string | undefined;
    for (const sc of scopes.values()) {
      if (!sc.presented) continue;
      const snap = buildSnapshot(sc);
      const maximized = snap.groups.find(g => g.presentation === 'maximized')?.id;
      for (const g of snap.groups) {
        if (g.presentation === 'minimized') continue;
        if (maximized && g.id !== maximized) continue;
        const r = g.slot;
        if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) {
          dstScope = sc;
          dstGroupId = g.id;
          break;
        }
      }
      if (dstScope) break;
    }
    if (!dstScope || !dstGroupId) {
      if (srcScope && srcGroup) {
        srcGroup.tabs = srcGroup.tabs.filter(t => t.id !== tabId);
        ensureSelection(srcGroup);
        await x11Send({ op: 'detach', scope: srcScope.key, tabId });
        srcScope.stateRevision += 1;
        const snap = buildSnapshot(srcScope);
        await syncNativeWindows(srcScope, snap);
        onSnapshot?.(srcScope.key, snap);
      }
      return;
    }
    if (srcScope && srcScope !== dstScope) return;
    const dstGroup = dstScope.groups.get(dstGroupId);
    if (!dstGroup) return;
    if (srcGroup) {
      if (srcGroup !== dstGroup) {
        const idx = srcGroup.tabs.findIndex(t => t.id === tabId);
        if (idx >= 0) {
          const [tab] = srcGroup.tabs.splice(idx, 1);
          dstGroup.tabs.push(tab!);
          ensureSelection(srcGroup);
        }
      }
      dstGroup.selected = tabId;
    } else {
      dstGroup.tabs.push({
        id: tabId,
        kind: 'native',
        title: title?.trim() || `Window ${handle}`,
        handle,
        pid: Number.isSafeInteger(pid) && pid > 0 ? pid : undefined,
      });
      dstGroup.selected = tabId;
    }
    dstScope.stateRevision += 1;
    persistScope(dstScope);
    let snap = buildSnapshot(dstScope);
    const titleUpdated = await syncNativeWindows(dstScope, snap);
    if (titleUpdated) snap = buildSnapshot(dstScope);
    onSnapshot?.(dstScope.key, snap);
  }

  return {
    async handle(data: Record<string, unknown>): Promise<PaneReply> {
      const op = String(data.op ?? '');
      const scopeKey = String(data.scope ?? 'default');
      const binding = String(data.binding ?? '');

      if (op === 'mount') {
        const rect = (data.rect as PaneRect) ?? { x: 0, y: 0, width: 800, height: 600 };
        const headerHeight = Number.isFinite(Number(data.headerHeight)) ? Number(data.headerHeight) : 32;
        const visible = data.visible !== false;
        const existing = scopes.get(scopeKey);
        if (existing) {
          existing.binding = binding;
          existing.bindingGeneration += 1;
          existing.stateRevision += 1;
          existing.geometryRevision += 1;
          existing.viewport = { ...rect };
          existing.headerHeight = headerHeight;
          existing.presented = visible;
          const snapshot = buildSnapshot(existing);
          await syncNativeWindows(existing, snapshot);
          return { ok: true, snapshot };
        }
        const persisted = loadPersistedScope(scopeKey);
        const tree: TreeNode = persisted?.tree ?? { id: 'main' };
        const groups = persisted?.groups ?? new Map<string, GroupState>([
          ['main', { id: 'main', selected: null, presentation: 'normal', tabs: [] }],
        ]);
        const scope: ScopeState = {
          key: scopeKey,
          binding,
          bindingGeneration: 1,
          stateRevision: 1,
          geometryRevision: 1,
          viewport: { ...rect },
          headerHeight,
          presented: visible,
          tree,
          groups,
          protectedPanelsMigrated: persisted?.migrated ?? false,
        };
        scopes.set(scopeKey, scope);
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      const scope = scopes.get(scopeKey);
      if (!scope) {
        if (op === 'dispose' || op === 'release') return { ok: true };
        return { ok: false, error: 'Window layout is not mounted.' };
      }

      if (op === 'ensure-panels') {
        const hasFiles = [...scope.groups.values()].some(g => g.tabs.some(t => t.id === 'preview:workspace-files'));
        const hasPreview = [...scope.groups.values()].some(g => g.tabs.some(t => t.id === 'preview:workspace-preview'));
        if (!hasFiles || !hasPreview) {
          const filesTab: TabState = { id: 'preview:workspace-files', kind: 'document', title: 'Files' };
          const previewTab: TabState = { id: 'preview:workspace-preview', kind: 'document', title: 'Preview' };
          if (!hasFiles && !hasPreview && scope.groups.size === 1 && scope.groups.has('main')) {
            // Canonical SlopTop layout: Files top-left, Preview bottom-left, window docking pane on right.
            const filesGroup: GroupState = { id: 'system-workspace-files', selected: filesTab.id, presentation: 'normal', tabs: [filesTab] };
            const previewGroup: GroupState = { id: 'system-workspace-preview', selected: previewTab.id, presentation: 'normal', tabs: [previewTab] };
            scope.groups.set(filesGroup.id, filesGroup);
            scope.groups.set(previewGroup.id, previewGroup);
            scope.tree = {
              axis: 'x',
              ratio: 0.28,
              first: {
                axis: 'y',
                ratio: 0.54,
                first: { id: filesGroup.id },
                second: { id: previewGroup.id },
              },
              second: scope.tree,
            };
          } else {
            const first = scope.groups.values().next().value!;
            if (!hasFiles) { first.tabs.unshift(filesTab); ensureSelection(first); }
            if (!hasPreview) { first.tabs.push(previewTab); ensureSelection(first); }
          }
          scope.protectedPanelsMigrated = true;
          scope.stateRevision += 1;
          scope.geometryRevision += 1;
          persistScope(scope);
        }
        return { ok: true, snapshot: buildSnapshot(scope) };
      }

      if (op === 'viewport') {
        const rect = data.rect as PaneRect | undefined;
        if (!rect || rect.width <= 0 || rect.height <= 0) return { ok: false, error: 'Invalid viewport.' };
        scope.viewport = { ...rect };
        scope.geometryRevision += 1;
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'snapshot') {
        return { ok: true, snapshot: buildSnapshot(scope) };
      }

      if (op === 'present') {
        scope.presented = data.visible !== false;
        scope.stateRevision += 1;
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'raise') {
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'document-add') {
        const tabId = String(data.tabId ?? '');
        const targetGroupId = String(data.groupId ?? '');
        const rawPreview = (data.preview ?? {}) as Record<string, unknown>;
        if (!tabId) return { ok: false, error: 'Missing tabId.' };
        const preview = {
          ...(typeof rawPreview.id === 'string' || typeof rawPreview.Id === 'string' ? { Id: String(rawPreview.Id ?? rawPreview.id) } : {}),
          ...(typeof rawPreview.path === 'string' || typeof rawPreview.Path === 'string' ? { Path: String(rawPreview.Path ?? rawPreview.path) } : {}),
          ...(typeof rawPreview.name === 'string' || typeof rawPreview.Name === 'string' ? { Name: String(rawPreview.Name ?? rawPreview.name) } : {}),
          ...(typeof rawPreview.pageKey === 'string' || typeof rawPreview.PageKey === 'string' ? { PageKey: String(rawPreview.PageKey ?? rawPreview.pageKey) } : {}),
          ...(typeof rawPreview.tabStyle === 'string' || typeof rawPreview.TabStyle === 'string' ? { TabStyle: String(rawPreview.TabStyle ?? rawPreview.tabStyle) } : {}),
        };
        const existingGroup = findTabGroup(scope, tabId);
        if (existingGroup) {
          const existingTab = existingGroup.tabs.find(t => t.id === tabId)!;
          existingTab.preview = { ...existingTab.preview, ...preview };
          if (preview.Name) existingTab.title = preview.Name;
        } else {
          const group = scope.groups.get(targetGroupId) ?? scope.groups.values().next().value;
          if (!group) return { ok: false, error: 'Target group unavailable.' };
          group.tabs.push({ id: tabId, kind: 'document', title: preview.Name ?? tabId, preview });
          if (!group.selected) group.selected = tabId;
        }
        scope.stateRevision += 1;
        persistScope(scope);
        return { ok: true, snapshot: buildSnapshot(scope) };
      }

      if (op === 'document-remove') {
        const tabId = String(data.tabId ?? '');
        const group = findTabGroup(scope, tabId);
        if (group) {
          group.tabs = group.tabs.filter(t => t.id !== tabId);
          ensureSelection(group);
          scope.stateRevision += 1;
          persistScope(scope);
        }
        return { ok: true, snapshot: buildSnapshot(scope) };
      }

      if (op === 'document-edge') {
        const groupId = String(data.groupId ?? '');
        const edge = String(data.edge ?? '') as 'left' | 'right' | 'top' | 'bottom';
        const relPos = Number(data.position);
        if (!Number.isFinite(relPos) || !['left', 'right', 'top', 'bottom'].includes(edge)) {
          return { ok: false, error: 'Invalid edge resize.' };
        }
        const absPos = (edge === 'left' || edge === 'right' ? scope.viewport.x : scope.viewport.y) + relPos;
        adjustEdgeRatio(scope.tree, scope.viewport, groupId, edge, absPos, scope.groups);
        scope.geometryRevision += 1;
        scope.stateRevision += 1;
        persistScope(scope);
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'select') {
        const tabId = String(data.tabId ?? '');
        const groupId = String(data.groupId ?? '');
        const group = (groupId ? scope.groups.get(groupId) : undefined) ?? findTabGroup(scope, tabId);
        if (!group) return { ok: false, error: 'Group not found.' };
        if (tabId && group.tabs.some(t => t.id === tabId)) group.selected = tabId;
        scope.stateRevision += 1;
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'reorder') {
        const tabId = String(data.tabId ?? '');
        const beforeId = String(data.beforeId ?? '');
        const group = (data.groupId ? scope.groups.get(String(data.groupId)) : undefined) ?? findTabGroup(scope, tabId);
        if (!group) return { ok: false, error: 'Group not found.' };
        const idx = group.tabs.findIndex(t => t.id === tabId);
        if (idx < 0) return { ok: false, error: 'Tab not found.' };
        const [tab] = group.tabs.splice(idx, 1);
        const beforeIdx = beforeId ? group.tabs.findIndex(t => t.id === beforeId) : -1;
        if (beforeIdx >= 0) group.tabs.splice(beforeIdx, 0, tab!);
        else group.tabs.push(tab!);
        scope.stateRevision += 1;
        persistScope(scope);
        return { ok: true, snapshot: buildSnapshot(scope) };
      }

      if (op === 'move') {
        const tabId = String(data.tabId ?? '');
        const destId = String(data.groupId ?? '');
        const src = findTabGroup(scope, tabId);
        const dst = scope.groups.get(destId);
        if (!src || !dst) return { ok: false, error: 'Group or tab not found.' };
        if (src !== dst) {
          const idx = src.tabs.findIndex(t => t.id === tabId);
          const [tab] = src.tabs.splice(idx, 1);
          dst.tabs.push(tab!);
          dst.selected = tab!.id;
          ensureSelection(src);
          scope.stateRevision += 1;
          persistScope(scope);
        }
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'split') {
        const tabId = String(data.tabId ?? '');
        const targetGroupId = String(data.groupId ?? '');
        const newGroupId = String(data.newGroupId ?? '');
        const side = String(data.side ?? 'right');
        const src = findTabGroup(scope, tabId);
        if (!src || !scope.groups.has(targetGroupId) || !newGroupId) return { ok: false, error: 'Invalid split request.' };
        const idx = src.tabs.findIndex(t => t.id === tabId);
        const [tab] = src.tabs.splice(idx, 1);
        ensureSelection(src);
        const created: GroupState = { id: newGroupId, selected: tab!.id, presentation: 'normal', tabs: [tab!] };
        scope.groups.set(newGroupId, created);
        const axis: 'x' | 'y' = side === 'left' || side === 'right' ? 'x' : 'y';
        const first: TreeNode = side === 'left' || side === 'top' ? { id: newGroupId } : { id: targetGroupId };
        const second: TreeNode = side === 'left' || side === 'top' ? { id: targetGroupId } : { id: newGroupId };
        scope.tree = replaceLeaf(scope.tree, targetGroupId, { axis, ratio: 0.5, first, second });
        scope.stateRevision += 1;
        scope.geometryRevision += 1;
        persistScope(scope);
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'relocate-group') {
        const sourceId = String(data.groupId ?? '');
        const destId = String(data.destination ?? '');
        const side = String(data.side ?? 'center');
        if (!scope.groups.has(sourceId) || !scope.groups.has(destId) || sourceId === destId) {
          return { ok: false, error: 'Invalid group move.' };
        }
        if (side === 'center') {
          scope.tree = swapLeaves(scope.tree, sourceId, destId);
        } else {
          const pruned = removeLeaf(scope.tree, sourceId);
          if (!pruned) return { ok: false, error: 'Cannot remove only group.' };
          const axis: 'x' | 'y' = side === 'left' || side === 'right' || side === 'column-l' || side === 'column-r' ? 'x' : 'y';
          const before = side === 'left' || side === 'top' || side === 'column-l';
          if (side === 'column-l' || side === 'column-r') {
            scope.tree = { axis: 'x', ratio: before ? 0.35 : 0.65, first: before ? { id: sourceId } : pruned, second: before ? pruned : { id: sourceId } };
          } else {
            scope.tree = replaceLeaf(pruned, destId, {
              axis,
              ratio: 0.5,
              first: before ? { id: sourceId } : { id: destId },
              second: before ? { id: destId } : { id: sourceId },
            });
          }
        }
        scope.stateRevision += 1;
        scope.geometryRevision += 1;
        persistScope(scope);
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'close-group') {
        const groupId = String(data.groupId ?? '');
        const destId = String(data.destination ?? '');
        const src = scope.groups.get(groupId);
        const dst = scope.groups.get(destId) ?? [...scope.groups.values()].find(g => g.id !== groupId);
        if (!src || !dst || src === dst) return { ok: false, error: 'Cannot close last group.' };
        for (const tab of src.tabs) dst.tabs.push(tab);
        ensureSelection(dst);
        scope.groups.delete(groupId);
        const pruned = removeLeaf(scope.tree, groupId);
        if (pruned) scope.tree = pruned;
        scope.stateRevision += 1;
        scope.geometryRevision += 1;
        persistScope(scope);
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'presentation') {
        const groupId = String(data.groupId ?? '');
        const mode = String(data.mode ?? 'normal') as 'normal' | 'minimized' | 'maximized';
        const group = scope.groups.get(groupId);
        if (!group) return { ok: false, error: 'Group not found.' };
        if (mode === 'maximized') {
          for (const g of scope.groups.values()) if (g.presentation === 'maximized') g.presentation = 'normal';
        }
        group.presentation = mode;
        scope.stateRevision += 1;
        scope.geometryRevision += 1;
        persistScope(scope);
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'attach') {
        const handle = Number(data.handle);
        const pid = Number(data.pid);
        const groupId = String(data.groupId ?? 'main');
        if (!Number.isSafeInteger(handle) || handle <= 0) return { ok: false, error: 'Invalid X11 window handle.' };
        const group = scope.groups.get(groupId) ?? scope.groups.values().next().value;
        if (!group) return { ok: false, error: 'No target group.' };
        const tabId = `tab-${handle}`;
        const existingGroup = findTabGroup(scope, tabId);
        if (existingGroup) {
          existingGroup.selected = tabId;
        } else {
          const title = typeof data.title === 'string' && data.title ? data.title : `Window ${handle}`;
          group.tabs.push({ id: tabId, kind: 'native', title, handle, pid: Number.isSafeInteger(pid) ? pid : undefined });
          group.selected = tabId;
        }
        scope.stateRevision += 1;
        let snapshot = buildSnapshot(scope);
        const titleUpdated = await syncNativeWindows(scope, snapshot);
        if (titleUpdated) snapshot = buildSnapshot(scope);
        return { ok: true, tabId, snapshot };
      }

      if (op === 'detach') {
        const tabId = String(data.tabId ?? '');
        const group = findTabGroup(scope, tabId);
        if (group) {
          const tab = group.tabs.find(t => t.id === tabId);
          group.tabs = group.tabs.filter(t => t.id !== tabId);
          ensureSelection(group);
          if (tab?.kind === 'native') await x11Send({ op: 'detach', scope: scope.key, tabId });
          scope.stateRevision += 1;
        }
        const snapshot = buildSnapshot(scope);
        await syncNativeWindows(scope, snapshot);
        return { ok: true, snapshot };
      }

      if (op === 'group-minimum') {
        return { ok: true, width: MIN_PANE_W, height: MIN_PANE_H };
      }
      if (op === 'can-fit' || op === 'can-insert-group' || op === 'can-relocate-group' || op === 'can-replace-group') {
        return { ok: true };
      }
      if (op === 'discard-dead-windows') {
        return { ok: true, removed: 0 };
      }
      if (op === 'release') {
        await x11Send({ op: 'release', scope: scope.key });
        scopes.delete(scopeKey);
        return { ok: true };
      }
      if (op === 'dispose') {
        await x11Send({ op: 'dispose' });
        scopes.clear();
        return { ok: true };
      }
      return { ok: true, snapshot: buildSnapshot(scope) };
    },
    dispose() {
      scopes.clear();
      if (x11Child && !x11Child.killed) {
        try { x11Child.stdin.write(JSON.stringify({ op: 'dispose', id: 'dispose' }) + '\n'); } catch { /* ignore */ }
        x11Child.kill();
      }
      x11Child = null;
    },
  };
}
