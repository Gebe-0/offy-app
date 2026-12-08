import pkg from "../../../../package.json";
import {
  api,
  ApiError,
  type MyProfileResponse,
  type ProfileIdentityFields,
  type ProfileIdentityInput,
  type ProfileMediaContentType,
  type ProfileMediaKind,
} from "@/shared/api";
import type { ProfileDraft } from "../model/profileDraft";
import type { ProfileCard } from "../model/types";

/** the picked image files behind the draft's blob urls */
export interface ProfileImageFiles {
  avatarUrl?: File;
}

/** a save that failed for a reason the user can act on; `messageKey` is under `profile.edit.errors` */
export class ProfileSaveError extends Error {
  constructor(
    readonly messageKey: ProfileSaveErrorKey,
    options?: { cause?: unknown },
  ) {
    super(messageKey, options);
    this.name = "ProfileSaveError";
  }
}

export type ProfileSaveErrorKey =
  | "username_taken"
  | "username_invalid"
  | "bio_too_long"
  | "image_too_big"
  | "image_type"
  | "image_animated"
  | "media_unavailable"
  | "upload_limit"
  | "upload_failed"
  | "save_failed";

const ERROR_KEYS: Record<string, ProfileSaveErrorKey> = {
  USERNAME_TAKEN: "username_taken",
  INVALID_USERNAME: "username_invalid",
  BIO_TOO_LONG: "bio_too_long",
  IMAGE_TOO_LARGE: "image_too_big",
  UNSUPPORTED_IMAGE: "image_type",
  ANIMATED_IMAGE_NOT_SUPPORTED: "image_animated",
  UPLOAD_MISMATCH: "upload_failed",
  UPLOAD_MISSING: "upload_failed",
  UPLOAD_NOT_FOUND: "upload_failed",
  UPLOAD_SIGNATURE_INVALID: "upload_failed",
  UPLOAD_ALREADY_COMPLETED: "upload_failed",
  TOO_MANY_UPLOADS: "upload_limit",
  RATE_LIMITED: "upload_limit",
  MEDIA_UNAVAILABLE: "media_unavailable",
};

const CONTENT_TYPES: ProfileMediaContentType[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
];

export function resolveImageContentType(
  file: Pick<File, "type" | "name">,
): ProfileMediaContentType | "image/gif" | null {
  const mime = file.type.toLowerCase().trim();
  if (mime === "image/gif") return "image/gif";
  if (mime === "image/jpg") return "image/jpeg";
  const matched = CONTENT_TYPES.find((type) => type === mime);
  if (matched) return matched;
  const ext = file.name?.split(".").pop()?.toLowerCase();
  if (ext === "gif") return "image/gif";
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  return null;
}

export function profileSaveErrorKey(error: unknown): ProfileSaveErrorKey {
  if (error instanceof ProfileSaveError) return error.messageKey;
  if (error instanceof ApiError) {
    if (error.code === "UNSUPPORTED_IMAGE" && /animated/i.test(error.message)) {
      return "image_animated";
    }
    if (error.code && ERROR_KEYS[error.code]) {
      return ERROR_KEYS[error.code];
    }
  }
  return "save_failed";
}

/** what `PATCH /v1/me/profile` should get for these draft changes; null when nothing changed there */
export function identityInputOf(
  changes: Partial<ProfileDraft>,
): ProfileIdentityInput | null {
  const input: ProfileIdentityInput = {};
  if (changes.displayName !== undefined)
    input.displayName = changes.displayName;
  if (changes.bio !== undefined) input.bio = changes.bio || null;
  return Object.keys(input).length ? input : null;
}

/** the identity card fields of the profile as the api answered them */
export function cardFromIdentity(
  identity: ProfileIdentityFields,
): Partial<ProfileCard> {
  const discord = identity.discord
    ? `@${identity.discord.username}`
    : undefined;
  return {
    ...(identity.displayName ? { displayName: identity.displayName } : {}),
    bio: identity.bio,
    links: discord ? { discord } : undefined,
  };
}

