// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_cloud-webmail/src/code/arm64/webapp/lib/demo/fixtures/identities.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

import type { Identity } from '@/lib/jmap/types';

export function createDemoIdentities(): Identity[] {
  return [
    {
      id: 'demo-identity-primary',
      name: 'Demo User',
      email: 'demo@example.com',
      textSignature: 'Best regards,\nDemo User\nBulwark Mail Demo',
      htmlSignature: '<p>Best regards,<br><b>Demo User</b><br>Bulwark Mail Demo</p>',
      mayDelete: false,
    },
    {
      id: 'demo-identity-alias',
      name: 'Demo User',
      email: 'demo+newsletter@example.com',
      textSignature: '',
      htmlSignature: '',
      mayDelete: true,
    },
  ];
}
