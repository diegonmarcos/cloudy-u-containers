// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/jest.transform.cjs
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

const {transformSync} = require('esbuild');

module.exports = {
    process: (source, path) => ({
        code: transformSync(source, {loader: path.endsWith('x') ? 'tsx' : 'ts', format: 'cjs', jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment'}).code,
    }),
};
