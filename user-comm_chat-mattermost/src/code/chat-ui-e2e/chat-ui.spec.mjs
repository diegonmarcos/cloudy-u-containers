// #2339 the web client of the throwaway server, as the owner sees it: desktop and phone width.
import {readFileSync} from 'node:fs';

import {expect, test} from '@playwright/test';

const shot = (page, name) => page.screenshot({path: `shots/${name}.png`});

async function login(page) {
    await page.addInitScript(() => localStorage.setItem('__landingPageSeen__', 'true'));
    const r = await page.request.post('/api/v4/users/login', {headers: {'X-Requested-With': 'XMLHttpRequest'}, data: {login_id: 'admin', password: 'Test-Passw0rd-1'}});
    expect(r.ok()).toBeTruthy();
    await page.goto('/main/channels/town-square');
    await expect(page.locator('#post_textbox')).toBeVisible({timeout: 60000});
}

const row = (page, slug) => page.getByTestId(`channel.${slug}`).first();
const folder = (page, id) => page.getByTestId(`tree_folder.${id}`);
const sheet = (page) => page.getByTestId('channel_menu');
const item = (page, id) => page.getByTestId(`channel_menu.${id}`);

test.describe('desktop', () => {
    test.use({viewport: {width: 1440, height: 900}});

    test('nested folder tree, unread counts, collapse', async ({page}) => {
        await login(page);
        await expect(page.getByTestId('c3-sidebar')).toBeVisible();
        await expect(page.locator('#sidebar-left')).toBeHidden();
        await expect(folder(page, 'c3')).toHaveAttribute('data-depth', '0');
        await expect(folder(page, 'c3-stores')).toHaveAttribute('data-depth', '1');
        await expect(folder(page, 'c3-obsv-engines')).toHaveAttribute('data-depth', '2');
        await expect(folder(page, 'c3-stores').locator('.c3-pill')).toContainText('3');
        await expect(row(page, 'c3-stores-2-build-gha').locator('.c3-pill')).toContainText('2');
        await expect(row(page, 'c3-stores-2-build-gha').locator('.c3-sev-error')).toBeVisible();
        for (const chip of ['all', 'unread', 'errors', 'mentions', 'muted', 'feeds']) {
            await expect(page.getByTestId(`chip.${chip}`)).toBeVisible();
        }
        await shot(page, 'desktop-1-tree');
        await page.getByTestId('c3-jump').click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await folder(page, 'c3-stores').click();
        await expect(folder(page, 'c3-stores')).toHaveAttribute('aria-expanded', 'false');
        await expect(row(page, 'c3-stores-2-build-gha')).toHaveCount(0);
        await page.reload();
        await expect(folder(page, 'c3-stores')).toHaveAttribute('aria-expanded', 'false');
        await folder(page, 'c3-stores').click();
        await expect(row(page, 'c3-stores-2-build-gha')).toBeVisible();
        await page.getByTestId('chip.feeds').click();
        await expect(page.locator('[data-testid^="channel."]')).toHaveCount(1);
    });

    test('right-click menu: every action, outside click / Esc / Back close it without opening the row', async ({page}) => {
        await login(page);
        const url = page.url();
        await row(page, 'c3-stores-2-build-gha').click({button: 'right'});
        for (const id of ['mark_read', 'mute', 'star', 'move_folder', 'copy_url', 'copy_rss', 'details', 'leave']) {
            await expect(item(page, id)).toBeVisible();
        }
        await shot(page, 'desktop-2-channel-menu');
        const under = await row(page, 'c3-stores-1-src-commits').boundingBox();
        await page.mouse.click(under.x + 20, under.y + 5);
        await expect(sheet(page)).toHaveCount(0);
        expect(page.url()).toBe(url);
        await row(page, 'c3-stores-2-build-gha').click({button: 'right'});
        await page.keyboard.press('Escape');
        await expect(sheet(page)).toHaveCount(0);
        await row(page, 'c3-stores-2-build-gha').click({button: 'right'});
        await page.goBack();
        await expect(sheet(page)).toHaveCount(0);
        expect(page.url()).toBe(url);
        await folder(page, 'c3-obsv').click({button: 'right'});
        for (const id of ['mark_read', 'all_mute', 'all_unmute', 'collapse_all', 'sort', 'errors_only']) {
            await expect(item(page, id)).toBeVisible();
        }
        await shot(page, 'desktop-3-folder-menu');
    });

    test('channel details: every field', async ({page}) => {
        await login(page);
        await row(page, 'c3-stores-2-build-gha').click({button: 'right'});
        await item(page, 'details').click();
        const field = (k) => page.getByTestId(`channel_info.c3.${k}`);
        await expect(field('name')).toContainText('c3-stores-2-build-gha');
        await expect(field('group')).toContainText('C3 › C3-STORES (project C3)');
        await expect(field('description')).toContainText('Purpose of c3-stores-2-build-gha');
        await expect(field('created')).toContainText('by admin');
        await expect(field('url')).toContainText('/main/channels/c3-stores-2-build-gha');
        await expect(field('subscribers')).toContainText('2 members');
        await expect(field('rss1')).toContainText('ci_gha.atom');
        await expect(field('rss2')).toContainText('second.atom');
        for (const k of ['display', 'routing', 'notify', 'chart']) {
            await expect(field(k)).toBeVisible();
        }
        await shot(page, 'desktop-4-details');
        for (const tab of ['members', 'feeds', 'pinned', 'files', 'settings']) {
            await page.getByTestId(`channel_info.tab.${tab}`).click();
        }
        await expect(page.getByTestId('channel_info.leave')).toBeVisible();
    });

    test('mark folder read, then move a channel (the RN preference)', async ({page}) => {
        await login(page);
        await folder(page, 'c3-infra').click({button: 'right'});
        await item(page, 'mark_read').click();
        await expect(folder(page, 'c3-infra').locator('.c3-pill')).toHaveCount(0);
        await row(page, 'c3-stores-1-src-commits').click({button: 'right'});
        await item(page, 'move_folder').click();
        await item(page, 'folder_c3-bot').click();
        await expect.poll(async () => {
            const prefs = await (await page.request.get('/api/v4/users/me/preferences/cloud_chat')).json();
            return prefs.find((p) => p.name.startsWith('mv.'))?.value;
        }).toBe('c3-bot');
        await row(page, 'c3-stores-1-src-commits').click({button: 'right'});
        await expect(sheet(page)).toContainText('moved');
        await item(page, 'move_folder').click();
        await item(page, 'folder_declared').click();
    });

    test('poll vote reaches the sender, check list tick', async ({page}) => {
        await login(page);
        await row(page, 'c3-bot-2-questions').click();
        const poll = page.locator('[data-testid^="c3_poll."]').first();
        await expect(poll).toContainText('Deploy now?');
        await expect(poll).toContainText('No votes');
        await poll.getByTestId('c3_poll.option.0').click();
        await expect(poll).toContainText('1 vote');
        await expect(poll).toContainText('100%');
        await expect(poll.getByTestId('c3_poll.voters.0')).toContainText('admin');
        await expect(page.locator('.post:has(.c3-poll) .attachment__list:visible')).toHaveCount(0);
        await expect.poll(() => readFileSync('poll-answers.json', 'utf8')).toContain('"option_ids": [0]');
        const list = page.locator('[data-testid^="c3_checklist."]').first();
        await list.getByTestId('c3_checklist.task.1').click();
        await expect(list.getByTestId('c3_checklist.who.1')).toContainText('admin');
        await expect(list.getByTestId('c3_checklist.done')).toContainText('1 of 2');
        await shot(page, 'desktop-5-poll-checklist');
    });
});

