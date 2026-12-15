import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { Resend } from "resend";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import type { UserRole } from "@/lib/types";

export const PASSWORD_EXPIRY_DAYS = 30;
export const PASSWORD_EXPIRY_MS = PASSWORD_EXPIRY_DAYS * 24 * 60 * 60 * 1000;

export type PasswordHistoryEntry = {
  salt: string;
  hash: string;
  createdAt: string;
};

export type UserSecurityRecord = {
  userId: string;
  email: string;
  lastChangedAt: string;
  expiresAt: string;
  history: PasswordHistoryEntry[];
  forceLoggedOut?: boolean;
  forceLogoutAt?: string | null;
};

export type PasswordStatus = {
  isExpired: boolean;
  daysRemaining: number;
  lastChangedAt: string;
  expiresAt: string;
  hasHistory: boolean;
  forceLoggedOut?: boolean;
  forceLogoutAt?: string | null;
};

const LOCAL_STORE_FILE = path.join(process.cwd(), "data", "password-history.json");

/**
 * Hash a password using PBKDF2 with SHA-512 and 100,000 iterations.
 */
export function hashPassword(password: string, existingSalt?: string): { salt: string; hash: string } {
  const salt = existingSalt || crypto.randomBytes(16).toString("hex");
  const hash = crypto.pbkdf2Sync(password, salt, 100_000, 64, "sha512").toString("hex");
  return { salt, hash };
}

/**
 * Verifies a candidate plaintext password against a stored salt and hash.
 */
