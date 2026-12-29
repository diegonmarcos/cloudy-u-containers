// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_cloud-webmail/src/code/arm64/webapp/lib/auth/active-account-slot.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

import { useAccountStore } from '@/stores/account-store';
import { useAuthStore } from '@/stores/auth-store';

export function getActiveAccountSlot(): number | null {
  const authState = useAuthStore.getState();
  const accountState = useAccountStore.getState();
  const activeAccountId = authState.activeAccountId ?? accountState.activeAccountId;
  const activeAccount = activeAccountId
    ? accountState.getAccountById(activeAccountId)
    : accountState.getActiveAccount();

  return typeof activeAccount?.cookieSlot === 'number' ? activeAccount.cookieSlot : null;
}

export function getActiveAccountSlotHeaders(): Record<string, string> {
  const slot = getActiveAccountSlot();
  return slot === null ? {} : { 'X-JMAP-Cookie-Slot': String(slot) };
}