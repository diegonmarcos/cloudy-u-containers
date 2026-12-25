// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/lib/model.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// The webapp's redux state as the sidebar's categories (what the RN app reads from its database). Pure: state in, data out.

import {isHiddenPurpose} from './rows';
import bundled from './chat_tree.json';
import {parseTree, treeFromPreferences, PREF_CATEGORY} from './tree';

import type {CategoryData, Ch} from './types';

export const BUNDLED_TREE = parseTree(JSON.stringify(bundled));

export const prefValue = (state: any, category: string, name: string): string | undefined => state.entities.preferences.myPreferences[`${category}--${name}`]?.value;

/** Every cloud_chat preference of the user: [{name, value}]. */
export function chatPrefs(state: any): Array<{name: string; value: string}> {
    return Object.values(state.entities.preferences.myPreferences as Record<string, any>).filter((p) => p.category === PREF_CATEGORY).map((p) => ({name: p.name, value: p.value}));
}

export const treeOf = (prefs: Array<{name: string; value: string}>) => treeFromPreferences(prefs) || BUNDLED_TREE;

export function crtEnabled(state: any): boolean {
    const config = state.entities.general.config.CollapsedThreads;
    if (config === 'always_on') {
        return true;
    }
    if (config === 'disabled' || !config) {
        return false;
    }
    const mine = prefValue(state, 'display_settings', 'collapsed_reply_threads');
    return mine ? mine === 'on' : config === 'default_on';
}

/** The other user of a direct message channel. */
export function teammateId(channelName: string, me: string): string {
    const [a, b] = channelName.split('__');
    return a === me ? (b || a) : a;
}

export function displayName(state: any, c: any): string {
    if (c.type !== 'D') {
        return c.display_name || c.name;
    }
    const me = state.entities.users.currentUserId;
    const other = state.entities.users.profiles[teammateId(c.name, me)];
    return other ? other.username : c.display_name || c.name;
}

export function unreadOf(state: any, id: string, crt: boolean): {unread: number; mentions: number} {
    const m = state.entities.channels.myMembers[id];
    const t = state.entities.channels.messageCounts[id];
    if (!m || !t) {
        return {unread: 0, mentions: 0};
    }
    const unread = Math.max(0, crt ? (t.root || 0) - (m.msg_count_root || 0) : (t.total || 0) - (m.msg_count || 0));
    return {unread, mentions: (crt ? m.mention_count_root : m.mention_count) || 0};
}

export function categoriesOf(state: any): CategoryData[] {
    const teamId = state.entities.teams.currentTeamId;
    const ids: string[] = state.entities.channelCategories.orderByTeam[teamId] || [];
    const crt = crtEnabled(state);
    const out: CategoryData[] = [];
    for (const id of ids) {
        const cat = state.entities.channelCategories.byId[id];
        if (!cat) {
            continue;
        }
        const data: CategoryData = {
            category: {id: cat.id, type: cat.type, displayName: cat.display_name, collapsed: cat.collapsed},
            sortedChannels: [],
            unreadIds: new Set(),
            unreadCounts: new Map(),
            mentionCounts: new Map(),
            mutedIds: new Set(),
            lastPostAts: new Map(),
        };
        for (const cid of cat.channel_ids) {
            const c = state.entities.channels.channels[cid];
            const m = state.entities.channels.myMembers[cid];
            if (!c || !m || c.delete_at || isHiddenPurpose(c.purpose)) {
                continue;
            }
            if (c.type === 'D' && prefValue(state, 'direct_channel_show', teammateId(c.name, state.entities.users.currentUserId)) === 'false') {
                continue;
            }
            if (c.type === 'G' && prefValue(state, 'group_channel_show', c.id) === 'false') {
                continue;
            }
            const muted = m.notify_props?.mark_unread === 'mention';
            const {unread, mentions} = unreadOf(state, cid, crt);
            const isUnread = mentions > 0 || (unread > 0 && !muted);
            data.sortedChannels.push({id: c.id, name: c.name, displayName: displayName(state, c), type: c.type, createAt: c.create_at, purpose: c.purpose});
            if (isUnread) {
                data.unreadIds.add(cid);
                data.unreadCounts!.set(cid, unread);
            }
            if (mentions) {
                data.mentionCounts!.set(cid, mentions);
            }
            if (muted) {
                data.mutedIds!.add(cid);
            }
            data.lastPostAts!.set(cid, c.last_post_at || 0);
        }
        const sorting = cat.sorting || (cat.type === 'direct_messages' ? 'recent' : '');
        const byName = (a: Ch, b: Ch) => a.displayName.localeCompare(b.displayName);
        if (sorting === 'recent') {
            data.sortedChannels.sort((a, b) => data.lastPostAts!.get(b.id)! - data.lastPostAts!.get(a.id)!);
        } else if (sorting === 'alpha') {
            data.sortedChannels.sort(byName);
        }
        // the Channels category is not drawn while it is empty (#2082): its channels live in the folders
        if (data.sortedChannels.length || (cat.type !== 'channels' && cat.type !== 'managed' && cat.type !== 'favorites')) {
            out.push(data);
        }
    }
    return out;
}