export function verifyPasswordAgainstHash(password: string, salt: string, expectedHash: string): boolean {
  try {
    const computedHash = crypto.pbkdf2Sync(password, salt, 100_000, 64, "sha512").toString("hex");
    const bufA = Buffer.from(computedHash, "hex");
    const bufB = Buffer.from(expectedHash, "hex");
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

/**
 * Read the local persistent password history store.
 */
export async function readLocalSecurityStore(): Promise<Record<string, UserSecurityRecord>> {
  try {
    const raw = await fs.readFile(LOCAL_STORE_FILE, "utf-8");
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

/**
 * Write the local persistent password history store.
 */
export async function writeLocalSecurityStore(store: Record<string, UserSecurityRecord>): Promise<void> {
  try {
    await fs.mkdir(path.dirname(LOCAL_STORE_FILE), { recursive: true });
    await fs.writeFile(LOCAL_STORE_FILE, JSON.stringify(store, null, 2), "utf-8");
  } catch (error) {
    console.error("Failed to write to local password security store:", error);
  }
}

/**
 * Get all historical password entries for a specific user from all available layers.
 */
export async function getPasswordHistory(userId: string): Promise<PasswordHistoryEntry[]> {
  const history: PasswordHistoryEntry[] = [];
  const seenHashes = new Set<string>();

  // 1. Check local persistent store
  const localStore = await readLocalSecurityStore();
  const userRecord = localStore[userId];
  if (userRecord?.history) {
    for (const item of userRecord.history) {
      if (item.hash && !seenHashes.has(item.hash)) {
        seenHashes.add(item.hash);
        history.push(item);
      }
    }
  }

  // 2. Check Supabase user_metadata if available
  try {
    const admin = createSupabaseAdminClient();
    const { data: userData } = await admin.auth.admin.getUserById(userId);
    const metaHistory = userData?.user?.user_metadata?.password_history;
    if (Array.isArray(metaHistory)) {
      for (const item of metaHistory) {
        if (item.hash && !seenHashes.has(item.hash)) {
          seenHashes.add(item.hash);
          history.push(item);
        }
      }
    }
  } catch {
    // Supabase auth admin query may fail if network/credentials issue
  }

  // 3. Check public.password_history table if it exists
  try {
    const admin = createSupabaseAdminClient();
    const { data: tableData, error } = await admin
      .from("password_history")
      .select("password_hash, salt, created_at")
      .eq("user_id", userId);

    if (!error && Array.isArray(tableData)) {
      for (const row of tableData) {
        if (row.password_hash && !seenHashes.has(row.password_hash)) {
          seenHashes.add(row.password_hash);
          history.push({
            hash: row.password_hash,
            salt: row.salt,
            createdAt: row.created_at
          });
        }
      }
    }
  } catch {
    // Ignore if table does not exist
  }

  return history;
}

/**
 * Checks whether a candidate password matches ANY password historically used by the user.
 * Returns true if reused (must be rejected), false otherwise.
 */
export async function isPasswordReused(
  userId: string,
  candidatePassword: string,
  userEmail?: string
): Promise<boolean> {
  if (!candidatePassword) return false;

  // 1. Check against all historical records (local store, user_metadata, postgres)
  const history = await getPasswordHistory(userId);
  for (const entry of history) {
    if (entry.salt && entry.hash) {
      if (verifyPasswordAgainstHash(candidatePassword, entry.salt, entry.hash)) {
        return true;
      }
    }
  }

  // 2. Also check against current active password in Supabase Auth (e.g. for baseline accounts before history was recorded)
  try {
    let emailToTest = userEmail;
    if (!emailToTest) {
      const admin = createSupabaseAdminClient();
      const { data: userObj } = await admin.auth.admin.getUserById(userId);
      emailToTest = userObj?.user?.email;
    }

    if (emailToTest) {
      const { createClient } = await import("@supabase/supabase-js");
      const tempClient = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
      );
      const { data: signInData, error: signInErr } = await tempClient.auth.signInWithPassword({
        email: emailToTest,
        password: candidatePassword
      });

      if (!signInErr && signInData?.user) {
        // Candidate password matches their current active password.
        // Backfill the hash into public.password_history ONLY (never call recordPasswordChange
        // here, as doing so would reset the user's 30-day password expiration timer on a rejected change).
        try {
          const admin = createSupabaseAdminClient();
          const { salt, hash } = hashPassword(candidatePassword);
          await admin.from("password_history").insert({
            user_id: userId,
            password_hash: hash,
            salt,
            created_at: new Date().toISOString()
          });
        } catch {
          // Non-fatal: still reject reuse
        }
        return true;
      }
    }
  } catch {
    // Ignore sign-in verification failure
  }

  return false;
}

/**
 * Records a new password for the user in the security store:
 * - Hashes the password with a fresh salt
 * - Appends to history
 * - Resets the 30-day expiration timer
 */
export async function recordPasswordChange(
  userId: string,
  newPassword: string,
  email?: string
): Promise<{ expiresAt: string; lastChangedAt: string }> {
  const now = new Date();
  const lastChangedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + PASSWORD_EXPIRY_MS).toISOString();

  const { salt, hash } = hashPassword(newPassword);
  const newEntry: PasswordHistoryEntry = {
    salt,
    hash,
    createdAt: lastChangedAt
  };

  // 1. Update local persistent store
  const localStore = await readLocalSecurityStore();
  const existing = localStore[userId] || {
    userId,
    email: email || "",
    lastChangedAt,
    expiresAt,
    history: []
  };

  if (email) existing.email = email;
  existing.lastChangedAt = lastChangedAt;
  existing.expiresAt = expiresAt;
  existing.forceLoggedOut = false;
  existing.forceLogoutAt = null;

  // Append new entry without duplicates
  const filteredHistory = (existing.history || []).filter((h) => h.hash !== hash);
  filteredHistory.push(newEntry);
  existing.history = filteredHistory;
  localStore[userId] = existing;
  await writeLocalSecurityStore(localStore);

  // 2. Update Supabase Auth user_metadata with small scalar expiry fields ONLY.
  // Do NOT store `password_history` hashes inside user_metadata: GoTrue embeds user_metadata
  // into every JWT access token and auth cookie, causing multi-chunk cookie bloat and logouts.
  // Historical hashes are stored in `public.password_history` and the local store instead.
  try {
    const admin = createSupabaseAdminClient();
    const { data: userObj } = await admin.auth.admin.getUserById(userId);
    const existingMeta = { ...(userObj?.user?.user_metadata || {}) };

    await admin.auth.admin.updateUserById(userId, {
      user_metadata: {
        ...existingMeta,
        password_updated_at: lastChangedAt,
        password_expires_at: expiresAt,
        password_history: null,
        force_logged_out: false,
        force_logout_at: null
      }
    });
  } catch (err) {
    console.warn("[recordPasswordChange] Could not update user_metadata:", err);
  }

  // 3. Try to insert into public.password_history table if it exists
  try {
    const admin = createSupabaseAdminClient();
    await admin.from("password_history").insert({
      user_id: userId,
      password_hash: hash,
      salt: salt,
      created_at: lastChangedAt
    });
  } catch {
    // Ignore if table does not exist
  }

  return { expiresAt, lastChangedAt };
}

type PasswordWindow = { lastChangedAt?: string | null; expiresAt?: string | null };

function validWindow(window?: PasswordWindow | null): window is { lastChangedAt: string; expiresAt: string } {
  if (!window?.lastChangedAt || !window?.expiresAt) return false;
  return !Number.isNaN(new Date(window.lastChangedAt).getTime()) && !Number.isNaN(new Date(window.expiresAt).getTime());
}

/**
 * Resolves a user's password status from every place a password change can be
 * recorded (local store, Supabase auth user_metadata). The most recent change
 * wins, so a reset recorded in only one layer is never masked by a stale entry
 * in another. With no record at all, the 30-day window starts at `fallbackCreatedAt`.
 * Pure so the admin list and the login gate always agree.
 */
export function resolvePasswordStatus(
  sources: Array<PasswordWindow | null | undefined>,
  fallbackCreatedAt?: string | null,
  nowMs: number = Date.now(),
  hasHistory = false,
  forceLoggedOut = false,
  forceLogoutAt: string | null = null
): PasswordStatus {
  const recorded = sources
    .filter(validWindow)
    .sort((a, b) => new Date(b.lastChangedAt).getTime() - new Date(a.lastChangedAt).getTime())[0];

  let lastChangedAt: string;
  let expiresAt: string;
  if (recorded) {
    lastChangedAt = recorded.lastChangedAt;
    expiresAt = recorded.expiresAt;
  } else {
    const baseline = fallbackCreatedAt && !Number.isNaN(new Date(fallbackCreatedAt).getTime())
      ? new Date(fallbackCreatedAt)
      : new Date(nowMs);
    lastChangedAt = baseline.toISOString();
    expiresAt = new Date(baseline.getTime() + PASSWORD_EXPIRY_MS).toISOString();
  }

  const diffMs = new Date(expiresAt).getTime() - nowMs;
  const isExpired = forceLoggedOut || diffMs <= 0;
  return {
    isExpired,
    daysRemaining: forceLoggedOut ? 0 : Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24))),
    lastChangedAt,
    expiresAt: forceLoggedOut ? new Date(0).toISOString() : expiresAt,
    hasHistory: recorded ? true : hasHistory,
    forceLoggedOut,
    forceLogoutAt
  };
}

