/**
 * Browser extension message passing — `chrome.runtime.sendMessage` /
 * `chrome.tabs.sendMessage` onto the `chrome.runtime.onMessage` listener that
 * answers it, and each manifest entry onto what its script runs.
 *
 * An extension's popup asks its background worker for data with
 * `chrome.runtime.sendMessage({ type: 'GET_USER' })`; the worker answers in
 * `chrome.runtime.onMessage.addListener((msg) => { switch (msg.type) { case
 * 'GET_USER': … } })`. Static parsing sees two unrelated API calls, so a flow
 * from the popup's button to the code that fetches the user stops at the wire
 * — the same gap the RN event channel and the socket pass close, closed the
 * same way: a literal on both sides.
 *
 * **The message.** A sender's key is the discriminator of the message it
 * sends: the literal (or constant, `MessageType.GET_USER`) under `type`,
 * `action`, `cmd`, `command`, `method`, `kind`, `event`, `name`, `request`,
 * `msg`, `message`, `op` or `topic` — or the message itself when it is a bare
 * string. An object built a few lines up (`const msg = { type: 'X' }`) is read
 * where it is declared.
 *
 * **The listener.** A listener's guards are the `case` labels of a `switch`
 * on its message parameter and the `===` / `==` comparisons of that parameter
 * (or a field of it, or a name destructured from it). Comparisons of anything
 * else — `tab.status === 'complete'` — are not guards.
 *
 * **The pairing.**
 * - A NAMED listener (`addListener(handleMessage)`) is the target when it
 *   handles the key (a guard for it) or handles every message (no guards):
 *   the static edges inside it carry the flow on to the branch.
 * - An INLINE listener has no node. The targets are the functions its matching
 *   branch calls (`case 'GET_USER': fetchUser()` → `fetchUser`), read from the
 *   calls the engine already attributes to the code around the listener — the
 *   enclosing function, or the file for a top-level registration — on the
 *   branch's lines. A listener with no guards hands every message to the
 *   functions its body calls.
 * - A listener that insists on an address (`if (msg.target !== 'offscreen')
 *   return`) hears only messages carrying it (`{ target: 'offscreen', … }`),
 *   and a guard-free inline listener that hands the message to a function
 *   which picks types (`handleMessage(message)` → `switch (message.type)`)
 *   reaches it only for a type that function picks.
 * - A sender whose message has no readable key reaches only named listeners and
 *   guard-free inline ones: it cannot pick a branch.
 *
 * **Direction.** `runtime.sendMessage` is delivered to the background and the
 * extension's pages, never to a content script, and never back to the frame
 * that sent it; `tabs.sendMessage` is delivered to a tab's content scripts.
 * Where each file runs comes from the manifest (`web-extension.ts`), else from
 * the usual layout; a shared module may run anywhere. A message stays inside
 * its own extension — the nearest manifest above both files — so a repository
 * of several extensions never pairs one's sender with another's listener.
 *
 * **Entries.** Each manifest entry's `route` node (`frameworks/web-extension.ts`)
 * gets a `calls` edge to everything its script runs at the top level — calls
 * and listeners passed by name — and to the targets of its top-level messages:
 * the route stands in for the script, as it does for an inline route handler.
 *
 * Every edge is `kind: 'calls'`, `provenance: 'heuristic'`. A message edge
 * carries `synthesizedBy: 'extension-message'`, `channel: 'message'`, the
 * `callee`, the `event` (the key) when there is one, the `tier`
 * (`popup→background`) when both ends' roles are known, and `registeredAt`, the
 * `addListener` site. An entry edge carries `synthesizedBy:
 * 'extension-entry'`, the `entry` and `registeredAt`, the manifest.
 */

