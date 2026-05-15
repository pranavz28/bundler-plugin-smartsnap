/**
 * Drop-in plugins that emit `enriched-stats.json` describing, per module:
 *   imports                — every imported symbol + its source specifier
 *   passThroughExports     — imports that get re-exported without being used
 *   nonPassThroughExports  — everything else that this module exports
 *
 * Each `imports[i]` and `passThroughExports[i]` is self-describing:
 *   { type: 'src',    source: <absolute file path>, ... }
 *   { type: 'module', source: <bare package name>,  ... }
 *
 * Subpath specifiers like `@heroicons/react/20/solid` collapse onto their
 * package root (`@heroicons/react`), so a single dependency vertex covers
 * every entry-point of the package downstream.
 *
 * Usage inside a Storybook config:
 *
 *   viteFinal: (config) => {
 *     config.plugins.push(vitePlugin());
 *     return config;
 *   }
 *
 *   webpackFinal: (config) => {
 *     config.plugins.push(webpackPlugin());
 *     return config;
 *   }
 *
 * No extra deps. Each plugin uses its bundler's native parsed graph.
 */

import * as path from 'path';

const NODE_MODULES_SEGMENT = path.sep + 'node_modules' + path.sep;

function resolveBundlerVersion(name: string): string | null {
  try {
    return require(`${name}/package.json`).version ?? null;
  } catch {
    return null;
  }
}

// 32 hex chars: first 16 = Date.now() in hex (decode via parseInt(id.slice(0,16),16)), last 16 = random.
function generateBuildId(): string {
  const timestamp = Date.now().toString(16).padStart(16, '0');
  const random =
    Math.random().toString(16).slice(2).padEnd(13, '0') +
    Math.random().toString(16).slice(2).padEnd(13, '0');
  return timestamp + random.slice(0, 16);
}

// Walks an ESTree binding pattern (Identifier, ObjectPattern, ArrayPattern,
// AssignmentPattern with default, RestElement) and returns every locally-
// bound identifier name. Used to enumerate names produced by destructuring
// `export const { a, b: aliased, ...rest } = ...` / `export const [a, b] = ...`,
// which the simple `id.type === 'Identifier'` check misses.
function collectPatternIdentifiers(pattern: any): string[] {
  const out: string[] = [];
  const visit = (n: any): void => {
    if (!n) return;
    switch (n.type) {
      case 'Identifier':
        if (n.name) out.push(n.name);
        return;
      case 'ObjectPattern':
        for (const prop of n.properties || []) {
          if (prop.type === 'Property') visit(prop.value);
          else if (prop.type === 'RestElement') visit(prop.argument);
        }
        return;
      case 'ArrayPattern':
        for (const el of n.elements || []) visit(el);
        return;
      case 'AssignmentPattern':
        visit(n.left);
        return;
      case 'RestElement':
        visit(n.argument);
        return;
    }
  };
  visit(pattern);
  return out;
}

function isBarePackageSpecifier(from: string): boolean {
  if (!from) return false;
  if (path.isAbsolute(from)) return false;
  if (from.startsWith('.')) return false;
  // Schemes like virtual:, node:, http:, vite: — not npm packages.
  // Scoped packages (@org/pkg) are kept.
  if (!from.startsWith('@') && from.split(path.sep)[0].includes(':')) return false;
  return true;
}

// '@scope/pkg/sub/path' -> '@scope/pkg' ; 'lodash/fp' -> 'lodash' ; 'react' -> 'react'.
// Subpath-aware so `@heroicons/react/20/solid` and `@heroicons/react/24/outline`
// project onto the same package name in the emitted output.
function bareName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const idx = specifier.indexOf('/');
  return idx === -1 ? specifier : specifier.slice(0, idx);
}

// Self-describing classification of one import / pass-through entry. Produces
// the public `type` + `source` pair: 'module' carries the bare package name;
// 'src' carries the resolved absolute path of the source file (or `from` as a
// last-resort fallback when resolution failed).
function classify(from: string, resolvedFrom: string | null):
  { type: 'src' | 'module'; source: string } {
  if (isBarePackageSpecifier(from)) {
    return { type: 'module', source: bareName(from) };
  }
  return { type: 'src', source: resolvedFrom ?? from };
}

