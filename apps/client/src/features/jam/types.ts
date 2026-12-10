import type { Track as CatalogTrack } from "@/shared/contracts";
import type { Track } from "@/shared/types";

export type JamTrack = Track | CatalogTrack;

export interface JamParticipant {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl?: string | null;
  isHost: boolean;
  joinedAt: number;
}

export interface JamRoomState {
  code: string;
  hostId: string;
  hostName: string;
  createdAt: number;
  currentTrack: JamTrack | null;
  status: "playing" | "paused" | "idle";
  positionMs: number;
  updatedAt: number;
  allowGuestControl: boolean;
  queue: JamTrack[];
  participants: JamParticipant[];
}

export interface JamSyncEvent {
  action:
    "PLAY" | "PAUSE" | "SEEK" | "TRACK_CHANGE" | "SKIP_NEXT" | "SKIP_PREV";
  track?: JamTrack;
  status: "playing" | "paused" | "idle";
  positionMs: number;
  updatedAt: number;
  senderId: string;
}
