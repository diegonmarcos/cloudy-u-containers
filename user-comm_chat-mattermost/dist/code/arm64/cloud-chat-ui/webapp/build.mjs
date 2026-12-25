import {build} from 'esbuild';

// React, Redux and friends are the webapp's own (window.*), so nothing is bundled but this plugin.
await build({
    entryPoints: ['src/index.tsx'],
    bundle: true,
    minify: true,
    format: 'iife',
    target: 'es2020',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
    outfile: 'dist/main.js',
});
