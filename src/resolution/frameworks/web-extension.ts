/**
 * Browser extension entry points (Chrome / Edge / Firefox WebExtensions).
 *
 * The browser starts an extension's background service worker, injects its
 * content scripts and opens its popup, options page or side panel because the
 * extension's `manifest.json` names them — no code calls them. This resolver
 * makes each one a `route` node in the script it names (`extension
 * background`, `extension popup`, `extension content script <all_urls>`), the
 * way a web framework makes a URL one, so the entry is listed where a flow
 * starts.
 *
 * The manifest is not indexed and one manifest names files in several places,
 * so the nodes come from `crossFileNodes`, which runs on every index and sync
 * and reconciles the set. What each entry runs (its script's top-level calls,
 * and the listeners it registers) is bound by the extension pass in
 * `extension-message-synthesizer.ts`, as an inline route handler is.
 */

import type { Language, Node } from '../../types';
import type { FrameworkResolver, ResolutionContext } from '../types';
import { extensionEntries, isExtensionEntryRoute } from '../web-extension';

function languageOf(file: string): Language {
  if (file.endsWith('.tsx')) return 'tsx';
  if (/\.[cm]?ts$/.test(file)) return 'typescript';
  if (file.endsWith('.jsx')) return 'jsx';
  return 'javascript';
}

export const webExtensionResolver: FrameworkResolver = {
  name: 'web-extension',
  languages: ['javascript', 'typescript', 'tsx', 'jsx'],

  detect(context: ResolutionContext): boolean {
    return extensionEntries(context).length > 0;
  },

  resolve(): null {
    return null;
  },

  crossFileNodes(context: ResolutionContext) {
    const nodes: Node[] = [];
    const made = new Set<string>();
    const now = Date.now();
    for (const entry of extensionEntries(context)) {
      const id = `route:${entry.file}:1:extension:${entry.label}`;
      if (made.has(id)) continue;
      made.add(id);
      nodes.push({
        id,
        kind: 'route',
        name: `extension ${entry.label}`,
        qualifiedName: `${entry.file}::extension:${entry.label}`,
        filePath: entry.file,
        startLine: 1,
        endLine: 1,
        startColumn: 0,
        endColumn: 0,
        language: languageOf(entry.file),
        signature: `${entry.manifest} → ${entry.role}`,
        updatedAt: now,
      });
    }
    return { kind: 'route' as const, owns: isExtensionEntryRoute, nodes, references: [] };
  },
};
