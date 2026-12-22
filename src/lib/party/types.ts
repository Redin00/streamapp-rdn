import type { PlayerProviderId } from "../streaming/types";

export interface PartyMedia {
  slug: string;
  tmdbId?: number | null | undefined;
  type: "movie" | "tv";
  season?: number | null | undefined;
  episode?: number | null | undefined;
  titleName?: string | undefined;
  lang?: string | null | undefined;
  provider?: PlayerProviderId | null | undefined;
}

export interface PartyMember {
  id: number;
  name: string;
  color: string;
  profilePicture?: string | null | undefined;
  isHost: boolean;
}

export interface PartyPlaybackState {
  time: number;
  isPlaying: boolean;
  lastUpdated: number;
}

export interface ChatMessage {
  id: string;
  text: string;
  sender: {
    id: number;
    name: string;
    color: string;
    profilePicture?: string | null | undefined;
  };
  timestamp: number;
}

export interface WatchPartyRoom {
  code: string;
  hostId: number;
  media: PartyMedia;
  state: PartyPlaybackState;
  members: PartyMember[];
  chatHistory?: ChatMessage[] | undefined;
  createdAt: number;
}

export type PartyEvent =
  | { type: "ROOM_STATE"; data: WatchPartyRoom; yourAccountId: number }
  | { type: "MEMBER_JOINED"; member: PartyMember; members: PartyMember[] }
  | { type: "MEMBER_LEFT"; memberId: number; members: PartyMember[] }
  | { type: "HOST_CHANGED"; newHostId: number; members: PartyMember[] }
  | { type: "PLAY"; time: number; senderId: number; senderName: string; timestamp?: number }
  | { type: "PAUSE"; time: number; senderId: number; senderName: string; timestamp?: number }
  | { type: "SEEK"; time: number; senderId: number; senderName: string; timestamp?: number }
  | { type: "SYNC_TICK"; time: number; isPlaying: boolean; timestamp: number }
  | {
      type: "CHANGE_MEDIA";
      media: PartyMedia;
      time: number;
      senderId: number;
      senderName: string;
      timestamp?: number;
    }
  | {
      type: "CHAT";
      id?: string;
      text: string;
      sender: {
        id: number;
        name: string;
        color: string;
        profilePicture?: string | null | undefined;
      };
      timestamp: number;
    }
  | { type: "ERROR"; message: string };

export interface PartyPollResponse {
  ok: boolean;
  room: WatchPartyRoom;
  events: PartyEvent[];
  yourAccountId: number;
  now: number;
}

export interface PartyEventResponse {
  ok: boolean;
  room: WatchPartyRoom;
  event?: PartyEvent | null;
  now: number;
}

export interface PartyGuestMetadata {
  guestId?: string | undefined;
  guestName?: string | undefined;
  guestColor?: string | undefined;
  guestAvatar?: string | null | undefined;
}
