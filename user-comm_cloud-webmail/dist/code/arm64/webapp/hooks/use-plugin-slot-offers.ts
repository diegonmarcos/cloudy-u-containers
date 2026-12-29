// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_cloud-webmail/src/code/arm64/webapp/hooks/use-plugin-slot-offers.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

'use client';

// Reactive accessor for sandboxed plugin slot offers. Components that gate
// layout on the *presence* of a plugin-supplied slot (e.g. a detail
// sidebar) read from here instead of the legacy `usePluginStore.slots` map.

import { useSyncExternalStore } from 'react';
import type { SlotName } from '@/lib/plugin-types';
import { offersForSlot, subscribe } from '@/lib/plugin-sandbox/registry';

export function usePluginSlotOffers(slotName: SlotName) {
  const getSnapshot = () => offersForSlot(slotName);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
