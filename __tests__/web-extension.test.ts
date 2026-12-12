/**
 * Browser extensions: manifest.json entries become route nodes, and
 * `chrome.runtime.sendMessage` / `chrome.tabs.sendMessage` reach the
 * `onMessage` listener (or the branch of it) that answers the message.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import { describeSynthesizedHop } from '../src/graph/synthesized-hop';

interface Row {
  source: string;
  target: string;
  by: string;
  event: string | null;
  tier: string | null;
}

function write(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
}

function synthesized(cg: CodeGraph): Row[] {
  const db = (cg as any).db.db;
  return db
    .prepare(
      `SELECT s.name source, t.name target,
              json_extract(e.metadata,'$.synthesizedBy') by,
              json_extract(e.metadata,'$.event') event,
              json_extract(e.metadata,'$.tier') tier
       FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
       WHERE json_extract(e.metadata,'$.synthesizedBy') IN ('extension-message','extension-entry')
       ORDER BY 1, 2`
    )
    .all() as Row[];
}

function routes(cg: CodeGraph): Array<{ name: string; file: string }> {
  const db = (cg as any).db.db;
  return db.prepare(`SELECT name, file_path file FROM nodes WHERE kind = 'route' ORDER BY name`).all();
}

const pair = (rows: Row[], by: string) => rows.filter((r) => r.by === by).map((r) => `${r.source} -> ${r.target}`);

const MV3 = {
  'manifest.json': `{
    // Chrome allows comments here.
    "manifest_version": 3, "name": "x", "version": "1",
    "background": { "service_worker": "src/background.js" },
    "action": { "default_popup": "popup.html" },
    "content_scripts": [{ "matches": ["<all_urls>"], "js": ["src/content.js"] }]
  }`,
  'popup.html': '<html><body><button id="b"></button><script src="src/popup.js"></script></body></html>',
  'src/api.js': `export async function fetchUser(id) { return fetch('https://example.test/' + id); }\n`,
  'src/background.js': `import { fetchUser } from './api.js';
function saveNote(note) { chrome.storage.local.set({ note }); }
function onTabUpdate() {}
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.type) {
    case 'GET_USER':
      fetchUser(msg.id).then(sendResponse);
      return true;
    case 'SAVE_NOTE':
      saveNote(msg.note);
      break;
  }
});
chrome.tabs.onUpdated.addListener((id, info, tab) => { if (tab.status === 'complete') onTabUpdate(); });
`,
  'src/content.js': `function highlight(color) { document.body.style.background = color; }
chrome.runtime.onMessage.addListener(handleMessage);
function handleMessage(message) {
  if (message.action === 'HIGHLIGHT') highlight(message.color);
}
chrome.runtime.sendMessage({ type: 'SAVE_NOTE', note: document.title });
`,
  'src/popup.js': `async function loadUser() {
  const user = await chrome.runtime.sendMessage({ type: 'GET_USER', id: 1 });
  render(user);
}
function render(u) { document.body.textContent = u.name; }
async function paint() {
  const [tab] = await chrome.tabs.query({ active: true });
  chrome.tabs.sendMessage(tab.id, { action: 'HIGHLIGHT', color: 'yellow' });
}
document.getElementById('b').addEventListener('click', paint);
loadUser();
`,
};

describe('browser extension entries and message passing', () => {
  let dir: string;
  let cg: CodeGraph | null = null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-web-extension-'));
  });

  afterEach(() => {
    cg?.close();
    cg = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function index(files: Record<string, string>): Promise<CodeGraph> {
    write(dir, files);
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    return cg;
  }

  it('makes each manifest entry a route in the script it names', async () => {
    const g = await index(MV3);
    expect(routes(g)).toEqual([
      { name: 'extension background', file: 'src/background.js' },
      { name: 'extension content script <all_urls>', file: 'src/content.js' },
      { name: 'extension popup', file: 'src/popup.js' },
    ]);
    expect(pair(synthesized(g), 'extension-entry')).toEqual(
      expect.arrayContaining([
        'extension popup -> loadUser',
        'extension popup -> paint',
        'extension content script <all_urls> -> handleMessage',
        // The content script's top-level message reaches saveNote.
        'extension content script <all_urls> -> saveNote',
      ])
    );

    // Re-indexing the script drops its route with its other nodes; the sync puts both back.
    fs.appendFileSync(path.join(dir, 'src/popup.js'), 'function later() {}\nlater();\n');
    await g.sync();
    expect(routes(g).map((r) => r.name)).toEqual(['extension background', 'extension content script <all_urls>', 'extension popup']);
    expect(pair(synthesized(g), 'extension-entry')).toEqual(expect.arrayContaining(['extension popup -> loadUser', 'extension popup -> later']));
  });

  it('links each message to the branch or listener that answers it', async () => {
    const rows = synthesized(await index(MV3));
    const messages = rows.filter((r) => r.by === 'extension-message');
    expect(messages.map((r) => `${r.source} -> ${r.target} [${r.event}, ${r.tier}]`).sort()).toEqual([
      // A top-level send is the file's, as the engine attributes top-level calls.
      'content.js -> saveNote [SAVE_NOTE, content→background]',
      // An inline listener: the functions its matching branch calls.
      'loadUser -> fetchUser [GET_USER, popup→background]',
      // A named listener: the listener itself; its own edges carry on.
      'paint -> handleMessage [HIGHLIGHT, popup→content]',
    ]);
    // A comparison of something other than the message is not a guard.
    expect(messages.some((r) => r.target === 'onTabUpdate')).toBe(false);
  });

  it('delivers runtime messages to the background and tab messages to content scripts only', async () => {
    const rows = synthesized(
      await index({
        'manifest.json': JSON.stringify({
          manifest_version: 3,
          background: { service_worker: 'bg.js' },
          content_scripts: [{ matches: ['https://*/*'], js: ['cs.js'] }],
        }),
        'bg.js': `function bgPing() {}\nchrome.runtime.onMessage.addListener((m) => { if (m.type === 'PING') bgPing(); });\nfunction poke(id) { chrome.tabs.sendMessage(id, { type: 'PING' }); }\n`,
        'cs.js': `function csPing() {}\nchrome.runtime.onMessage.addListener((m) => { if (m.type === 'PING') csPing(); });\nfunction hello() { chrome.runtime.sendMessage({ type: 'PING' }); }\n`,
      })
    );
    expect(pair(rows, 'extension-message').sort()).toEqual(['hello -> bgPing', 'poke -> csPing']);
  });

  it('pairs constant message types and reads a message object built in place', async () => {
    const rows = synthesized(
      await index({
        'manifest.json': JSON.stringify({ manifest_version: 3, background: { service_worker: 'src/background.ts' }, side_panel: { default_path: 'panel.html' } }),
        'panel.html': '<script type="module" src="./src/panel.ts"></script>',
        'src/messages.ts': `export enum MessageType { Summarize = 'summarize', Clear = 'clear' }\n`,
        'src/background.ts': `import { MessageType } from './messages';
async function summarize(text: string) { return text.slice(0, 10); }
function clearAll() {}
chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  const { type, payload } = request;
  switch (type) {
    case MessageType.Summarize:
      summarize(payload).then(sendResponse);
      return true;
    case MessageType.Clear:
      clearAll();
  }
});
`,
        'src/panel.ts': `import { MessageType } from './messages';
export async function onSummarizeClick(text: string) {
  const message = { type: MessageType.Summarize, payload: text };
  return chrome.runtime.sendMessage(message);
}
`,
      })
    );
    expect(rows.filter((r) => r.by === 'extension-message').map((r) => `${r.source} -> ${r.target} [${r.event}, ${r.tier}]`)).toEqual([
      'onSummarizeClick -> summarize [MessageType.Summarize, side_panel→background]',
    ]);
  });

  it('finds the sources a bundler manifest names by their built names (MV2, browser.*)', async () => {
    const g = await index({
      'public/manifest.json': JSON.stringify({
        manifest_version: 2,
        background: { scripts: ['background.js'] },
        browser_action: { default_popup: 'popup.html' },
        content_scripts: [{ matches: ['https://a.test/*', 'https://b.test/*', 'https://c.test/*'], js: ['content.js'] }],
      }),
      'src/popup.html': '<div id="root"></div><script type="module" src="/src/popup.tsx"></script>',
      'src/background.ts': `export function handle(msg: { kind: string }) { return msg.kind; }\nbrowser.runtime.onMessage.addListener(handle);\n`,
      'src/content.ts': `export function scrape() { return document.title; }\nbrowser.runtime.onMessage.addListener(async (m) => scrape());\n`,
      'src/popup.tsx': `export async function open() { await browser.runtime.sendMessage('open'); }\n`,
    });
    expect(routes(g)).toEqual([
      { name: 'extension background', file: 'src/background.ts' },
      { name: 'extension content script https://a.test/* https://b.test/* …', file: 'src/content.ts' },
      { name: 'extension popup', file: 'src/popup.tsx' },
    ]);
    // A guard-free named listener takes every message; the content script hears no runtime message.
    expect(pair(synthesized(g), 'extension-message')).toEqual(['open -> handle']);
  });

  it('works without a manifest, by the usual layout, and survives a sync', async () => {
    const g = await index({
      'src/background/index.js': `function lookup() {}\nchrome.runtime.onMessage.addListener((msg) => { if (msg.action === 'lookup') { lookup(); } });\n`,
      'src/popup/popup.js': `function go() { chrome.runtime.sendMessage({ action: 'lookup' }); }\n`,
    });
    expect(routes(g)).toEqual([]);
    expect(pair(synthesized(g), 'extension-message')).toEqual(['go -> lookup']);

    fs.writeFileSync(path.join(dir, 'src/popup/popup.js'), `function go() { chrome.runtime.sendMessage({ action: 'lookup' }); }\nfunction again() { chrome.runtime.sendMessage({ action: 'lookup' }); }\n`);
    await g.sync();
    expect(pair(synthesized(g), 'extension-message').sort()).toEqual(['again -> lookup', 'go -> lookup']);
  });

  it('keeps messages inside their own extension and honours addressing and hand-offs', async () => {
    const rows = synthesized(
      await index({
        // Two extensions in one repository, both using the type 'start'.
        'one/manifest.json': JSON.stringify({ manifest_version: 3, background: { service_worker: 'sw.js' }, action: { default_popup: 'popup.html' } }),
        'one/popup.html': '<script src="popup.js"></script>',
        'one/popup.js': `function begin() { chrome.runtime.sendMessage({ type: 'start', target: 'offscreen' }); }\nfunction status() { chrome.runtime.sendMessage({ type: 'status' }); }\n`,
        'one/sw.js': `function startInWorker() {}\nchrome.runtime.onMessage.addListener((m) => { if (m.type === 'start') startInWorker(); });\n`,
        // An offscreen document: hears only messages addressed to it, and hands them to a typed handler.
        'one/offscreen.js': `chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'offscreen') return;
  handleMessage(message).then(sendResponse);
  return true;
});
async function record() {}
async function handleMessage(message) {
  switch (message.type) {
    case 'start':
      return record();
  }
}
`,
        'two/manifest.json': JSON.stringify({ manifest_version: 3, background: { service_worker: 'sw.js' } }),
        'two/sw.js': `function otherStart() {}\nchrome.runtime.onMessage.addListener((m) => { if (m.type === 'start') otherStart(); });\n`,
      })
    );
    // status reaches nothing: the worker has no 'status' branch, the offscreen handler takes only 'start'
    // and only when addressed to it.
    expect(pair(rows, 'extension-message').sort()).toEqual(['begin -> handleMessage', 'begin -> startInWorker']);
  });

  it('reads the hops in plain words', () => {
    const message = describeSynthesizedHop({
      source: 'a',
      target: 'b',
      kind: 'calls',
      provenance: 'heuristic',
      metadata: { synthesizedBy: 'extension-message', event: 'GET_USER', tier: 'popup→background', registeredAt: 'src/bg.ts:3' },
    });
    expect(message).toEqual({ summary: 'extension message `GET_USER`', detail: ' popup → background', registeredAt: 'src/bg.ts:3' });
    const entry = describeSynthesizedHop({
      source: 'r',
      target: 'f',
      kind: 'calls',
      provenance: 'heuristic',
      metadata: { synthesizedBy: 'extension-entry', entry: 'popup', registeredAt: 'manifest.json' },
    });
    expect(entry?.summary).toBe('extension popup runs');
  });
});
