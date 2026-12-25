// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/common.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// Shared bits: React from the webapp, the data columns of a dense row, and the right-click / long-press handlers.

export const React = (window as any).React;
export const {useSelector, useStore} = (window as any).ReactRedux || {};

export function Columns({row}: {row: any}) {
    const pill = row.unread || row.mentions;
    const mention = row.mentions > 0 ? `@${row.mentions}` : '';
    return (
        <>
            {row.sev ? <span className={`c3-sev c3-sev-${row.sev}`}/> : <span className='c3-nosev'>{'-'}</span>}
            <span className='c3-cnt'>{row.count ?? '-'}</span>
            <span className='c3-unr'>
                {pill > 0 && <span className={`c3-pill${row.alert ? ' c3-alert' : ''}`}>{mention && row.unread > row.mentions ? `${mention}·${row.unread}` : mention || row.unread}</span>}
            </span>
            <span className='c3-age'>{row.age}</span>
        </>
    );
}

export const LONG_PRESS_MS = 500;
let pressed: any;
let fired = 0;

const cancel = () => {
    clearTimeout(pressed?.timer);
    pressed = undefined;
};

/** Handlers for a row: click = tap; right-click or a 500 ms touch = menu (the click that follows a long press is swallowed). */
export function pressable(tap: () => void, menu: (x: number, y: number) => void) {
    return {
        onClick: (e: any) => {
            e.preventDefault();
            if (Date.now() - fired > 700) {
                tap();
            }
        },
        onContextMenu: (e: any) => {
            e.preventDefault();
            e.stopPropagation();
            cancel();
            fired = e.nativeEvent?.pointerType === 'touch' ? Date.now() : fired;
            menu(e.clientX, e.clientY);
        },
        onTouchStart: (e: any) => {
            const t = e.touches[0];
            cancel();
            pressed = {x: t.clientX, y: t.clientY, timer: setTimeout(() => {
                fired = Date.now();
                menu(t.clientX, t.clientY);
            }, LONG_PRESS_MS)};
        },
        onTouchMove: (e: any) => {
            const t = e.touches[0];
            if (pressed && Math.hypot(t.clientX - pressed.x, t.clientY - pressed.y) > 10) {
                cancel();
            }
        },
        onTouchEnd: (e: any) => {
            cancel();
            if (Date.now() - fired < 700) {
                fired = Date.now();
                e.preventDefault();
            }
        },
        onTouchCancel: cancel,
    };
}
