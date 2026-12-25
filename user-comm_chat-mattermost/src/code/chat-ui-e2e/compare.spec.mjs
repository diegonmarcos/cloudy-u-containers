// The side-by-side of #2339: the approved mock, the React Native emulator screenshot and the web client at phone width, per state.
// reference/mock-*.png are the phones of slack-style-folder-system.html; reference/rn-*.png are the emulator shots of 2.40.30896647.
import {existsSync, mkdirSync, readFileSync} from 'node:fs';

import {expect, test} from '@playwright/test';

const STATES = [['tree', 'phone-1-tree'], ['channel-menu', 'phone-2-channel-menu'], ['folder-menu', 'phone-3-folder-menu'], ['details', 'phone-4-details']];

test('side by side: mock, React Native, web', async ({page}) => {
    mkdirSync('comparison', {recursive: true});
    await page.setViewportSize({width: 1240, height: 900});
    for (const [state, web] of STATES) {
        const files = [['approved mock', `reference/mock-${state}.png`], ['React Native (emulator)', `reference/rn-${state}.png`], ['web client', `shots/${web}.png`]];
        for (const [, file] of files) {
            expect(existsSync(file), file).toBe(true);
        }
        const cells = files.map(([label, file]) => `<figure style="margin:0"><figcaption>${label}</figcaption><img style="width:390px" src="data:image/png;base64,${readFileSync(file).toString('base64')}"></figure>`);
        await page.setContent(`<body style="margin:0;padding:10px;background:#777;font:14px sans-serif"><h3 style="margin:0 0 8px">${state}</h3><div style="display:flex;gap:10px;align-items:flex-start">${cells.join('')}</div></body>`);
        await page.screenshot({path: `comparison/${state}.png`, fullPage: true});
    }
});
