/**
 * Browser extensions (Chrome / Edge / Firefox WebExtensions) — what the
 * extension's `manifest.json` says runs where.
 *
 * An extension is several programs the browser starts on its own: a background
 * service worker (or MV2 background scripts / page), content scripts injected
 * into the pages their `matches` select, and extension pages — the toolbar
 * popup, the options page, a side panel, a devtools page. Nothing in the code
 * calls any of them; the manifest names them. So the manifest is read here,
 * once, and two consumers share the answer:
 *
 * - `frameworks/web-extension.ts` makes each entry a `route` node, the way a
 *   web framework makes each URL one, so the entry shows where a flow starts;
 * - `extension-message-synthesizer.ts` needs each file's ROLE to know where a
 *   message goes: `chrome.runtime.sendMessage` reaches the background and the
 *   extension's pages, never a content script; `chrome.tabs.sendMessage`
 *   reaches a tab's content scripts.
 *
 * The manifest is not an indexed file. It is found next to the indexed files
 * (a directory holding one, or any of its ancestors) and must parse (comments
 * allowed, as Chrome allows them) and carry `manifest_version`. An entry path
 * is looked up as written, relative to the manifest; a bundler project often
 * names the BUILT file (`background.js`) beside a source of another extension
 * (`src/background.ts`), so the source spellings are tried after it. An HTML
 * page is followed to the scripts its `<script src>` tags load.
 */

import { parse as parseJsonc } from 'jsonc-parser';
import type { ResolutionContext } from './types';

export type ExtensionRole = 'background' | 'content' | 'popup' | 'options' | 'side_panel' | 'devtools';

export interface ExtensionEntry {
  role: ExtensionRole;
  /** Human-readable entry name: `background`, `popup`, `content script <all_urls>`. */
  label: string;
  /** The indexed script the browser runs for this entry. */
  file: string;
  /** The manifest (project-relative) that names it. */
  manifest: string;
}

const MANIFEST = 'manifest.json';
const SCRIPT_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts', '.cjs', '.cts'];
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?)$/;

function dirOf(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

function join(dir: string, rel: string): string {
  const parts = (dir ? dir.split('/') : []).concat(rel.replace(/\\/g, '/').split('/'));
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return '\0'; // escapes the project: never an indexed file
      out.pop();
    } else out.push(part);
  }
  return out.join('/');
}

/**
 * The indexed file an entry path denotes. Tried in order: the path as written
 * under the manifest's directory, then under the project root for a `/`-rooted
 * path; each with its source spellings (`.js` → `.ts`, `.tsx`, …) and under a
 * `src/` sibling, which is where a bundler's input usually lives when the
 * manifest names its output.
 */
