import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createLinuxPaneCoordinator } from '../../src/main/backpacks/linuxPaneCoordinator';

describe('linuxPaneCoordinator', () => {
  it('mounts, ensures Files and Preview panels, adds document tabs, splits, and resizes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papers-lpc-'));
    const coord = createLinuxPaneCoordinator('0', tmp);
    try {
      const mounted = await coord.handle({
        op: 'mount', scope: 's1', binding: 'b1',
        rect: { x: 0, y: 0, width: 1200, height: 800 }, headerHeight: 32, visible: true,
      });
      expect(mounted.ok).toBe(true);
      expect(mounted.snapshot?.groups.map(g => g.id)).toEqual(['main']);

      const panels = await coord.handle({ op: 'ensure-panels', scope: 's1', binding: 'b1' });
      expect(panels.ok).toBe(true);
      const ids = panels.snapshot?.groups.map(g => g.id);
      expect(ids).toEqual(['system-workspace-files', 'system-workspace-preview', 'main']);
      expect(panels.snapshot?.groups[0]?.tabs.map(t => t.id)).toEqual(['preview:workspace-files']);
      expect(panels.snapshot?.groups[1]?.tabs.map(t => t.id)).toEqual(['preview:workspace-preview']);

      const added = await coord.handle({
        op: 'document-add', scope: 's1', binding: 'b1',
        groupId: 'main', tabId: 'preview:doc1', preview: { path: '/tmp/a.pdf', name: 'a.pdf' },
      });
      expect(added.ok).toBe(true);
      expect(added.snapshot?.groups.find(g => g.id === 'main')?.tabs.map(t => t.id)).toEqual(['preview:doc1']);

      const split = await coord.handle({
        op: 'split', scope: 's1', binding: 'b1',
        tabId: 'preview:doc1', groupId: 'main', newGroupId: 'slice-2', side: 'right',
      });
      expect(split.ok).toBe(true);
      expect(split.snapshot?.groups.map(g => g.id)).toEqual([
        'system-workspace-files', 'system-workspace-preview', 'main', 'slice-2',
      ]);

      // Minimize both left protected panels so they collapse to 32px strip,
      // then drag the inner split edge between `main` and `slice-2` to x = 640
      // and verify the edge lands at x = 640 with zero offset.
      await coord.handle({ op: 'presentation', scope: 's1', binding: 'b1', groupId: 'system-workspace-files', presentation: 'minimized' });
      await coord.handle({ op: 'presentation', scope: 's1', binding: 'b1', groupId: 'system-workspace-preview', presentation: 'minimized' });
      const resized = await coord.handle({
        op: 'document-edge', scope: 's1', binding: 'b1',
        groupId: 'main', edge: 'right', position: 640,
      });
      expect(resized.ok).toBe(true);
      const slice2 = resized.snapshot?.groups.find(g => g.id === 'slice-2');
      expect(Math.abs((slice2?.slot.x ?? 0) - 640)).toBeLessThanOrEqual(2);
    } finally {
      coord.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
