// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/lib/info.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// Ported verbatim from cloudy-u-android ac_cloud-chat/app/products/c3_tree/info.ts (#2339): one rule set for both clients.

// #2243 what Channel Info and the channel long-press show about a channel: its group (the tree path), its link, its
// description and its feeds (the cloud_chat/channel_feeds preference, written by mm-provision.py). Pure.

import {placeSlug, type ChatTree} from './tree';

export const PREF_FEEDS = 'channel_feeds';

/** A cloud_chat value the server writes: the value itself, or its head {"parts": n} and the parts <name>.1..n joined in order (the
 *  server splits a value over its length limit). Null when absent, incomplete or an unreadable head. */
function splitPreference(prefs: Array<{name: string; value: string}>, name: string): string | null {
    const byName = new Map(prefs.map((p) => [p.name, p.value]));
    const head = byName.get(name);
    if (!head) {
        return null;
    }
    let parts: unknown;
    try {
        parts = JSON.parse(head)?.parts;
    } catch {
        return null;
    }
    if (typeof parts !== 'number') {
        return head;
    }
    const chunks: string[] = [];
    for (let i = 1; i <= parts; i++) {
        const c = byName.get(`${name}.${i}`);
        if (c === undefined) {
            return null;
        }
        chunks.push(c);
    }
    return chunks.join('');
}

/** [RSS URL 1, RSS URL 2, ...] of a channel: its original source first, then the other subscribed feeds. Empty when it has none. */
export const channelFeeds = (prefs: Array<{name: string; value: string}>, channelName: string) => listOf(prefs, 'feeds', channelName);

/** The notify topics the channel mirrors. */
export const channelTopics = (prefs: Array<{name: string; value: string}>, channelName: string) => listOf(prefs, 'topics', channelName);

function listOf(prefs: Array<{name: string; value: string}>, key: 'feeds' | 'topics', channelName: string): string[] {
    const text = splitPreference(prefs, PREF_FEEDS);
    if (!text) {
        return [];
    }
    try {
        const urls = JSON.parse(text)?.[key]?.[channelName];
        return Array.isArray(urls) ? urls.filter((u): u is string => typeof u === 'string') : [];
    } catch {
        return [];
    }
}

/** The folder path of a channel in the tree ("C3 › C3-STORES"), or '' for a channel outside it. */
export function channelGroup(tree: ChatTree, channelName: string): string {
    return placeSlug(channelName, tree)?.path.map((n) => n.label).join(' › ') || '';
}

export const channelUrl = (serverUrl: string, teamName: string, channelName: string) => `${serverUrl}/${teamName}/channels/${channelName}`;

/** The purpose without the machine marker lines the server keeps in it (cloud-chat-...). */
export function channelDescription(purpose?: string): string {
    return (purpose || '').split('\n').filter((l) => !l.startsWith('cloud-chat-')).join('\n').trim();
}

/** Group, Project and Category 1..3 of a channel's folder path: the project is the top folder, the group the whole filing path. */
export function placeFields(labels: string[]) {
    return {group: labels.join(' › '), project: labels[0] || '', category1: labels[0] || '', category2: labels[1] || '', category3: labels.slice(2).join(' › ')};
}

/** When the newest entry of an Atom or RSS document was published (ms), 0 when it has none. */
export function lastItemAt(xml: string): number {
    const entries = xml.match(/<(entry|item)[\s>][\s\S]*?<\/\1>/g) || [];
    return Math.max(0, ...entries.map((e) => Date.parse(e.match(/<(updated|published|pubDate|dc:date)[^>]*>([^<]+)</)?.[2] || '') || 0));
}
