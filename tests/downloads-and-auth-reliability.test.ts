import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const drive = readFileSync("lib/drive.ts", "utf8");
const exportJobs = readFileSync("lib/export-jobs.ts", "utf8");
const jobDownloadRoute = readFileSync("app/api/ads/export-jobs/[id]/download/route.ts", "utf8");
const singleDownloadRoute = readFileSync("app/api/ads/[id]/download/route.ts", "utf8");
const exportZipRoute = readFileSync("app/api/ads/export-zip/route.ts", "utf8");
const clientDownload = readFileSync("lib/client-download.ts", "utf8");
const dashboardClient = readFileSync("components/dashboard/dashboard-client.tsx", "utf8");
const bulkProgress = readFileSync("components/campaigns/bulk-download-progress.tsx", "utf8");
const versionPreview = readFileSync("components/review/ad-version-preview.tsx", "utf8");

const passwordSecurity = readFileSync("lib/password-security.ts", "utf8");
const passwordActions = readFileSync("app/actions/password.ts", "utf8");
const middleware = readFileSync("middleware.ts", "utf8");
const loginForm = readFileSync("components/login-form.tsx", "utf8");
const resetUpdate = readFileSync("app/reset-password/update/page.tsx", "utf8");
const userSettings = readFileSync("components/settings/user-settings-client.tsx", "utf8");
const securityPanel = readFileSync("components/admin/security-settings-panel.tsx", "utf8");
const deployYml = readFileSync(".github/workflows/deploy.yml", "utf8");

describe("Download reliability fixes", () => {
  it("disables proxy buffering on all download endpoints", () => {
    expect(jobDownloadRoute).toContain('"X-Accel-Buffering": "no"');
    expect(singleDownloadRoute).toContain('"X-Accel-Buffering": "no"');
    expect(exportZipRoute).toContain('"X-Accel-Buffering": "no"');
  });

  it("supports HEAD and HTTP Range resumption on export-job ZIP downloads", () => {
    expect(jobDownloadRoute).toContain("export async function HEAD(");
    expect(jobDownloadRoute).toContain('"Accept-Ranges": "bytes"');
    expect(jobDownloadRoute).toContain("status: 206");
    expect(jobDownloadRoute).toContain("status: 416");
    expect(jobDownloadRoute).toContain("(!range || range.start === 0)");
  });

  it("applies write backpressure and detects orphaned jobs in background ZIP exports", () => {
    expect(exportJobs).toContain('await once(output, "drain")');
    expect(exportJobs).toContain("ZIP preparation was interrupted by a server restart");
  });

  it("streams folder single-ad downloads instead of buffering via zipSync", () => {
    expect(singleDownloadRoute).not.toContain("zipSync(");
    expect(singleDownloadRoute).toContain("streamFolderZip");
  });

  it("enables Shared Drives and avoids permanently caching null Drive auth", () => {
    expect(drive).toContain("supportsAllDrives: true");
    expect(drive).toContain("includeItemsFromAllDrives: true");
    expect(drive).toContain("supportsAllDrives=true");
  });

  it("defers URL.revokeObjectURL and hands off bulk/large downloads to the browser", () => {
    expect(clientDownload).toContain("window.setTimeout(() => URL.revokeObjectURL(objectUrl)");
    expect(clientDownload).toContain("triggerBrowserDownload");
    expect(versionPreview).toContain("window.setTimeout(() => URL.revokeObjectURL(url), 60_000)");
    expect(dashboardClient).toContain("triggerBrowserDownload(downloadUrl, filename)");
    expect(bulkProgress).toContain("triggerBrowserDownload(downloadUrl, filename)");
    expect(dashboardClient).toContain('href={`/api/ads/export-jobs/${job.id}/download`}');
    expect(bulkProgress).toContain('href={`/api/ads/export-jobs/${job.id}/download`}');
  });
});

describe("Auth & credential reliability fixes", () => {
  it("stops storing unbounded password_history arrays inside JWT user_metadata", () => {
    expect(passwordSecurity).toContain("password_history: null");
    expect(passwordSecurity).not.toContain("password_history: metaHistory");
  });

  it("does not reset 30-day password expiration inside isPasswordReused", () => {
    const reuseFn = passwordSecurity.slice(
      passwordSecurity.indexOf("export async function isPasswordReused"),
      passwordSecurity.indexOf("export async function recordPasswordChange")
    );
    expect(reuseFn).not.toContain("recordPasswordChange(");
  });

  it("fails open instead of falsely expiring users on transient GoTrue lookup errors", () => {
    expect(passwordSecurity).toContain("authLookupFailed");
    expect(passwordSecurity).toContain("failing open instead of forcing lockout");
  });

  it("reduces refresh-token rotation races in middleware and GoTrue deploy config", () => {
    expect(middleware).toContain('pathname === "/api/announcements/pending"');
    expect(middleware).toContain('pathname === "/api/attendance"');
    expect(middleware).toContain('pathname === "/api/user-sessions"');
    expect(deployYml).toContain("GOTRUE_SECURITY_REFRESH_TOKEN_REUSE_INTERVAL=60");
  });

  it("normalizes login email, syncs browser password managers, and prevents wrong-account resets", () => {
    expect(loginForm).toContain("email: email.trim().toLowerCase()");
    expect(resetUpdate).toContain('autoComplete="username"');
    expect(resetUpdate).toContain("Updating password for");
    expect(resetUpdate).not.toContain("supabase.auth.getSession()");
    expect(userSettings).toContain('autoComplete="username"');
    expect(userSettings).toContain("signInWithPassword");
    expect(securityPanel).not.toContain("Open Link");
  });

  it("uses Resend as primary password-reset mailer with Task Manager support@satmi.in credentials", () => {
    expect(passwordSecurity).toContain("resolvePasswordResetFromAddress");
    expect(passwordSecurity).toContain("Primary email delivery: Dispatch via Resend");
    expect(passwordSecurity).toContain("AdFlow <support@satmi.in>");
    expect(passwordActions).toContain("generateDirectLink: false");
    expect(deployYml).toContain("pm2 jlist");
    expect(deployYml).toContain("Synced Resend keys into existing");
    expect(deployYml).toContain("GOTRUE_SMTP_HOST=smtp.resend.com");
  });
});
