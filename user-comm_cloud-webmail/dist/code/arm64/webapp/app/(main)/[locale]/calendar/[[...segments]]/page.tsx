// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_cloud-webmail/src/code/arm64/webapp/app/(main)/[locale]/calendar/[[...segments]]/page.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

import { CalendarApp } from "@/components/calendar/calendar-app";

// Calendar permalinks (#733):
//   /calendar                        the stored view, today
//   /calendar/<view>/<YYYY-MM-DD>    a view anchored on a date
//   /calendar/event/<eventId>        one event, with ?calendar=<id> to
//                                    disambiguate across accounts
export default async function CalendarRoute({
  params,
}: {
  params: Promise<{ segments?: string[] }>;
}) {
  const { segments } = await params;
  return <CalendarApp linkSegments={segments ?? []} />;
}
