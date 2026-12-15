import { google } from "googleapis";
import { parseServiceAccountCredentials } from "@/lib/google-credentials";

type DriveAuth = InstanceType<typeof google.auth.GoogleAuth>;
let cachedDriveAuth: { source: string; auth: DriveAuth } | null = null;
export {
  googleDriveThumbnailUrl,
  normalizeGoogleDriveImageUrl,
  parseGoogleDriveUrl,
  resolveAdThumbnailUrl,
  type DrivePreview
} from "@/lib/drive-urls";

export async function getDriveMetadata(fileId: string) {
  const auth = createDriveAuth();
  if (!auth) return null;

  const drive = google.drive({ version: "v3", auth });
  const response = await drive.files.get({
    fileId,
    supportsAllDrives: true,
    fields: "id,name,mimeType,size,thumbnailLink,webViewLink,webContentLink"
  });

  return response.data;
}

export async function getDriveThumbnail(fileId: string) {
  const auth = createDriveAuth();
  if (!auth) return null;

  const drive = google.drive({ version: "v3", auth });
  const { data } = await drive.files.get({ fileId, supportsAllDrives: true, fields: "thumbnailLink" });
  if (!data.thumbnailLink) return null;

  const accessToken = await auth.getAccessToken();
  const response = await fetch(data.thumbnailLink, {
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
    cache: "no-store"
  });
  if (!response.ok) return null;

  return {
    bytes: await response.arrayBuffer(),
    contentType: response.headers.get("content-type") ?? "image/jpeg"
  };
}

/** List the immediate children of a Drive folder. Returns [] if not a folder or on error. */
export async function getDriveFolderContents(folderId: string) {
  const auth = createDriveAuth();
  if (!auth) return [];
  const drive = google.drive({ version: "v3", auth });
  const res = await drive.files.list({
    q: `'${folderId}' in parents and trashed = false`,
    fields: "files(id,name,mimeType,size)",
    pageSize: 100,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true
  });
  return res.data.files ?? [];
}

export async function getDriveMedia(fileId: string, range?: string | null, signal?: AbortSignal) {
  const auth = createDriveAuth();
  if (!auth) return null;
  const accessToken = await auth.getAccessToken();
  if (!accessToken) return null;
  return fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, {
    headers: { Authorization: `Bearer ${accessToken}`, ...(range ? { Range: range } : {}) },
    cache: "no-store",
    signal
  });
}

function createDriveAuth() {
  const serviceAccountSource = process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_PATH;
  if (!serviceAccountSource) {
    cachedDriveAuth = null;
    return null;
  }

  if (cachedDriveAuth && cachedDriveAuth.source === serviceAccountSource) {
    return cachedDriveAuth.auth;
  }

  try {
    // Tolerant: handles `{\"type\":...}` as stored in the production .env, raw newlines in the
    // private key, base64 and key-file paths (see lib/google-credentials.js).
    const credentials = parseServiceAccountCredentials(serviceAccountSource);
    if (!credentials) {
      return null;
    }
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/drive.readonly"]
    });
    cachedDriveAuth = { source: serviceAccountSource, auth };
    return auth;
  } catch (err) {
    console.error(
      "Google Drive service-account credentials could not be parsed as JSON or read as a file path. " +
        "It must contain the full service account key JSON (or a path that exists on this machine).",
      err
    );
    return null;
  }
}
