// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_cloud-webmail/src/code/arm64/webapp/components/plugins/plugin-slot-renderer.tsx
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

'use client';

import React from 'react';
import type { SlotRegistration } from '@/lib/plugin-types';
import { PluginErrorBoundary } from './plugin-error-boundary';

interface PluginSlotRendererProps {
  registration: SlotRegistration;
  fallback?: React.ReactNode;
  extraProps?: Record<string, unknown>;
}

export function PluginSlotRenderer({ registration, fallback = null, extraProps }: PluginSlotRendererProps) {
  const Component = registration.component;

  return (
    <PluginErrorBoundary pluginId={registration.pluginId} fallback={fallback}>
      <Component {...(extraProps ?? {})} />
    </PluginErrorBoundary>
  );
}
