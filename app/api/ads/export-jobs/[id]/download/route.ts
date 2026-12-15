import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { getCurrentProfile } from "@/lib/auth";
import { getExportJob } from "@/lib/export-jobs";
import { getDownloadLogById, recordDownloadAccess } from "@/lib/download-logs";

export const runtime = "nodejs";

type ByteRange = { start: number; end: number };

function parseByteRange(header: string | null, totalSize: number): ByteRange | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return "invalid";
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }

  const start = Number(rawStart);
  const end = rawEnd ? Math.min(Number(rawEnd), totalSize - 1) : totalSize - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || end < start) {
    return "invalid";
  }
  return { start, end };
}

export async function HEAD(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleDownload(request, params, true);
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleDownload(request, params, false);
}

async function handleDownload(
  request: Request,
  params: Promise<{ id: string }>,
  headOnly: boolean
) {
  const profile = await getCurrentProfile();
  if (!profile) return new NextResponse("Unauthorized", { status: 401 });
  const { id } = await params;

  const job = await getExportJob(id, profile);
  if (!job) return new NextResponse("Export job not found or expired.", { status: 404 });
  if (job.phase !== "ready") return new NextResponse("Export job is not ready yet.", { status: 409 });

  const fileStat = await stat(job.outputPath).catch(() => null);
  if (!fileStat) {
    return new NextResponse("The requested ZIP archive file was not found on disk.", { status: 404 });
  }

  const totalSize = fileStat.size;
  job.zipSizeBytes = totalSize;

  const log = await getDownloadLogById(id);
  const filename = log?.zip_filename || `creatives-${job.createdAt.slice(0, 10)}.zip`;

  const rangeHeader = request.headers.get("range");
  const range = parseByteRange(rangeHeader, totalSize);
  if (range === "invalid") {
    return new NextResponse("Requested range not satisfiable.", {
      status: 416,
      headers: {
        "Content-Range": `bytes */${totalSize}`,
        "Accept-Ranges": "bytes",
        "X-Accel-Buffering": "no",
      },
    });
  }

  // Only count full downloads or range requests starting from byte 0 (avoid inflating on resume chunks)
  if (!headOnly && (!range || range.start === 0)) {
    void recordDownloadAccess(id).catch(() => undefined);
  }

  if (headOnly) {
    return new NextResponse(null, {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(job.zipSizeBytes),
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=86400",
        "X-Accel-Buffering": "no",
      },
    });
  }

  if (range) {
    const chunkLength = range.end - range.start + 1;
    const fileStream = createReadStream(job.outputPath, {
      start: range.start,
      end: range.end,
      highWaterMark: 256 * 1024,
    });
    request.signal.addEventListener("abort", () => fileStream.destroy(), { once: true });

    return new NextResponse(Readable.toWeb(fileStream) as ReadableStream, {
      status: 206,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(chunkLength),
        "Content-Range": `bytes ${range.start}-${range.end}/${totalSize}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=86400",
        "X-Accel-Buffering": "no",
      },
    });
  }

  const fileStream = createReadStream(job.outputPath, { highWaterMark: 256 * 1024 });
  request.signal.addEventListener("abort", () => fileStream.destroy(), { once: true });

  return new NextResponse(Readable.toWeb(fileStream) as ReadableStream, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Length": String(job.zipSizeBytes),
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=86400",
      "X-Accel-Buffering": "no",
    },
  });
}
