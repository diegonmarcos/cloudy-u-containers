// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/test/menu.test.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2321 #2322 the sheet: opening pushes one history entry, closing removes it, a Back closes it.

import {closeSheet, openSheet} from '../src/ui/menu';

describe('the menu sheet', () => {
    let entries: any[];
    beforeEach(() => {
        (global as any).window = undefined;
        entries = [{}];
        (global as any).window = {
            React: {},
            history: {
                get state() {
                    return entries[entries.length - 1];
                },
                pushState: (s: any) => entries.push(s),
                back: () => entries.pop(),
            },
        };
    });
    const sheet = {title: 't', tile: '#', items: [], x: 0, y: 0};

    it('adds one history entry however often it is opened, and removes it on close', () => {
        openSheet(sheet);
        openSheet(sheet);
        expect(entries).toHaveLength(2);
        closeSheet();
        expect(entries).toHaveLength(1);
    });

    it('does not go back again when Back itself closed it', () => {
        openSheet(sheet);
        entries.pop();
        closeSheet(true);
        expect(entries).toHaveLength(1);
    });
});