test.describe('phone', () => {
    test.use({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true});

    const openSidebar = async (page) => {
        await page.locator('button.navbar-toggle, button[aria-label="Toggle sidebar"], .mobile-channel-header button').first().click();
        await expect(page.getByTestId('c3-sidebar')).toBeInViewport();
        await page.waitForTimeout(600); // the slide-in
    };

    test('tree, long-press, outside tap, details as a full page', async ({page}) => {
        await login(page);
        await openSidebar(page);
        await shot(page, 'phone-1-tree');
        const cdp = await page.context().newCDPSession(page);
        const press = async (locator) => {
            await locator.scrollIntoViewIfNeeded();
            const b = await locator.boundingBox();
            const at = [{x: b.x + 40, y: b.y + (b.height / 2)}];
            await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: at});
            await page.waitForTimeout(800);
            await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
        };
        const url = page.url();
        await press(row(page, 'c3-stores-2-build-gha'));
        await expect(sheet(page)).toBeVisible();
        expect(page.url()).toBe(url);
        await shot(page, 'phone-2-channel-menu');
        await page.touchscreen.tap(195, 60);
        await expect(sheet(page)).toHaveCount(0);
        expect(page.url()).toBe(url);
        await press(folder(page, 'c3-obsv'));
        await expect(item(page, 'errors_only')).toBeVisible();
        await shot(page, 'phone-3-folder-menu');
        expect(page.url()).toBe(url);
        await page.goBack();
        await expect(sheet(page)).toHaveCount(0);
        await press(row(page, 'c3-stores-2-build-gha'));
        await item(page, 'details').click();
        await expect(page.getByTestId('c3-details')).toBeInViewport();
        await expect(page.getByTestId('c3-sidebar')).not.toBeInViewport();
        await page.waitForTimeout(600);
        await expect(page.getByTestId('channel_info.c3.name')).toContainText('c3-stores-2-build-gha');
        await shot(page, 'phone-4-details');
    });
});
