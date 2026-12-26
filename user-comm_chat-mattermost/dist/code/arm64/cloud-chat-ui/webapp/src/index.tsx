// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/index.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2339 Cloud Chat UI in the Mattermost web client, through the plugin API only (no webapp patch).

import {ONYX, wantsDefaultTheme} from './lib/theme';
import {noteNotificationUrl} from './lib/notify';
import {AccountSections} from './ui/account';
import {api, openChannel, savePref} from './ui/api';
import {React} from './ui/common';
import {Details, setDetailsChannel} from './ui/details';
import {GroupRail} from './ui/groups';
import {MenuRoot, openSheet} from './ui/menu';
import {Pages} from './ui/pages';
import {CheckList, Poll} from './ui/posts';
import {post, startShell} from './ui/shell';
import {makeSidebar} from './ui/sidebar';
import {CSS} from './ui/styles';

export const PLUGIN_ID = 'cloud-chat-ui';

class Plugin {
    off: Array<() => void> = [];

    initialize(registry: any, store: any) {
        const style = document.createElement('style');
        style.id = 'c3-style';
        style.textContent = CSS;
        document.head.appendChild(style);

        const rhs = registry.registerRightHandSidebarComponent(Details, 'Channel details');
        const details = (id: string | null) => {
            setDetailsChannel(id);
            store.dispatch(rhs.showRHSPlugin);
            if (window.innerWidth <= 768) {
                store.dispatch({type: 'CLOSE_LHS'}); // a phone shows the panel as a full page
            }
        };
        // #2457 the stock Channel Info (header button, menu item, deep link) is replaced by the full table: whenever the client opens
        // it, show this panel instead; the same button on an open panel closes it
        let shown = store.getState().views?.rhs?.rhsState;
        this.off.push(store.subscribe(() => {
            const state = store.getState().views?.rhs?.rhsState;
            const was = shown;
            shown = state;
            if (state === 'channel-info') {
                setDetailsChannel(null);
                // hideRHSPlugin acts only while the plugin panel is the open one, which it no longer is here
                store.dispatch(was === 'plugin' ? {type: 'UPDATE_RHS_STATE', state: null} : rhs.showRHSPlugin);
            }
        }));
        // #2457 a tapped notification opens its channel
        registry.registerDesktopNotificationHook?.((_post: unknown, _msg: unknown, _channel: unknown, _team: unknown, args: any) => noteNotificationUrl(window as any, args));
        // #2457 dark by default, saved once for a user who has no theme
        let themed = false;
        const theme = () => {
            const state = store.getState();
            if (!themed && state.entities.users.currentUserId && wantsDefaultTheme(state.entities.preferences.myPreferences)) {
                themed = true;
                savePref(store, 'theme', '', JSON.stringify(ONYX));
            }
        };
        this.off.push(store.subscribe(theme));
        theme();
        registry.registerRootComponent(AccountSections);
        registry.registerLeftSidebarHeaderComponent(makeSidebar(details));
        registry.registerRootComponent(MenuRoot);
        registry.registerRootComponent(Pages);
        registry.registerRootComponent(GroupRail);
        // the phone's share sheet: pick the channel here, the shell holds the files and sends them
        startShell((what) => {
            const {channels, myMembers} = store.getState().entities.channels;
            const list = Object.values(channels as Record<string, any>).filter((c) => myMembers[c.id] && !c.delete_at && c.display_name).
                sort((a, b) => b.last_post_at - a.last_post_at);
            openSheet({
                title: 'Share to…',
                tile: '↗',
                subtitle: what,
                x: 80,
                y: 80,
                items: [
                    {id: 'share_cancel', icon: '✕', text: 'Cancel', action: () => post({type: 'shareCancel'})},
                    ...list.map((c) => ({id: `share_${c.name}`, group: 'to', icon: '#', text: c.display_name, action: () => {
                        post({type: 'share', channelId: c.id});
                        openChannel(store, c.id);
                    }})),
                ],
            });
        });
        registry.registerPostTypeComponent('custom_c3_poll', Poll);
        registry.registerPostTypeComponent('custom_c3_checklist', CheckList);
        registry.registerChannelHeaderButtonAction(<i className='icon icon-information-outline' style={{fontSize: 18}}/>, () => details(null), 'Channel details', 'Channel details');
        registry.registerChannelHeaderMenuAction('New check list', async (channelId: string) => {
            const teamId = store.getState().entities.teams.currentTeamId;
            const r = await api('POST', '/commands/execute', {command: '/c3 checklist', channel_id: channelId, team_id: teamId});
            if (r?.trigger_id) {
                store.dispatch({type: 'RECEIVED_DIALOG_TRIGGER_ID', data: r.trigger_id});
            }
        });
    }

    uninitialize() {
        this.off.forEach((off) => off());
        document.getElementById('c3-style')?.remove();
    }
}

(window as any).registerPlugin(PLUGIN_ID, new Plugin());
