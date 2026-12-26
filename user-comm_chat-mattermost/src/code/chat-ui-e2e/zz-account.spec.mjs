// Named to run last: opening channels marks them read, which the unread counts of chat-ui.spec.mjs depend on.
// #2457 dark by default (login included), the server selector, the full Channel Info from the stock button, Servers and Stats in the
// stock account menu, and the plugin registered.
import {expect, test} from '@playwright/test';

import {login, row} from './helpers.mjs';

const shot = (page, name) => page.screenshot({path: `shots/${name}.png`});
const bg = (locator) => locator.evaluate((e) => getComputedStyle(e).backgroundColor);
const DARK = 'rgb(25, 27, 31)';
const FIELDS = ['name', 'display', 'group', 'project', 'category1', 'category2', 'category3', 'description', 'purpose', 'header', 'created', 'creator', 'id', 'url', 'subscribers', 'subscriber_list', 'rss1', 'rss1_state', 'rss2', 'rss2_state', 'topic', 'pinned', 'files', 'routing', 'notify', 'chart'];

test.describe('desktop', () => {
    test.use({viewport: {width: 1440, height: 900}});

    test('login page is dark', async ({page}) => {
        await page.addInitScript(() => localStorage.setItem('__landingPageSeen__', 'true'));
        await page.goto('/login');
        await expect(page.locator('.login-body')).toBeVisible({timeout: 60000});
        expect(await bg(page.locator('body'))).toBe(DARK);
        await shot(page, 'desktop-9-login');
    });

    test('dark by default for a user with no theme, and the plugin is registered', async ({page}) => {
        await login(page);
        // no theme saved, whatever an earlier run left: the client has to save it itself
        const me = (await (await page.request.get('/api/v4/users/me')).json()).id;
        const saved = (await (await page.request.get('/api/v4/users/me/preferences')).json()).filter((p) => p.category === 'theme');
        if (saved.length) {
            expect((await page.request.post(`/api/v4/users/${me}/preferences/delete`, {headers: {'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': (await page.context().cookies()).find((c) => c.name === 'MMCSRF').value}, data: saved})).ok()).toBeTruthy();
            await page.reload();
        }
        expect((await (await page.request.get('/api/v4/plugins/webapp')).json()).map((p) => p.id)).toContain('cloud-chat-ui');
        await expect(page.locator('#c3-style')).toHaveCount(1);
        await expect.poll(async () => {
            const prefs = await (await page.request.get('/api/v4/users/me/preferences')).json();
            return JSON.parse(prefs.find((p) => p.category === 'theme')?.value || '{}').type;
        }).toBe('Onyx');
        await expect.poll(() => page.evaluate(() => [document.documentElement, document.body].map((e) => getComputedStyle(e).getPropertyValue('--center-channel-bg').trim()).join(' '))).toContain('#191b1f');
    });

    test('the server selector tops the left pane', async ({page}) => {
        await login(page);
        const entry = page.getByTestId('c3-server-selector').locator('[data-testid^="selector.localhost"]').first();
        await expect(entry).toHaveAttribute('data-status', 'up');
        await expect(entry).toContainText(/(public|mesh) · \d+ ms/);
        await entry.click();
        await expect(page.getByTestId('c3-server-page')).toBeVisible();
    });

    test('the stock Channel Info button opens the full table, and closes it again', async ({page}) => {
        await login(page);
        await row(page, 'c3-stores-2-build-gha').click();
        const stock = page.locator('#channel-header button[aria-label="View Info"], #channel-header #channel-info-btn').first();
        await stock.click();
        for (const k of FIELDS) {
            await expect(page.getByTestId(`channel_info.c3.${k}`)).toBeVisible();
        }
        await expect(page.getByTestId('channel_info.c3.project')).toContainText('C3');
        await expect(page.getByTestId('channel_info.c3.category2')).toContainText('C3-STORES');
        await expect(page.getByTestId('channel_info.c3.creator')).toContainText('admin');
        await expect(page.getByTestId('channel_info.c3.subscriber_list')).toContainText('@bob');
        await expect(page.getByTestId('channel_info.c3.header')).toContainText('not set');
        await shot(page, 'desktop-10-info');
        await stock.click();
        await expect(page.getByTestId('c3-details')).toHaveCount(0);
    });

    test('account menu: every stock item, Servers and Stats, no edition notice', async ({page}) => {
        await login(page);
        await page.locator('#userAccountMenuButton').click();
        const menu = page.locator('#userAccountMenu');
        await expect(menu.getByTestId('account.servers').locator('[data-testid^="server.localhost"]').first()).toBeVisible();
        await expect(menu.getByTestId('c3-stats')).toBeVisible();
        await expect(menu).toContainText('Online');
        await expect(menu).toContainText('Log out');
        await expect(page.getByText('unsupported')).toHaveCount(0);
        await shot(page, 'desktop-11-account');
        await menu.getByTestId('account.servers').locator('[data-testid^="server.localhost"]').first().click();
        await expect(page.getByTestId('c3-server-page')).toBeVisible();
        await expect(page.locator('#userAccountMenu')).toHaveCount(0);
    });
});

test.describe('phone', () => {
    test.use({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true});

    test('account menu drawer: Servers and Stats, no edition notice', async ({page}) => {
        await login(page);
        await page.locator('.menu-toggle').first().click();
        const menu = page.locator('#sidebar-menu');
        await expect(menu.getByTestId('account.servers')).toBeAttached();
        await menu.getByTestId('account.servers').scrollIntoViewIfNeeded();
        await expect(menu.getByTestId('account.servers')).toBeInViewport();
        await expect(menu.getByTestId('c3-stats')).toBeAttached();
        await expect(menu.locator('.MenuStartTrial:visible')).toHaveCount(0);
        await shot(page, 'phone-6-account');
    });

    test('the server selector on a phone', async ({page}) => {
        await login(page);
        await page.locator('button.navbar-toggle, button[aria-label="Toggle sidebar"], .mobile-channel-header button').first().click();
        await expect(page.getByTestId('c3-server-selector')).toBeInViewport();
        await page.waitForTimeout(600);
        await shot(page, 'phone-7-selector');
    });
});
