// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/test/dark.test.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2457 the dark default, the Channel Info fields, the projects of Stats and the route of a server.

import {channelTopics, lastItemAt, placeFields} from '../src/lib/info';
import {routeOf, type Server} from '../src/lib/servers';
import {ONYX, wantsDefaultTheme} from '../src/lib/theme';
import {unreadProjects, type UnreadGroup} from '../src/lib/unread';

describe('dark default', () => {
    it('is saved only for a user with loaded preferences and no theme', () => {
        expect(wantsDefaultTheme({})).toBe(false);
        expect(wantsDefaultTheme({'display_settings--use_military_time': 1})).toBe(true);
        expect(wantsDefaultTheme({'display_settings--x': 1, 'theme--': 1})).toBe(false);
        expect(wantsDefaultTheme({'theme--teamid': 1})).toBe(false);
        expect(ONYX.centerChannelBg).toBe('#191b1f');
    });
});

describe('channel info fields', () => {
    it('splits the folder path into project and categories', () => {
        expect(placeFields(['C3', 'C3-OBSV', 'ENGINES'])).toEqual({group: 'C3 › C3-OBSV › ENGINES', project: 'C3', category1: 'C3', category2: 'C3-OBSV', category3: 'ENGINES'});
        expect(placeFields([])).toEqual({group: '', project: '', category1: '', category2: '', category3: ''});
    });

    it('reads the topics and the newest item of a feed', () => {
        const value = JSON.stringify({v: 1, feeds: {}, topics: {commits: ['dev_commits']}});
        expect(channelTopics([{name: 'channel_feeds', value}], 'commits')).toEqual(['dev_commits']);
        expect(channelTopics([{name: 'channel_feeds', value}], 'other')).toEqual([]);
        expect(lastItemAt('<feed><updated>2030-01-01T00:00:00Z</updated><entry><updated>2026-01-02T00:00:00Z</updated></entry><entry><updated>2026-01-03T00:00:00Z</updated></entry></feed>')).toBe(Date.parse('2026-01-03T00:00:00Z'));
        expect(lastItemAt('<rss><item><pubDate>Sat, 03 Jan 2026 00:00:00 GMT</pubDate></item></rss>')).toBe(Date.parse('2026-01-03T00:00:00Z'));
        expect(lastItemAt('<feed/>')).toBe(0);
    });
});

describe('stats projects', () => {
    it('sums the categories of a project, largest first', () => {
        const g = (label: string, count: number) => ({id: label, kind: 'folder', label, count, channels: []}) as UnreadGroup;
        expect(unreadProjects([g('B', 4), g('A › x', 3), g('A › y', 2)]).map((p) => [p.label, p.count, p.groups.length])).toEqual([['A', 5, 2], ['B', 4, 1]]);
    });
});

describe('server route', () => {
    const s: Server = {id: 's', name: 's', mesh: 'https://m', public: 'https://p', route: 'auto', notify: true, login: ''};
    it('says the route in use, else the first that answered', () => {
        expect(routeOf(s, {'https://m': {ok: false, ms: 9}, 'https://p': {ok: true, ms: 7}})).toEqual({route: 'public', ms: 7});
        expect(routeOf(s, {'https://m': {ok: true, ms: 3}, 'https://p': {ok: true, ms: 7}}, 'https://p')).toEqual({route: 'public', ms: 7});
        expect(routeOf(s, {})).toEqual({route: 'mesh/public', ms: undefined});
    });
});
