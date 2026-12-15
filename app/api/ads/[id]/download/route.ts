import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { Zip, ZipPassThrough } from "fflate";
import { getCurrentProfile } from "@/lib/auth";
import { getDriveFolderContents, getDriveMedia, getDriveMetadata } from "@/lib/drive";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createDownloadLog } from "@/lib/download-logs";
import { EDITOR_VARIATIONS_ACTION, extractEditedVariationsFromActivityLogs } from "@/lib/creative-variations";

export const runtime = "nodejs";

const folderMime = "application/vnd.google-apps.folder";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const profile = await getCurrentProfile();
  if (!profile) return new NextResponse("Unauthorized", { status: 401 });

  const { id } = await params;
  const requestedFileId = new URL(request.url).searchParams.get("fileId");
  const admin = createSupabaseAdminClient();

  let query = admin.from("ads").select("id, name, drive_file_id").eq("id", id);
  if (profile.role === "editor") query = query.eq("editor_id", profile.id);
  else if (profile.role === "content_creator") query = query.eq("creator_id", profile.id);

  const { data: ad } = await query.maybeSingle();
  if (!ad?.drive_file_id) return new NextResponse("Video not found", { status: 404 });

  let fileId = ad.drive_file_id;
  if (requestedFileId && requestedFileId !== ad.drive_file_id) {
    // A specific (e.g. older) version was requested — only allow file IDs that actually
    // belong to this ad's version history, so a fileId can't be used to fetch arbitrary
    // Drive content the service account happens to have access to.
    const { data: version } = await admin
      .from("ad_versions")
      .select("drive_file_id")
      .eq("ad_id", id)
      .eq("drive_file_id", requestedFileId)
      .maybeSingle();
    if (version?.drive_file_id) {
      fileId = version.drive_file_id;
    } else {
      const { data: variationLogs } = await admin
        .from("activity_logs")
        .select("action,metadata,created_at")
        .eq("ad_id", id)
        .eq("action", EDITOR_VARIATIONS_ACTION)
        .order("created_at", { ascending: false })
        .limit(1);
      const editedVariations = extractEditedVariationsFromActivityLogs(variationLogs);
      const matched = editedVariations.find((item) => item.drive_file_id === requestedFileId);
      if (!matched?.drive_file_id) return new NextResponse("Video not found", { status: 404 });
      fileId = matched.drive_file_id;
    }
  }

  let metadata: Awaited<ReturnType<typeof getDriveMetadata>> = null;
  try { metadata = await getDriveMetadata(fileId); } catch (cause) { console.error(`Could not read Drive metadata for ${fileId}`, cause); }

  if (metadata?.mimeType !== folderMime) {
    const rangeHeader = request.headers.get("range");
    const source = await downloadSource(fileId, rangeHeader, request.signal);
    if (!source) return downloadFailure();
    const extension = fileExtension(metadata?.name, metadata?.mimeType ?? source.headers.get("content-type"));
    const filename = `${safeName(ad.name)}.${extension}`;
    const headers = new Headers({
      "Content-Type": source.headers.get("content-type") ?? metadata?.mimeType ?? "application/octet-stream",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Accept-Ranges": source.headers.get("accept-ranges") ?? "bytes",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    const length = source.headers.get("content-length");
    if (length) headers.set("Content-Length", length);
    const contentRange = source.headers.get("content-range");
    if (contentRange) headers.set("Content-Range", contentRange);

    if (!rangeHeader || /^bytes=0-/i.test(rangeHeader.trim())) {
      await createDownloadLog({
        id: randomUUID(),
        userId: profile.id,
        userName: profile.name,
        userRole: profile.role,
        title: ad.name,
        source: "single_ad",
        creativeCount: 1,
        creativeIds: [ad.id],
        creativeNames: [ad.name],
        zipFilename: filename,
        zipSizeBytes: metadata?.size ? Number(metadata.size) : (length ? Number(length) : null),
        status: "ready",
        downloadCount: 1,
        lastDownloadedAt: new Date().toISOString(),
      }).catch((err) => {
        console.error("Failed to log single ad download:", err);
      });
    }

    return new NextResponse(source.body, { status: source.status === 206 ? 206 : 200, headers });
  }

  const children = await getDriveFolderContents(fileId);
  const downloadableChildren = children.filter(
    (child): child is typeof child & { id: string } => Boolean(child.id) && child.mimeType !== folderMime
  );
  if (!downloadableChildren.length) {
    return downloadFailure();
  }

  const filename = `${safeName(ad.name)}.zip`;
  const totalBytes = downloadableChildren.reduce((sum, child) => sum + (Number(child.size) || 0), 0);

  await createDownloadLog({
    id: randomUUID(),
    userId: profile.id,
    userName: profile.name,
    userRole: profile.role,
    title: ad.name,
    source: "single_ad",
    creativeCount: 1,
    creativeIds: [ad.id],
    creativeNames: [ad.name],
    zipFilename: filename,
    zipSizeBytes: totalBytes > 0 ? totalBytes : null,
    status: "ready",
    downloadCount: 1,
    lastDownloadedAt: new Date().toISOString(),
  }).catch((err) => {
    console.error("Failed to log single ad download:", err);
  });

  return new NextResponse(streamFolderZip(downloadableChildren, request.signal), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    }
  });
}