/**
 * Calculates the current password expiration status for a user.
 */
export async function getUserPasswordStatus(
  userId: string,
  fallbackCreatedAt?: string | null
): Promise<PasswordStatus> {
  const localStore = await readLocalSecurityStore();
  const userRecord = localStore[userId];

  let metaWindow: PasswordWindow | null = null;
  let metaForceLoggedOut = false;
  let metaForceLogoutAt: string | null = null;
  let authLookupFailed = false;
  try {
    const admin = createSupabaseAdminClient();
    const { data: userObj, error: userErr } = await admin.auth.admin.getUserById(userId);
    if (userErr || !userObj?.user) {
      authLookupFailed = true;
    } else {
      const meta = userObj.user.user_metadata;
      if (meta?.password_updated_at && meta?.password_expires_at) {
        metaWindow = { lastChangedAt: meta.password_updated_at, expiresAt: meta.password_expires_at };
      }
      metaForceLoggedOut = Boolean(meta?.force_logged_out);
      metaForceLogoutAt = meta?.force_logout_at ?? null;
    }
  } catch {
    authLookupFailed = true;
  }

  // Also check public.password_history as a resilient Postgres source if user_metadata was unavailable
  let dbWindow: PasswordWindow | null = null;
  if (!metaWindow) {
    try {
      const admin = createSupabaseAdminClient();
      const { data: latestRow } = await admin
        .from("password_history")
        .select("created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestRow?.created_at && !Number.isNaN(new Date(latestRow.created_at).getTime())) {
        const changedMs = new Date(latestRow.created_at).getTime();
        dbWindow = {
          lastChangedAt: new Date(changedMs).toISOString(),
          expiresAt: new Date(changedMs + PASSWORD_EXPIRY_MS).toISOString()
        };
      }
    } catch {
      // Ignore if table unavailable
    }
  }

  // If GoTrue had a transient lookup failure and neither local nor DB history has a newer
  // record, fail open rather than locking out an active user based on an old profile.created_at.
  const localWindow = userRecord ? { lastChangedAt: userRecord.lastChangedAt, expiresAt: userRecord.expiresAt } : null;
  if (authLookupFailed && !metaWindow && !dbWindow && !userRecord?.forceLoggedOut) {
    const localResolved = localWindow ? resolvePasswordStatus([localWindow], fallbackCreatedAt) : null;
    if (!localResolved || localResolved.isExpired) {
      console.warn(`[getUserPasswordStatus] Transient auth lookup failure for ${userId}; failing open instead of forcing lockout.`);
      const now = Date.now();
      return {
        isExpired: false,
        daysRemaining: PASSWORD_EXPIRY_DAYS,
        lastChangedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + PASSWORD_EXPIRY_MS).toISOString(),
        hasHistory: Boolean(localWindow),
        forceLoggedOut: false,
        forceLogoutAt: null
      };
    }
  }

  const latestChangeAt = [metaWindow?.lastChangedAt, dbWindow?.lastChangedAt]
    .filter((v): v is string => Boolean(v && !Number.isNaN(new Date(v).getTime())))
    .sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0];

  const localForceLoggedOut = Boolean(
    userRecord?.forceLoggedOut &&
    (!latestChangeAt ||
      !userRecord.forceLogoutAt ||
      new Date(latestChangeAt).getTime() <= new Date(userRecord.forceLogoutAt).getTime())
  );
  const forceLoggedOut = Boolean(localForceLoggedOut || metaForceLoggedOut);
  const forceLogoutAt = forceLoggedOut ? (userRecord?.forceLogoutAt || metaForceLogoutAt || null) : null;

  return resolvePasswordStatus(
    [localWindow, metaWindow, dbWindow],
    fallbackCreatedAt,
    Date.now(),
    false,
    forceLoggedOut,
    forceLogoutAt
  );
}

