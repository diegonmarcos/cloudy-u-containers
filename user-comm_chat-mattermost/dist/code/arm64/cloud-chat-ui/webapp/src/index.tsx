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

import {api} from './ui/api';
import {React} from './ui/common';
import {Details, setDetailsChannel} from './ui/details';
import {MenuRoot} from './ui/menu';
import {CheckList, Poll} from './ui/posts';
import {makeSidebar} from './ui/sidebar';
import {CSS} from './ui/styles';

export const PLUGIN_ID = 'cloud-chat-ui';

class Plugin {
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
        registry.registerLeftSidebarHeaderComponent(makeSidebar(details));
        registry.registerRootComponent(MenuRoot);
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
        document.getElementById('c3-style')?.remove();
    }
}

(window as any).registerPlugin(PLUGIN_ID, new Plugin());
