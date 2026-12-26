// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/account.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// #2457 Servers and Stats in the stock account menus (the avatar menu of a wide screen, the right drawer of a phone). The plugin API
// has no slot for a section there, so the two sections are drawn into the open menu; every stock item stays.

import {React} from './common';
import {ServerList, Stats, useRedraw} from './pages';

const MENUS = '#userAccountMenu, #sidebar-menu ul';

export function AccountSections() {
    const store = (window as any).ReactRedux.useStore();
    const [menu, setMenu] = React.useState(null);
    React.useEffect(() => {
        const find = () => setMenu(document.querySelector(MENUS));
        const watch = new MutationObserver(find);
        watch.observe(document.body, {childList: true, subtree: true});
        find();
        return () => watch.disconnect();
    }, []);
    return menu ? (window as any).ReactDOM.createPortal(<Sections store={store}/>, menu) : null;
}

function Sections({store}: {store: any}) {
    useRedraw();

    // a tap inside must not reach the menu; one that opens a page or a channel closes the menu behind it
    const keep = (e: any) => e.stopPropagation();
    const tap = (e: any) => {
        e.stopPropagation();
        if (e.target.closest('.c3-srow, .c3-bar, .c3-primary')) {
            store.dispatch({type: 'CLOSE_RHS_MENU'});
            (document.querySelector('#userAccountMenu')?.closest('.MuiPopover-root')?.querySelector('.MuiBackdrop-root') as HTMLElement | null)?.click();
        }
    };
    return (
        <li className='c3-acct' role='none' data-testid='c3-account' onClick={tap} onKeyDown={keep}>
            <section data-testid='account.servers'>
                <h3>{'Servers'}</h3>
                <ServerList store={store}/>
            </section>
            <Stats store={store}/>
        </li>
    );
}
