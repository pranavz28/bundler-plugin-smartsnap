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
interface Options {
    /** File name, emitted as a bundle asset alongside the rest of the build. */
    outFile?: string;
}
export declare function vitePlugin(options?: Options): {
    name: string;
    moduleParsed(this: any, info: any): Promise<void>;
    generateBundle(this: any): void;
};
export declare function webpackPlugin(options?: Options): {
    apply(compiler: any): void;
};
export {};
