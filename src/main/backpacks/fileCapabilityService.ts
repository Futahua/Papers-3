import { hiddenNames } from './hiddenFiles';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { EverythingSearchBridge } from './everythingSearchBridge';
import { FILE_PREVIEW_SCHEME, type FilePreviewResourceRegistry } from './filePreviewResources';
import type { PdfPreviewHostBridge } from './pdfPreviewHostBridge';
import type { RevitPreviewBridge } from './revitPreviewBridge';
import type { ShellThumbnailBridge } from './shellThumbnailBridge';
import type { CalibrePreviewBridge } from './calibrePreviewBridge';
import type { AutoCadPreviewBridge } from './autoCadPreviewBridge';
import type { MlightCadPreviewBridge } from './mlightCadPreviewBridge';
import type { HtmlPreviewHostBridge } from './htmlPreviewHostBridge';
import type { WebBrowserHostBridge } from './webBrowserHostBridge';
import type { PowerPointPreviewBridge } from './powerPointPreviewBridge';
import type { PreviewHostContext, PreviewRect, WindowsPreviewHandlerBridge } from './windowsPreviewHandlerBridge';
import type { LibreOfficeEditorBridge } from './libreOfficeEditorBridge';
import type { ProgramWindowService } from './programWindowService';
import type { ChromePaneBridge } from './chromePaneBridge';
import { getOrCreateDerivedArtifact, getOrCreateSourceSnapshot } from './derivedPreviewCache';
import { capabilityForOperation, type createCapabilityRuntimeService } from './capabilityRuntimeService';
import type { RemotePaths } from './remoteFilePaths';

const MAX_PATH_BYTES = 32_768;
const MAX_SEARCH_BYTES = 2_048;
const MAX_BATCH = 64;
const MAX_LIST = 500;
const MAX_SEARCH = 1000;
const TEXT_PREVIEW_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHUNK_BYTES = 8 * 1024 * 1024;
const BINARY_SAMPLE_BYTES = 32 * 1024;
const PREVIEW_RESOURCE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PREVIEW_LAUNCH_TTL_MS = 10 * 60 * 1000;
const OBSIDIAN_RENDER_MAX_BYTES = 8 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml', '.ini', '.cfg',
  '.log', '.csv', '.tsv', '.xml', '.css', '.scss', '.less', '.js', '.mjs', '.cjs',
  '.ts', '.tsx', '.jsx', '.py', '.rb', '.rs', '.go', '.java', '.kt', '.kts', '.c', '.h', '.cpp', '.hpp',
  '.cs', '.fs', '.fsx', '.vb', '.ps1', '.psm1', '.bat', '.cmd', '.sh', '.zsh', '.fish', '.sql', '.diff',
  '.patch', '.gitignore', '.gitattributes', '.editorconfig', '.env', '.vue', '.svelte', '.tex', '.bib',
]);
const INTERACTIVE_HTML_EXTENSIONS = new Set(['.html', '.htm']);
const OFFICE_EXTENSIONS = new Set(['.doc', '.docx', '.docm', '.xls', '.xlsx', '.xlsm', '.ppt', '.pptx', '.pptm', '.odt', '.ods', '.odp', '.rtf', '.wps']);
const PRESENTATION_EXTENSIONS = new Set(['.ppt', '.pptx', '.pptm', '.odp']);
const REVIT_EXTENSIONS = new Set(['.rvt', '.rfa', '.rte', '.rft']);
const IMAGE_MIME = new Map([['.png','image/png'],['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.gif','image/gif'],['.webp','image/webp'],['.bmp','image/bmp'],['.svg','image/svg+xml'],['.ico','image/x-icon'],['.avif','image/avif']]);
const AUDIO_MIME = new Map([['.mp3','audio/mpeg'],['.wav','audio/wav'],['.ogg','audio/ogg'],['.m4a','audio/mp4'],['.aac','audio/aac'],['.flac','audio/flac'],['.opus','audio/ogg']]);
const VIDEO_MIME = new Map([['.mp4','video/mp4'],['.m4v','video/mp4'],['.webm','video/webm'],['.ogv','video/ogg'],['.mov','video/quicktime']]);

