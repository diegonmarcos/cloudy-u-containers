// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/menus.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// What the sheet offers: a channel row (the RN channel menu of #2321), a folder (#2243) and a Mattermost category header (#2211).

import {channelFeeds, channelGroup, channelUrl} from '../lib/info';
import {shortName, PREF_ERRORS, PREF_SORT, type FolderData} from '../lib/rows';
import {age} from '../lib/stats';
import {movesFromPreferences, parseCollapsed, toggledCollapsed, treePaths, PREF_CATEGORY, PREF_COLLAPSED, PREF_MOVE} from '../lib/tree';
import {chatPrefs, displayName, treeOf, unreadOf, crtEnabled} from '../lib/model';

import {base, copy, figures, isStarred, leaveChannel, markRead, savePref, setMuted, toggleStar} from './api';
import {openSheet} from './menu';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const KINDS: Record<string, string> = {O: 'public', P: 'private', D: 'direct message', G: 'group message'};
export const day = (at?: number) => (at ? `created ${new Date(at).getDate()} ${MONTHS[new Date(at).getMonth()]}` : '');

export function chatUrl(state: any, channelName: string) {
    const team = state.entities.teams.teams[state.entities.teams.currentTeamId]?.name;
    return channelUrl(state.entities.general.config.SiteURL || (window.location.origin + base()), team, channelName);
}

function folderPicker(store: any, channelId: string, title: string, declared: string, current: string | undefined, starred: boolean, x: number, y: number) {
    const tree = treeOf(chatPrefs(store.getState()));
    const move = (nodeId: string) => savePref(store, PREF_CATEGORY, `${PREF_MOVE}${channelId}`, nodeId);
    openSheet({
        title,
        tile: '▸',
        subtitle: starred ? 'Starred: stays in Favorites until unstarred' : 'Move to folder',
        x,
        y,
        items: [
            {id: 'folder_declared', icon: current ? '↺' : '✓', text: `Declared: ${declared || 'outside the tree'}`, action: () => move('-')},
            ...treePaths(tree!.nodes).map((path) => {
                const node = path[path.length - 1];
                return {id: `folder_${node.id}`, icon: current === node.id ? '✓' : '▸', text: node.label, indent: path.length - 1, action: () => move(node.id)};
            }),
        ],
    });
}

export function channelSheet(store: any, id: string, x: number, y: number, details: (id: string) => void) {
    const state = store.getState();
    const channel = state.entities.channels.channels[id];
    const member = state.entities.channels.myMembers[id];
    const prefs = chatPrefs(state);
    const tree = treeOf(prefs);
    const muted = member?.notify_props?.mark_unread === 'mention';
    const starred = isStarred(state, id);
    const rss = channelFeeds(prefs, channel.name)[0];
    const declared = tree ? channelGroup(tree, channel.name) : '';
    const current = movesFromPreferences(prefs).get(id);
    const moved = tree && current ? treePaths(tree.nodes).find((p) => p[p.length - 1].id === current) : undefined;
    const group = moved ? moved.map((n) => n.label).join(' › ') : declared;
    const stats = figures().known.get(id)?.stats;
    const display = displayName(state, channel);
    const title = group ? shortName(display) : display;
    const {unread, mentions} = unreadOf(state, id, crtEnabled(state));
    const feed = rss?.split('/').pop()?.replace(/\.(atom|rss|xml)$/, '');
    const leave = channel.type === 'D' ? 'Close direct message' : channel.type === 'G' ? 'Close group message' : 'Leave channel';

    openSheet({
        title,
        tile: '#',
        subtitle: [group, feed, day(channel.create_at)].filter(Boolean).join(' · '),
        state: [KINDS[channel.type], unread || mentions ? 'unread' : 'read', muted ? 'muted' : 'notifications on', starred ? 'starred' : '', moved ? 'moved' : ''].filter(Boolean),
        stats: [
            [String(unread), 'unread'],
            [stats ? `${stats.posts24}${stats.capped ? '+' : ''}` : '-', 'posts 24h'],
            [stats ? `${stats.errors24}${stats.capped ? '+' : ''}` : '-', 'errors 24h'],
            [age(channel.last_post_at, Date.now()), 'last post'],
        ],
        grid: true,
        x,
        y,
        items: [
            {id: 'mark_read', group: 'state', icon: '✓', text: 'Mark as read', action: () => markRead(store, [id])},
            {id: 'mute', group: 'state', icon: muted ? '🔔' : '🔕', text: muted ? 'Unmute' : 'Mute', action: () => setMuted(store, [id], !muted)},
            {id: 'star', group: 'state', icon: starred ? '★' : '☆', text: starred ? 'Unstar' : 'Star', action: () => toggleStar(store, id, tree)},
            ...(tree ? [{id: 'move_folder', group: 'state', icon: '▸', text: 'Move to folder', action: () => folderPicker(store, id, title, declared, moved ? current : undefined, starred, x, y)}] : []),
            {id: 'copy_url', group: 'links', icon: '🔗', text: 'Copy link', action: () => copy(chatUrl(store.getState(), channel.name))},
            ...(rss ? [{id: 'copy_rss', group: 'links', icon: '📡', text: 'Copy RSS 1', action: () => copy(rss)}] : []),
            {id: 'details', group: 'channel', icon: 'ⓘ', text: 'Details', action: () => details(id)},
            ...(channel.name === 'town-square' ? [] : [{
                id: 'leave',
                group: 'channel',
                icon: '⎋',
                destructive: true,
                text: leave,
                action: () => {
                    if (window.confirm(`${leave}: ${display}?`)) {
                        leaveChannel(store, id);
                    }
                },
            }]),
        ],
    });
}

