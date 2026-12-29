// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_cloud-webmail/src/code/arm64/webapp/lib/__tests__/stalwart-principal.test.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/stalwart/jmap-passthrough', () => ({
  stalwartJmap: vi.fn(),
  requireResult: (responses: Array<[string, unknown, string]>, method: string) => {
    const match = responses.find((r) => r[0] === method);
    if (!match) throw new Error('missing ' + method);
    return match[1];
  },
}));

import { fetchPrincipalDisplayName } from '@/lib/stalwart/principal';
import { stalwartJmap } from '@/lib/stalwart/jmap-passthrough';

const mockedJmap = stalwartJmap as unknown as ReturnType<typeof vi.fn>;

const fakeClient = (opts: { stalwart?: boolean; accountId?: string } = {}) =>
  ({
    hasAccountCapability: (cap: string) => (opts.stalwart ?? true) && cap === 'urn:stalwart:jmap',
    getAccountId: () => opts.accountId ?? 'acc-1',
  }) as never;

describe('fetchPrincipalDisplayName (#900)', () => {
  beforeEach(() => {
    mockedJmap.mockReset();
  });

  it('reads the live principal description via x:Account/get on the given slot', async () => {
    mockedJmap.mockResolvedValueOnce([
      ['x:Account/get', { list: [{ id: 'acc-1', description: '  Renamed User  ' }] }, '0'],
    ]);

    const name = await fetchPrincipalDisplayName(fakeClient(), 2);

    expect(name).toBe('Renamed User');
    expect(mockedJmap).toHaveBeenCalledWith(
      [['x:Account/get', { accountId: 'acc-1', ids: ['acc-1'] }, '0']],
      { slot: 2 },
    );
  });

  it('skips the lookup entirely on non-Stalwart servers', async () => {
    const name = await fetchPrincipalDisplayName(fakeClient({ stalwart: false }));

    expect(name).toBeNull();
    expect(mockedJmap).not.toHaveBeenCalled();
  });

  it('returns null for an empty description so callers keep their fallback', async () => {
    mockedJmap.mockResolvedValueOnce([
      ['x:Account/get', { list: [{ id: 'acc-1', description: '' }] }, '0'],
    ]);

    expect(await fetchPrincipalDisplayName(fakeClient())).toBeNull();
  });

  it('swallows passthrough errors (e.g. forbidden for this user)', async () => {
    mockedJmap.mockRejectedValueOnce(new Error('forbidden'));

    await expect(fetchPrincipalDisplayName(fakeClient())).resolves.toBeNull();
  });
});
