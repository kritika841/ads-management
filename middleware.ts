import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { resilientFetch } from "@/lib/supabase/resilient-fetch";

export async function middleware(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl;

  // Skip redundant GoTrue auth round-trips on stateless endpoints and high-frequency API
  // routes that authenticate directly via getCurrentProfile() inside their route handler.
  // This reduces concurrent refresh-token rotation races across open tabs and avoids
  // saturating local sockets during large downloads.
  if (
    pathname === "/api/health" ||
    pathname === "/api/ads/revalidate" ||
    pathname === "/api/announcements/pending" ||
    pathname === "/api/attendance" ||
    pathname === "/api/user-sessions" ||
    pathname === "/api/ads/mark-downloaded" ||
    pathname.startsWith("/api/ads/export-jobs") ||
    pathname === "/api/ads/export-zip" ||
    (pathname.startsWith("/api/ads/") && pathname.endsWith("/download")) ||
    pathname.startsWith("/supabase-proxy/") ||
    pathname.startsWith("/api/cron/") ||
    (pathname === "/api/incentives/sync" && request.headers.get("x-internal-cron") === "1") ||
    (pathname.startsWith("/api/ads/") && pathname.endsWith("/media") && searchParams.has("token"))
  ) {
    return NextResponse.next();
  }

  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    return NextResponse.next();
  }

  let response = NextResponse.next({
    request
  });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      global: { fetch: resilientFetch },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(
          cookiesToSet: {
            name: string;
            value: string;
            options?: Parameters<typeof response.cookies.set>[2];
          }[]
        ) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        }
      }
    }
  );

  await supabase.auth.getUser();

  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"]
};