import type { Edge, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { stripCommentsForRegex } from './strip-comments';
import { resolveImportPath } from './import-resolver';
import { isGeneratedFile } from '../extraction/generated-detection';
import { isTestPath } from '../search/query-utils';
import { argumentsAt, closeParen } from './tier-synthesizer';
import { enclosingFn, makeLineAt } from './synth-utils';
import { extensionEntries, extensionRoles, extensionScopes, isExtensionEntryRoute, type ExtensionRole } from './web-extension';

const JS_FILE = /\.(?:[cm]?[jt]sx?)$/;

/** A sender reaching more targets than this names no particular handler. */
const TARGET_CAP = 6;

const API = String.raw`\b(chrome|browser|Browser)\s*\.\s*`;
const SEND = new RegExp(API + String.raw`(runtime|tabs)\s*\.\s*sendMessage\s*\(`, 'g');
const LISTEN = new RegExp(API + String.raw`runtime\s*\.\s*onMessage\s*\.\s*addListener\s*\(`, 'g');

const KEY_FIELDS = 'type|action|cmd|command|method|kind|event|name|request|msg|message|op|topic';
// Always the first capture group of the expression it is put in: group 1 the quote, group 2 the text.
const LITERAL = String.raw`(['"\`])([^'"\`$\n]+)\1`;
const CONSTANT = String.raw`[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)+|[A-Z][A-Z0-9_]+`;
/** Fields that address a message to one receiver (`target: 'offscreen'`), not name its type. */
const ROUTE_FIELDS = 'target|to|recipient|destination|receiver';
const ROUTE_PROP = new RegExp(String.raw`(?:^\s*|[{,]\s*)['"]?(${ROUTE_FIELDS})['"]?\s*:\s*(['"\`])([^'"\`$\n]+)\2`, 'g');
const KEY_PROP = new RegExp(String.raw`(?:^\s*|[{,]\s*)['"]?(?:${KEY_FIELDS})['"]?\s*:\s*(?:${LITERAL}|(${CONSTANT}))\s*(?=[,}\n]|$)`);

interface Sender {
  source: Node;
  file: string;
  line: number;
  column: number;
  callee: string;
  api: 'runtime' | 'tabs';
  /** Normalized discriminator (`lit:X` / `expr:A.B`); null when unreadable. */
  key: string | null;
  display: string | null;
  /** Addressing fields the message carries (`target` → `offscreen`). */
  routes: Map<string, string>;
}

interface Guard {
  key: string;
  line: number;
}

interface Listener {
  file: string;
  line: number;
  /** The named handler; null for an inline function. */
  named: Node | null;
  /** For an inline handler: whose calls hold its body's (the enclosing function, or the file). */
  owner: Node | null;
  /** Lines of the handler's body. */
  startLine: number;
  endLine: number;
  guards: Guard[];
  /** Addressing a listener insists on: `if (msg.target !== 'offscreen') return`. */
  filters: Map<string, string>;
}

function normalizeKey(literal: string | undefined, expr: string | undefined): { key: string; display: string } | null {
  if (literal !== undefined) return { key: `lit:${literal}`, display: literal };
  if (expr !== undefined) {
    const e = expr.replace(/\s+/g, '');
    return { key: `expr:${e}`, display: e };
  }
  return null;
}

/**
 * The discriminator of a message expression and the addressing fields it
 * carries, reading a same-file object binding when it is a name.
 */
function readMessage(arg: string | undefined, safe: string): { key: string; display: string } | null {
  if (!arg) return null;
  const t = arg.trim();
  const lit = new RegExp('^' + LITERAL + '$').exec(t);
  if (lit) return normalizeKey(lit[2], undefined);
  const obj = messageObject(t, safe);
  if (!obj) return null;
  const m = KEY_PROP.exec(obj.slice(1));
  return m ? normalizeKey(m[2], m[3]) : null;
}

function messageRoutes(arg: string | undefined, safe: string): Map<string, string> {
  const out = new Map<string, string>();
  const obj = arg ? messageObject(arg.trim(), safe) : null;
  if (!obj) return out;
  ROUTE_PROP.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ROUTE_PROP.exec(obj.slice(1))) !== null) if (!out.has(m[1]!)) out.set(m[1]!, m[3]!);
  return out;
}