export interface FileCapabilityEntry {
  path: string; name: string; parent: string; kind: 'file' | 'folder'; extension: string;
  size: number | null; createdAt: number | null; modifiedAt: number | null; identity: string | null;
  /** Hidden in Explorer (Windows' Hidden attribute); the Files view leaves these out unless asked. */
  hidden?: boolean;
}
export interface FileCapabilityDeps {
  workspaceFiles?: import('./workspaceFiles').WorkspaceFiles;
  fileTargets?: import('./fileTargetRegistry').TargetRegistry;
  remoteFiles?: (request: Record<string, unknown>) => Promise<unknown>;
  remotePaths?: RemotePaths;
  editing?: (target: string, request: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Custom pictures of real files and folders on this device (customIconStore). */
  customIcons?: import('./customIconStore').CustomIconStore;
  panePageDrag?:()=>string|null;
  panePages?:{check:(owner:string,id:string,groupId:string,side:string)=>Promise<Record<string,unknown>>;attach:(owner:string,id:string,groupId:string,side:string)=>Promise<Record<string,unknown>>};
  closeInlineDevice?: (owner:string)=>Promise<void>;
  trashPath?: (target: string) => Promise<void>;
  runtimeControl?: ReturnType<typeof createCapabilityRuntimeService>;
  everythingSearch: EverythingSearchBridge | null;
  previewResources: FilePreviewResourceRegistry;
  pdfPreview: PdfPreviewHostBridge | null;
  revitPreview: RevitPreviewBridge | null;
  shellThumbnail: ShellThumbnailBridge | null;
  calibrePreview: CalibrePreviewBridge | null;
  autoCadPreview: AutoCadPreviewBridge | null;
  mlightCadPreview: MlightCadPreviewBridge | null;
  htmlPreview: HtmlPreviewHostBridge | null;
  webBrowser: WebBrowserHostBridge | null;
  chromePane?: ChromePaneBridge | null;
  programWindows?: ProgramWindowService | null;
  /** Native Flow's portable embed requests and Proxima's answers (see flowEmbedExchange.ts). */
  flowEmbeds?: import('./flowEmbedExchange').FlowEmbedExchange | null;
  resolvePaneWindow?: (bindingId: string) => Promise<{ handle: number; pid: number } | null>;
  powerPointPreview: PowerPointPreviewBridge | null;
  windowsPreview: WindowsPreviewHandlerBridge | null;
  officeEditor?: LibreOfficeEditorBridge | null;
  cacheDirectory?: string;
  dopusrtPath: string | null;
  libreOfficePath: string | null;
  openPath: (target: string) => Promise<string | void>;
  revealPath: (target: string) => void;
  fileIcon: (target: string) => Promise<string | null>;
  thumbnail?: (target:string)=>Promise<Record<string,unknown>>;
}
export interface FileCapabilityContext {
  backpackId: string;
  nativePreviewHost?: PreviewHostContext;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function boundedString(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string.`);
  const text = value.trim();
  if (!text || Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`${label} is outside the allowed size.`);
  return text;
}
function absolutePath(value: unknown, label = 'path'): string {
  const target = boundedString(value, label, MAX_PATH_BYTES);
  if (!path.isAbsolute(target)) throw new Error(`${label} must be an absolute path.`);
  return path.normalize(target);
}
let cachedObsidianExecutable: string | null | undefined;
function existingExecutable(candidate: string | undefined): string | null {
  if (!candidate) return null;
  try {
    const stats = statSync(candidate);
    return stats.isFile() ? candidate : null;
  } catch {
    return null;
  }
}
function findObsidianExecutable(): string | null {
  if (cachedObsidianExecutable !== undefined) return cachedObsidianExecutable;
  const candidates = [
    process.env.OBSIDIAN_PATH,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Obsidian', 'Obsidian.exe') : undefined,
    process.env.PROGRAMFILES ? path.join(process.env.PROGRAMFILES, 'Obsidian', 'Obsidian.exe') : undefined,
  ];
  try {
    const output = execFileSync('reg.exe', ['query', 'HKCU\\Software\\Classes\\obsidian\\shell\\open\\command', '/ve'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2_000,
    });
    const match = output.match(/REG_SZ\s+"([^"]*Obsidian\.exe)"/i)
      ?? output.match(/REG_SZ\s+([^\r\n]*Obsidian\.exe)/i);
    if (match?.[1]) candidates.unshift(match[1].trim());
  } catch { /* optional registry discovery */ }
  cachedObsidianExecutable = candidates.map(existingExecutable).find(Boolean) ?? null;
  return cachedObsidianExecutable;
}
function execFileCompleted(file: string, args: string[], timeout = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024 }, (error) => {
      if (error) reject(error); else resolve();
    });
  });
}
async function renderMarkdownWithObsidian(target: string, cacheDirectory?: string): Promise<Record<string, unknown>> {
  const executable = findObsidianExecutable();
  if (!executable) {
    return { ok: false, code: 'OBSIDIAN_UNAVAILABLE', message: 'Obsidian is not installed or its CLI is unavailable.' };
  }
  const tempRoot = cacheDirectory || os.tmpdir();
  await fs.mkdir(tempRoot, { recursive: true });
  const outputPath = path.join(tempRoot, `papers-obsidian-render-${randomUUID()}.json`);
  const code = `app.plugins.plugins["papers-markdown-bridge"]?.renderForPapers(${JSON.stringify(target.replace(/\\/g, '/'))},${JSON.stringify(outputPath.replace(/\\/g, '/'))})`;
  try {
    await execFileCompleted(executable, ['eval', `code=${code}`], 4_000);
    let raw: string | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const stats = await fs.stat(outputPath);
        if (stats.isFile() && stats.size > 0 && stats.size <= OBSIDIAN_RENDER_MAX_BYTES) {
          raw = await fs.readFile(outputPath, 'utf8');
          break;
        }
        if (stats.size > OBSIDIAN_RENDER_MAX_BYTES) {
          return { ok: false, code: 'OBSIDIAN_RENDER_TOO_LARGE', message: 'Obsidian rendered output is too large.' };
        }
      } catch { /* renderer may still be writing */ }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (!raw) {
      return { ok: false, code: 'OBSIDIAN_BRIDGE_UNAVAILABLE', message: 'Obsidian Markdown bridge is unavailable.' };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) throw new Error('Obsidian renderer returned invalid data.');
    return parsed;
  } catch (error) {
    return {
      ok: false,
      code: 'OBSIDIAN_RENDER_FAILED',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await fs.rm(outputPath, { force: true }).catch(() => undefined);
  }
}
function pathList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_BATCH) throw new Error(`paths must contain between 1 and ${MAX_BATCH} items.`);
  return value.map((entry, index) => absolutePath(entry, `paths[${index}]`));
}
function boundedLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`limit must be an integer from 1 to ${max}.`);
  return value;
}
function previewRect(value: unknown): PreviewRect {
  if (!isRecord(value)) throw new Error('rect must be an object.');
  const rect = { x: Number(value.x), y: Number(value.y), width: Number(value.width), height: Number(value.height) };
  if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
    || rect.width <= 0 || rect.height <= 0
    || Math.abs(rect.x) > 100_000 || Math.abs(rect.y) > 100_000
    || rect.width > 100_000 || rect.height > 100_000) throw new Error('rect is outside the allowed bounds.');
  return rect;
}
function chromePaneRect(value: unknown): PreviewRect & { rightInset?: number; bottomInset?: number } {
  const rect = previewRect(value);
  const edges: { rightInset?: number; bottomInset?: number } = {};
  for (const edge of ['rightInset', 'bottomInset'] as const) {
    if (isRecord(value) && value[edge] !== undefined) {
      const inset = Number(value[edge]);
      if (!Number.isFinite(inset) || inset < 0 || inset > 100_000) throw new Error('native pane edge inset is outside the allowed bounds.');
      edges[edge] = inset;
    }
  }
  return { ...rect, ...edges };
}
function previewSessionId(value: unknown): string {
  const id = boundedString(value, 'sessionId', 64);
  if (!PREVIEW_RESOURCE_ID_PATTERN.test(id)) throw new Error('sessionId is not valid.');
  return id;
}
function browserTabId(value: unknown): string {
  const id = boundedString(value, 'tabId', 64);
  if (!PREVIEW_RESOURCE_ID_PATTERN.test(id)) throw new Error('tabId is not valid.');
  return id;
}
function browserCommand(value: unknown): 'back' | 'forward' | 'reload' {
  const command = boundedString(value, 'command', 16);
  if (command !== 'back' && command !== 'forward' && command !== 'reload') throw new Error('command is not valid.');
  return command;
}
function previewStateKey(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const key = boundedString(value, 'stateKey', 64);
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error('stateKey is not valid.');
  return key;
}
function safeName(value: unknown): string {
  const name = boundedString(value, 'newName', 1_024);
  if (name === '.' || name === '..' || /[\\/:*?"<>|\u0000-\u001f]/.test(name)) throw new Error('newName is not a valid Windows file name.');
  return name;
}
function optionalText(value: unknown, label: string, maxBytes: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  return boundedString(value, label, maxBytes);
}
function optionalImageDataUrl(value: unknown, label: string): string | null {
  const text = optionalText(value, label, 256 * 1024);
  if (text === null) return null;
  if (!/^data:image\/(?:png|webp|gif|jpeg|svg\+xml|x-icon);base64,/i.test(text)) {
    throw new Error(`${label} must be an image data URL.`);
  }
  return text;
}

function numberFromBigInt(value: bigint): number | null {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  if (value < 0n || value > max) return null;
  return Number(value);
}
async function describe(target: string): Promise<FileCapabilityEntry> {
  const stats = await fs.stat(target, { bigint: true });
  const kind = stats.isDirectory() ? 'folder' : 'file';
  return {
    path: target,
    name: path.basename(target) || target,
    parent: path.dirname(target),
    kind,
    extension: kind === 'file' ? path.extname(target).toLowerCase() : '',
    size: kind === 'folder' ? null : numberFromBigInt(stats.size),
    createdAt: numberFromBigInt(stats.birthtimeMs),
    modifiedAt: numberFromBigInt(stats.mtimeMs),
    identity: stats.dev >= 0n && stats.ino >= 0n ? `${stats.dev.toString(16)}:${stats.ino.toString(16)}` : null,
  };
}
async function listDirectory(target: string, limit: number) {
  const entry = await describe(target);
  if (entry.kind !== 'folder') throw new Error('That path is not a folder.');
  const names = await fs.readdir(target);
  names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const selected = names.slice(0, limit);
  const [settled, hidden] = await Promise.all([Promise.allSettled(selected.map((name) => describe(path.join(target, name)))), hiddenNames(target, selected)]);
  const items = settled.flatMap((result) => result.status === 'fulfilled' ? [hidden.has(result.value.name) ? { ...result.value, hidden: true } : result.value] : []);
  items.sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return { entry, items, truncated: names.length > selected.length };
}
function mostlyText(buffer: Buffer): boolean {
  if (buffer.length === 0) return true;
  let printable = 0;
  for (const byte of buffer) {
    if (byte === 0) return false;
    if (byte === 9 || byte === 10 || byte === 13 || byte >= 32) printable += 1;
  }
  return printable / buffer.length >= 0.88;
}
function hexDump(buffer: Buffer): string {
  const rows: string[] = [];
  for (let offset = 0; offset < buffer.length; offset += 16) {
    const slice = buffer.subarray(offset, offset + 16);
    const hex = [...slice].map((byte) => byte.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
    const ascii = [...slice].map((byte) => byte >= 32 && byte < 127 ? String.fromCharCode(byte) : '.').join('');
    rows.push(`${offset.toString(16).padStart(8, '0')}  ${hex}  |${ascii}|`);
  }
  return rows.join('\n');
}
function extractStrings(buffer: Buffer): string[] {
  return (buffer.toString('latin1').match(/[ -~]{4,}/g) ?? []).slice(0, 80);
}
function dataUrl(mime: string, buffer: Buffer): string {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

interface ConvertedPreviewFile {
  filePath: string;
  cleanup: () => Promise<void>;
  stateKey?: string;
  cached?: boolean;
}

async function validPdfFile(target: string): Promise<boolean> {
  try {
    const handle = await fs.open(target, 'r');
    try {
      const magic = Buffer.alloc(5);
      const { bytesRead } = await handle.read(magic, 0, magic.length, 0);
      return bytesRead === 5 && magic.toString('ascii') === '%PDF-';
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

async function convertOfficeToPdf(
  source: string,
  soffice: string,
  cacheDirectory?: string,
): Promise<ConvertedPreviewFile | null> {
  if (cacheDirectory) {
    try {
      const stats = statSync(soffice);
      const artifact = await getOrCreateDerivedArtifact({
        cacheDirectory,
        source,
        providerKey: `libreoffice-pdf:${stats.size}:${stats.mtimeMs}`,
        extension: '.pdf',
        validate: validPdfFile,
        create: async (tempPath) => {
          const snapshot = await getOrCreateSourceSnapshot({
            cacheDirectory,
            source,
          });
          const tempRoot = await fs.mkdtemp(path.join(cacheDirectory, 'libreoffice-preview-'));
          try {
            const outputName = `${path.parse(snapshot.filePath).name}.pdf`;
            await new Promise<void>((resolve, reject) => {
              execFile(soffice, ['--headless', '--convert-to', 'pdf', '--outdir', tempRoot, snapshot.filePath], {
                windowsHide: true,
                timeout: 30_000,
              }, (error) => error ? reject(error) : resolve());
            });
            const output = path.join(tempRoot, outputName);
            if (!await validPdfFile(output)) throw new Error('LibreOffice did not create a valid PDF preview.');
            await fs.rename(output, tempPath);
          } finally {
            await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
          }
        },
      });
      return {
        filePath: artifact.filePath,
        cleanup: async () => {},
        stateKey: artifact.key,
        cached: artifact.cached,
      };
    } catch {
      return null;
    }
  }
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'papers-file-preview-'));
  try {
    const safeSource = path.join(tempRoot, `source${path.extname(source) || '.bin'}`);
    await fs.copyFile(source, safeSource);
    const outputName = `${path.parse(safeSource).name}.pdf`;
    await new Promise<void>((resolve, reject) => {
      execFile(soffice, ['--headless', '--convert-to', 'pdf', '--outdir', tempRoot, safeSource], {
        windowsHide: true,
        timeout: 30_000,
      }, (error) => error ? reject(error) : resolve());
    });
    const output = path.join(tempRoot, outputName);
    const stats = await fs.stat(output);
    if (!stats.isFile()) throw new Error('LibreOffice did not create a PDF preview.');
    return {
      filePath: output,
      cleanup: () => fs.rm(tempRoot, { recursive: true, force: true }),
    };
  } catch {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    return null;
  }
}

function resourcePreview(
  deps: FileCapabilityDeps,
  context: FileCapabilityContext,
  filePath: string,
  kind: 'image' | 'audio' | 'video' | 'pdf' | 'hosted-pdf' | 'hosted-html',
  mime: string,
  cleanup?: () => void | Promise<void>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const grant = deps.previewResources.grant(context.backpackId, filePath, mime, cleanup);
  return {
    kind,
    mime,
    url: grant.url,
    resourceId: grant.id,
    transport: 'stream',
    ...extra,
  };
}

function safeUtf8End(bytes: Buffer): number {
  if (bytes.length === 0) return 0;
  let lead = bytes.length - 1;
  while (lead >= 0 && (bytes[lead]! & 0xc0) === 0x80) lead -= 1;
  if (lead < 0) return 0;
  const first = bytes[lead]!;
  const width = first < 0x80 ? 1
    : (first & 0xe0) === 0xc0 ? 2
      : (first & 0xf0) === 0xe0 ? 3
        : (first & 0xf8) === 0xf0 ? 4
          : 1;
  return lead + width <= bytes.length ? bytes.length : lead;
}

async function readTextChunk(target: string, offset: number, maxBytes: number): Promise<Record<string, unknown>> {
  const stats = await fs.stat(target);
  if (!stats.isFile()) throw new Error('That path is not a file.');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > stats.size) throw new Error('offset is outside the file.');
  const length = Math.min(maxBytes, Math.max(0, stats.size - offset));
  if (length === 0) return { text: '', byteOffset: offset, nextOffset: offset, eof: true };
  const handle = await fs.open(target, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    const chunk = buffer.subarray(0, bytesRead);
    const safeEnd = offset + bytesRead < stats.size ? safeUtf8End(chunk) : chunk.length;
    const usable = safeEnd > 0 ? chunk.subarray(0, safeEnd) : chunk;
    const nextOffset = offset + usable.length;
    return {
      text: usable.toString('utf8'),
      byteOffset: offset,
      nextOffset,
      eof: nextOffset >= stats.size,
    };
  } finally {
    await handle.close();
  }
}

async function previewFile(target: string, deps: FileCapabilityDeps, context: FileCapabilityContext, skipWindowsPreview = false): Promise<Record<string, unknown>> {
  const entry = await describe(target);
  if (entry.kind === 'folder') {
    const listing = await listDirectory(target, 200);
    return { ok: true, entry, preview: { kind: 'directory', items: listing.items, truncated: listing.truncated } };
  }
  const extension = entry.extension;
  const stats = await fs.stat(target);
  const mime = IMAGE_MIME.get(extension) ?? AUDIO_MIME.get(extension) ?? VIDEO_MIME.get(extension);
  if (mime) {
    const kind = IMAGE_MIME.has(extension) ? 'image' : AUDIO_MIME.has(extension) ? 'audio' : 'video';
    return { ok: true, entry, preview: resourcePreview(deps, context, target, kind, mime) };
  }
  if (extension === '.pdf') {
    return {
      ok: true,
      entry,
      preview: resourcePreview(
        deps,
        context,
        target,
        deps.pdfPreview && context.nativePreviewHost ? 'hosted-pdf' : 'pdf',
        'application/pdf',
      ),
    };
  }
  if (INTERACTIVE_HTML_EXTENSIONS.has(extension) && deps.htmlPreview && context.nativePreviewHost) {
    return {
      ok: true,
      entry,
      preview: resourcePreview(deps, context, target, 'hosted-html', 'text/html'),
    };
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    const chunk = await readTextChunk(target, 0, TEXT_PREVIEW_CHUNK_BYTES);
    return { ok: true, entry, preview: { kind: 'text', ...chunk } };
  }
  if (PRESENTATION_EXTENSIONS.has(extension)) {
    if (deps.powerPointPreview?.supports(extension)) {
      const pdf = await deps.powerPointPreview.convertToPdf(target);
      if (pdf.ok) {
        return {
          ok: true,
          entry,
          preview: resourcePreview(
            deps,
            context,
            pdf.filePath,
            deps.pdfPreview && context.nativePreviewHost ? 'hosted-pdf' : 'pdf',
            'application/pdf',
            pdf.cleanup,
            {
              convertedBy: 'powerpoint',
              previewStateKey: pdf.stateKey,
              cached: pdf.cached,
            },
          ),
        };
      }
    }
    const pdf = deps.libreOfficePath
      ? await convertOfficeToPdf(target, deps.libreOfficePath, deps.cacheDirectory)
      : null;
    if (pdf) {
      return {
        ok: true,
        entry,
        preview: resourcePreview(
          deps,
          context,
          pdf.filePath,
          deps.pdfPreview && context.nativePreviewHost ? 'hosted-pdf' : 'pdf',
          'application/pdf',
          pdf.cleanup,
          {
            convertedBy: 'libreoffice',
            previewStateKey: pdf.stateKey,
            cached: pdf.cached,
          },
        ),
      };
    }
  }
  if (deps.mlightCadPreview?.supports(extension) && deps.htmlPreview && context.nativePreviewHost) {
    const rendered = await deps.mlightCadPreview.convertToHtml(target);
    if (rendered.ok) {
      return {
        ok: true,
        entry,
        preview: resourcePreview(
          deps,
          context,
          rendered.filePath,
          'hosted-html',
          'text/html',
          undefined,
          {
            convertedBy: 'mlightcad',
            provider: rendered.provider,
            previewStateKey: rendered.stateKey,
            cached: rendered.cached,
          },
        ),
      };
    }
  }
  if (REVIT_EXTENSIONS.has(extension)) {
    if (deps.shellThumbnail) {
      const thumbnail = await deps.shellThumbnail.preview(target, 4096);
      if (thumbnail.ok) {
        return {
          ok: true,
          entry,
          preview: {
            kind: 'image',
            mime: 'image/png',
            dataUrl: dataUrl('image/png', thumbnail.png),
            extractedBy: 'revit-shell-thumbnail-highres',
            width: thumbnail.width,
            height: thumbnail.height,
            cached: thumbnail.cached,
          },
        };
      }
    }
    if (deps.revitPreview) {
      const extracted = await deps.revitPreview.preview(target);
      if (extracted.ok) {
        return {
          ok: true,
          entry,
          preview: {
            kind: 'image',
            mime: 'image/png',
            dataUrl: dataUrl('image/png', extracted.png),
            extractedBy: 'revit-embedded-preview',
          },
        };
      }
    }
  }
  if (deps.windowsPreview && !skipWindowsPreview) {
    const available = await deps.windowsPreview.probe(target);
    if (available.available) {
      return { ok: true, entry, preview: { kind: 'windows-preview-handler', provider: 'windows-preview-handler', clsid: available.clsid } };
    }
  }
  if (OFFICE_EXTENSIONS.has(extension) && deps.libreOfficePath) {
    const pdf = await convertOfficeToPdf(target, deps.libreOfficePath, deps.cacheDirectory);
    if (pdf) {
      return {
        ok: true,
        entry,
        preview: resourcePreview(
          deps,
          context,
          pdf.filePath,
          deps.pdfPreview && context.nativePreviewHost ? 'hosted-pdf' : 'pdf',
          'application/pdf',
          pdf.cleanup,
          {
            convertedBy: 'libreoffice',
            previewStateKey: pdf.stateKey,
            cached: pdf.cached,
          },
        ),
      };
    }
  }
  if (deps.calibrePreview?.supports(extension)) {
    const pdf = await deps.calibrePreview.convertToPdf(target);
    if (pdf.ok) {
      return {
        ok: true,
        entry,
        preview: resourcePreview(
          deps,
          context,
          pdf.filePath,
          deps.pdfPreview && context.nativePreviewHost ? 'hosted-pdf' : 'pdf',
          'application/pdf',
          pdf.cleanup,
          {
            convertedBy: 'calibre',
            sourceFormat: extension,
            previewStateKey: pdf.stateKey,
            cached: pdf.cached,
          },
        ),
      };
    }
  }
  if (deps.autoCadPreview?.supports(extension)) {
    const rendered = await deps.autoCadPreview.preview(target);
    if (rendered.ok) {
      return {
        ok: true,
        entry,
        preview: {
          kind: 'image',
          mime: 'image/png',
          dataUrl: dataUrl('image/png', rendered.png),
          extractedBy: 'autocad-core-console',
          provider: rendered.provider,
          width: rendered.width,
          height: rendered.height,
          cached: rendered.cached,
        },
      };
    }
  }
  if (deps.shellThumbnail) {
    const thumbnail = await deps.shellThumbnail.preview(target, 1600);
    if (thumbnail.ok) {
      return {
        ok: true,
        entry,
        preview: {
          kind: 'image',
          mime: 'image/png',
          dataUrl: dataUrl('image/png', thumbnail.png),
          extractedBy: 'windows-shell-thumbnail',
          width: thumbnail.width,
          height: thumbnail.height,
          cached: thumbnail.cached,
        },
      };
    }
  }
  const headHandle = await fs.open(target, 'r');
  let head: Buffer;
  try {
    const length = Math.min(BINARY_SAMPLE_BYTES, stats.size);
    head = Buffer.alloc(length);
    await headHandle.read(head, 0, length, 0);
  } finally {
    await headHandle.close();
  }
  if (mostlyText(head)) {
    const chunk = await readTextChunk(target, 0, TEXT_PREVIEW_CHUNK_BYTES);
    return { ok: true, entry, preview: { kind: 'text', ...chunk } };
  }
  return { ok: true, entry, preview: { kind: 'binary', hex: hexDump(head), strings: extractStrings(head), truncated: stats.size > head.length } };
}

function parseDopusAppPath(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const marker = line.indexOf('REG_SZ');
    if (marker < 0) continue;
    const value = line.slice(marker + 'REG_SZ'.length).trim();
    if (value.toLowerCase().endsWith('\\dopus.exe')) return value;
  }
  return null;
}

export function resolveDirectoryOpusRtPath(): string | null {
  for (const hive of ['HKLM', 'HKCU']) {
    try {
      const stdout = execFileSync('reg.exe', [
        'query',
        `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\dopus.exe`,
        '/ve',
      ], { encoding: 'utf8', windowsHide: true, timeout: 3_000 });
      const dopus = parseDopusAppPath(stdout);
      if (!dopus) continue;
      const rt = path.join(path.dirname(dopus), 'dopusrt.exe');
      if (statSync(rt).isFile()) return rt;
    } catch {
      // Try the next hive.
    }
  }
  return null;
}

export function resolveLibreOfficePath(): string | null {
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'LibreOffice', 'program', 'soffice.exe'),
        path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'LibreOffice', 'program', 'soffice.exe'),
      ]
    : [
        '/usr/bin/soffice',
        '/usr/bin/libreoffice',
        '/usr/local/bin/soffice',
        '/usr/local/bin/libreoffice',
        '/snap/bin/libreoffice',
      ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next path.
    }
  }
  return null;
}

function runOpus(dopusrtPath: string, command: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(dopusrtPath, ['/cmd', ...command], { windowsHide: true, timeout: 10_000 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function operationViaOpus(
  deps: FileCapabilityDeps,
  operation: 'copy' | 'move' | 'rename' | 'delete',
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (operation === 'copy' || operation === 'move') {
    const sources = pathList(params.paths);
    const destination = absolutePath(params.destination, 'destination');
    if (!deps.dopusrtPath) {
      if (process.platform === 'win32') return { ok: false, code: 'DOPUS_UNAVAILABLE', message: 'Directory Opus is unavailable.' };
      for (const source of sources) {
        const dest = path.join(destination, path.basename(source));
        if (operation === 'copy') {
          await fs.cp(source, dest, { recursive: true, force: params.neverOverwrite !== true, errorOnExist: params.neverOverwrite === true });
        } else {
          try { await fs.rename(source, dest); }
          catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'EXDEV') {
              await fs.cp(source, dest, { recursive: true, force: params.neverOverwrite !== true });
              await fs.rm(source, { recursive: true, force: true });
            } else throw err;
          }
        }
      }
      return { ok: true, provider: 'native-fs', operation };
    }
    const command = ['Copy', ...sources];
    if (operation === 'move') command.push('MOVE');
    command.push('TO', destination, params.neverOverwrite === true ? 'WHENEXISTS=skip' : 'WHENEXISTS=ask');
    await runOpus(deps.dopusrtPath, command);
    return { ok: true, provider: 'directory-opus', operation };
  }

  if (operation === 'rename') {
    const target = absolutePath(params.path);
    const newName = safeName(params.newName);
    if (!deps.dopusrtPath) {
      if (process.platform === 'win32') return { ok: false, code: 'DOPUS_UNAVAILABLE', message: 'Directory Opus is unavailable.' };
      const dest = path.join(path.dirname(target), newName);
      await fs.rename(target, dest);
      return { ok: true, provider: 'native-fs', operation, path: dest };
    }
    await runOpus(deps.dopusrtPath, ['Rename', target, 'TO', newName, params.neverOverwrite === true ? 'WHENEXISTS=skip' : 'WHENEXISTS=ask']);
    return {
      ok: true,
      provider: 'directory-opus',
      operation,
      path: path.join(path.dirname(target), newName),
    };
  }

  const targets = pathList(params.paths);
  if (deps.trashPath) {
    for (const target of targets) await deps.trashPath(target);
    return { ok: true, provider: 'windows-recycle-bin', operation, recycle: true };
  }
  if (!deps.dopusrtPath) return { ok: false, code: 'DOPUS_UNAVAILABLE', message: 'Directory Opus is unavailable.' };
  await runOpus(deps.dopusrtPath, ['Delete', ...targets, 'RECYCLE', 'QUIET']);
  // dopusrt acknowledges dispatch, not completion of the queued file operation.
  const deadline = Date.now() + 15_000;
  let remaining = targets;
  do {
    remaining = (await Promise.all(remaining.map(async target => {
      try { await fs.lstat(target); return target; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    }))).filter((target): target is string => target !== null);
    if (!remaining.length) return { ok: true, provider: 'directory-opus', operation, recycle: true };
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  return { ok: false, code: 'DELETE_INCOMPLETE', message: 'The file is still present. Check Directory Opus for a pending confirmation or file operation.' };
}

export function createFileCapabilityService(deps: FileCapabilityDeps): {
  call(request: unknown, context: FileCapabilityContext): Promise<Record<string, unknown>>;
} {
  const previewLaunches = new Map<string, {
    backpackId: string;
    createdAt: number;
    path: string;
    name: string;
    previewIcon: string | null;
    workspaceTitle: string | null;
    workspaceIcon: string | null;
  }>();
  const prunePreviewLaunches = (): void => {
    const cutoff = Date.now() - PREVIEW_LAUNCH_TTL_MS;
    for (const [token, entry] of previewLaunches) {
      if (entry.createdAt < cutoff) previewLaunches.delete(token);
    }
    while (previewLaunches.size > 256) {
      const first = previewLaunches.keys().next().value as string | undefined;
      if (!first) break;
      previewLaunches.delete(first);
    }
  };
  const service = {
    async call(raw: unknown, context: FileCapabilityContext): Promise<Record<string, unknown>> {
      if (!isRecord(raw)) {
        return { ok: false, code: 'REQUEST_INVALID', message: 'File capability request must be an object.' };
      }
      const operation = typeof raw.operation === 'string' ? raw.operation : '';
      const params = isRecord(raw.params) ? raw.params : {};
      try {
        // remote-files requests name device paths as data (an inbox download), not as files to act on here.
        const remote = operation === 'remote-files' ? null : await deps.remotePaths?.handle(operation, params, (next, nextParams) => service.call({ operation: next, params: nextParams }, context));
        if (remote) return remote;
        switch (operation) {
          case 'editing':
            if (!deps.editing || typeof params.path !== 'string') return { ok: false, message: 'Editing assignments are unavailable.' };
            return deps.editing(params.path, params);
          case 'file-target-track': {
            if(!deps.fileTargets)return {ok:false,code:'UNSUPPORTED'};
            const target=absolutePath(params.path);if((await fs.lstat(target)).isSymbolicLink())return {ok:false,code:'LINK_IDENTITY_UNSUPPORTED'};
            return {ok:true,target:await deps.fileTargets.track(target)};
          }
          case 'file-target-restore': {
            if(!deps.fileTargets?.restore)return {ok:false,code:'UNSUPPORTED'};
            return {ok:true,target:await deps.fileTargets.restore(boundedString(params.targetId,'targetId',64),Number(params.expectedRevision),boundedString(params.commandId,'commandId',64))};
          }
          case 'file-target-delete': {
            if(!deps.fileTargets?.remove)return {ok:false,code:'UNSUPPORTED'};
            return {ok:true,target:await deps.fileTargets.remove(boundedString(params.targetId,'targetId',64),Number(params.expectedRevision),boundedString(params.commandId,'commandId',64))};
          }
          case 'file-target-resolve': {
            if(!deps.fileTargets)return {ok:false,code:'UNSUPPORTED'};
            return {ok:true,target:await deps.fileTargets.resolve(boundedString(params.targetId,'targetId',64))};
          }
          case 'file-target-relocate': {
            if(!deps.fileTargets)return {ok:false,code:'UNSUPPORTED'};
            const oldPath=absolutePath(params.oldPath),newPath=absolutePath(params.newPath);
            try{await fs.lstat(oldPath);return {ok:false,message:'Source still exists; link update refused.'};}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
            await deps.fileTargets.relocate(oldPath,newPath);return {ok:true};
          }
          case 'remote-files':
            return deps.remoteFiles ? { ok: true, result: await deps.remoteFiles(params) } : { ok: false, code: 'REMOTE_FILES_UNAVAILABLE' };
          case 'workspace-files':
            if (!deps.workspaceFiles) throw Error('Workspace storage is unavailable.');
            return { ok: true, result: await deps.workspaceFiles.call(context.backpackId, params) };
          case 'runtime-snapshot':
            return { ok: true, ...deps.runtimeControl?.snapshot(), providers: (await service.call({ operation: 'providers' }, context)).providers };
          case 'runtime-configure':
            if (!deps.runtimeControl) return { ok: false };
            return { ok: true, snapshot: await deps.runtimeControl.configure(boundedString(params.id, 'id', 128), { startupLoad: params.startupLoad as boolean, keepWarm: params.keepWarm as boolean }) };
          case 'runtime-prepare':
            if (!deps.runtimeControl) return { ok: false };
            return await deps.runtimeControl.prepare(boundedString(params.id, 'id', 128));
          case 'runtime-recording-start':
            return { ok: Boolean(deps.runtimeControl), recording: await deps.runtimeControl?.startRecording() };
          case 'runtime-recording-stop':
            return { ok: Boolean(deps.runtimeControl), recording: await deps.runtimeControl?.stopRecording() };
          case 'runtime-recordings':
            return { ok: Boolean(deps.runtimeControl), recordings: await deps.runtimeControl?.recordings() ?? [] };
          case 'providers':
            return {
              ok: true,
              providers: {
                filePreview: true,
                pdfPreview: Boolean(deps.pdfPreview),
                everything: Boolean(deps.everythingSearch),
                revitPreview: Boolean(deps.revitPreview),
                shellThumbnail: Boolean(deps.shellThumbnail),
                calibrePreview: Boolean(deps.calibrePreview),
                calibreFormats: deps.calibrePreview?.formats ?? [],
                autoCadPreview: Boolean(deps.autoCadPreview),
                mlightCadPreview: Boolean(deps.mlightCadPreview),
                htmlPreview: Boolean(deps.htmlPreview),
                webBrowser: Boolean(deps.webBrowser),
                powerPointPreview: Boolean(deps.powerPointPreview),
                windowsPreview: Boolean(deps.windowsPreview),
                officeEditor: Boolean(deps.officeEditor),
                directoryOpus: Boolean(deps.dopusrtPath),
                libreOffice: Boolean(deps.libreOfficePath),
                platform: process.platform,
                homeDir: os.homedir(),
              },
            };
          case 'stat':
            return { ok: true, entry: await describe(absolutePath(params.path)) };
          case 'list':
            return {
              ok: true,
              ...(await listDirectory(
                absolutePath(params.path),
                boundedLimit(params.limit, 200, MAX_LIST),
              )),
            };
          case 'icon': {
            const target = absolutePath(params.path);
            return { ok: true, icon: await deps.fileIcon(target) };
          }
          case 'thumbnail':return {ok:true,preview:await deps.thumbnail?.(absolutePath(params.path))??{kind:'none'}};
          case 'search': {
            const query = boundedString(params.query, 'query', MAX_SEARCH_BYTES);
            const limit = boundedLimit(params.limit, 100, MAX_SEARCH);
            if (!deps.everythingSearch) {
              return {
                ok: false,
                code: 'EVERYTHING_UNAVAILABLE',
                message: 'Everything search is unavailable.',
                results: [],
              };
            }
            return await deps.everythingSearch.search(query, limit);
          }
          case 'preview-launch-create': {
            prunePreviewLaunches();
            const target = absolutePath(params.path);
            const token = randomUUID();
            previewLaunches.set(token, {
              backpackId: context.backpackId,
              createdAt: Date.now(),
              path: target,
              name: optionalText(params.name, 'name', 1_024) ?? path.basename(target),
              previewIcon: optionalImageDataUrl(params.previewIcon, 'previewIcon'),
              workspaceTitle: optionalText(params.workspaceTitle, 'workspaceTitle', 1_024),
              workspaceIcon: optionalImageDataUrl(params.workspaceIcon, 'workspaceIcon'),
            });
            return { ok: true, token };
          }
          case 'preview-launch-resolve': {
            prunePreviewLaunches();
            const token = boundedString(params.token, 'token', 64);
            if (!PREVIEW_RESOURCE_ID_PATTERN.test(token)) throw new Error('token is not valid.');
            const entry = previewLaunches.get(token);
            if (!entry || entry.backpackId !== context.backpackId) {
              return { ok: false, code: 'PREVIEW_LAUNCH_UNAVAILABLE', message: 'Preview launch state is unavailable.' };
            }
            return {
              ok: true,
              path: entry.path,
              name: entry.name,
              previewIcon: entry.previewIcon,
              workspaceTitle: entry.workspaceTitle,
              workspaceIcon: entry.workspaceIcon,
            };
          }
          case 'custom-icons':
            return { ok: true, icons: deps.customIcons ? await deps.customIcons.inFolder(absolutePath(params.path)) : {} };
          case 'custom-icon-set': {
            if (!deps.customIcons) return { ok: false, code: 'CUSTOM_ICONS_UNAVAILABLE', message: 'Custom pictures are unavailable.' };
            const targets = (Array.isArray(params.paths) ? params.paths : []).map(item => absolutePath(item));
            if (!targets.length) return { ok: false, code: 'REQUEST_INVALID', message: 'Choose files or folders.' };
            await deps.customIcons.set(targets, (params.icon ?? null) as string | null);
            return { ok: true };
          }
          case 'preview':
            return await previewFile(absolutePath(params.path), deps, context, params.skipWindowsPreview === true);
          case 'preview-markdown-obsidian': {
            const target = absolutePath(params.path);
            const extension = path.extname(target).toLocaleLowerCase();
            if (extension !== '.md' && extension !== '.markdown') {
              return { ok: false, code: 'NOT_MARKDOWN', message: 'Obsidian rendering is available only for Markdown files.' };
            }
            return await renderMarkdownWithObsidian(target, deps.cacheDirectory);
          }
          case 'office-editor-close-owner': {
            if (!deps.officeEditor || !context.nativePreviewHost) return { ok: true };
            await deps.officeEditor.closeOwner(context.nativePreviewHost.ownerKey);
            return { ok: true };
          }
          case 'office-editor-open': {
            if (!deps.officeEditor || !context.nativePreviewHost) return { ok: false, code: 'OFFICE_EDITOR_UNAVAILABLE', message: 'Install LibreOffice with its Python component to edit documents inline.' };
            return await deps.officeEditor.open(context.nativePreviewHost, absolutePath(params.path), previewRect(params.rect), params.loadId == null ? undefined : boundedString(params.loadId, 'loadId', 128));
          }
          case 'office-editor-status': {
            if (!deps.officeEditor || !context.nativePreviewHost) return { ok: false };
            return { ok: true, progress: deps.officeEditor.status(context.nativePreviewHost.ownerKey, boundedString(params.loadId, 'loadId', 128)) };
          }
          case 'office-editor-move':
          case 'office-editor-visible':
          case 'office-editor-focus':
          case 'office-editor-save':
          case 'office-editor-close': {
            if (!deps.officeEditor || !context.nativePreviewHost) return { ok: false, code: 'OFFICE_EDITOR_UNAVAILABLE', message: 'Inline office editing is unavailable.' };
            const owner = context.nativePreviewHost.ownerKey, id = previewSessionId(params.sessionId);
            if (operation === 'office-editor-move') return { ok: deps.officeEditor.move(owner, id, previewRect(params.rect)) };
            if (operation === 'office-editor-visible') return { ok: deps.officeEditor.visible(owner, id, params.visible === true) };
            if (operation === 'office-editor-focus') return { ok: deps.officeEditor.focus(owner, id) };
            if (operation === 'office-editor-save') return await deps.officeEditor.save(owner, id);
            return await deps.officeEditor.close(owner, id);
          }
          case 'preview-native-open': {
            if (!deps.windowsPreview || !context.nativePreviewHost) return { ok: false, code: 'WINDOWS_PREVIEW_UNAVAILABLE', message: 'Windows preview hosting is unavailable.' };
            return await deps.windowsPreview.open(context.nativePreviewHost, absolutePath(params.path), previewRect(params.rect), ...(params.surfaceId == null ? [] : [boundedString(params.surfaceId, 'surfaceId', 128)]));
          }
          case 'preview-native-move': {
            if (!deps.windowsPreview || !context.nativePreviewHost) return { ok: false, code: 'WINDOWS_PREVIEW_UNAVAILABLE', message: 'Windows preview hosting is unavailable.' };
            return { ok: deps.windowsPreview.move(context.nativePreviewHost.ownerKey, previewSessionId(params.sessionId), previewRect(params.rect), ...(typeof params.visible === 'boolean' ? [params.visible] : [])) };
          }
          case 'preview-native-focus': {
            if (!deps.windowsPreview || !context.nativePreviewHost) return { ok: false, code: 'WINDOWS_PREVIEW_UNAVAILABLE', message: 'Windows preview hosting is unavailable.' };
            return { ok: deps.windowsPreview.focus(context.nativePreviewHost.ownerKey, previewSessionId(params.sessionId)) };
          }
          case 'preview-native-close': {
            if (!deps.windowsPreview || !context.nativePreviewHost) return { ok: false, code: 'WINDOWS_PREVIEW_UNAVAILABLE', message: 'Windows preview hosting is unavailable.' };
            return { ok: deps.windowsPreview.close(context.nativePreviewHost.ownerKey, previewSessionId(params.sessionId)) };
          }
          case 'preview-pdf-open': {
            if (!deps.pdfPreview || !context.nativePreviewHost) return { ok: false, code: 'PDF_PREVIEW_UNAVAILABLE', message: 'PDF preview hosting is unavailable.' };
            const surfaceId = params.surfaceId == null ? null : boundedString(params.surfaceId, 'surfaceId', 128);
            const resourceId = boundedString(params.resourceId, 'resourceId', 64);
            if (!PREVIEW_RESOURCE_ID_PATTERN.test(resourceId)) throw new Error('resourceId is not a valid preview resource.');
            const record = deps.previewResources.resolve(context.backpackId, resourceId);
            if (!record || record.mime !== 'application/pdf') {
              return { ok: false, code: 'PDF_PREVIEW_UNAVAILABLE', message: 'PDF preview resource is unavailable.' };
            }
            const url = `${FILE_PREVIEW_SCHEME}://${context.backpackId}/${resourceId}/${encodeURIComponent(path.basename(record.filePath) || 'preview.pdf')}`;
            return await deps.pdfPreview.open(
              context.nativePreviewHost,
              url,
              previewRect(params.rect),
              () => { deps.previewResources.revoke(context.backpackId, resourceId); },
              previewStateKey(params.stateKey),
              ...(surfaceId === null ? [] : [surfaceId]),
            );
          }
          case 'preview-pdf-move': {
            if (!deps.pdfPreview || !context.nativePreviewHost) return { ok: false, code: 'PDF_PREVIEW_UNAVAILABLE', message: 'PDF preview hosting is unavailable.' };
            return { ok: deps.pdfPreview.move(context.nativePreviewHost.ownerKey, previewSessionId(params.sessionId), previewRect(params.rect), ...(typeof params.visible === 'boolean' ? [params.visible] : [])) };
          }
          case 'preview-pdf-close': {
            if (!deps.pdfPreview || !context.nativePreviewHost) return { ok: false, code: 'PDF_PREVIEW_UNAVAILABLE', message: 'PDF preview hosting is unavailable.' };
            return { ok: await deps.pdfPreview.close(context.nativePreviewHost.ownerKey, previewSessionId(params.sessionId)) };
          }
          case 'preview-html-open': {
            if (!deps.htmlPreview || !context.nativePreviewHost) return { ok: false, code: 'HTML_PREVIEW_UNAVAILABLE', message: 'Interactive HTML preview hosting is unavailable.' };
            const resourceId = boundedString(params.resourceId, 'resourceId', 64);
            if (!PREVIEW_RESOURCE_ID_PATTERN.test(resourceId)) throw new Error('resourceId is not a valid preview resource.');
            const record = deps.previewResources.resolve(context.backpackId, resourceId);
            if (!record || record.mime !== 'text/html') {
              return { ok: false, code: 'HTML_PREVIEW_UNAVAILABLE', message: 'Interactive HTML preview resource is unavailable.' };
            }
            return await deps.htmlPreview.open(
              context.nativePreviewHost,
              record.filePath,
              previewRect(params.rect),
              () => { deps.previewResources.revoke(context.backpackId, resourceId); },
              ...(params.surfaceId == null ? [] : [boundedString(params.surfaceId, 'surfaceId', 128)]),
            );
          }
          case 'preview-html-move': {
            if (!deps.htmlPreview || !context.nativePreviewHost) return { ok: false, code: 'HTML_PREVIEW_UNAVAILABLE', message: 'Interactive HTML preview hosting is unavailable.' };
            return { ok: deps.htmlPreview.move(context.nativePreviewHost.ownerKey, previewSessionId(params.sessionId), previewRect(params.rect), ...(typeof params.visible === 'boolean' ? [params.visible] : [])) };
          }
          case 'preview-html-close': {
            if (!deps.htmlPreview || !context.nativePreviewHost) return { ok: false, code: 'HTML_PREVIEW_UNAVAILABLE', message: 'Interactive HTML preview hosting is unavailable.' };
            return { ok: deps.htmlPreview.close(context.nativePreviewHost.ownerKey, previewSessionId(params.sessionId)) };
          }
          case 'pane-layout-mount': {
            const bridge = deps.chromePane?.coordinator, contextHost = context.nativePreviewHost;
            if (!bridge || !contextHost) return { ok: false, message: 'Native window layouts are unavailable.' };
            const rect = chromePaneRect(params.rect), height = Number(params.headerHeight ?? 32);
            if (!Number.isFinite(height) || height < 0 || height > 128) throw new Error('Invalid group header height.');
            const inherited = bridge.has(contextHost.ownerKey) ? [] : await deps.chromePane?.releaseForCoordinator?.(contextHost.ownerKey) ?? [];
            const mounted = await bridge.mount(contextHost, rect, height);
            if (!mounted.ok) return mounted;
            for (const tab of inherited) if (tab.handle && tab.pid && !bridge.snapshot(contextHost.ownerKey)?.groups.some(g => g.tabs.some(t => t.handle === tab.handle))) {
              const adopted = await bridge.attach(contextHost.ownerKey, tab.handle, tab.pid, 'main', tab.id);
              if (!adopted.ok) return adopted;
            }
            const active = inherited.find(tab => tab.active);
            const activeGroup = active && bridge.snapshot(contextHost.ownerKey)?.groups.find(g => g.tabs.some(t => t.id === active.id));
            if (active && activeGroup) await bridge.command(contextHost.ownerKey, 'select', { groupId: activeGroup.id, tabId: active.id });
            return bridge.command(contextHost.ownerKey, 'snapshot');
          }
          case 'pane-layout-open': {
            const bridge = deps.chromePane?.coordinator, owner = context.nativePreviewHost?.ownerKey;
            if (!bridge || !owner || !bridge.has(owner)) return { ok: false, message: 'Window layout is not mounted.' };
            return bridge.open(owner, boundedString(params.source, 'source', 8192), boundedString(params.url, 'url', 8192), boundedString(params.groupId, 'groupId', 64));
          }
          case 'pane-inline-device-close': {
            const owner=context.nativePreviewHost?.ownerKey;if(!owner||!deps.closeInlineDevice)return {ok:false,message:'The inline device view is unavailable.'};
            await deps.closeInlineDevice(owner);return {ok:true};
          }
          case 'pane-layout-viewport': {
            const bridge = deps.chromePane?.coordinator, owner = context.nativePreviewHost?.ownerKey;
            if (!bridge || !owner || !bridge.has(owner)) return { ok: false, message: 'Window layout is not mounted.' };
            return bridge.move(owner, chromePaneRect(params.rect), params.rootBoundary === true);
          }
          case 'pane-layout-command': {
            const bridge = deps.chromePane?.coordinator, owner = context.nativePreviewHost?.ownerKey;
            if (!bridge || !owner || !bridge.has(owner)) return { ok: false, message: 'Window layout is not mounted.' };
            const op = boundedString(params.command, 'command', 32);
            const allowed = new Set(['snapshot', 'select', 'reorder', 'move', 'split', 'relocate-group', 'close-group', 'presentation', 'detach', 'document-add', 'document-remove', 'document-edge', 'ensure-panels', 'present']);
            if (!allowed.has(op)) throw new Error('Unsupported layout command.');
            const args: Record<string, unknown> = {};
            for (const key of ['groupId', 'tabId', 'beforeId', 'side', 'newGroupId', 'destination', 'mode', 'edge']) {
              if (params[key] === '') args[key] = '';
              else if (params[key] !== undefined) args[key] = boundedString(params[key], key, key==='side'?16384:64);
            }
            if (op === 'document-add' && params.preview !== undefined) {
              if (!isRecord(params.preview)) throw new Error('Invalid preview reference.');
              args.preview = { Id: boundedString(params.tabId,'tabId',64), Path:absolutePath(params.preview.path), Name:boundedString(params.preview.name,'name',512) };
            }
            if (op === 'document-edge') { const position = Number(params.position); if (!Number.isFinite(position) || Math.abs(position) > 65536) throw new Error('Invalid document edge position.'); args.position = position; }
            if (params.visible !== undefined) { if (typeof params.visible !== 'boolean') throw new Error('visible must be a boolean.'); args.visible = params.visible; }
            const revision = params.revision;
            if (op !== 'snapshot' && (!Number.isSafeInteger(revision) || Number(revision) < 1)) throw new Error('Layout revision is required.');
            return bridge.command(owner, op, args, typeof revision === 'number' ? revision : undefined);
          }
          case 'pane-transfer-overlay': {
            const bridge=deps.chromePane?.coordinator,owner=context.nativePreviewHost?.ownerKey;
            if(!bridge||!owner)return {ok:false,message:'Window layout is unavailable.'};
            if(typeof params.active!=='boolean')throw new Error('active must be a boolean.');
            return bridge.dragOverlay(owner,params.active,params.transferId===undefined?undefined:boundedString(params.transferId,'transferId',64),params.cancelled===true,params.local===true);
          }
          case 'pane-page-check':
          case 'pane-page-attach': {
            const owner=context.nativePreviewHost?.ownerKey;if(!owner||!deps.panePages)return {ok:false,error:'Page groups are unavailable.'};
            const side=boundedString(params.side,'side',8);if(!['center','left','right','top','bottom'].includes(side))throw Error('Invalid page drop side.');
            return deps.panePages[operation==='pane-page-check'?'check':'attach'](owner,boundedString(params.pageId??deps.panePageDrag?.(),'pageId',128),boundedString(params.groupId,'groupId',64),side);
          }
          case 'pane-transfer-check': {
            const bridge=deps.chromePane?.coordinator,owner=context.nativePreviewHost?.ownerKey;
            if(!bridge||!owner)return {ok:false,error:'Window layout is unavailable.'};
            return bridge.transferCheck(owner,boundedString(params.groupId,'groupId',64),boundedString(params.side,'side',16384));
          }
          case 'pane-window-transfer': {
            const bridge=deps.chromePane?.coordinator, owner=context.nativePreviewHost?.ownerKey;
            if (!bridge || !owner) return {ok:false,message:'Window layout is unavailable.'};
            return bridge.transfer(owner,boundedString(params.transferId,'transferId',64),boundedString(params.groupId??'main','groupId',64),
              params.side===undefined?'center':boundedString(params.side,'side',8));
          }
          case 'pane-window-resume': {
            const bridge=deps.chromePane?.coordinator, owner=context.nativePreviewHost?.ownerKey;
            if (!bridge || !owner) return {ok:false,message:'Window layout is unavailable.'};
            return bridge.command(owner,'resume',{tabId:boundedString(params.tabId,'tabId',64)});
          }
          case 'pane-window-reveal': {
            const bridge=deps.chromePane?.coordinator, owner=context.nativePreviewHost?.ownerKey;
            if (!bridge || !owner) return {ok:false,message:'Window layout is unavailable.'};
            return bridge.reveal(owner,boundedString(params.transferId,'transferId',64));
          }
          case 'pane-window-replace': {
            const bridge = deps.chromePane?.coordinator, owner = context.nativePreviewHost?.ownerKey;
            if (!bridge || !owner || !deps.resolvePaneWindow) return {ok:false,message:'Window layout is unavailable.'};
            const window = await deps.resolvePaneWindow(boundedString(params.bindingId,'bindingId',512));
            if (!window) return {ok:false,message:'This window has closed or changed.'};
            return bridge.command(owner,'reconnect',{retainedId:boundedString(params.tabId,'tabId',64),handle:window.handle,pid:window.pid});
          }
          case 'pane-window-attach': {
            if (!deps.chromePane?.attachWindow || !context.nativePreviewHost || !deps.resolvePaneWindow) return { ok: false, message: 'Window hosting unavailable.' };
            const rect = chromePaneRect(params.rect);
            const window = await deps.resolvePaneWindow(boundedString(params.bindingId, 'bindingId', 512));
            if (!window) return { ok: false, message: 'This window has closed or changed.' };
            if (deps.chromePane.coordinator?.has(context.nativePreviewHost.ownerKey)) return deps.chromePane.coordinator.attach(context.nativePreviewHost.ownerKey, window.handle, window.pid,
              typeof params.groupId === 'string' ? boundedString(params.groupId, 'groupId', 64) : 'main');
            return deps.chromePane.attachWindow(context.nativePreviewHost, window.handle, window.pid, rect);
          }
          case 'pane-window-drop': {
            if (!deps.chromePane?.dropTab || !context.nativePreviewHost) return { ok: false };
            return deps.chromePane.dropTab(context.nativePreviewHost.ownerKey, boundedString(params.tabId, 'tabId', 64), typeof params.beforeId === 'string' && params.beforeId ? boundedString(params.beforeId, 'beforeId', 64) : '', params.shiftHeld === true);
          }
          case 'pane-window-reorder': {
            if (!deps.chromePane?.reorderTab || !context.nativePreviewHost) return { ok: false };
            return deps.chromePane.reorderTab(context.nativePreviewHost.ownerKey, boundedString(params.tabId, 'tabId', 64), typeof params.beforeId === 'string' && params.beforeId ? boundedString(params.beforeId, 'beforeId', 64) : '');
          }
          case 'pane-window-select':
          case 'pane-window-detach': {
            if (!deps.chromePane || !context.nativePreviewHost) return { ok: false, message: 'Window hosting unavailable.' };
            const id = boundedString(params.tabId, 'tabId', 64);
            const result = operation === 'pane-window-select' ? await deps.chromePane.selectTab?.(context.nativePreviewHost.ownerKey, id) : await deps.chromePane.detachTab?.(context.nativePreviewHost.ownerKey, id);
            return result ?? { ok: false, message: 'Window hosting unavailable.' };
          }
          case 'pane-window-tabs': {
            if (params.rect && context.nativePreviewHost && deps.chromePane) await deps.chromePane.open(context.nativePreviewHost, 'workspace:attach', '', chromePaneRect(params.rect));
            if (context.nativePreviewHost) deps.chromePane?.listTabs?.(context.nativePreviewHost.ownerKey);
            return { ok: true };
          }
          case 'chrome-pane-open': {
            if (!deps.chromePane || !context.nativePreviewHost) return { ok: false, code: 'CHROME_PANE_UNAVAILABLE', message: 'Chrome pane hosting is unavailable.' };
            return deps.chromePane.open(context.nativePreviewHost, boundedString(params.source, 'source', 8192), boundedString(params.url, 'url', 8192), chromePaneRect(params.rect));
          }
          case 'chrome-pane-move': {
            if (!deps.chromePane || !context.nativePreviewHost) return { ok: false, code: 'CHROME_PANE_UNAVAILABLE', message: 'Chrome pane hosting is unavailable.' };
            deps.chromePane.move(context.nativePreviewHost.ownerKey, chromePaneRect(params.rect));
            return { ok: true };
          }
          case 'chrome-pane-visible': {
            if (context.nativePreviewHost) deps.chromePane?.setPaneVisible(context.nativePreviewHost.ownerKey, params.visible === true);
            return { ok: true };
          }
          case 'program-window-follow': {
            if (!deps.programWindows || !context.nativePreviewHost) return {ok:false,code:'PROGRAM_WINDOWS_UNAVAILABLE'};
            return deps.programWindows.follow(boundedString(params.template,'template',32),params.pages);
          }
          case 'flow-embed-exchange': {
            // Same gate as program-window-follow: only a hosted project page with a native preview host.
            if (!deps.flowEmbeds || !context.nativePreviewHost) return { ok: false, code: 'FLOW_EMBEDS_UNAVAILABLE' };
            if (params.action === 'take') return deps.flowEmbeds.take();
            if (params.action === 'publish') return deps.flowEmbeds.publish(params.resolutions);
            return { ok: false, code: 'INVALID_FLOW_EMBED_ACTION' };
          }
          case 'program-window-templates': {
            return { ok: true, templates: deps.programWindows?.templates() ?? [] };
          }
          case 'program-window-open': {
            if (!deps.programWindows || !context.nativePreviewHost) return { ok: false, code: 'PROGRAM_WINDOWS_UNAVAILABLE', message: 'Program windows are unavailable here.' };
            return await deps.programWindows.open(context.nativePreviewHost, boundedString(params.template, 'template', 32), boundedString(params.target, 'target', 512), chromePaneRect(params.rect), params.layout === true);
          }
          case 'program-window-move': {
            if (!deps.programWindows || !context.nativePreviewHost) return { ok: false, code: 'PROGRAM_WINDOWS_UNAVAILABLE' };
            await deps.programWindows.move(context.nativePreviewHost.ownerKey, boundedString(params.template, 'template', 32), chromePaneRect(params.rect));
            return { ok: true };
          }
          case 'program-window-visible': {
            if (!deps.programWindows || !context.nativePreviewHost) return { ok: false, code: 'PROGRAM_WINDOWS_UNAVAILABLE' };
            deps.programWindows.setVisible(context.nativePreviewHost.ownerKey, boundedString(params.template, 'template', 32), params.visible === true);
            return { ok: true };
          }
          case 'program-window-close': {
            if (!deps.programWindows || !context.nativePreviewHost) return { ok: false, code: 'PROGRAM_WINDOWS_UNAVAILABLE' };
            await deps.programWindows.close(context.nativePreviewHost.ownerKey, boundedString(params.template, 'template', 32));
            return { ok: true };
          }
          case 'browser-open': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Link viewer hosting is unavailable.' };
            const url = boundedString(params.url, 'url', 8_192);
            return await deps.webBrowser.open(context.nativePreviewHost, url, previewRect(params.rect));
          }
          case 'browser-move': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Link viewer hosting is unavailable.' };
            return { ok: deps.webBrowser.move(context.nativePreviewHost.ownerKey, previewSessionId(params.sessionId), previewRect(params.rect)) };
          }
          case 'browser-close': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Link viewer hosting is unavailable.' };
            return { ok: deps.webBrowser.close(context.nativePreviewHost.ownerKey, previewSessionId(params.sessionId)) };
          }
          case 'browser-tab-open': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            const url = boundedString(params.url, 'url', 8_192);
            return await deps.webBrowser.openTab(
              context.nativePreviewHost,
              browserTabId(params.tabId),
              url,
              previewRect(params.rect),
              params.activate !== false,
              params.reservePlainTab === true,
            );
          }
          case 'browser-tab-open-requests': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return {
              ok: true,
              requests: deps.webBrowser.takeOpenRequests(context.nativePreviewHost.ownerKey),
            };
          }
          case 'browser-tab-activate': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return await deps.webBrowser.activateTab(context.nativePreviewHost, browserTabId(params.tabId), previewRect(params.rect));
          }
          case 'browser-tab-navigate': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            const url = boundedString(params.url, 'url', 8_192);
            return await deps.webBrowser.navigateTab(context.nativePreviewHost.ownerKey, browserTabId(params.tabId), url);
          }
          case 'browser-tab-command': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return deps.webBrowser.commandTab(context.nativePreviewHost.ownerKey, browserTabId(params.tabId), browserCommand(params.command));
          }
          case 'browser-tab-move': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return { ok: deps.webBrowser.moveTab(context.nativePreviewHost.ownerKey, browserTabId(params.tabId), previewRect(params.rect)) };
          }
          case 'browser-tab-close': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return { ok: deps.webBrowser.closeTab(context.nativePreviewHost.ownerKey, browserTabId(params.tabId)) };
          }
          case 'browser-tabs-visible': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            deps.webBrowser.setTabsVisible(context.nativePreviewHost.ownerKey, params.visible === true);
            return { ok: true };
          }
          case 'browser-tab-state': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            const tab = deps.webBrowser.getTab(context.nativePreviewHost.ownerKey, browserTabId(params.tabId));
            return tab ? { ok: true, tab } : { ok: false, code: 'BROWSER_TAB_UNAVAILABLE', message: 'Browser tab is unavailable.' };
          }
          case 'browser-tab-menu': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return { ok: true, action: await deps.webBrowser.showTabMenu(context.nativePreviewHost.ownerKey, browserTabId(params.tabId), params.hasOthers === true) };
          }
          case 'browser-favicon-resolve': {
            if (!deps.webBrowser) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            const url = boundedString(params.url, 'url', 8_192);
            return { ok: true, faviconUrl: await deps.webBrowser.resolveFavicon(url) };
          }
          case 'browser-downloads': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return { ok: true, downloads: await deps.webBrowser.getDownloads() };
          }
          case 'browser-download-bubble-show': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return {
              ok: await deps.webBrowser.showDownloadsBubble(
                context.nativePreviewHost.ownerKey,
                previewRect(params.rect),
              ),
            };
          }
          case 'browser-download-bubble-hide': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            deps.webBrowser.hideDownloadsBubble(context.nativePreviewHost.ownerKey, params.immediate === true);
            return { ok: true };
          }
          case 'browser-adblock-state': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return { ok: true, adblock: deps.webBrowser.getAdblockState() };
          }
          case 'browser-adblock-set': {
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return { ok: true, adblock: await deps.webBrowser.setAdblockEnabled(params.enabled === true) };
          }
          case 'browser-lens-screen': {
            if (params.nativeChrome === true) {
              if (!context.nativePreviewHost || !deps.webBrowser?.captureLensScreenUrl) return { ok: false, message: 'Lens screen capture is unavailable.' };
              return deps.webBrowser.captureLensScreenUrl(params.source === 'clipboard' ? 'clipboard' : 'screen');
            }
            if (!deps.webBrowser || !context.nativePreviewHost) return { ok: false, code: 'WEB_BROWSER_UNAVAILABLE', message: 'Browser hosting is unavailable.' };
            return await deps.webBrowser.captureLensRegion(
              context.nativePreviewHost.ownerKey,
              browserTabId(params.sourceTabId),
              browserTabId(params.targetTabId),
            );
          }
          case 'preview-text-chunk': {
            const target = absolutePath(params.path);
            const offset = params.offset === undefined ? 0 : Number(params.offset);
            const maxBytes = boundedLimit(params.maxBytes, TEXT_PREVIEW_CHUNK_BYTES, MAX_TEXT_CHUNK_BYTES);
            return { ok: true, ...(await readTextChunk(target, offset, maxBytes)) };
          }
          case 'preview-release': {
            const resourceId = boundedString(params.resourceId, 'resourceId', 64);
            if (!PREVIEW_RESOURCE_ID_PATTERN.test(resourceId)) throw new Error('resourceId is not a valid preview resource.');
            return { ok: true, released: deps.previewResources.revoke(context.backpackId, resourceId) };
          }
          case 'open': {
            const error = await deps.openPath(absolutePath(params.path));
            return typeof error === 'string' && error
              ? { ok: false, code: 'OPEN_FAILED', message: error }
              : { ok: true };
          }
          case 'reveal':
            deps.revealPath(absolutePath(params.path));
            return { ok: true };
          case 'verify-image-asset': {
            const directory=absolutePath(params.directory), filename=boundedString(params.filename,'filename',80);
            if(!/^[a-f0-9]{64}\.(png|jpg|webp|gif|svg|ico)$/.test(filename))throw new Error('Invalid image asset reference.');
            const bytes=await fs.readFile(path.join(directory,filename));
            if(createHash('sha256').update(bytes).digest('hex')!==filename.split('.')[0])throw new Error('Image asset verification failed.');
            return {ok:true};
          }
          case 'store-image-asset': {
            const directory=absolutePath(params.directory);
            const data=boundedString(params.dataUrl,'dataUrl',32*1024*1024);
            const match=/^data:(image\/(?:png|jpeg|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(data);
            if(!match)throw new Error('Asset must be a base64 image.');
            const bytes=Buffer.from(match[2]!, 'base64');
            if(!bytes.length)throw new Error('Image asset is empty.');
            const extensions:Record<string,string>={'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif','image/svg+xml':'svg','image/x-icon':'ico','image/vnd.microsoft.icon':'ico'};
            const filename=createHash('sha256').update(bytes).digest('hex')+'.'+extensions[match[1]!.toLowerCase()];
            await fs.mkdir(directory,{recursive:true});
            const target=path.join(directory,filename);
            try{await fs.writeFile(target,bytes,{flag:'wx'});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
            const stored=await fs.readFile(target);
            if(!stored.equals(bytes))throw new Error('Image asset verification failed.');
            return {ok:true,filename,path:target};
          }
          case 'create-folder': {
            const parent = absolutePath(params.path);
            const target = path.join(parent, safeName(params.newName));
            await fs.mkdir(target);
            return { ok: true, entry: await describe(target) };
          }
          case 'copy':
          case 'move':
          case 'rename':
          case 'delete':
          {
            const result=await operationViaOpus(deps, operation, params);
            if(result.ok===true&&operation==='delete'&&deps.fileTargets)for(const target of pathList(params.paths))await deps.fileTargets.deleted(target);
            return result;
          }
          default:
            return { ok: false, code: 'OPERATION_UNKNOWN', message: 'Unknown file capability operation.' };
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        return {
          ok: false,
          code: typeof code === 'string' ? code : 'FILE_OPERATION_FAILED',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
  return { async call(raw, context) {
    const operation = isRecord(raw) && typeof raw.operation === 'string' ? raw.operation : '';
    const finish = deps.runtimeControl?.begin(capabilityForOperation(operation));
    const started = performance.now();
    try {
      const result = await service.call(raw, context);
      finish?.(result.ok === true);
      if (operation === 'preview' && isRecord(result.preview)) {
        const source = String(result.preview.convertedBy ?? result.preview.extractedBy ?? result.preview.provider ?? '');
        const provider = source.startsWith('libreoffice') ? 'officeEditor' : source.startsWith('powerpoint') ? 'powerPointPreview' : source.startsWith('calibre') ? 'calibrePreview' : source.startsWith('mlightcad') ? 'mlightCadPreview' : source.startsWith('autocad') ? 'autoCadPreview' : source.includes('shell-thumbnail') ? 'shellThumbnail' : source.startsWith('revit') ? 'revitPreview' : source === 'windows-preview-handler' ? 'windowsPreview' : null;
        if (provider) deps.runtimeControl?.begin(provider)(result.ok === true, performance.now() - started);
      }
      return result;
    }
    catch (error) { finish?.(false); throw error; }
  } };
}
