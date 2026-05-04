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
// 32 hex chars: first 16 = Date.now() in hex (decode via parseInt(id.slice(0,16),16)), last 16 = random.
function generateBuildId() {
    const timestamp = Date.now().toString(16).padStart(16, '0');
    const random = Math.random().toString(16).slice(2).padEnd(13, '0') +
        Math.random().toString(16).slice(2).padEnd(13, '0');
    return timestamp + random.slice(0, 16);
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
// =====================================================================
// Vite / Rollup — walks each module's AST from `moduleParsed`.
// =====================================================================
function vitePlugin(options = {}) {
    const outFile = options.outFile ?? 'enriched-stats.json';
    const analysisByModule = new Map();
    const packageMapping = new Map();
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
            for (const imp of imports) {
                if (!imp.resolvedFrom || !imp.resolvedFrom.includes(NODE_MODULES_SEGMENT))
                    continue;
                if (!isBarePackageSpecifier(imp.from))
                    continue;
                let set = packageMapping.get(imp.from);
                if (!set) {
                    set = new Set();
                    packageMapping.set(imp.from, set);
                }
                set.add(imp.imported);
            }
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
            const package_mapping = {};
            for (const [from, set] of packageMapping)
                package_mapping[from] = [...set];
            this.emitFile({
                type: 'asset',
                fileName: outFile,
                source: JSON.stringify({ buildId: generateBuildId(), modules, package_mapping }, null, 2),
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
                    const packageMapping = new Map();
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
                                if (resolvedFrom &&
                                    resolvedFrom.includes(NODE_MODULES_SEGMENT) &&
                                    isBarePackageSpecifier(from)) {
                                    let set = packageMapping.get(from);
                                    if (!set) {
                                        set = new Set();
                                        packageMapping.set(from, set);
                                    }
                                    set.add(imported);
                                }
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
                    const package_mapping = {};
                    for (const [from, set] of packageMapping)
                        package_mapping[from] = [...set];
                    const RawSource = compiler.webpack?.sources?.RawSource ??
                        // eslint-disable-next-line @typescript-eslint/no-var-requires
                        require('webpack-sources').RawSource;
                    compilation.emitAsset(outFile, new RawSource(JSON.stringify({ buildId: generateBuildId(), modules: out, package_mapping }, null, 2)));
                });
            });
        },
    };
}