interface Options {
  /** File name, emitted as a bundle asset alongside the rest of the build. */
  outFile?: string;
}

interface ImportEntry {
  from: string;
  resolvedFrom: string | null;
  imported: string;
  local: string;
}

interface ExportEntry {
  from?: string;
  resolvedFrom?: string | null;
  originalName: string | null;
  exportedAs: string;
  kind: 'direct' | 'star' | 'split' | 'declaration' | 'default' | 'local';
}

// Public output shapes — this is what consumers see in `enriched-stats.json`.
interface ImportOut {
  type: 'src' | 'module';
  source: string;
  imported: string;
  local: string;
}

interface PassThroughOut {
  type: 'src' | 'module';
  source: string;
  originalName: string | null;
  exportedAs: string;
  kind: ExportEntry['kind'];
}

function emitImport(e: ImportEntry): ImportOut {
  const { type, source } = classify(e.from, e.resolvedFrom);
  return { type, source, imported: e.imported, local: e.local };
}

function emitPassThrough(e: ExportEntry): PassThroughOut {
  const { type, source } = classify(e.from ?? '', e.resolvedFrom ?? null);
  return { type, source, originalName: e.originalName, exportedAs: e.exportedAs, kind: e.kind };
}

// =====================================================================
// Vite / Rollup — walks each module's AST from `moduleParsed`.
// =====================================================================

