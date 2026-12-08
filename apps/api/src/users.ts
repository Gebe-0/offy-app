import type { PublicUser, UserProfile } from "@offy/contracts";
import { iso } from "./http.js";

export const disabledUsersCache = new Set<string>();

export function markUserDisabled(userId: string, disabled: boolean): void {
  if (disabled) disabledUsersCache.add(userId);
  else disabledUsersCache.delete(userId);
}

export function isUserDisabledCached(userId: string): boolean {
  return disabledUsersCache.has(userId);
}

export const ALLOWED_EMAIL_DOMAINS = new Set([
  // Gmail
  "gmail.com",
  "googlemail.com",
  // Proton
  "proton.me",
  "protonmail.com",
  "protonmail.ch",
  "pm.me",
  // Hotmail
  "hotmail.com",
  "hotmail.com.br",
  "hotmail.co.uk",
  "hotmail.fr",
  "hotmail.es",
  "hotmail.de",
  "hotmail.it",
  // Outlook
  "outlook.com",
  "outlook.com.br",
  "outlook.pt",
  "outlook.es",
  "outlook.fr",
  "outlook.de",
  "outlook.it",
  "outlook.co.uk",
]);

export function isAllowedEmailDomain(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at <= 0) return false;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return ALLOWED_EMAIL_DOMAINS.has(domain);
}

export function publicUser(row: any, includePrivate = false): PublicUser {
  return {
    id: String(row.id),
    ...(includePrivate && row.email ? { email: String(row.email) } : {}),
    username: row.username ?? null,
    displayName: row.display_name ?? null,
    avatarUrl: row.avatar_url ?? null,
    bio: row.bio ?? null,
    isPublic: Boolean(row.is_public ?? true),
    showActivity: Boolean(row.show_activity ?? true),
    showHistory: Boolean(row.show_history ?? true),
    showLikedTracks: Boolean(row.show_liked_tracks ?? true),
    participateLeaderboards: Boolean(row.participate_leaderboards ?? true),
  };
}

export function accountUser(row: any) {
  return {
    ...publicUser(row, true),
    email: row.email ?? null,
    hasPassword: row.has_password ?? !row.has_oauth_connection,
    passwordChangedAt: row.password_changed_at ? iso(row.password_changed_at) : null,
    createdAt: iso(row.created_at),
  };
}

export function userProfile(
  row: any,
  extra: { followersCount: number; followingCount: number; isFollowing?: boolean; includePrivate?: boolean },
): UserProfile {
  return {
    ...publicUser(row, extra.includePrivate),
    followersCount: extra.followersCount,
    followingCount: extra.followingCount,
    ...(extra.isFollowing !== undefined ? { isFollowing: extra.isFollowing } : {}),
    createdAt: iso(row.created_at),
    privacy: {
      isPublic: Boolean(row.is_public ?? true),
      showActivity: Boolean(row.show_activity ?? true),
      showHistory: Boolean(row.show_history ?? true),
      showLikedTracks: Boolean(row.show_liked_tracks ?? true),
      participateLeaderboards: Boolean(row.participate_leaderboards ?? true),
    },
  };
}

export const USERNAME_PATTERN = /^[a-z0-9_]{3,24}$/;
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