export function folderSheet(store: any, folder: {nodeId: string; label: string; path: string; channelIds: string[]; row?: FolderData}, x: number, y: number) {
    const state = store.getState();
    const prefs = chatPrefs(state);
    const tree = treeOf(prefs);
    const s = folder.row;
    const save = (name: string, value: string) => savePref(store, PREF_CATEGORY, name, value);
    const flip = (name: string) => save(name, toggledCollapsed(parseCollapsed(prefs.find((p) => p.name === name)?.value), folder.nodeId));
    openSheet({
        title: folder.label,
        tile: '▸',
        subtitle: `${folder.path} · ${folder.channelIds.length} channels · ${s?.muted ?? 0} muted`,
        stats: [[String(s?.unread ?? '-'), 'unread'], [String(s?.mentions ?? '-'), '@'], [String(s?.errors24 ?? '-'), 'errors 24h'], [s?.age || '-', 'last post']],
        grid: true,
        x,
        y,
        items: [
            {id: 'mark_read', icon: '✓', text: 'Mark folder read', action: () => markRead(store, folder.channelIds)},
            {id: 'all_mute', icon: '🔕', text: 'Mute all', action: () => setMuted(store, folder.channelIds, true)},
            {id: 'all_unmute', icon: '🔔', text: 'Unmute all', action: () => setMuted(store, folder.channelIds, false)},
            {id: 'collapse_all', icon: '▾', text: 'Collapse all', action: () => save(PREF_COLLAPSED, JSON.stringify(treePaths(tree?.nodes).map((p) => p[p.length - 1].id).sort()))},
            {id: 'sort', icon: '⇅', text: s?.byActivity ? 'Sort: name' : 'Sort: activity', action: () => flip(PREF_SORT)},
            {id: 'errors_only', icon: '⚑', text: s?.errorsOnly ? 'All channels' : 'Errors only', action: () => flip(PREF_ERRORS)},
        ],
    });
}

export function categorySheet(store: any, title: string, channelIds: string[], x: number, y: number) {
    openSheet({
        title,
        tile: '▸',
        subtitle: `${channelIds.length} channels`,
        grid: true,
        x,
        y,
        items: [
            {id: 'mark_read', icon: '✓', text: 'Mark all read', action: () => markRead(store, channelIds)},
            {id: 'all_mute', icon: '🔕', text: 'All Mute', action: () => setMuted(store, channelIds, true)},
            {id: 'all_unmute', icon: '🔔', text: 'All Unmute', action: () => setMuted(store, channelIds, false)},
        ],
    });
}
