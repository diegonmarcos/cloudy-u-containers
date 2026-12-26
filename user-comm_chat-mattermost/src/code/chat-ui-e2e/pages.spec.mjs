// #2082 Groups rail and All feed; #2405 servers, server page, Profile servers and stats.
import {expect, test} from '@playwright/test';

import {login, row} from './helpers.mjs';

const shot = (page, name) => page.screenshot({path: `shots/${name}.png`});

test.describe('desktop', () => {
    test.use({viewport: {width: 1440, height: 900}});

    test('group rail, All feed, New Topic', async ({page}) => {
        await login(page);
        await expect(page.locator('[data-category="c3group:ops"]')).toContainText('Ops');
        await row(page, 'ops--general').click();
        const rail = page.getByTestId('c3_groups.rail');
        await expect(rail).toContainText('Ops');
        const items = rail.locator('[data-testid^="c3_groups.rail.item."]');
        await expect(items.first()).toBeVisible();
        const before = await items.count();
        await rail.getByTestId('c3_groups.rail.item.__all__').click();
        const feed = page.getByTestId('c3_groups.all_feed');
        await expect(feed).toContainText('from the general topic');
        await expect(feed).toContainText('from the alerts topic');
        await expect(feed).toContainText('Pick a topic to write.');
        // drawn and on top: a post under the channel header would not receive the click
        await feed.getByText('from the general topic').click({trial: true, timeout: 5000});
        await shot(page, 'desktop-6-group-all');
        await rail.getByTestId('c3_groups.rail.new_topic').click();
        const label = `Deploys ${Date.now() % 100000}`;
        await page.getByTestId('c3-form.label').fill(label);
        await page.getByTestId('c3-form.save').click();
        await expect(page).toHaveURL(/channels\/ops--deploys/);
        await expect(items).toHaveCount(before + 1);
    });

    test('server status is real, edits persist', async ({page}) => {
        await login(page);
        await page.getByTestId('c3-servers-icon').click();
        const server = page.getByTestId('c3-servers').locator('[data-testid^="server.localhost"]').first();
        await expect(server).toHaveAttribute('data-status', 'up');
        await shot(page, 'desktop-7-servers');
        await server.click();
        const status = (k) => page.getByTestId(`server.status.${k}`);
        await expect(status('public')).toContainText(/reachable in \d+ ms/);
        await expect(status('version')).toContainText((await (await page.request.get('/api/v4/config/client?format=old')).json()).Version);
        await expect(status('plugin')).toContainText('0.3.0 · enabled');
        await expect(status('websocket')).toContainText('connected since');
        await expect(status('user')).toContainText('admin');
        await page.getByTestId('server.field.mesh').fill('http://127.0.0.1:1');
        await page.getByTestId('server.field.name').fill('My chat');
        await page.getByTestId('server.field.login').fill('admin');
        await page.getByTestId('server.field.notify').uncheck();
        await page.getByTestId('server.save').click();
        await expect(page.getByTestId('server.saved')).toHaveText('Saved');
        // a route that does not answer is never drawn as up
        await page.getByTestId('server.check').click();
        await expect(status('mesh')).not.toContainText(/reachable in \d+ ms$/);
        await expect(status('mesh')).toContainText(/unknown|unreachable/);
        await shot(page, 'desktop-8-server');
        await page.reload();
        await page.getByTestId('c3-servers-icon').click();
        await page.getByTestId('c3-servers').locator('[data-testid^="server.localhost"]').first().click();
        await expect(page.getByTestId('server.field.name')).toHaveValue('My chat');
        await expect(page.getByTestId('server.field.mesh')).toHaveValue('http://127.0.0.1:1');
        await expect(page.getByTestId('server.field.login')).toHaveValue('admin');
        await expect(page.getByTestId('server.field.notify')).not.toBeChecked();
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('c3-server-page')).toHaveCount(0);
        await page.goBack();
        await expect(page.getByTestId('c3-servers')).toHaveCount(0);
    });

    test('a server that stops answering shows as down', async ({page}) => {
        await login(page);
        await page.route('**/api/v4/system/ping', (route) => route.abort());
        await page.getByTestId('c3-servers-icon').click();
        await expect(page.getByTestId('c3-servers').locator('[data-testid^="server.localhost"]').first()).toHaveAttribute('data-status', 'down');
    });
});

test.describe('phone', () => {
    test.use({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true});

    test('Profile: Servers and a Stats chart equal to the unread counts; a bar opens its channel', async ({page, request}) => {
        await login(page);
        // a fresh unread post of another user, whatever the earlier tests read
        const auth = await request.post('/api/v4/users/login', {data: {login_id: 'bob', password: 'Test-Passw0rd-1'}});
        const headers = {Authorization: `Bearer ${auth.headers().token}`};
        const target = await (await request.get('/api/v4/teams/name/main/channels/name/c3-infra-host-oci-apps', {headers})).json();
        for (const n of [1, 2]) {
            await request.post('/api/v4/posts', {headers, data: {channel_id: target.id, message: `disk warning again ${n}`}});
        }
        await page.locator('button.navbar-toggle, button[aria-label="Toggle sidebar"], .mobile-channel-header button').first().click();
        const pill = await row(page, 'c3-infra-host-oci-apps').locator('.c3-pill').textContent();
        await page.getByTestId('c3-tab-you').click();
        await expect(page.getByTestId('profile.servers').locator('[data-testid^="server.localhost"]').first()).toBeVisible();
        const bar = page.getByTestId(`stats.channel.${target.id}`);
        await expect(bar).toHaveAttribute('data-count', pill);
        // projects largest first, and the categories inside each project too
        const desc = (l) => expect(l).toEqual([...l].sort((a, b) => b - a));
        const counts = (l) => l.evaluateAll((els) => els.map((e) => Number(e.dataset.count)));
        const stats = page.getByTestId('c3-profile');
        desc(await counts(stats.locator('[data-testid^="stats.project."]')));
        for (const block of await stats.getByTestId('stats.projectblock').all()) {
            desc(await counts(block.locator('[data-testid^="stats.group."]')));
        }
        await shot(page, 'phone-5-profile');
        await page.getByTestId('stats.toggle').click();
        await expect(page.getByTestId('stats.table')).toContainText(pill);
        await page.getByTestId('stats.toggle').click();
        await bar.click();
        await expect(page).toHaveURL(/c3-infra-host-oci-apps/);
        await expect(page.getByTestId('c3-profile')).toHaveCount(0);
    });
});