const AVATAR_OPTIMIZE_THRESHOLD_BYTES = 512 * 1024;
const AVATAR_MAX_DIMENSION = 512;

async function prepareAvatarBlob(
  file: File,
  contentType: ProfileMediaContentType,
): Promise<{ body: Blob; contentType: ProfileMediaContentType; size: number }> {
  if (
    file.size <= AVATAR_OPTIMIZE_THRESHOLD_BYTES ||
    typeof document === "undefined" ||
    typeof createImageBitmap !== "function"
  ) {
    return { body: file, contentType, size: file.size };
  }
  try {
    const bitmap = await createImageBitmap(file);
    try {
      const scale = Math.min(
        1,
        AVATAR_MAX_DIMENSION / Math.max(bitmap.width, bitmap.height),
      );
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return { body: file, contentType, size: file.size };
      ctx.drawImage(bitmap, 0, 0, width, height);
      const targetType: ProfileMediaContentType =
        contentType === "image/jpeg" ? "image/jpeg" : "image/webp";
      const encoded = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, targetType, 0.88),
      );
      if (encoded && encoded.size > 0 && encoded.size < file.size) {
        const finalType =
          CONTENT_TYPES.find((t) => t === encoded.type) ?? targetType;
        return { body: encoded, contentType: finalType, size: encoded.size };
      }
    } finally {
      bitmap.close();
    }
  } catch {
    // Fallback to original file if canvas/bitmap decoding is unavailable
  }
  return { body: file, contentType, size: file.size };
}

/** presigned upload into the media bucket, then publish it as the avatar */
async function uploadImage(
  kind: ProfileMediaKind,
  file: File,
): Promise<string> {
  const detected = resolveImageContentType(file);
  if (detected === "image/gif") {
    throw new ProfileSaveError("image_animated");
  }
  if (!detected) throw new ProfileSaveError("image_type");
  const prepared = await prepareAvatarBlob(file, detected);
  const upload = await api.createMediaUpload(
    kind,
    prepared.contentType,
    prepared.size,
  );
  const isApiUpload = upload.url.includes("/v1/media/upload/");
  // the browser sets content-length itself and refuses it as a header
  const response = await fetch(upload.url, {
    method: upload.method,
    headers: {
      "content-type": upload.headers["content-type"],
      ...(isApiUpload ? { "X-Client-Version": pkg.version } : {}),
    },
    body: prepared.body,
  }).catch((cause: unknown) => {
    throw new ProfileSaveError("upload_failed", { cause });
  });
  if (!response.ok) throw new ProfileSaveError("upload_failed");
  const image = await api.finishMediaUpload(kind, upload.uploadId);
  return image.url;
}

const MEDIA: { key: "avatarUrl"; kind: ProfileMediaKind }[] = [
  { key: "avatarUrl", kind: "avatar" },
];

/**
 * Sends the editor's changes to the api, each part to its endpoint: the identity card
 * (`PATCH /v1/me/profile`), the username (`PUT /v1/me/username`) and the avatar
 * (`/v1/me/media/:kind`). Answers the card fields as the server now has them. A failure throws
 * with the api error kept; parts sent before it stay saved, and saving again resends them as is.
 */
export async function saveMyProfile(
  changes: Partial<ProfileDraft>,
  files: ProfileImageFiles,
): Promise<Partial<ProfileCard>> {
  const saved: Partial<ProfileCard> = {};

  const identity = identityInputOf(changes);
  if (identity) {
    const answer: MyProfileResponse = await api.saveProfileIdentity(identity);
    if (answer?.identity) {
      Object.assign(saved, cardFromIdentity(answer.identity));
    }
  }

  if (changes.username !== undefined) {
    const user = await api.changeUsername(changes.username);
    saved.username = user.username ?? changes.username;
  }

  for (const { key, kind } of MEDIA) {
    const value = changes[key];
    if (value === undefined) continue;
    if (value === null) {
      await api.removeMedia(kind);
      saved[key] = null;
      continue;
    }
    const file = files[key];
    if (file) saved[key] = await uploadImage(kind, file);
  }

  return saved;
}
