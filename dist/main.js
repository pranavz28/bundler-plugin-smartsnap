"use strict";
/**
 * Drop-in plugins that emit `enriched-stats.json` describing, per module:
 *   imports                — every imported symbol + its source specifier
 *   passThroughExports     — imports that get re-exported without being used
 *   nonPassThroughExports  — everything else that this module exports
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.vitePlugin = vitePlugin;
exports.webpackPlugin = webpackPlugin;
// =====================================================================
// Vite / Rollup — walks each module's AST from `moduleParsed`.
// =====================================================================
function vitePlugin(options = {}) {
    const outFile = options.outFile ?? 'enriched-stats.json';
    const analysisByModule = new Map();
    return {
        name: 'enriched-stats',
        async moduleParsed(info) {
            const ast = info.ast;
            if (!ast || !ast.body)
                return;
            const imports = [];
            const importedLocals = new Map();
            const directReExports = [];
            const locallyExported = new Map();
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
                        locallyExported.set(spec.local.name ?? spec.local.value, spec.exported.name ?? spec.exported.value);
                    }
                    if (node.declaration) {
                        if (node.declaration.type === 'VariableDeclaration') {
                            for (const d of node.declaration.declarations || []) {
                                if (d.id?.type === 'Identifier') {
                                    declaredExports.push({
                                        exportedAs: d.id.name,
                                        originalName: d.id.name,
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
                            locallyExported.set(name, 'default');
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
                if (!locallyExported.has(local))
                    continue;
                if (uses.has(local))
                    continue;
                splitPassThrough.push({
                    from: source,
                    originalName: imported,
                    exportedAs: locallyExported.get(local),
                    kind: 'split',
                });
                passThroughLocals.add(local);
            }
            const nonPassThroughExports = [...declaredExports];
            if (defaultExport)
                nonPassThroughExports.push(defaultExport);
            for (const [local, exportedAs] of locallyExported) {
                if (passThroughLocals.has(local))
                    continue;
                if (exportedAs === 'default' && importedLocals.has(local)) {
                    nonPassThroughExports.push({ exportedAs: 'default', originalName: local, kind: 'default' });
                }
                else {
                    nonPassThroughExports.push({ exportedAs, originalName: local, kind: 'local' });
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
                modules.push({ id, ...a });
            }
            this.emitFile({
                type: 'asset',
                fileName: outFile,
                source: JSON.stringify({ modules }, null, 2),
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
                                // Webpack merges `export { X } from 'y'` and the split
                                // pattern (`import { X }; export { X };`) into this class
                                // during dependency optimization. Either way → pass-through.
                                const exportedAs = dep.name ?? '*';
                                const originalName = (Array.isArray(dep.ids) && dep.ids[0]) || dep.name || '*';
                                passThroughExports.push({
                                    from,
                                    resolvedFrom,
                                    originalName,
                                    exportedAs,
                                    kind: dep.name ? 'direct' : 'star',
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
                            out.push({ id, imports, passThroughExports, nonPassThroughExports });
                        }
                    }
                    const RawSource = compiler.webpack?.sources?.RawSource ??
                        // eslint-disable-next-line @typescript-eslint/no-var-requires
                        require('webpack-sources').RawSource;
                    compilation.emitAsset(outFile, new RawSource(JSON.stringify({ modules: out }, null, 2)));
                });
            });
        },
    };
}
