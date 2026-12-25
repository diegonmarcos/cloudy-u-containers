// The signed-in web client of the throwaway server.
import {expect} from '@playwright/test';

export async function login(page) {
    await page.addInitScript(() => localStorage.setItem('__landingPageSeen__', 'true'));
    const r = await page.request.post('/api/v4/users/login', {headers: {'X-Requested-With': 'XMLHttpRequest'}, data: {login_id: 'admin', password: 'Test-Passw0rd-1'}});
    expect(r.ok()).toBeTruthy();
    await page.goto('/main/channels/town-square');
    await expect(page.locator('#post_textbox')).toBeVisible({timeout: 60000});
}

export const row = (page, slug) => page.getByTestId(`channel.${slug}`).first();