function streamFolderZip(
  children: Array<{ id: string; name?: string | null }>,
  signal?: AbortSignal
): ReadableStream<Uint8Array> {
  let zip: Zip | null = null;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      zip = new Zip((error, chunk, final) => {
        if (error) return controller.error(error);
        if (chunk) controller.enqueue(chunk);
        if (final) controller.close();
      });
      void (async () => {
        const names = new Set<string>();
        try {
          for (const child of children) {
            if (cancelled || signal?.aborted) return;
            const source = await downloadSource(child.id, null, signal);
            if (!source?.body) continue;
            const rawName = safeName(child.name ?? child.id);
            let entryName = rawName;
            let idx = 2;
            while (names.has(entryName)) {
              const m = rawName.match(/^(.*?)(\.[^.]+)?$/);
              entryName = `${m?.[1] || rawName} (${idx++})${m?.[2] || ""}`;
            }
            names.add(entryName);

            const entry = new ZipPassThrough(entryName);
            zip!.add(entry);
            const reader = source.body.getReader();
            try {
              while (!cancelled && !signal?.aborted) {
                const { done, value } = await reader.read();
                if (done) break;
                entry.push(value);
              }
            } finally {
              reader.releaseLock();
            }
            if (cancelled || signal?.aborted) return;
            entry.push(new Uint8Array(), true);
          }
          zip!.end();
        } catch (cause) {
          controller.error(cause);
        }
      })();
    },
    cancel() {
      cancelled = true;
      zip?.terminate();
    }
  });
}

async function downloadSource(fileId: string, range?: string | null, signal?: AbortSignal) {
  try {
    const response = await getDriveMedia(fileId, range, signal);
    if (isDownload(response)) return response;
  } catch (cause) { console.error(`Authenticated Drive download failed for ${fileId}`, cause); }
  try {
    const response = await fetch(`https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download`, {
      headers: range ? { Range: range } : undefined,
      cache: "no-store",
      signal,
    });
    return isDownload(response) ? response : null;
  } catch (cause) { console.error(`Public Drive download failed for ${fileId}`, cause); return null; }
}

function isDownload(response: Response | null): response is Response {
  if (!response?.ok || !response.body) return false;
  const contentType = response.headers.get("content-type") ?? "";
  return !contentType.includes("text/html") && !contentType.includes("application/json");
}

function downloadFailure() {
  return new NextResponse("Could not retrieve this creative's video from Google Drive. The service account credentials may be missing or invalid — check server logs.", { status: 502 });
}

function safeName(value: string) { return value.replace(/[^a-zA-Z0-9._\- ]/g, "_"); }

function fileExtension(name: string | null | undefined, contentType: string | null | undefined) {
  return name?.match(/\.([a-zA-Z0-9]+)$/)?.[1]?.toLowerCase() || contentType?.split("/")[1]?.split(";")[0]?.toLowerCase() || "mp4";
}
