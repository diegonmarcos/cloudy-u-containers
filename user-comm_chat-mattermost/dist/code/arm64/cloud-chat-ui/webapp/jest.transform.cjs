const {transformSync} = require('esbuild');

module.exports = {
    process: (source, path) => ({
        code: transformSync(source, {loader: path.endsWith('x') ? 'tsx' : 'ts', format: 'cjs', jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment'}).code,
    }),
};
