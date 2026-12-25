// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/test/overlay.test.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// The full pages and browser history: Back closes the top page, a stale entry of an earlier load closes all, and leaving every page
// runs what follows only once history has gone back.
import {closeAll, onPop, openPage, topPage} from '../src/ui/overlay';

describe('pages over the web client', () => {
    let entries: any[];
    let listener: any;
    beforeEach(() => {
        jest.useFakeTimers();
        entries = [{c3pages: ['from-an-earlier-load']}];
        (global as any).window = {
            React: {},
            addEventListener: (_: string, fn: any) => {
                listener = fn;
            },
            history: {
                get state() {
                    return entries[entries.length - 1];
                },
                pushState: (s: any) => entries.push(s),
                go: (n: number) => entries.splice(entries.length + n),
            },
        };
        onPop(null);
    });

    it('closes what the entry gone back to does not name', () => {
        openPage({kind: 'servers'});
        openPage({kind: 'profile'});
        entries.pop();
        onPop(entries[entries.length - 1]);
        expect(topPage()).toEqual({kind: 'servers'});
        entries.pop();
        onPop(entries[0]);
        expect(topPage()).toBeUndefined();
    });

    it('navigates only after history went back', () => {
        openPage({kind: 'profile'});
        const then = jest.fn();
        closeAll(then);
        expect(entries).toHaveLength(1);
        expect(then).not.toHaveBeenCalled();
        listener();
        jest.runAllTimers();
        expect(then).toHaveBeenCalled();
    });
});
