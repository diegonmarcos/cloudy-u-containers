// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/lib/notify.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2457 a tapped phone notification opens its channel: the shell's Notification bridge only gets a title and a body, so the client's
// own destination of each notification is left here under them for the bridge to read.

export function notificationKey(title: string, body: string): string {
    return `${title}\n${body}`;
}

/** Mattermost's desktop notification hook: records where the notification leads and changes nothing. */
export function noteNotificationUrl<A extends {title: string; body: string; url?: string}>(w: {__c3NotifyUrls?: Record<string, string>}, args: A): {args: A} {
    if (args.url) {
        (w.__c3NotifyUrls ||= {})[notificationKey(args.title, args.body)] = args.url;
    }
    return {args};
}
