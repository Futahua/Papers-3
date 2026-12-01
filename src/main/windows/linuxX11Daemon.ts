import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Readable } from 'node:stream';

import type { ChildLikeProcess } from './helperProcessTransport';
import type { TransportSource } from './jsonLineTransport';
import type { ForegroundAttempt, ForegroundBridge } from './foregroundBridge';

export function resolveLinuxX11DaemonPath(input?: {
  appPath?: string;
  resourcesPath?: string;
  packaged?: boolean;
}): string | null {
  let appPath = input?.appPath ?? '';
  let resourcesPath = input?.resourcesPath ?? (process.resourcesPath ?? '');
  let packaged = input?.packaged ?? false;
  if (!appPath) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const electron = require('electron') as { app?: { getAppPath(): string; isPackaged: boolean } };
      appPath = electron?.app?.getAppPath() ?? '';
      packaged = Boolean(electron?.app?.isPackaged);
    } catch {
      appPath = process.cwd();
    }
  }
  const candidates = packaged
    ? [path.join(resourcesPath, 'native', 'linux', 'papers-x11d')]
    : [
        path.join(appPath, 'resources', 'native', 'linux', 'papers-x11d'),
        path.join(process.cwd(), 'resources', 'native', 'linux', 'papers-x11d'),
      ];
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

function adaptSource(stream: Readable): TransportSource {
  return {
    onChunk: (callback) => {
      stream.on('data', (chunk: Buffer) => {
        callback(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      });
    },
    onEnd: (callback) => {
      stream.once('end', () => callback());
      stream.once('error', (error) => callback(error instanceof Error ? error : new Error(String(error))));
    },
    end: () => {
      stream.destroy();
    },
  };
}

export function spawnLinuxWindowHelperProcess(binaryPath: string): ChildLikeProcess {
  const child = spawn(binaryPath, ['--window-helper'], {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    stdin: {
      write: (bytes) => child.stdin.write(Buffer.from(bytes)),
      onDrain: (callback) => { child.stdin.once('drain', callback); },
      onError: (callback) => { child.stdin.once('error', (error) => callback(error instanceof Error ? error : new Error(String(error)))); },
      end: () => { child.stdin.end(); },
    },
    stdout: adaptSource(child.stdout),
    stderr: adaptSource(child.stderr),
    onExit: (callback) => { child.once('exit', (code, signal) => callback(code, signal)); },
    onError: (callback) => { child.once('error', (error) => callback(error instanceof Error ? error : new Error(String(error)))); },
    kill: () => { child.kill(); },
  };
}

export function createLinuxForegroundBridge(binaryPath: string, timeoutMs = 4000): ForegroundBridge {
  const run = (args: string[]): Promise<{ ok: boolean; stdout: string }> =>
    new Promise((resolve) => {
      execFile(binaryPath, ['--fg-bridge', ...args], { timeout: timeoutMs }, (error, stdout) => {
        resolve({ ok: !error, stdout: typeof stdout === 'string' ? stdout.trim() : '' });
      });
    });

  return {
    async foregroundWindow(): Promise<number | null> {
      const res = await run(['foreground']);
      const v = Number(res.stdout);
      return Number.isSafeInteger(v) && v > 0 ? v : null;
    },
    async isWindow(handle: number): Promise<boolean> {
      if (!Number.isSafeInteger(handle) || handle <= 0) return false;
      const res = await run(['is-window', String(handle)]);
      return res.ok;
    },
    async setForegroundWindow(handle: number): Promise<boolean> {
      if (!Number.isSafeInteger(handle) || handle <= 0) return false;
      const res = await run(['activate', String(handle)]);
      return res.ok;
    },
    async setForegroundWindowDetailed(handle: number): Promise<ForegroundAttempt> {
      const fallback: ForegroundAttempt = {
        handle, raised: false, setForeground: false,
        foregroundBefore: null, foregroundAfter: null, moved: false, foregroundSettleMs: -1,
      };
      if (!Number.isSafeInteger(handle) || handle <= 0) return fallback;
      const res = await run(['activate', String(handle)]);
      try {
        return JSON.parse(res.stdout) as ForegroundAttempt;
      } catch {
        return fallback;
      }
    },
    async isForegroundWindow(handle: number): Promise<boolean> {
      const current = await this.foregroundWindow();
      return current !== null && current === handle;
    },
    async nextWindowInZOrder(handle: number): Promise<number | null> {
      if (!Number.isSafeInteger(handle) || handle <= 0) return null;
      const res = await run(['next-below', String(handle)]);
      const v = Number(res.stdout);
      return Number.isSafeInteger(v) && v > 0 ? v : null;
    },
    async activatePapersProcess(_executablePath: string) {
      return { found: false, activated: false, foregroundGranted: false, detail: 'linux-x11' };
    },
  };
}
