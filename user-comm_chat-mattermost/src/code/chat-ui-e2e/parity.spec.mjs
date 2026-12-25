// #2339 NEVER SIMPLIFY: every screen of the React Native app that is the web client's job is reached here, one check per parity id
// (ac_cloud-chat/shell/parity.json in cloudy-u-android names these ids). Soft checks: one run lists every missing place.
import {expect, test} from '@playwright/test';

import {login, row} from './helpers.mjs';

test.use({viewport: {width: 1440, height: 900}});

const dialog = (page) => page.getByRole('dialog').first();
const esc = async (page) => {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
};

test('parity: every React Native screen has its place in the web client', async ({page}) => {
    test.setTimeout(240000);
    await login(page);
    const seen = (id, locator) => expect.soft(locator, id).toBeVisible({timeout: 10000});

    await seen('channel', page.locator('#post_textbox'));
    await seen('emoji', page.locator('#emojiPickerButton'));
    await expect.soft(page.locator('#fileUploadInput, input[type="file"]').first(), 'attach').toBeAttached();
    await seen('new_channel_dm', page.locator('#browseOrAddChannelMenuButton'));

    await page.getByTestId('c3-jump').click();
    await seen('find_channels', dialog(page));
    await esc(page);

    for (const [id, path] of [['threads', '/main/threads'], ['drafts', '/main/drafts']]) {
        await page.goto(path);
        await expect.soft(page.locator('#app-content'), id).toContainText(id === 'threads' ? /thread/i : /draft/i);
    }
    await page.goto('/main/channels/town-square');
    await expect(page.getByTestId('c3-sidebar')).toBeVisible();

    for (const [id, title] of [['mentions', 'Recent mentions'], ['saved', 'Saved messages']]) {
        await page.locator(`.c3-tools button[title="${title}"]`).click();
        await seen(id, page.locator('#sidebar-right'));
        await page.locator(`.c3-tools button[title="${title}"]`).click();
    }
    await seen('search', page.locator('[aria-label="Search"], #searchFormContainer, #searchBox').first());

    await page.locator('.c3-tools button[title="Settings"]').click();
    await seen('settings', dialog(page));
    await esc(page);

    await page.getByTestId('c3-you').click();
    await seen('profile', page.getByTestId('c3-profile'));
    for (const id of ['custom_status', 'your_profile', 'settings', 'logout']) {
        await seen(`profile.${id}`, page.getByTestId(`profile.${id}`));
    }
    await page.getByTestId('profile.your_profile').click();
    await seen('edit_profile', dialog(page));
    await esc(page);
    await page.getByTestId('c3-page-close').click().catch(() => {});

    await page.goto('/main/channels/c3-stores-1-src-commits');
    const post = page.locator('.post').last();
    await post.hover();
    await seen('post_options', post.locator('[data-testid^="PostDotMenu-Button"]'));
    await post.locator('[data-testid^="PostDotMenu-Button"]').click().catch(() => {});
    for (const [id, name] of [['reply', /reply/i], ['save', /save/i], ['pin', /pin to channel/i], ['permalink', /copy link/i]]) {
        await seen(id, page.getByRole('menuitem', {name}).first());
    }
    await esc(page);

    await row(page, 'c3-stores-2-build-gha').click({button: 'right'});
    await page.getByTestId('channel_menu.details').click();
    for (const tab of ['members', 'pinned', 'files', 'settings']) {
        await seen(`details.${tab}`, page.getByTestId(`channel_info.tab.${tab}`));
    }
});