export function vitePlugin(options: Options = {}) {
  const outFile = options.outFile ?? 'enriched-stats.json';
  const analysisByModule = new Map<
    string,
    { imports: ImportEntry[]; passThroughExports: ExportEntry[]; nonPassThroughExports: ExportEntry[] }
  >();

  return {
    name: 'enriched-stats',

    async moduleParsed(this: any, info: any) {
      if (!path.isAbsolute(info.id)) return;
      if (info.id.includes(NODE_MODULES_SEGMENT)) return;
      const ast = info.ast;
      if (!ast || !ast.body) return;

      const imports: ImportEntry[] = [];
      const importedLocals = new Map<string, { source: string; imported: string }>();
      const directReExports: ExportEntry[] = [];
      // One local binding can be re-exported under multiple aliases in the
      // same `export { ... }` (e.g. `export { X, X as Y }` in a barrel file),
      // so the value is a Set of aliases — not a single string. Using a Map
      // here would silently drop every alias except the last visited.
      const locallyExported = new Map<string, Set<string>>();
      const addLocallyExported = (local: string, exportedAs: string) => {
        let set = locallyExported.get(local);
        if (!set) { set = new Set(); locallyExported.set(local, set); }
        set.add(exportedAs);
      };
      const declaredExports: ExportEntry[] = [];
      let defaultExport: ExportEntry | null = null;
      const uses = new Set<string>();

      const walk = (node: any) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { for (const n of node) walk(n); return; }
        if (node.type === 'Identifier' && node.name) uses.add(node.name);
        for (const key of Object.keys(node)) {
          if (key === 'type' || key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
          walk(node[key]);
        }
      };

      for (const node of ast.body) {
        if (node.type === 'ImportDeclaration') {
          const from = node.source.value;
          for (const spec of node.specifiers || []) {
            let imported: string;
            if (spec.type === 'ImportDefaultSpecifier') imported = 'default';
            else if (spec.type === 'ImportNamespaceSpecifier') imported = '*';
            else imported = spec.imported.name ?? spec.imported.value;
            const local = spec.local.name;
            imports.push({ from, resolvedFrom: null, imported, local });
            importedLocals.set(local, { source: from, imported });
          }
        } else if (node.type === 'ExportNamedDeclaration' && node.source) {
          const from = node.source.value;
          for (const spec of node.specifiers || []) {
            directReExports.push({
              from,
              originalName: spec.local.name ?? spec.local.value,
              exportedAs: spec.exported.name ?? spec.exported.value,
              kind: 'direct',
            });
          }
        } else if (node.type === 'ExportAllDeclaration') {
          directReExports.push({
            from: node.source.value,
            originalName: '*',
            exportedAs: node.exported ? (node.exported.name ?? node.exported.value) : '*',
            kind: 'star',
          });
        } else if (node.type === 'ExportNamedDeclaration' && !node.source) {
          for (const spec of node.specifiers || []) {
            addLocallyExported(
              spec.local.name ?? spec.local.value,
              spec.exported.name ?? spec.exported.value,
            );
          }
          if (node.declaration) {
            if (node.declaration.type === 'VariableDeclaration') {
              for (const d of node.declaration.declarations || []) {
                // Handles plain `export const X = ...`, destructuring
                // `export const { a, b: aliased, ...rest } = ...`, and
                // array patterns `export const [a, b] = ...` — anywhere
                // a binding name appears in the declarator's id.
                for (const name of collectPatternIdentifiers(d.id)) {
                  declaredExports.push({
                    exportedAs: name,
                    originalName: name,
                    kind: 'declaration',
                  });
                }
              }
            } else if (node.declaration.id?.name) {
              declaredExports.push({
                exportedAs: node.declaration.id.name,
                originalName: node.declaration.id.name,
                kind: 'declaration',
              });
            }
            walk(node.declaration);
          }
        } else if (node.type === 'ExportDefaultDeclaration') {
          if (node.declaration.type === 'Identifier') {
            const name = node.declaration.name;
            if (importedLocals.has(name)) {
              addLocallyExported(name, 'default');
            } else {
              defaultExport = { exportedAs: 'default', originalName: name, kind: 'default' };
            }
          } else {
            defaultExport = {
              exportedAs: 'default',
              originalName: node.declaration.id?.name ?? null,
              kind: 'default',
            };
            walk(node.declaration);
          }
        } else {
          walk(node);
        }
      }

      const splitPassThrough: ExportEntry[] = [];
      const passThroughLocals = new Set<string>();
      for (const [local, { source, imported }] of importedLocals) {
        const aliases = locallyExported.get(local);
        if (!aliases) continue;
        if (uses.has(local)) continue;
        for (const exportedAs of aliases) {
          splitPassThrough.push({
            from: source,
            originalName: imported,
            exportedAs,
            kind: 'split',
          });
        }
        passThroughLocals.add(local);
      }

      const nonPassThroughExports: ExportEntry[] = [...declaredExports];
      if (defaultExport) nonPassThroughExports.push(defaultExport);
      for (const [local, aliases] of locallyExported) {
        if (passThroughLocals.has(local)) continue;
        for (const exportedAs of aliases) {
          if (exportedAs === 'default' && importedLocals.has(local)) {
            nonPassThroughExports.push({ exportedAs: 'default', originalName: local, kind: 'default' });
          } else {
            nonPassThroughExports.push({ exportedAs, originalName: local, kind: 'local' });
          }
        }
      }

      const passThroughExports = [...directReExports, ...splitPassThrough];

      // Resolve raw specifiers to absolute ids using Rollup's resolver.
      const resolve = async (entries: Array<{ from?: string; resolvedFrom?: string | null }>) => {
        for (const e of entries) {
          if (typeof e.from !== 'string' || !e.from) { e.resolvedFrom = null; continue; }
          try {
            const r = await this.resolve(e.from, info.id);
            e.resolvedFrom = r ? r.id : null;
          } catch {
            e.resolvedFrom = null;
          }
        }
      };
      await resolve(imports);
      await resolve(passThroughExports);

      analysisByModule.set(info.id, { imports, passThroughExports, nonPassThroughExports });
    },

    generateBundle(this: any) {
      const modules: any[] = [];
      for (const id of this.getModuleIds()) {
        const a = analysisByModule.get(id);
        if (!a) continue;
        if (!a.imports.length && !a.passThroughExports.length && !a.nonPassThroughExports.length) continue;
        modules.push({
          id,
          imports: a.imports.map(emitImport),
          passThroughExports: a.passThroughExports.map(emitPassThrough),
          nonPassThroughExports: a.nonPassThroughExports,
        });
      }
      const bundler = { name: 'vite', version: resolveBundlerVersion('vite') };
      this.emitFile({
        type: 'asset',
        fileName: outFile,
        source: JSON.stringify({ buildId: generateBuildId(), bundler, modules }, null, 2),
      });
    },
  };
}