/** The object literal a message is, or is bound to in this file; null otherwise. */
function messageObject(t: string, safe: string): string | null {
  let obj: string | null = null;
  if (t.startsWith('{')) obj = t;
  else if (/^[A-Za-z_$][\w$]*$/.test(t)) {
    const decl = new RegExp(String.raw`\b(?:const|let|var)\s+${t}\s*(?::[^=;{]+)?=\s*\{`).exec(safe);
    if (decl) {
      const open = decl.index + decl[0].length - 1;
      obj = safe.slice(open, Math.min(safe.length, open + 400));
    }
  }
  return obj;
}

/** The names a listener's message arrives under: its first parameter, or what it is destructured into. */
function messageNames(handlerText: string): Set<string> {
  const names = new Set<string>();
  const head = /^\s*(?:async\s+)?(?:function\b[^(]*)?\(\s*(\{[^}]*\}|[A-Za-z_$][\w$]*)|^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/.exec(handlerText);
  const first = head?.[1] ?? head?.[2];
  if (!first) return names;
  const addDestructured = (pattern: string): void => {
    for (const part of pattern.replace(/^\{|\}$/g, '').split(',')) {
      const local = part.split(':').pop()!.split('=')[0]!.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(local)) names.add(local);
    }
  };
  if (first.startsWith('{')) addDestructured(first);
  else {
    names.add(first);
    const destructure = new RegExp(String.raw`\b(?:const|let|var)\s*(\{[^}]*\})\s*=\s*${first}\b`, 'g');
    let m: RegExpExecArray | null;
    while ((m = destructure.exec(handlerText)) !== null) addDestructured(m[1]!);
    const field = new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${first}\s*(?:\?\.|\.)\s*(?:${KEY_FIELDS})\b`, 'g');
    while ((m = field.exec(handlerText)) !== null) names.add(m[1]!);
  }
  return names;
}

/** The addressing a handler insists on: `msg.target !== 'offscreen'` / `msg.target === 'offscreen'`. */
function filtersIn(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const names = messageNames(text);
  if (names.size === 0) return out;
  const alt = [...names].map((n) => n.replace(/\$/g, '\\$')).join('|');
  const re = new RegExp(String.raw`\b(?:${alt})\s*\??\.\s*(${ROUTE_FIELDS})\s*[!=]==?\s*(['"\`])([^'"\`$\n]+)\2`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) if (!out.has(m[1]!)) out.set(m[1]!, m[3]!);
  return out;
}

/** A named handler's text from its parameter list on. */
function handlerTextOf(ctx: ResolutionContext, named: Node): string {
  const text = (ctx.getFileLines?.(named.filePath) ?? ctx.readFile(named.filePath)?.split(/\r?\n/) ?? [])
    .slice(named.startLine - 1, named.endLine)
    .join('\n');
  const own = text.slice(Math.max(0, text.indexOf(named.name) + named.name.length));
  return own.replace(/^\s*(?::[^=(]*)?=\s*/, '').replace(/^\s*(?:async\s+)?function\b[^(]*/, '');
}

/** The guards in a handler's text, each with the line it is on. */
function guardsIn(text: string, startLine: number): Guard[] {
  const names = messageNames(text);
  if (names.size === 0) return [];
  const lineAt = makeLineAt(text, startLine);
  const alt = [...names].map((n) => n.replace(/\$/g, '\\$')).join('|');
  // The message itself, or its discriminator field — `msg.target === 'offscreen'` routes, it does not name a type.
  const ref = String.raw`\b(?:${alt})(?:\s*\??\.\s*(?:${KEY_FIELDS})\b|\s*\[\s*['"](?:${KEY_FIELDS})['"]\s*\])?(?![\w$]|\s*\??\.)`;
  const guards: Guard[] = [];
  const push = (index: number, literal: string | undefined, expr: string | undefined): void => {
    const k = normalizeKey(literal, expr);
    if (k) guards.push({ key: k.key, line: lineAt(index) });
  };
  let m: RegExpExecArray | null;
  if (new RegExp(String.raw`\bswitch\s*\(\s*${ref}\s*\)`).test(text)) {
    const caseRe = new RegExp(String.raw`\bcase\s+(?:${LITERAL}|(${CONSTANT}))\s*:`, 'g');
    while ((m = caseRe.exec(text)) !== null) push(m.index, m[2], m[3]);
  }
  // `!==` too: `if (msg.type !== 'X') return;` is how a one-message handler says which it takes.
  const lhs = new RegExp(String.raw`${ref}\s*[!=]==?\s*(?:${LITERAL}|(${CONSTANT}))`, 'g');
  while ((m = lhs.exec(text)) !== null) push(m.index, m[2], m[3]);
  const rhs = new RegExp(String.raw`(?:${LITERAL}|(${CONSTANT}))\s*[!=]==?\s*${ref}`, 'g');
  while ((m = rhs.exec(text)) !== null) push(m.index, m[2], m[3]);
  return guards.sort((a, b) => a.line - b.line);
}

/** The function a listener argument names, as its node: in this file, then through its import, then the only one. */
function namedHandler(ctx: ResolutionContext, file: string, name: string): Node | null {
  const bare = name.split('.').pop()!;
  const fnKinds = (n: Node) => n.kind === 'function' || n.kind === 'method';
  const local = ctx.getNodesInFile(file).filter((n) => fnKinds(n) && n.name === bare);
  if (local.length === 1) return local[0]!;
  if (local.length > 1) return null;
  const head = name.split('.')[0]!;
  const language = file.endsWith('.tsx') ? 'tsx' : /\.[cm]?ts$/.test(file) ? 'typescript' : file.endsWith('.jsx') ? 'jsx' : 'javascript';
  const binding = ctx.getImportMappings(file, language).find((b) => b.localName === head);
  if (binding) {
    const from = resolveImportPath(binding.source, file, language, ctx);
    if (from) {
      const want = binding.isNamespace || head !== bare ? bare : binding.isDefault ? null : binding.exportedName;
      const there = ctx.getNodesInFile(from).filter((n) => fnKinds(n) && (want ? n.name === want : n.isExported));
      if (there.length === 1) return there[0]!;
    }
  }
  const all = ctx.getNodesByName(bare).filter(fnKinds);
  return all.length === 1 ? all[0]! : null;
}

function fileNode(ctx: ResolutionContext, file: string): Node | null {
  return ctx.getNodesInFile(file).find((n) => n.kind === 'file') ?? null;
}

export async function extensionMessageEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const entries = extensionEntries(ctx);
  const roleOf = extensionRoles(entries);
  const scopeOf = extensionScopes(entries);
  const senders: Sender[] = [];
  const listeners: Listener[] = [];
  let scanned = 0;

  for (const file of ctx.getAllFiles()) {
    if ((++scanned & 31) === 0) await onYield();
    if (!JS_FILE.test(file) || isTestPath(file) || isGeneratedFile(file)) continue;
    if (ctx.fileContains && !ctx.fileContains(file, 'sendMessage') && !ctx.fileContains(file, 'onMessage')) continue;
    const content = ctx.readFile(file);
    if (!content || (!content.includes('sendMessage') && !content.includes('onMessage'))) continue;
    const safe = stripCommentsForRegex(content, 'typescript');
    const lineOf = makeLineAt(safe, 1);
    const nodes = ctx.getNodesInFile(file);
    const fileN = nodes.find((n) => n.kind === 'file') ?? null;
    let m: RegExpExecArray | null;

    SEND.lastIndex = 0;
    while ((m = SEND.exec(safe)) !== null) {
      const open = m.index + m[0].length - 1;
      const args = argumentsAt(safe, open) ?? [];
      const api = m[2] as 'runtime' | 'tabs';
      let msgArg: string | undefined;
      if (api === 'tabs') msgArg = args[1];
      else msgArg = /^['"`]/.test(args[0] ?? '') && (args[1] ?? '').startsWith('{') ? args[1] : args[0];
      const line = lineOf(m.index);
      const source = enclosingFn(nodes, line) ?? fileN;
      if (!source) continue;
      const k = readMessage(msgArg, safe);
      senders.push({
        source,
        file,
        line,
        column: m.index - (safe.lastIndexOf('\n', m.index - 1) + 1),
        callee: `${m[1]}.${api}.sendMessage`,
        api,
        key: k?.key ?? null,
        display: k?.display ?? null,
        routes: messageRoutes(msgArg, safe),
      });
    }

    LISTEN.lastIndex = 0;
    while ((m = LISTEN.exec(safe)) !== null) {
      const open = m.index + m[0].length - 1;
      const args = argumentsAt(safe, open);
      const arg = args?.[0];
      if (!arg) continue;
      const line = lineOf(m.index);
      const name = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\s*\.\s*bind\s*\([^)]*\))?$/.exec(arg.replace(/^this\s*\./, ''));
      if (name) {
        const named = namedHandler(ctx, file, name[1]!);
        if (!named) continue;
        const handlerText = handlerTextOf(ctx, named);
        listeners.push({
          file,
          line,
          named,
          owner: null,
          startLine: named.startLine,
          endLine: named.endLine,
          guards: guardsIn(handlerText, named.startLine),
          filters: filtersIn(handlerText),
        });
        continue;
      }
      if (!/^(?:async\s*)?(?:\(|function\b|[A-Za-z_$][\w$]*\s*=>)/.test(arg)) continue;
      const argStart = safe.indexOf(arg, open);
      const close = closeParen(safe, open);
      const startLine = lineOf(argStart < 0 ? open : argStart);
      const endLine = lineOf(close < 0 ? open : close);
      listeners.push({
        file,
        line,
        named: null,
        owner: enclosingFn(nodes, line) ?? fileN,
        startLine,
        endLine,
        guards: guardsIn(arg, startLine),
        filters: filtersIn(arg),
      });
    }
  }

  const edges: Edge[] = [];
  const seen = new Set<string>();
  if (listeners.length > 0 && senders.length > 0) {
    const callsByOwner = new Map<string, Edge[]>();
    const callsOf = (owner: Node): Edge[] => {
      let hit = callsByOwner.get(owner.id);
      if (!hit) {
        hit = queries.getOutgoingEdges(owner.id, ['calls', 'instantiates']).filter((e) => e.target !== owner.id && typeof e.line === 'number');
        callsByOwner.set(owner.id, hit);
      }
      return hit;
    };
    const callsOn = (owner: Node, from: number, to: number): string[] => {
      const out: string[] = [];
      for (const e of callsOf(owner)) if (e.line! >= from && e.line! <= to && !out.includes(e.target)) out.push(e.target);
      return out;
    };
    const guardsByNode = new Map<string, Guard[]>();
    const calleeGuards = (id: string): Guard[] => {
      let hit = guardsByNode.get(id);
      if (!hit) {
        const node = queries.getNodeById(id);
        hit = node && (node.kind === 'function' || node.kind === 'method') ? guardsIn(handlerTextOf(ctx, node), node.startLine) : [];
        guardsByNode.set(id, hit);
      }
      return hit;
    };
    /** What a listener does with `key` (null: a message with no readable key). */
    const targetsFor = (l: Listener, key: string | null): string[] => {
      if (l.named) return l.guards.length === 0 || (key !== null && l.guards.some((g) => g.key === key)) ? [l.named.id] : [];
      if (!l.owner) return [];
      if (l.guards.length === 0) {
        // A guard-free inline listener hands the message on (`handleMessage(message)`):
        // a function it calls that picks message types must pick this one.
        return callsOn(l.owner, l.startLine, l.endLine).filter((t) => {
          const guards = calleeGuards(t);
          return guards.length === 0 || (key !== null && guards.some((g) => g.key === key));
        });
      }
      if (key === null) return [];
      const out: string[] = [];
      for (let i = 0; i < l.guards.length; i++) {
        if (l.guards[i]!.key !== key) continue;
        // A branch runs to the next guard on a later line; an empty one falls through to the next.
        let from = l.guards[i]!.line;
        let j = i + 1;
        for (;;) {
          while (j < l.guards.length && l.guards[j]!.line <= from) j++;
          const to = j < l.guards.length ? l.guards[j]!.line - 1 : l.endLine;
          const found = callsOn(l.owner, l.guards[i]!.line, to);
          if (found.length > 0 || j >= l.guards.length) {
            for (const t of found) if (!out.includes(t)) out.push(t);
            break;
          }
          from = l.guards[j]!.line;
        }
      }
      return out;
    };
    const roleCache = new Map<string, ExtensionRole | null>();
    const role = (file: string): ExtensionRole | null => {
      if (!roleCache.has(file)) roleCache.set(file, roleOf(file));
      return roleCache.get(file)!;
    };
    for (const s of senders) {
      const from = role(s.file);
      const reached: Array<{ target: string; listener: Listener }> = [];
      const scope = scopeOf(s.file);
      for (const l of listeners) {
        if (l.file === s.file || scopeOf(l.file) !== scope) continue;
        if ([...l.filters].some(([field, value]) => s.routes.get(field) !== value)) continue;
        const to = role(l.file);
        if (s.api === 'runtime' && to === 'content') continue;
        if (s.api === 'tabs' && to !== null && to !== 'content') continue;
        for (const target of targetsFor(l, s.key)) {
          if (target !== s.source.id && !reached.some((r) => r.target === target)) reached.push({ target, listener: l });
        }
      }
      if (reached.length === 0 || reached.length > TARGET_CAP) continue;
      for (const { target, listener } of reached) {
        const k = `${s.source.id}>${target}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const to = role(listener.file);
        edges.push({
          source: s.source.id,
          target,
          kind: 'calls',
          line: s.line,
          column: s.column,
          provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'extension-message',
            channel: 'message',
            callee: s.callee,
            ...(s.display !== null ? { event: s.display } : {}),
            ...(from && to ? { tier: `${from}→${to}` } : {}),
            registeredAt: `${listener.file}:${listener.line}`,
          },
        });
      }
    }
  }

  // Entries: each manifest entry's route runs what its script runs at the top level.
  const manifests = new Map<string, string>();
  for (const e of entries) manifests.set(`${e.file}\0extension ${e.label}`, e.manifest);
  if (manifests.size > 0) {
    const fromFile = new Map<string, string[]>();
    for (const e of edges) {
      const list = fromFile.get(e.source) ?? [];
      list.push(e.target);
      fromFile.set(e.source, list);
    }
    for (const route of ctx.getNodesByKind('route')) {
      if (!isExtensionEntryRoute(route)) continue;
      const file = fileNode(ctx, route.filePath);
      if (!file) continue;
      const targets: string[] = [];
      for (const e of queries.getOutgoingEdges(file.id, ['calls', 'instantiates', 'references'])) {
        if (e.kind === 'references' && !(e.metadata as Record<string, unknown> | undefined)?.fnRef) continue;
        if (!targets.includes(e.target)) targets.push(e.target);
      }
      for (const t of fromFile.get(file.id) ?? []) if (!targets.includes(t)) targets.push(t);
      for (const target of targets) {
        if (target === route.id || target === file.id) continue;
        const k = `${route.id}>${target}`;
        if (seen.has(k)) continue;
        seen.add(k);
        edges.push({
          source: route.id,
          target,
          kind: 'calls',
          line: 1,
          provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'extension-entry',
            entry: route.name.replace(/^extension /, ''),
            registeredAt: manifests.get(`${route.filePath}\0${route.name}`) ?? 'manifest.json',
          },
        });
      }
    }
  }
  return edges;
}
