"use strict";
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
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.vitePlugin = vitePlugin;
exports.webpackPlugin = webpackPlugin;
const path = __importStar(require("path"));
const NODE_MODULES_SEGMENT = path.sep + 'node_modules' + path.sep;
function resolveBundlerVersion(name) {
    try {
        return require(`${name}/package.json`).version ?? null;
    }
    catch {
        return null;
    }
}
// 32 hex chars: first 16 = Date.now() in hex (decode via parseInt(id.slice(0,16),16)), last 16 = random.
function generateBuildId() {
    const timestamp = Date.now().toString(16).padStart(16, '0');
    const random = Math.random().toString(16).slice(2).padEnd(13, '0') +
        Math.random().toString(16).slice(2).padEnd(13, '0');
    return timestamp + random.slice(0, 16);
}
// Walks an ESTree binding pattern (Identifier, ObjectPattern, ArrayPattern,
// AssignmentPattern with default, RestElement) and returns every locally-
// bound identifier name. Used to enumerate names produced by destructuring
// `export const { a, b: aliased, ...rest } = ...` / `export const [a, b] = ...`,
// which the simple `id.type === 'Identifier'` check misses.
function collectPatternIdentifiers(pattern) {
    const out = [];
    const visit = (n) => {
        if (!n)
            return;
        switch (n.type) {
            case 'Identifier':
                if (n.name)
                    out.push(n.name);
                return;
            case 'ObjectPattern':
                for (const prop of n.properties || []) {
                    if (prop.type === 'Property')
                        visit(prop.value);
                    else if (prop.type === 'RestElement')
                        visit(prop.argument);
                }
                return;
            case 'ArrayPattern':
                for (const el of n.elements || [])
                    visit(el);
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
function isBarePackageSpecifier(from) {
    if (!from)
        return false;
    if (path.isAbsolute(from))
        return false;
    if (from.startsWith('.'))
        return false;
    // Schemes like virtual:, node:, http:, vite: — not npm packages.
    // Scoped packages (@org/pkg) are kept.
    if (!from.startsWith('@') && from.split(path.sep)[0].includes(':'))
        return false;
    return true;
}
// '@scope/pkg/sub/path' -> '@scope/pkg' ; 'lodash/fp' -> 'lodash' ; 'react' -> 'react'.
// Subpath-aware so `@heroicons/react/20/solid` and `@heroicons/react/24/outline`
// project onto the same package name in the emitted output.
function bareName(specifier) {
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
function classify(from, resolvedFrom) {
    if (isBarePackageSpecifier(from)) {
        return { type: 'module', source: bareName(from) };
    }
    return { type: 'src', source: resolvedFrom ?? from };
}
function emitImport(e) {
    const { type, source } = classify(e.from, e.resolvedFrom);
    return { type, source, imported: e.imported, local: e.local };
}
function emitPassThrough(e) {
    const { type, source } = classify(e.from ?? '', e.resolvedFrom ?? null);
    return { type, source, originalName: e.originalName, exportedAs: e.exportedAs, kind: e.kind };
}
// =====================================================================
// Vite / Rollup — walks each module's AST from `moduleParsed`.
// =====================================================================
function vitePlugin(options = {}) {
    const outFile = options.outFile ?? 'enriched-stats.json';
    const analysisByModule = new Map();
    return {
        name: 'enriched-stats',
        async moduleParsed(info) {
            if (!path.isAbsolute(info.id))
                return;
            if (info.id.includes(NODE_MODULES_SEGMENT))
                return;
            const ast = info.ast;
            if (!ast || !ast.body)
                return;
            const imports = [];
            const importedLocals = new Map();
            const directReExports = [];
            // One local binding can be re-exported under multiple aliases in the
            // same `export { ... }` (e.g. `export { X, X as Y }` in a barrel file),
            // so the value is a Set of aliases — not a single string. Using a Map
            // here would silently drop every alias except the last visited.
            const locallyExported = new Map();
            const addLocallyExported = (local, exportedAs) => {
                let set = locallyExported.get(local);
                if (!set) {
                    set = new Set();
                    locallyExported.set(local, set);
                }
                set.add(exportedAs);
            };
            const declaredExports = [];
            let defaultExport = null;
            const uses = new Set();
            const walk = (node) => {
                if (!node || typeof node !== 'object')
                    return;
                if (Array.isArray(node)) {
                    for (const n of node)
                        walk(n);
                    return;
                }
                if (node.type === 'Identifier' && node.name)
                    uses.add(node.name);
                for (const key of Object.keys(node)) {
                    if (key === 'type' || key === 'loc' || key === 'start' || key === 'end' || key === 'range')
                        continue;
                    walk(node[key]);
                }
            };
            for (const node of ast.body) {
                if (node.type === 'ImportDeclaration') {
                    const from = node.source.value;
                    for (const spec of node.specifiers || []) {
                        let imported;
                        if (spec.type === 'ImportDefaultSpecifier')
                            imported = 'default';
                        else if (spec.type === 'ImportNamespaceSpecifier')
                            imported = '*';
                        else
                            imported = spec.imported.name ?? spec.imported.value;
                        const local = spec.local.name;
                        imports.push({ from, resolvedFrom: null, imported, local });
                        importedLocals.set(local, { source: from, imported });
                    }
                }
                else if (node.type === 'ExportNamedDeclaration' && node.source) {
                    const from = node.source.value;
                    for (const spec of node.specifiers || []) {
                        directReExports.push({
                            from,
                            originalName: spec.local.name ?? spec.local.value,
                            exportedAs: spec.exported.name ?? spec.exported.value,
                            kind: 'direct',
                        });
                    }
                }
                else if (node.type === 'ExportAllDeclaration') {
                    directReExports.push({
                        from: node.source.value,
                        originalName: '*',
                        exportedAs: node.exported ? (node.exported.name ?? node.exported.value) : '*',
                        kind: 'star',
                    });
                }
                else if (node.type === 'ExportNamedDeclaration' && !node.source) {
                    for (const spec of node.specifiers || []) {
                        addLocallyExported(spec.local.name ?? spec.local.value, spec.exported.name ?? spec.exported.value);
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
                        }
                        else if (node.declaration.id?.name) {
                            declaredExports.push({
                                exportedAs: node.declaration.id.name,
                                originalName: node.declaration.id.name,
                                kind: 'declaration',
                            });
                        }
                        walk(node.declaration);
                    }
                }
                else if (node.type === 'ExportDefaultDeclaration') {
                    if (node.declaration.type === 'Identifier') {
                        const name = node.declaration.name;
                        if (importedLocals.has(name)) {
                            addLocallyExported(name, 'default');
                        }
                        else {
                            defaultExport = { exportedAs: 'default', originalName: name, kind: 'default' };
                        }
                    }
                    else {
                        defaultExport = {
                            exportedAs: 'default',
                            originalName: node.declaration.id?.name ?? null,
                            kind: 'default',
                        };
                        walk(node.declaration);
                    }
                }
                else {
                    walk(node);
                }
            }
            const splitPassThrough = [];
            const passThroughLocals = new Set();
            for (const [local, { source, imported }] of importedLocals) {
                const aliases = locallyExported.get(local);
                if (!aliases)
                    continue;
                if (uses.has(local))
                    continue;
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
            const nonPassThroughExports = [...declaredExports];
            if (defaultExport)
                nonPassThroughExports.push(defaultExport);
            for (const [local, aliases] of locallyExported) {
                if (passThroughLocals.has(local))
                    continue;
                for (const exportedAs of aliases) {
                    if (exportedAs === 'default' && importedLocals.has(local)) {
                        nonPassThroughExports.push({ exportedAs: 'default', originalName: local, kind: 'default' });
                    }
                    else {
                        nonPassThroughExports.push({ exportedAs, originalName: local, kind: 'local' });
                    }
                }
            }
            const passThroughExports = [...directReExports, ...splitPassThrough];
            // Resolve raw specifiers to absolute ids using Rollup's resolver.
            const resolve = async (entries) => {
                for (const e of entries) {
                    if (typeof e.from !== 'string' || !e.from) {
                        e.resolvedFrom = null;
                        continue;
                    }
                    try {
                        const r = await this.resolve(e.from, info.id);
                        e.resolvedFrom = r ? r.id : null;
                    }
                    catch {
                        e.resolvedFrom = null;
                    }
                }
            };
            await resolve(imports);
            await resolve(passThroughExports);
            analysisByModule.set(info.id, { imports, passThroughExports, nonPassThroughExports });
        },
        generateBundle() {
            const modules = [];
            for (const id of this.getModuleIds()) {
                const a = analysisByModule.get(id);
                if (!a)
                    continue;
                if (!a.imports.length && !a.passThroughExports.length && !a.nonPassThroughExports.length)
                    continue;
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
function webpackPlugin(options = {}) {
    const outFile = options.outFile ?? 'enriched-stats.json';
    return {
        apply(compiler) {
            compiler.hooks.thisCompilation.tap('EnrichedStatsPlugin', (compilation) => {
                compilation.hooks.afterOptimizeDependencies.tap('EnrichedStatsPlugin', (modules) => {
                    const { moduleGraph } = compilation;
                    const out = [];
                    for (const m of modules) {
                        if (!m.resource)
                            continue;
                        const id = m.resource;
                        if (!path.isAbsolute(id))
                            continue;
                        if (id.includes(NODE_MODULES_SEGMENT))
                            continue;
                        const imports = [];
                        const passThroughExports = [];
                        const nonPassThroughExports = [];
                        const importSeen = new Set();
                        for (const dep of m.dependencies ?? []) {
                            const cname = dep?.constructor?.name;
                            const target = moduleGraph.getModule(dep);
                            const resolvedFrom = target?.resource ?? null;
                            const from = (dep.request ?? dep.userRequest ?? '');
                            if (cname === 'HarmonyImportSpecifierDependency') {
                                const imported = (Array.isArray(dep.ids) && dep.ids[0]) || dep.name || '';
                                const local = dep.name ?? imported;
                                const key = `${from}|${imported}|${local}`;
                                if (importSeen.has(key))
                                    continue;
                                importSeen.add(key);
                                imports.push({ from, resolvedFrom, imported, local });
                            }
                            else if (cname === 'HarmonyExportImportedSpecifierDependency') {
                                // Webpack merges `export { X } from 'y'`, the split pattern
                                // (`import { X }; export { X };`), bare `export * from 'y'`,
                                // and namespace re-exports (`export * as ns from 'y'`) all
                                // into this class. `dep.ids` is the property path into the
                                // upstream — empty array means "the whole namespace", which
                                // is the namespace-export shape. `dep.name` is the local
                                // alias (undefined for bare star).
                                const ids = Array.isArray(dep.ids) ? dep.ids : [];
                                const namespaceExport = ids.length === 0;
                                const exportedAs = dep.name ?? '*';
                                const originalName = namespaceExport ? '*' : ids[0];
                                passThroughExports.push({
                                    from,
                                    resolvedFrom,
                                    originalName,
                                    exportedAs,
                                    kind: namespaceExport ? 'star' : 'direct',
                                });
                            }
                            else if (cname === 'HarmonyExportSpecifierDependency') {
                                nonPassThroughExports.push({
                                    exportedAs: dep.name,
                                    originalName: dep.id ?? dep.name,
                                    kind: 'local',
                                });
                            }
                            else if (cname === 'HarmonyExportExpressionDependency') {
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
                    const RawSource = compiler.webpack?.sources?.RawSource ??
                        // eslint-disable-next-line @typescript-eslint/no-var-requires
                        require('webpack-sources').RawSource;
                    const bundler = {
                        name: 'webpack',
                        version: compiler.webpack?.version ?? resolveBundlerVersion('webpack'),
                    };
                    compilation.emitAsset(outFile, new RawSource(JSON.stringify({ buildId: generateBuildId(), bundler, modules: out }, null, 2)));
                });
            });
        },
    };
}
