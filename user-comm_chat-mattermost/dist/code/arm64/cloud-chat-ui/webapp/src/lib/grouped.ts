// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/lib/grouped.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2082 the sidebar side of Groups: the topic channels of each group under the group's own heading, in rail order, before Channels.
// Drawn only (never a server category), as the RN app's device-local categories were. Pure.

import {buildGroups} from './group';

import type {CategoryData} from './types';

export const GROUP_TYPE = 'c3group';
export const groupKey = (slug: string) => `group:${slug}`;

export function groupCategories(categories: CategoryData[], collapsed: Set<string>): CategoryData[] {
    const at = categories.findIndex((c) => c.category.type === 'channels');
    if (at < 0) {
        return categories;
    }
    const channels = categories[at];
    const all = [...channels.sortedChannels, ...(channels.movedUp || [])];
    const groups = buildGroups(all.map((c) => ({channelId: c.id, purpose: c.purpose || ''})));
    if (!groups.length) {
        return categories;
    }
    const taken = new Set(groups.flatMap((g) => g.topics.map((t) => t.channelId)));
    const made = groups.map((g) => {
        const ids = g.topics.map((t) => t.channelId);
        const pick = (list: CategoryData['sortedChannels']) => ids.map((id) => list.find((c) => c.id === id)!).filter(Boolean);
        return {
            ...channels,
            category: {id: `${GROUP_TYPE}:${g.slug}`, type: GROUP_TYPE, displayName: g.name, collapsed: collapsed.has(groupKey(g.slug))},
            sortedChannels: pick(channels.sortedChannels),
            movedUp: pick(channels.movedUp || []),
        };
    });
    const rest = {
        ...channels,
        sortedChannels: channels.sortedChannels.filter((c) => !taken.has(c.id)),
        movedUp: channels.movedUp?.filter((c) => !taken.has(c.id)),
    };
    // an empty Channels heading is not drawn (#2082)
    return [...categories.slice(0, at), ...made, ...(rest.sortedChannels.length || rest.movedUp?.length ? [rest] : []), ...categories.slice(at + 1)];
}
