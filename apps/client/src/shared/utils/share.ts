import { getApiBaseUrl } from "@/shared/api/baseUrl";
// base url of the share-link redirector (local testing: http://localhost:1193)
const PRODUCTION_SHARE_BASE_URL = "https://api.cloudfy.shop";

export function resolveShareBaseUrl(
  configured: string | undefined,
  _apiBaseUrl: string,
): string {
  const clean = configured?.trim().replace(/\/+$/, "");
  if (clean) return clean;
  return PRODUCTION_SHARE_BASE_URL;
}

export const SHARE_BASE_URL = resolveShareBaseUrl(
  import.meta.env.VITE_SHARE_BASE_URL as string | undefined,
  getApiBaseUrl(),
);

export type ShareEntityType =
  "artist" | "album" | "playlist" | "track" | "profile";

// builds a public share link, the redirector bounces it to the liner:// deeplink;
// a profile's id is its username
export function buildShareUrl(type: ShareEntityType, id: string): string {
  return `${SHARE_BASE_URL}/${type}?id=${encodeURIComponent(id)}`;
}
