// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/test/notify.test.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2457 the destination of each notification, left under its title and body for the phone's bridge.

import {noteNotificationUrl, notificationKey} from '../src/lib/notify';

describe('notification destination', () => {
    it('records Mattermost\'s channel URL and changes nothing', () => {
        const w: {__c3NotifyUrls?: Record<string, string>} = {};
        const args = {title: 'c3-bot', body: 'hello', url: '/team/channels/c3-bot'};
        expect(noteNotificationUrl(w, args)).toEqual({args});
        expect(w.__c3NotifyUrls?.[notificationKey('c3-bot', 'hello')]).toBe('/team/channels/c3-bot');
        expect(notificationKey('c3-bot', 'hello')).toBe('c3-bot\nhello');
    });

    it('records nothing without a destination', () => {
        const w: {__c3NotifyUrls?: Record<string, string>} = {};
        noteNotificationUrl(w, {title: 'x', body: 'y'});
        expect(w.__c3NotifyUrls).toBeUndefined();
    });
});