// =====================================================================
// Webpack — walks each module's dependency list from the ModuleGraph.
// No source parsing: Webpack already has every import/export classified
// as a typed `*Dependency` subclass.
// =====================================================================

export function webpackPlugin(options: Options = {}) {
  const outFile = options.outFile ?? 'enriched-stats.json';

  return {
    apply(compiler: any) {
      compiler.hooks.thisCompilation.tap('EnrichedStatsPlugin', (compilation: any) => {
        compilation.hooks.afterOptimizeDependencies.tap(
          'EnrichedStatsPlugin',
          (modules: Iterable<any>) => {
            const { moduleGraph } = compilation;
            const out: any[] = [];

            for (const m of modules) {
              if (!m.resource) continue;
              const id = m.resource as string;
              if (!path.isAbsolute(id)) continue;
              if (id.includes(NODE_MODULES_SEGMENT)) continue;

              const imports: ImportEntry[] = [];
              const passThroughExports: ExportEntry[] = [];
              const nonPassThroughExports: ExportEntry[] = [];
              const importSeen = new Set<string>();

              for (const dep of m.dependencies ?? []) {
                const cname = dep?.constructor?.name;
                const target = moduleGraph.getModule(dep);
                const resolvedFrom = target?.resource ?? null;
                const from = (dep.request ?? dep.userRequest ?? '') as string;

                if (cname === 'HarmonyImportSpecifierDependency') {
                  const imported: string =
                    (Array.isArray(dep.ids) && dep.ids[0]) || dep.name || '';
                  const local: string = dep.name ?? imported;
                  const key = `${from}|${imported}|${local}`;
                  if (importSeen.has(key)) continue;
                  importSeen.add(key);
                  imports.push({ from, resolvedFrom, imported, local });
                } else if (cname === 'HarmonyExportImportedSpecifierDependency') {
                  // Webpack merges `export { X } from 'y'`, the split pattern
                  // (`import { X }; export { X };`), bare `export * from 'y'`,
                  // and namespace re-exports (`export * as ns from 'y'`) all
                  // into this class. `dep.ids` is the property path into the
                  // upstream — empty array means "the whole namespace", which
                  // is the namespace-export shape. `dep.name` is the local
                  // alias (undefined for bare star).
                  const ids = Array.isArray(dep.ids) ? dep.ids : [];
                  const namespaceExport = ids.length === 0;
                  const exportedAs: string = dep.name ?? '*';
                  const originalName: string = namespaceExport ? '*' : ids[0];
                  passThroughExports.push({
                    from,
                    resolvedFrom,
                    originalName,
                    exportedAs,
                    kind: namespaceExport ? 'star' : 'direct',
                  });
                } else if (cname === 'HarmonyExportSpecifierDependency') {
                  nonPassThroughExports.push({
                    exportedAs: dep.name,
                    originalName: dep.id ?? dep.name,
                    kind: 'local',
                  });
                } else if (cname === 'HarmonyExportExpressionDependency') {
                  nonPassThroughExports.push({
                    exportedAs: 'default',
                    originalName: null,
                    kind: 'default',
                  });
                }
              }

              if (imports.length || passThroughExports.length || nonPassThroughExports.length) {
                out.push({
                  id,
                  imports: imports.map(emitImport),
                  passThroughExports: passThroughExports.map(emitPassThrough),
                  nonPassThroughExports,
                });
              }
            }

            const RawSource =
              compiler.webpack?.sources?.RawSource ??
              // eslint-disable-next-line @typescript-eslint/no-var-requires
              require('webpack-sources').RawSource;
            const bundler = {
              name: 'webpack',
              version: compiler.webpack?.version ?? resolveBundlerVersion('webpack'),
            };
            compilation.emitAsset(
              outFile,
              new RawSource(
                JSON.stringify({ buildId: generateBuildId(), bundler, modules: out }, null, 2),
              ),
            );
          },
        );
      });
    },
  };
}