function resolveEntry(known: ReadonlySet<string>, baseDir: string, raw: string): string | null {
  if (!raw || /^[a-z]+:/i.test(raw)) return null;
  const clean = raw.split(/[?#]/)[0]!;
  const bases = clean.startsWith('/') ? [baseDir, ''] : [baseDir];
  const rel = clean.replace(/^\/+/, '');
  const candidates: string[] = [];
  for (const base of bases) {
    for (const root of [base, join(base, 'src'), join(dirOf(base), 'src'), dirOf(base)]) {
      if (root === '\0') continue;
      const p = join(root, rel);
      if (p === '\0') continue;
      candidates.push(p);
      const stem = p.replace(/\.(?:[cm]?[jt]sx?)$/, '');
      for (const ext of SCRIPT_EXTS) candidates.push(stem + ext);
    }
  }
  for (const c of candidates) if (known.has(c)) return c;
  return null;
}

/** The local scripts an extension page loads, by its `<script src>` tags. */
function pageScripts(ctx: ResolutionContext, known: ReadonlySet<string>, manifestDir: string, page: string): string[] {
  if (!page || /^[a-z]+:/i.test(page)) return [];
  const clean = page.split(/[?#]/)[0]!;
  const htmlPath = join(clean.startsWith('/') ? '' : manifestDir, clean.replace(/^\/+/, ''));
  if (htmlPath === '\0') return [];
  // The page itself may be the bundler's input (`src/popup/index.html`).
  const rel = clean.replace(/^\/+/, '');
  const parent = dirOf(manifestDir);
  const htmlCandidates = [htmlPath, join(manifestDir, rel), join(join(manifestDir, 'src'), rel), join(join(parent, 'src'), rel), join(parent, rel)];
  for (const candidate of htmlCandidates) {
    if (candidate === '\0') continue;
    const html = ctx.readFile(candidate);
    if (!html) continue;
    const out: string[] = [];
    const re = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const file = resolveEntry(known, dirOf(candidate), m[1]!);
      if (file && !out.includes(file)) out.push(file);
    }
    if (out.length > 0) return out;
  }
  return [];
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return [];
}

function readManifest(ctx: ResolutionContext, known: ReadonlySet<string>, manifest: string, out: ExtensionEntry[]): void {
  const text = ctx.readFile(manifest);
  if (!text || !text.includes('manifest_version')) return;
  let json: Record<string, unknown>;
  try {
    const parsed = parseJsonc(text, [], { allowTrailingComma: true });
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    json = parsed as Record<string, unknown>;
  } catch {
    return;
  }
  if (typeof json.manifest_version !== 'number') return;
  const dir = dirOf(manifest);
  const seen = new Set<string>();
  const add = (role: ExtensionRole, label: string, file: string | null): void => {
    if (!file) return;
    const key = `${role}\0${label}\0${file}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ role, label, file, manifest });
  };
  const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

  const background = obj(json.background);
  if (background) {
    for (const s of strings(background.service_worker)) add('background', 'background', resolveEntry(known, dir, s));
    for (const s of strings(background.scripts)) add('background', 'background', resolveEntry(known, dir, s));
    for (const page of strings(background.page)) for (const f of pageScripts(ctx, known, dir, page)) add('background', 'background', f);
  }
  if (Array.isArray(json.content_scripts)) {
    for (const cs of json.content_scripts) {
      const entry = obj(cs);
      if (!entry) continue;
      const matches = strings(entry.matches);
      const label = `content script${matches.length > 0 ? ' ' + matches.slice(0, 2).join(' ') + (matches.length > 2 ? ' …' : '') : ''}`;
      for (const s of strings(entry.js)) add('content', label, resolveEntry(known, dir, s));
    }
  }
  const pages: Array<[ExtensionRole, string, unknown]> = [
    ['popup', 'popup', obj(json.action)?.default_popup],
    ['popup', 'popup', obj(json.browser_action)?.default_popup],
    ['popup', 'popup', obj(json.page_action)?.default_popup],
    ['options', 'options', json.options_page],
    ['options', 'options', obj(json.options_ui)?.page],
    ['side_panel', 'side panel', obj(json.side_panel)?.default_path],
    ['side_panel', 'side panel', obj(json.sidebar_action)?.default_panel],
    ['devtools', 'devtools', json.devtools_page],
  ];
  for (const [role, label, page] of pages) {
    for (const p of strings(page)) for (const f of pageScripts(ctx, known, dir, p)) add(role, label, f);
  }
}

/**
 * Every entry of every extension manifest in the project, in a stable order.
 * Read afresh on every call — never cached on the context, which outlives the
 * file list it is first asked about (detection runs before indexing) and a
 * manifest edit.
 */
export function extensionEntries(ctx: ResolutionContext): ExtensionEntry[] {
  const files = ctx.getAllFiles();
  const known = new Set(files);
  const dirs = new Set<string>();
  for (const f of files) {
    if (!SCRIPT_FILE.test(f)) continue;
    for (let d = dirOf(f); ; d = dirOf(d)) {
      if (dirs.has(d)) break;
      dirs.add(d);
      if (d === '') break;
    }
  }
  const out: ExtensionEntry[] = [];
  for (const d of [...dirs].sort()) {
    if (/(?:^|\/)node_modules(?:\/|$)/.test(d)) continue;
    // A bundler project keeps the manifest with its static assets (`public/`, `static/`).
    for (const sub of ['', 'public', 'static']) {
      const base = sub ? (d ? `${d}/${sub}` : sub) : d;
      if (dirs.has(base) && sub) continue; // probed as a directory of its own
      const manifest = base ? `${base}/${MANIFEST}` : MANIFEST;
      if (ctx.fileExists(manifest)) readManifest(ctx, known, manifest, out);
    }
  }
  return out;
}

const PATH_ROLES: Array<[RegExp, ExtensionRole]> = [
  [/(?:^|[/._-])content(?:[-_]?scripts?)?(?:[/._-]|$)/i, 'content'],
  [/(?:^|[/._-])(?:background|service[-_]?worker)(?:[/._-]|$)/i, 'background'],
  [/(?:^|[/._-])popup(?:[/._-]|$)/i, 'popup'],
  [/(?:^|[/._-])options(?:[/._-]|$)/i, 'options'],
  [/(?:^|[/._-])(?:side[-_]?panel|sidebar)(?:[/._-]|$)/i, 'side_panel'],
  [/(?:^|[/._-])devtools(?:[/._-]|$)/i, 'devtools'],
];

/**
 * Where each file runs: the role its manifest entry gives it, else the role
 * its path spells by the usual layout (`src/content/…`, `background.ts`,
 * `popup/`), else unknown — a shared module, which may run anywhere.
 */
export function extensionRoles(entries: readonly ExtensionEntry[]): (file: string) => ExtensionRole | null {
  const byFile = new Map<string, ExtensionRole>();
  for (const e of entries) if (!byFile.has(e.file)) byFile.set(e.file, e.role);
  return (file: string) => {
    const own = byFile.get(file);
    if (own) return own;
    for (const [re, role] of PATH_ROLES) if (re.test(file)) return role;
    return null;
  };
}

/**
 * Which extension a file belongs to: the root of the nearest manifest above it
 * (the manifest's directory, or its parent when the manifest sits in the
 * static-assets folder, `public/` or `static/`). Null when no manifest is
 * above it. A repository of several extensions keeps each one's messages to
 * itself.
 */
export function extensionScopes(entries: readonly ExtensionEntry[]): (file: string) => string | null {
  const roots = new Set<string>();
  for (const e of entries) {
    const dir = dirOf(e.manifest);
    roots.add(/(?:^|\/)(?:public|static)$/.test(dir) ? dirOf(dir) : dir);
  }
  const sorted = [...roots].sort((a, b) => b.length - a.length);
  return (file: string) => {
    for (const root of sorted) if (root === '' || file.startsWith(root + '/')) return root;
    return null;
  };
}

/** True for the route nodes `frameworks/web-extension.ts` makes. */
export function isExtensionEntryRoute(node: { kind: string; id: string; filePath: string }): boolean {
  return node.kind === 'route' && node.id.startsWith(`route:${node.filePath}:1:extension:`);
}
