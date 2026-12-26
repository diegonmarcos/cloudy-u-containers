// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/lib/unread.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2405 Profile > Stats: only what has unread messages, by folder (the channel tree, else the sidebar category) and channel, from the
// same per-channel counts the sidebar draws (model.categoriesOf). Pure.

import {placeSlug, treePaths, type ChatTree} from './tree';

import type {CategoryData} from './types';

export type UnreadChannel = {id: string; name: string; count: number};
export type UnreadGroup = {id: string; kind: 'folder' | 'category'; label: string; count: number; channels: UnreadChannel[]};

const byCount = (a: {count: number}, b: {count: number}) => b.count - a.count;

export function unreadGroups(categories: CategoryData[], tree: ChatTree | null, moves: Map<string, string>): UnreadGroup[] {
    const nodes = new Map(treePaths(tree?.nodes).map((p) => [p[p.length - 1].id, p]));
    const groups = new Map<string, UnreadGroup>();
    const seen = new Set<string>();
    for (const c of categories) {
        for (const ch of c.sortedChannels) {
            if (seen.has(ch.id) || !c.unreadIds.has(ch.id)) {
                continue;
            }
            seen.add(ch.id);
            // a muted channel counts its mentions only, as its pill does
            const count = c.mutedIds?.has(ch.id) ? c.mentionCounts?.get(ch.id) || 0 : c.unreadCounts?.get(ch.id) || c.mentionCounts?.get(ch.id) || 0;
            if (!count) {
                continue;
            }
            const path = nodes.get(moves.get(ch.id) || '') || (tree ? placeSlug(ch.name, tree)?.path : undefined);
            const id = path ? path[path.length - 1].id : c.category.id;
            const group = groups.get(id) || {id, kind: path ? 'folder' : 'category', label: path ? path.map((n) => n.label).join(' › ') : c.category.displayName, count: 0, channels: []} as UnreadGroup;
            group.count += count;
            group.channels.push({id: ch.id, name: ch.displayName || ch.name, count});
            groups.set(id, group);
        }
    }
    return [...groups.values()].map((g) => ({...g, channels: g.channels.sort(byCount)})).sort(byCount);
}

export type UnreadProject = {label: string; count: number; groups: UnreadGroup[]};

/** The groups under their project (the top folder; a sidebar category outside the tree is its own), largest first. */
export function unreadProjects(groups: UnreadGroup[]): UnreadProject[] {
    const out = new Map<string, UnreadProject>();
    for (const g of groups) {
        const label = g.label.split(' › ')[0];
        const project = out.get(label) || {label, count: 0, groups: []};
        project.count += g.count;
        project.groups.push(g);
        out.set(label, project);
    }
    return [...out.values()].sort(byCount);
}
