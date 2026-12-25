// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/lib/types.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// The redux-independent shapes the sidebar rules work on (the RN app's CategoryData / FlattenedItem, without WatermelonDB).

export type Ch = {id: string; name: string; displayName: string; type: string; createAt?: number; purpose?: string};

export type CategoryData = {
    category: {id: string; type: string; displayName: string; collapsed?: boolean};
    sortedChannels: Ch[];
    movedUp?: Ch[];
    unreadIds: Set<string>;
    unreadCounts?: Map<string, number>;
    mentionCounts?: Map<string, number>;
    mutedIds?: Set<string>;
    lastPostAts?: Map<string, number>;
};

export type FlattenedItem =
    {type: 'unreads_header'} |
    {type: 'header'; categoryId: string; category: CategoryData['category']; row?: any} |
    {type: 'folder'; nodeId: string; label: string; depth: number; indent: number; breadcrumb: string; collapsed: boolean; unread: boolean; mentions: number; count: number; unreadCount: number; channelIds: string[]; row?: any} |
    {type: 'channel'; categoryId: string; categoryType: string; channelId: string; channel: Ch; depth?: number; indent?: number; row?: any};

export type TreeInsert = {index: number; items: FlattenedItem[]};

export type Filter = 'all' | 'unread' | 'errors' | 'mentions' | 'muted' | 'feeds';

export type Known = {stats?: import('./stats').ChannelStats; members?: number; at?: number};

export type Totals = {channels: number; unread: number; errors: number; errors1h: number; mentions: number; muted: number; feeds: number; tree?: number};
