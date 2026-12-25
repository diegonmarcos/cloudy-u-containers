// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/test/view.test.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2339 the glue of the web sidebar: redux state to categories, categories to rows (folders, moves, filter, hidden channels).

import {categoriesOf, unreadOf} from '../src/lib/model';
import {view} from '../src/lib/view';

const tree = {version: 1, nodes: [{id: 'c3', label: 'C3', children: [{id: 'stores', label: 'C3-STORES', members: [{prefix: 'c3-stores-'}]}]}, {id: 'bot', label: 'C3-BOT', members: [{prefix: 'c3-bot-'}]}]};
const prefs = [{name: 'channel_tree', value: JSON.stringify(tree)}];
const channel = (name: string, over = {}) => ({id: name, name, display_name: name, type: 'O', last_post_at: 5, ...over});

const state = () => {
    const channels: any = {
        'c3-stores-1': channel('c3-stores-1'),
        'c3-bot-1': channel('c3-bot-1'),
        hidden: channel('hidden', {purpose: 'x\ncloud-chat-hidden:1'}),
        mine: channel('mine'),
    };
    const myMembers = Object.fromEntries(Object.keys(channels).map((id) => [id, {msg_count: 0, msg_count_root: 0, mention_count: 0, notify_props: {}}]));
    const cat = (id: string, type: string, name: string, ids: string[]) => ({id, type, display_name: name, channel_ids: ids});
    return {
        entities: {
            general: {config: {}},
            teams: {currentTeamId: 't', teams: {t: {name: 'main'}}},
            users: {currentUserId: 'me', profiles: {}},
            preferences: {myPreferences: {}},
            channels: {channels, myMembers, messageCounts: {'c3-stores-1': {total: 3, root: 2}}},
            channelCategories: {
                orderByTeam: {t: ['a', 'b', 'c']},
                byId: {a: cat('a', 'custom', 'C3-STORES', ['c3-stores-1']), b: cat('b', 'custom', 'C3-BOT', ['c3-bot-1']), c: cat('c', 'channels', 'Channels', ['hidden', 'mine'])},
            },
        },
    };
};

describe('web sidebar rows', () => {
    it('counts unread messages from the channel totals', () => {
        expect(unreadOf(state(), 'c3-stores-1', false).unread).toBe(3);
        expect(unreadOf(state(), 'c3-stores-1', true).unread).toBe(2);
    });

    it('draws the nested tree, keeps other categories and drops hidden channels', () => {
        const {items, totals} = view(categoriesOf(state()), prefs, tree, 'all', new Map(), false, 10);
        const labels = items.map((i: any) => (i.type === 'folder' ? `${i.depth}:${i.label}` : i.type === 'channel' ? i.channel.name : i.type));
        expect(labels).toEqual(['0:C3', '1:C3-STORES', 'c3-stores-1', '0:C3-BOT', 'c3-bot-1', 'header', 'mine']);
        expect(totals.channels).toBe(3);
        expect(totals.unread).toBe(1);
    });

    it('rolls unread up and honours the filter chip', () => {
        const {items} = view(categoriesOf(state()), prefs, tree, 'unread', new Map(), false, 10);
        expect(items.filter((i: any) => i.type === 'channel').map((i: any) => i.channel.name)).toEqual(['c3-stores-1']);
        expect((items[0] as any).unreadCount).toBe(3);
    });

    it('reads the same mv.<channel id> preference as the RN app', () => {
        const moved = [...prefs, {name: 'mv.c3-bot-1', value: 'stores'}];
        const {items} = view(categoriesOf(state()), moved, tree, 'all', new Map(), false, 10);
        expect(items.filter((i: any) => i.type === 'folder').map((i: any) => i.label)).toEqual(['C3', 'C3-STORES']);
    });
});
