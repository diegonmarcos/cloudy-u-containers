// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/api.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// REST calls and redux glue. The webapp's websocket brings every change back into its store; preferences are also applied at once.

import {channelStats, type StatPost} from '../lib/stats';
import {placeSlug, treeCategories, type ChatTree} from '../lib/tree';
import {teammateId} from '../lib/model';

import type {Known} from '../lib/types';

const w = window as any;
export const PAGE = 60;

export const base = () => w.basename || '';

export async function api(method: string, path: string, body?: unknown): Promise<any> {
    const csrf = document.cookie.match(/(?:^|; )MMCSRF=([^;]*)/);
    const r = await fetch(`${base()}/api/v4${path}`, {
        method,
        credentials: 'include',
        headers: {'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json', ...(csrf ? {'X-CSRF-Token': csrf[1]} : {})},
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) {
        throw new Error(`${method} ${path}: ${r.status}`);
    }
    return r.status === 204 ? null : r.json();
}

export function savePref(store: any, category: string, name: string, value: string) {
    const userId = store.getState().entities.users.currentUserId;
    const pref = {user_id: userId, category, name, value};
    store.dispatch({type: 'RECEIVED_PREFERENCES', data: [pref]});
    return api('PUT', `/users/${userId}/preferences`, [pref]);
}

export const history = () => w.WebappUtils.browserHistory;

export function channelPath(state: any, channel: any): string {
    const team = state.entities.teams.teams[state.entities.teams.currentTeamId]?.name;
    if (channel.type === 'D') {
        const other = state.entities.users.profiles[teammateId(channel.name, state.entities.users.currentUserId)];
        return `/${team}/messages/@${other?.username || ''}`;
    }
    return channel.type === 'G' ? `/${team}/messages/${channel.name}` : `/${team}/channels/${channel.name}`;
}

export function openChannel(store: any, id: string) {
    const state = store.getState();
    history().push(channelPath(state, state.entities.channels.channels[id]));
    if (window.innerWidth <= 768) {
        store.dispatch({type: 'CLOSE_LHS'});
    }
}

export const markRead = (store: any, ids: string[]) => Promise.all(ids.map((id) => api('POST', `/channels/members/${store.getState().entities.users.currentUserId}/view`, {channel_id: id})));

export function setMuted(store: any, ids: string[], muted: boolean) {
    const me = store.getState().entities.users.currentUserId;
    return Promise.all(ids.map((id) => api('PUT', `/channels/${id}/members/${me}/notify_props`, {channel_id: id, user_id: me, mark_unread: muted ? 'mention' : 'all'})));
}

export function isStarred(state: any, channelId: string): boolean {
    const teamId = state.entities.teams.currentTeamId;
    return (state.entities.channelCategories.orderByTeam[teamId] || []).some((id: string) => {
        const c = state.entities.channelCategories.byId[id];
        return c?.type === 'favorites' && c.channel_ids.includes(channelId);
    });
}

/** Star puts the channel in Favorites; unstar returns it to its folder's category, else Channels / Direct Messages. */
export async function toggleStar(store: any, channelId: string, tree: ChatTree | null) {
    const state = store.getState();
    const teamId = state.entities.teams.currentTeamId;
    const me = state.entities.users.currentUserId;
    const channel = state.entities.channels.channels[channelId];
    const cats = (state.entities.channelCategories.orderByTeam[teamId] || []).map((id: string) => state.entities.channelCategories.byId[id]);
    let target;
    if (isStarred(state, channelId)) {
        const node = tree ? placeSlug(channel.name, tree)?.path : undefined;
        const name = node && treeCategories(tree!).find(([id]) => id === node[node.length - 1].id)?.[1];
        const dm = channel.type === 'D' || channel.type === 'G';
        target = cats.find((c: any) => c.type === 'custom' && c.display_name === name) || cats.find((c: any) => c.type === (dm ? 'direct_messages' : 'channels'));
    } else {
        target = cats.find((c: any) => c.type === 'favorites');
    }
    const without = cats.filter((c: any) => c.id !== target.id && c.channel_ids.includes(channelId)).map((c: any) => ({...c, channel_ids: c.channel_ids.filter((i: string) => i !== channelId)}));
    await api('PUT', `/users/${me}/teams/${teamId}/channels/categories`, [...without, {...target, channel_ids: [channelId, ...target.channel_ids.filter((i: string) => i !== channelId)]}]);
}

export async function leaveChannel(store: any, channelId: string) {
    const state = store.getState();
    const me = state.entities.users.currentUserId;
    const channel = state.entities.channels.channels[channelId];
    if (state.entities.channels.currentChannelId === channelId) {
        history().push(`/${state.entities.teams.teams[state.entities.teams.currentTeamId]?.name}/channels/town-square`);
    }
    if (channel.type === 'D') {
        await savePref(store, 'direct_channel_show', teammateId(channel.name, me), 'false');
    } else if (channel.type === 'G') {
        await savePref(store, 'group_channel_show', channelId, 'false');
    } else {
        await api('DELETE', `/channels/${channelId}/members/${me}`);
    }
}

export function copy(text: string) {
    const fallback = () => {
        const t = document.createElement('textarea');
        t.value = text;
        document.body.appendChild(t);
        t.select();
        document.execCommand('copy');
        t.remove();
    };
    return navigator.clipboard ? navigator.clipboard.writeText(text).catch(fallback) : Promise.resolve(fallback());
}

// ── the figures of the dense rows: the latest posts and member count of each channel, 4 at a time ───────────────────────────────

let known = new Map<string, Known>();
let syncedAt = 0;
const queue = new Map<string, number>();
const listeners = new Set<() => void>();
let running = 0;
let flush: any;

export const figures = () => ({known, syncedAt});
export const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => {
        listeners.delete(fn);
    };
};
const publish = () => {
    flush = undefined;
    syncedAt = Date.now();
    known = new Map(known);
    listeners.forEach((fn) => fn());
};

async function fetchOne(id: string, at: number) {
    const before = known.get(id);
    try {
        const page = await api('GET', `/channels/${id}/posts?per_page=${PAGE}`);
        const members = before?.members ?? (await api('GET', `/channels/${id}/stats`)).member_count;
        known.set(id, {stats: channelStats(Object.values(page.posts || {}) as StatPost[], Date.now(), PAGE), members, at});
    } catch {
        known.set(id, {...before, at});
    }
    flush = flush || setTimeout(publish, 300);
}

function pump() {
    while (running < 4 && queue.size) {
        const [id, at] = queue.entries().next().value as [string, number];
        queue.delete(id);
        running++;
        fetchOne(id, at).finally(() => {
            running--;
            pump();
        });
    }
}

export function ensureStats(channels: Array<{id: string; lastPostAt: number}>) {
    for (const c of channels) {
        if (known.get(c.id)?.at !== c.lastPostAt) {
            queue.set(c.id, c.lastPostAt);
        }
    }
    pump();
}