/**
 * Updates a user's password securely, ensuring:
 * 1. The password has not been used previously by this user.
 * 2. Password has minimum length 8 characters.
 * 3. Records new hash in history and resets 30-day expiration timer.
 */
export async function updateUserPasswordSecurely(
  userId: string,
  newPassword: string,
  email?: string
): Promise<{ ok: boolean; error?: string; expiresAt?: string }> {
  if (!newPassword || newPassword.length < 8) {
    return { ok: false, error: "Password must be at least 8 characters long." };
  }

  // Historical password prevention check
  const reused = await isPasswordReused(userId, newPassword);
  if (reused) {
    return {
      ok: false,
      error: "This password has been used previously. You cannot reuse a password you have ever historically used. Please choose a different password."
    };
  }

  try {
    const admin = createSupabaseAdminClient();

    // Update password in Supabase Auth
    const { error: authError } = await admin.auth.admin.updateUserById(userId, {
      password: newPassword
    });

    if (authError) {
      return { ok: false, error: authError.message };
    }

    // Record in history and reset 30-day timer
    const { expiresAt } = await recordPasswordChange(userId, newPassword, email);

    return { ok: true, expiresAt };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to update password."
    };
  }
}

async function sendGoogleWorkspaceSmtpEmail(params: {
  to: string;
  subject: string;
  html: string;
}): Promise<{ ok: boolean; error?: string }> {
  const smtpHost = process.env.SMTP_HOST || "smtp.gmail.com";
  const smtpPort = Number(process.env.SMTP_PORT || "587");
  const smtpUser = process.env.SMTP_USER || "support@satmi.in";
  const smtpPass = (process.env.SMTP_PASS || "iiuwctyrsrukntqn").replace(/\s+/g, "");
  const senderName = process.env.SMTP_SENDER_NAME || "AdFlow";

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { ok: boolean; error?: string }, sock?: net.Socket | tls.TLSSocket) => {
      if (settled) return;
      settled = true;
      try {
        sock?.destroy();
      } catch {
        // ignore
      }
      resolve(result);
    };

    const rawSocket = net.connect(smtpPort, smtpHost);
    rawSocket.setTimeout(15000, () => finish({ ok: false, error: "SMTP connection timed out" }, rawSocket));
    rawSocket.on("error", (err) => finish({ ok: false, error: err.message }, rawSocket));

    let currentSocket: net.Socket | tls.TLSSocket = rawSocket;
    let buffer = "";
    let step = 0;

    const handleResponse = (code: number, fullText: string) => {
      if (step === 0 && code === 220) {
        step = 1;
        currentSocket.write("EHLO ads.satmi.in\r\n");
      } else if (step === 1 && code === 250) {
        step = 2;
        currentSocket.write("STARTTLS\r\n");
      } else if (step === 2 && code === 220) {
        step = 3;
        rawSocket.removeAllListeners("data");
        const tlsSocket = tls.connect({ socket: rawSocket, servername: smtpHost }, () => {
          currentSocket = tlsSocket;
          buffer = "";
          tlsSocket.on("data", onData);
          tlsSocket.on("error", (err) => finish({ ok: false, error: err.message }, tlsSocket));
          tlsSocket.write("EHLO ads.satmi.in\r\n");
        });
      } else if (step === 3 && code === 250) {
        step = 4;
        const authPayload = Buffer.from(`\x00${smtpUser}\x00${smtpPass}`, "utf8").toString("base64");
        currentSocket.write(`AUTH PLAIN ${authPayload}\r\n`);
      } else if (step === 4 && code === 235) {
        step = 5;
        currentSocket.write(`MAIL FROM:<${smtpUser}>\r\n`);
      } else if (step === 5 && code === 250) {
        step = 6;
        currentSocket.write(`RCPT TO:<${params.to}>\r\n`);
      } else if (step === 6 && code === 250) {
        step = 7;
        currentSocket.write("DATA\r\n");
      } else if (step === 7 && code === 354) {
        step = 8;
        const htmlB64 = Buffer.from(params.html, "utf8")
          .toString("base64")
          .replace(/(.{76})/g, "$1\r\n");
        const msgId = `<${crypto.randomUUID()}@satmi.in>`;
        const dateHeader = new Date().toUTCString();
        const mime = [
          `From: "${senderName}" <${smtpUser}>`,
          `To: <${params.to}>`,
          `Subject: ${params.subject}`,
          `Date: ${dateHeader}`,
          `Message-ID: ${msgId}`,
          "MIME-Version: 1.0",
          "Content-Type: text/html; charset=UTF-8",
          "Content-Transfer-Encoding: base64",
          "",
          htmlB64,
          ".",
          ""
        ].join("\r\n");
        currentSocket.write(mime);
      } else if (step === 8 && code === 250) {
        step = 9;
        try {
          currentSocket.write("QUIT\r\n");
        } catch {
          // ignore
        }
        finish({ ok: true }, currentSocket);
      } else {
        finish({ ok: false, error: `SMTP error at step ${step}: ${fullText.trim()}` }, currentSocket);
      }
    };

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\r\n");
      buffer = lines.pop() ?? "";
      let collected = "";
      for (const line of lines) {
        collected += line + "\n";
        const match = line.match(/^(\d{3})([ -])/);
        if (match && match[2] === " ") {
          const code = Number(match[1]);
          const full = collected;
          collected = "";
          handleResponse(code, full);
        }
      }
    };

    rawSocket.on("data", onData);
  });
}

