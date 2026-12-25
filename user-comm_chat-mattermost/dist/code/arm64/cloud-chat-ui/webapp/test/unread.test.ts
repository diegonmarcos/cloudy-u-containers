// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/test/unread.test.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2405 the Stats figures are the sidebar's unread counts, by folder; and #2082 the group headings of the sidebar.

import {groupCategories} from '../src/lib/grouped';
import {buildGroupMarker} from '../src/lib/group';
import {unreadGroups} from '../src/lib/unread';

import type {CategoryData} from '../src/lib/types';

const tree = {version: 1, nodes: [{id: 'c3', label: 'C3', children: [{id: 'stores', label: 'C3-STORES', members: [{prefix: 'c3-stores-'}]}]}]};
const ch = (id: string, purpose = '') => ({id, name: id, displayName: id, type: 'O', purpose});
const category = (type: string, ids: string[], unread: Record<string, number>, muted: string[] = [], mentions: Record<string, number> = {}): CategoryData => ({
    category: {id: type, type, displayName: type},
    sortedChannels: ids.map((i) => ch(i)),
    unreadIds: new Set(Object.keys(unread)),
    unreadCounts: new Map(Object.entries(unread)),
    mentionCounts: new Map(Object.entries(mentions)),
    mutedIds: new Set(muted),
});

describe('unread stats', () => {
    it('counts exactly the unread of the sidebar, by folder, largest first', () => {
        const groups = unreadGroups([
            category('custom', ['c3-stores-a', 'c3-stores-b', 'c3-stores-read'], {'c3-stores-a': 2, 'c3-stores-b': 5}),
            category('channels', ['other', 'quiet'], {other: 1, quiet: 9}, ['quiet']),
            category('favorites', ['c3-stores-a'], {'c3-stores-a': 2}),
        ], tree, new Map());
        expect(groups.map((g) => [g.label, g.count, g.kind])).toEqual([['C3 › C3-STORES', 7, 'folder'], ['channels', 1, 'category']]);
        expect(groups[0].channels.map((c) => [c.id, c.count])).toEqual([['c3-stores-b', 5], ['c3-stores-a', 2]]);
    });

    it('follows a channel moved to a folder', () => {
        expect(unreadGroups([category('channels', ['other'], {other: 3})], tree, new Map([['other', 'c3']]))[0]).toMatchObject({id: 'c3', label: 'C3', count: 3});
    });
});

describe('group headings', () => {
    const marker = (t: string, o: number) => buildGroupMarker({g: 'bot', gn: 'Bot', t, l: t, o, i: '', pin: false, gen: false, ca: false});
    const channels = category('channels', [], {});
    channels.sortedChannels = [ch('b', marker('b', 2)), ch('plain'), ch('a', marker('a', 1))];

    it('puts the topics of a group under its heading in rail order, the rest stays in Channels', () => {
        const out = groupCategories([channels], new Set());
        expect(out.map((c) => [c.category.displayName, c.sortedChannels.map((x) => x.id)])).toEqual([['Bot', ['a', 'b']], ['channels', ['plain']]]);
        expect(groupCategories([channels], new Set(['group:bot']))[0].category.collapsed).toBe(true);
    });
});
