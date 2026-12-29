// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_cloud-webmail/src/code/arm64/webapp/hooks/use-pane-size.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

"use client";

import { createContext, useContext } from "react";

/**
 * Width of the pane that's hosting the current subtree, in CSS pixels.
 * `null` means "no pane is providing a size" - fall back to viewport-based
 * media queries. Set by the Pro shell on each split pane via ResizeObserver.
 */
export const PaneSizeContext = createContext<number | null>(null);

export function usePaneSize(): number | null {
  return useContext(PaneSizeContext);
}
