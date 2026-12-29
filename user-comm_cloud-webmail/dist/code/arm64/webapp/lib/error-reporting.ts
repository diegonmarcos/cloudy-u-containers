// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_cloud-webmail/src/code/arm64/webapp/lib/error-reporting.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

import { debug } from "./debug";

interface ErrorReport {
  error: Error;
  errorInfo?: React.ErrorInfo;
  zone: string;
  timestamp: Date;
  userAgent: string;
  url: string;
}

/**
 * Report an error to the logging system.
 * In debug mode, logs detailed information to the console.
 * Future: Can be extended to send to external error tracking services.
 */
export function reportError(
  error: Error,
  zone: string,
  errorInfo?: React.ErrorInfo
): void {
  const report: ErrorReport = {
    error,
    errorInfo,
    zone,
    timestamp: new Date(),
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "SSR",
    url: typeof window !== "undefined" ? window.location.href : "",
  };

  // Always log errors
  debug.error(`[ErrorBoundary:${zone}]`, error.message, {
    stack: error.stack,
    componentStack: errorInfo?.componentStack,
    url: report.url,
    timestamp: report.timestamp.toISOString(),
  });

  // Future: Send to error tracking service (Sentry, etc.)
  // if (process.env.NODE_ENV === 'production') {
  //   sendToErrorService(report);
  // }
}