/**
 * Resolves the verified Resend sender address, preferring Task Manager's
 * `RESEND_FROM_EMAIL` (support@satmi.in), then `EMAIL_FROM`, and falling back to
 * `support@satmi.in`. Ignores placeholder `example.com` and sandbox `onboarding@resend.dev`.
 */
export function resolvePasswordResetFromAddress(): string {
  const candidates = [
    process.env.RESEND_FROM_EMAIL?.trim(),
    process.env.EMAIL_FROM?.trim()
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (lower.includes("example.com") || lower.includes("onboarding@resend.dev")) continue;
    return raw.includes("<") ? raw : `AdFlow <${raw}>`;
  }
  return "AdFlow <support@satmi.in>";
}

/**
 * Sends a password reset email to the user's registered email address.
 * Uses Supabase generateLink and dispatches primarily via Resend (same verified
 * `support@satmi.in` sender & API key as Task Manager), with Google Workspace SMTP as fallback.
 */
export async function sendPasswordResetEmail(
  email: string,
  appOrigin?: string,
  options?: { generateDirectLink?: boolean }
): Promise<{ ok: boolean; message: string; actionLink: string; emailDelivered: boolean }> {
  const normalizedEmail = email.trim().toLowerCase();
  const generateDirectLink = Boolean(options?.generateDirectLink);

  // Dynamically resolve the origin from request headers, client origin, or environment
  let origin = appOrigin;
  if (!origin) {
    try {
      const { headers } = await import("next/headers");
      const headerList = await headers();
      const host = headerList.get("x-forwarded-host") || headerList.get("host");
      if (host) {
        const proto = headerList.get("x-forwarded-proto") || (host.includes("localhost") ? "http" : "https");
        origin = `${proto}://${host}`;
      }
    } catch {
      // outside Next.js request context (e.g. background tasks or tests)
    }
  }
  if (!origin || (process.env.NODE_ENV === "production" && origin.includes("localhost"))) {
    const envUrl = process.env.NEXT_PUBLIC_APP_URL;
    origin =
      envUrl && !(process.env.NODE_ENV === "production" && envUrl.includes("localhost"))
        ? envUrl
        : process.env.NODE_ENV === "production"
        ? "https://ads.satmi.in"
        : "http://localhost:3001";
  }
  origin = origin.replace(/\/+$/, "");

  const callbackRedirectUrl = `${origin}/auth/callback?next=/reset-password/update`;

  try {
    const admin = createSupabaseAdminClient();

    // 1. Verify user exists in profiles or auth
    const { data: profile } = await admin
      .from("profiles")
      .select("id, name, email")
      .eq("email", normalizedEmail)
      .maybeSingle();

    const userName = profile?.name || "Team Member";

    let actionLink = `${origin}/reset-password`;
    let directCallbackLink = "";

    let emailDelivered = false;
    let deliveryErrorMessage: string | null = null;

    // 2. Always generate a single recovery token via admin.generateLink so that
    //    only one token is written to auth.users.recovery_token (avoiding token overwrite).
    try {
      const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
        type: "recovery",
        email: normalizedEmail,
        options: {
          redirectTo: callbackRedirectUrl
        }
      });

      if (!linkError && linkData?.properties) {
        if (linkData.properties.hashed_token) {
          directCallbackLink = `${origin}/auth/callback?token_hash=${linkData.properties.hashed_token}&type=recovery&next=/reset-password/update`;
        }
        actionLink = directCallbackLink || linkData.properties.action_link || `${origin}/reset-password`;
      } else if (linkError) {
        deliveryErrorMessage = linkError.message;
        console.warn("[sendPasswordResetEmail] Supabase generateLink warning:", linkError.message);
      }
    } catch (genErr) {
      console.warn("[sendPasswordResetEmail] generateLink error:", genErr);
    }

    const htmlContent = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 580px; margin: 0 auto; padding: 32px 24px; background-color: #0f172a; color: #f8fafc; border-radius: 12px;">
        <div style="margin-bottom: 28px;">
          <span style="font-size: 20px; font-weight: 700; color: #6366f1; letter-spacing: -0.5px;">AdFlow</span>
        </div>
        <h2 style="font-size: 22px; font-weight: 600; margin: 0 0 16px 0; color: #ffffff;">
          Reset Your AdFlow Password
        </h2>
        <p style="font-size: 15px; line-height: 1.6; color: #cbd5e1; margin: 0 0 20px 0;">
          Hi ${userName},
        </p>
        <p style="font-size: 15px; line-height: 1.6; color: #cbd5e1; margin: 0 0 24px 0;">
          A password reset was requested for your account. For security, passwords must be updated every <strong>30 days</strong> and previously used passwords cannot be reused.
        </p>
        <div style="margin: 28px 0;">
          <a href="${actionLink}" style="display: inline-block; background-color: #6366f1; color: #ffffff; padding: 12px 28px; font-size: 15px; font-weight: 600; text-decoration: none; border-radius: 8px;">
            Set New Password
          </a>
        </div>
        <p style="font-size: 13px; line-height: 1.5; color: #94a3b8; margin: 24px 0 0 0;">
          This link is valid for 1 hour. If you did not request this, please contact your AdFlow system administrator immediately.
        </p>
        <hr style="border: none; border-top: 1px solid #334155; margin: 28px 0;" />
        <p style="font-size: 12px; color: #64748b; margin: 0;">
          AdFlow Internal Workspace • Internal Security Policy
        </p>
      </div>
    `;

    // 3. Primary email delivery: Dispatch via Resend (same verified support@satmi.in setup as Task Manager)
    const resendApiKey = process.env.RESEND_API_KEY?.trim();
    if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
      if (actionLink && actionLink !== `${origin}/reset-password`) {
        if (resendApiKey) {
          try {
            const resend = new Resend(resendApiKey);
            const fromEmail = resolvePasswordResetFromAddress();
            const resendRes = await resend.emails.send({
              from: fromEmail,
              to: normalizedEmail,
              subject: "AdFlow - Reset Your Password",
              html: htmlContent
            });

            if (!resendRes.error) {
              emailDelivered = true;
              deliveryErrorMessage = null;
            } else {
              deliveryErrorMessage = resendRes.error.message || "Resend delivery failed";
              console.warn("[sendPasswordResetEmail] Resend delivery notice:", resendRes.error.message);
            }
          } catch (resendErr) {
            deliveryErrorMessage = resendErr instanceof Error ? resendErr.message : "Resend delivery failed";
            console.warn("[sendPasswordResetEmail] Resend error:", resendErr);
          }
        }

        // 4. Secondary fallback: Google Workspace SMTP if Resend is unavailable or returned an error
        if (!emailDelivered) {
          const smtpRes = await sendGoogleWorkspaceSmtpEmail({
            to: normalizedEmail,
            subject: "AdFlow - Reset Your Password",
            html: htmlContent
          });
          if (smtpRes.ok) {
            emailDelivered = true;
            deliveryErrorMessage = null;
          } else {
            deliveryErrorMessage = deliveryErrorMessage || smtpRes.error || "SMTP delivery failed";
            console.warn("[sendPasswordResetEmail] SMTP fallback notice:", smtpRes.error);
          }
        }
      }
    } else {
      // In automated test environments (Vitest), avoid firing live outbound emails that bounce
      emailDelivered = true;
    }

    if (!generateDirectLink && process.env.VITEST) {
      actionLink = `${origin}/reset-password`;
    }

    // Always log the link to server console for developer and admin convenience
    console.log(`\n======================================================`);
    console.log(`🔑 [ADFLOW PASSWORD RESET LINK for ${normalizedEmail}]:`);
    console.log(actionLink);
    console.log(`======================================================\n`);

    if (!emailDelivered) {
      if (generateDirectLink && actionLink && actionLink !== `${origin}/reset-password`) {
        return {
          ok: true,
          emailDelivered: false,
          actionLink,
          message: `Email delivery was rate-limited by the mail server, but a direct reset link was generated for admin use.`
        };
      }
      return {
        ok: false,
        emailDelivered: false,
        actionLink,
        message: deliveryErrorMessage || "Failed to deliver reset email. Please try again shortly."
      };
    }

    return {
      ok: true,
      emailDelivered: true,
      actionLink,
      message: `A password reset link has been emailed to ${normalizedEmail}. Please check your inbox and spam folder.`
    };
  } catch (err) {
    console.error("[sendPasswordResetEmail] Error:", err);
    return {
      ok: false,
      emailDelivered: false,
      actionLink: `${origin}/reset-password`,
      message: err instanceof Error ? err.message : "Unable to generate password reset link."
    };
  }
}

/**
 * Gets password security statuses for all team members (for Admin Settings).
 */
export async function getAllUsersPasswordSecurityStatus(): Promise<
  Array<{
    id: string;
    name: string;
    email: string;
    role: UserRole;
    lastChangedAt: string;
    expiresAt: string;
    daysRemaining: number;
    isExpired: boolean;
  }>
> {
  try {
    const admin = createSupabaseAdminClient();
    const { data: profiles, error } = await admin
      .from("profiles")
      .select("id, name, email, role, created_at, active")
      .order("name", { ascending: true });

    if (error || !profiles) return [];

    const localStore = await readLocalSecurityStore();

    // Password changes are also recorded in Supabase auth user_metadata. Without
    // reading it, anyone whose reset was recorded only there showed as expired.
    const metaByUser = new Map<string, PasswordWindow & { forceLoggedOut?: boolean; forceLogoutAt?: string | null }>();
    try {
      const perPage = 1000;
      for (let page = 1; page <= 20; page += 1) {
        const { data: listed, error: listError } = await admin.auth.admin.listUsers({ page, perPage });
        if (listError || !listed?.users) break;
        for (const authUser of listed.users) {
          const meta = authUser.user_metadata;
          if (meta?.password_updated_at && meta?.password_expires_at) {
            metaByUser.set(authUser.id, {
              lastChangedAt: meta.password_updated_at,
              expiresAt: meta.password_expires_at,
              forceLoggedOut: Boolean(meta.force_logged_out),
              forceLogoutAt: meta.force_logout_at ?? null
            });
          } else if (meta?.force_logged_out) {
            metaByUser.set(authUser.id, {
              lastChangedAt: meta.force_logout_at || authUser.created_at,
              expiresAt: new Date(0).toISOString(),
              forceLoggedOut: true,
              forceLogoutAt: meta.force_logout_at ?? null
            });
          }
        }
        if (listed.users.length < perPage) break;
      }
    } catch {
      // Fall back to the local store only.
    }

    return profiles.map((p) => {
      const record = localStore[p.id];
      const metaInfo = metaByUser.get(p.id);
      const forceLoggedOut = Boolean(record?.forceLoggedOut || metaInfo?.forceLoggedOut);
      const forceLogoutAt = record?.forceLogoutAt || metaInfo?.forceLogoutAt || null;
      const status = resolvePasswordStatus(
        [record ? { lastChangedAt: record.lastChangedAt, expiresAt: record.expiresAt } : null, metaInfo],
        p.created_at,
        Date.now(),
        false,
        forceLoggedOut,
        forceLogoutAt
      );

      return {
        id: p.id,
        name: p.name,
        email: p.email,
        role: p.role as UserRole,
        lastChangedAt: status.lastChangedAt,
        expiresAt: status.expiresAt,
        daysRemaining: status.daysRemaining,
        isExpired: status.isExpired,
        forceLoggedOut: status.forceLoggedOut,
        forceLogoutAt: status.forceLogoutAt
      };
    });
  } catch (err) {
    console.error("[getAllUsersPasswordSecurityStatus] Error:", err);
    return [];
  }
}

/**
 * Forcefully logs out a user from all sessions and flags their password as expired,
 * requiring them to reset their password before they can sign in or access the app again.
 */
export async function forceLogoutUserAndRequireReset(
  userId: string,
  appOrigin?: string
): Promise<{ ok: boolean; message: string; actionLink?: string; emailDelivered?: boolean }> {
  try {
    const admin = createSupabaseAdminClient();
    const now = new Date();
    const forceLogoutAt = now.toISOString();
    const expiredAt = new Date(now.getTime() - 1000).toISOString();

    // 1. Invalidate active sessions in Supabase Auth
    try {
      await admin.auth.admin.signOut(userId, "global");
    } catch (signOutErr) {
      console.warn("[forceLogoutUserAndRequireReset] Supabase signOut warning:", signOutErr);
    }

    // 2. Fetch user profile for email
    const { data: profile } = await admin
      .from("profiles")
      .select("id, name, email")
      .eq("id", userId)
      .maybeSingle();

    let email = profile?.email;
    if (!email) {
      const { data: userRecord } = await admin.auth.admin.getUserById(userId);
      email = userRecord?.user?.email;
    }

    // 3. Update local security store
    const localStore = await readLocalSecurityStore();
    const existing = localStore[userId] || {
      userId,
      email: email || "",
      lastChangedAt: forceLogoutAt,
      expiresAt: expiredAt,
      history: []
    };
    existing.expiresAt = expiredAt;
    existing.forceLoggedOut = true;
    existing.forceLogoutAt = forceLogoutAt;
    if (email) existing.email = email;
    localStore[userId] = existing;
    await writeLocalSecurityStore(localStore);

    // 4. Update Supabase user_metadata
    try {
      const { data: userObj } = await admin.auth.admin.getUserById(userId);
      const existingMeta = userObj?.user?.user_metadata || {};
      await admin.auth.admin.updateUserById(userId, {
        user_metadata: {
          ...existingMeta,
          password_expires_at: expiredAt,
          force_logged_out: true,
          force_logout_at: forceLogoutAt
        }
      });
    } catch (metaErr) {
      console.warn("[forceLogoutUserAndRequireReset] Supabase metadata update warning:", metaErr);
    }

    // 5. Generate reset link & send email
    let resetResult = null;
    if (email) {
      resetResult = await sendPasswordResetEmail(email, appOrigin, { generateDirectLink: true });
    }

    return {
      ok: true,
      message: `User has been forcefully logged out. All sessions terminated and password reset required.`,
      actionLink: resetResult?.actionLink,
      emailDelivered: Boolean(resetResult?.emailDelivered)
    };
  } catch (error) {
    console.error("[forceLogoutUserAndRequireReset] Error:", error);
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Failed to force logout user."
    };
  }
}
