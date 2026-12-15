#!/usr/bin/env node
/**
 * One-time maintenance script to backfill any password hashes stored in
 * `auth.users.user_metadata.password_history` into `public.password_history`,
 * then strip `password_history` from `user_metadata` so GoTrue JWTs and
 * `@supabase/ssr` auth cookies stay compact and do not split into multi-chunk cookies.
 *
 * Usage:
 *   node scripts/cleanup-user-metadata-password-history.mjs           # dry-run
 *   node scripts/cleanup-user-metadata-password-history.mjs --apply   # apply changes
 */
import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";

dotenv.config({ path: ".env.local" });
dotenv.config({ path: ".env" });

const apply = process.argv.includes("--apply");
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !key) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
  process.exit(1);
}

const admin = createClient(url, key, {
  auth: { autoRefreshToken: false, persistSession: false }
});

async function main() {
  console.log(`Mode: ${apply ? "APPLY" : "DRY-RUN"} against ${url}`);
  let totalUsersChecked = 0;
  let usersWithMetadataHistory = 0;
  let hashesBackfilled = 0;

  for (let page = 1; page <= 20; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const users = data?.users ?? [];
    if (!users.length) break;

    for (const user of users) {
      totalUsersChecked += 1;
      const meta = user.user_metadata || {};
      const history = meta.password_history;
      if (!Array.isArray(history) || history.length === 0) continue;

      usersWithMetadataHistory += 1;
      const { data: existingRows } = await admin
        .from("password_history")
        .select("password_hash")
        .eq("user_id", user.id);
      const existingHashes = new Set((existingRows ?? []).map((row) => row.password_hash));

      const missing = history.filter(
        (entry) => entry && typeof entry.hash === "string" && typeof entry.salt === "string" && !existingHashes.has(entry.hash)
      );

      console.log(
        `- ${user.email} (${user.id}): ${history.length} hash(es) in user_metadata, ${missing.length} missing from public.password_history`
      );

      if (apply) {
        if (missing.length > 0) {
          const { error: insertError } = await admin.from("password_history").insert(
            missing.map((entry) => ({
              user_id: user.id,
              password_hash: entry.hash,
              salt: entry.salt,
              created_at: entry.createdAt || new Date().toISOString()
            }))
          );
          if (insertError) {
            console.error(`  Failed to backfill password_history for ${user.email}:`, insertError.message);
            continue;
          }
          hashesBackfilled += missing.length;
        }

        const { error: updateError } = await admin.auth.admin.updateUserById(user.id, {
          user_metadata: {
            ...meta,
            password_history: null
          }
        });
        if (updateError) {
          console.error(`  Failed to strip user_metadata.password_history for ${user.email}:`, updateError.message);
        } else {
          console.log(`  Cleaned user_metadata.password_history for ${user.email}`);
        }
      }
    }

    if (users.length < 200) break;
  }

  console.log(
    `\nSummary: checked ${totalUsersChecked} users; ${usersWithMetadataHistory} had user_metadata.password_history; ${hashesBackfilled} hashes backfilled.`
  );
  if (!apply && usersWithMetadataHistory > 0) {
    console.log("Re-run with --apply to execute cleanup.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
