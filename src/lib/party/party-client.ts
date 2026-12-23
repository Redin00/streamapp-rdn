import { useCallback, useEffect, useRef, useState } from "react";

import {
  getPartyConnectionInfo,
  leavePartyRoom,
  pollPartyRoom,
  sendPartyEvent,
} from "./party.functions";
import type { ChatMessage, PartyEvent, PartyMedia, PartyMember, WatchPartyRoom } from "./types";

export interface PartyViewerInfo {
  id: number;
  name: string;
  color: string;
  profilePicture?: string | null | undefined;
}

export const roomStateCache = new Map<string, WatchPartyRoom>();

export function getOrCreateGuestId(): string {
  try {
    const key = "cinemagic_guest_id";
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const generated = `guest-${Math.random().toString(36).substring(2, 9)}`;
    sessionStorage.setItem(key, generated);
    return generated;
  } catch {
    return `guest-${Date.now()}`;
  }
}

export function mergeChatMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const result = [...existing];
  for (const msg of incoming) {
    if (!msg || !msg.text) continue;
    const isDuplicate = result.some(
      (m) =>
        (msg.id && m.id === msg.id) ||
        (m.sender?.id === msg.sender?.id &&
          m.text === msg.text &&
          Math.abs(m.timestamp - msg.timestamp) < 4000) ||
        (m.sender?.name === msg.sender?.name &&
          m.text === msg.text &&
          Math.abs(m.timestamp - msg.timestamp) < 4000),
    );
    if (!isDuplicate) {
      result.push(msg);
    }
  }
  return result;
}

interface UseWatchPartyOptions {
  roomCode: string | null;
  initialRoom?: WatchPartyRoom | null;
  viewer?: PartyViewerInfo | null;
  onRemotePlay?: (time: number, isSyncTick?: boolean) => void;
  onRemotePause?: (time: number) => void;
  onRemoteSeek?: (time: number) => void;
  onRemoteMediaChange?: (media: PartyMedia, roomCode?: string, time?: number) => void;
  onRoomNotFound?: () => void;
  getCurrentTime?: () => number;
  getIsPlaying?: () => boolean;
}

export function useWatchParty({
  roomCode,
  initialRoom,
  viewer,
  onRemotePlay,
  onRemotePause,
  onRemoteSeek,
  onRemoteMediaChange,
  onRoomNotFound,
  getCurrentTime,
  getIsPlaying,
}: UseWatchPartyOptions) {
  const cleanCode = roomCode ? roomCode.trim().toUpperCase() : null;
  const cachedRoom = cleanCode ? roomStateCache.get(cleanCode) : undefined;
  const startingRoom = initialRoom ?? cachedRoom ?? null;

  const [room, setRoomState] = useState<WatchPartyRoom | null>(startingRoom);
  const [members, setMembers] = useState<PartyMember[]>(startingRoom?.members ?? []);
  const [currentAccountId, setCurrentAccountId] = useState<number | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>(startingRoom?.chatHistory ?? []);

  const setRoom = useCallback(
    (action: WatchPartyRoom | null | ((prev: WatchPartyRoom | null) => WatchPartyRoom | null)) => {
      setRoomState((prev) => {
        const next = typeof action === "function" ? action(prev) : action;
        if (next && next.code) {
          roomStateCache.set(next.code.trim().toUpperCase(), next);
        }
        return next;
      });
    },
    [],
  );

  const wsRef = useRef<WebSocket | null>(null);
  const wsConnectedRef = useRef(false);
  const isPollingRef = useRef(false);
  const isRemoteSyncingRef = useRef(false);
  const isDeadRoomRef = useRef(false);
  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasReceivedInitialRoomRef = useRef(false);
  const currentAccountIdRef = useRef<number | null>(null);
  currentAccountIdRef.current = currentAccountId;

  const roomRef = useRef<WatchPartyRoom | null>(startingRoom);
  roomRef.current = room;

  const lastSentRef = useRef<{ type: "PLAY" | "PAUSE" | "SEEK"; time: number; ts: number } | null>(
    null,
  );
  const lastInitialSyncTsRef = useRef<number>(0);
  const handledEventKeysRef = useRef<Set<string>>(new Set());

  const lastEventTsRef = useRef<number>(0);

  // Sync initialRoom when passed or updated from caller
  useEffect(() => {
    if (initialRoom && initialRoom.code === roomCode) {
      setRoom(initialRoom);
      setMembers(initialRoom.members);
      if (Array.isArray(initialRoom.chatHistory)) {
        setChatMessages(initialRoom.chatHistory);
      }
    }
  }, [initialRoom, roomCode, setRoom]);

  // Store latest callbacks in refs so changing parent handlers never triggers reconnect
  const onRemotePlayRef = useRef(onRemotePlay);
  const onRemotePauseRef = useRef(onRemotePause);
  const onRemoteSeekRef = useRef(onRemoteSeek);
  const onRemoteMediaChangeRef = useRef(onRemoteMediaChange);
  const onRoomNotFoundRef = useRef(onRoomNotFound);
  const getCurrentTimeRef = useRef(getCurrentTime);
  const getIsPlayingRef = useRef(getIsPlaying);

  useEffect(() => {
    onRemotePlayRef.current = onRemotePlay;
    onRemotePauseRef.current = onRemotePause;
    onRemoteSeekRef.current = onRemoteSeek;
    onRemoteMediaChangeRef.current = onRemoteMediaChange;
    onRoomNotFoundRef.current = onRoomNotFound;
    getCurrentTimeRef.current = getCurrentTime;
    getIsPlayingRef.current = getIsPlaying;
  });

  // Helper to suppress local event emission while applying a remote event
  const withRemoteSync = useCallback((callback: () => void, durationMs = 1200) => {
    isRemoteSyncingRef.current = true;
    if (syncTimeoutRef.current) {
      clearTimeout(syncTimeoutRef.current);
    }
    try {
      callback();
    } finally {
      syncTimeoutRef.current = setTimeout(() => {
        isRemoteSyncingRef.current = false;
      }, durationMs);
    }
  }, []);

  const isHost = Boolean(room && currentAccountId !== null && room.hostId === currentAccountId);

  // Dual-mode send: uses WebSocket if open, falls back to HTTP POST
  const sendEvent = useCallback(
    async (event: Record<string, unknown>) => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify(event));
      } else if (roomCode) {
        try {
          const res = await sendPartyEvent({
            data: {
              code: roomCode.trim().toUpperCase(),
              event,
              guestId: getOrCreateGuestId(),
              guestName: viewer?.name,
              guestColor: viewer?.color,
              guestAvatar: viewer?.profilePicture,
            },
          });
          if (res.ok && res.room) {
            setRoom(res.room);
            setMembers(res.room.members);
          }
        } catch (e) {
          console.error("Failed to send party event via HTTP:", e);
        }
      }
    },
    [roomCode, setRoom, viewer],
  );

  const sendPlay = useCallback(
    (time: number) => {
      if (isRemoteSyncingRef.current) return;
      lastSentRef.current = { type: "PLAY", time, ts: Date.now() };
      setRoom((prev) =>
        prev
          ? {
              ...prev,
              state: {
                ...prev.state,
                isPlaying: true,
                time,
                lastUpdated: Date.now(),
              },
            }
          : null,
      );
      void sendEvent({ type: "PLAY", time });
    },
    [sendEvent, setRoom],
  );

  const sendPause = useCallback(
    (time: number) => {
      if (isRemoteSyncingRef.current) return;
      lastSentRef.current = { type: "PAUSE", time, ts: Date.now() };
      setRoom((prev) =>
        prev
          ? {
              ...prev,
              state: {
                ...prev.state,
                isPlaying: false,
                time,
                lastUpdated: Date.now(),
              },
            }
          : null,
      );
      void sendEvent({ type: "PAUSE", time });
    },
    [sendEvent, setRoom],
  );

  const sendSeek = useCallback(
    (time: number) => {
      if (isRemoteSyncingRef.current) return;
      lastSentRef.current = { type: "SEEK", time, ts: Date.now() };
      setRoom((prev) =>
        prev
          ? {
              ...prev,
              state: {
                ...prev.state,
                time,
                lastUpdated: Date.now(),
              },
            }
          : null,
      );
      void sendEvent({ type: "SEEK", time });
    },
    [sendEvent, setRoom],
  );

  const sendSyncTick = useCallback(
    (time: number, isPlaying: boolean) => {
      void sendEvent({ type: "SYNC_TICK", time, isPlaying });
    },
    [sendEvent],
  );

  const sendChangeMedia = useCallback(
    (media: PartyMedia, time = 0) => {
      setRoom((prev) => {
        if (!prev) return null;
        const isDifferentMedia =
          prev.media.slug !== media.slug ||
          (media.type === "tv" &&
            ((prev.media.season ?? 1) !== (media.season ?? 1) ||
              (prev.media.episode ?? 1) !== (media.episode ?? 1)));
        return {
          ...prev,
          media,
          state: {
            ...prev.state,
            isPlaying: isDifferentMedia ? false : prev.state.isPlaying,
            time,
            lastUpdated: Date.now(),
          },
        };
      });
      void sendEvent({ type: "CHANGE_MEDIA", media, time });
    },
    [sendEvent, setRoom],
  );

  const sendChat = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      void sendEvent({ type: "CHAT", text: trimmed });
    },
    [sendEvent],
  );

  // Connect to the room (Dual-Mode: WebSocket primary + HTTP polling fallback)
  useEffect(() => {
    if (!roomCode) {
      if (wsRef.current) {
        wsRef.current.close(1000);
        wsRef.current = null;
      }
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
      }
      if (fallbackTimerRef.current) {
        clearTimeout(fallbackTimerRef.current);
      }
      setRoom(null);
      setMembers([]);
      setIsConnected(false);
      setIsConnecting(false);
      setError(null);
      setChatMessages([]);
      return;
    }

    let active = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let wsReconnectAttempts = 0;
    let wsConnecting = false;
    const MAX_WS_RECONNECT_ATTEMPTS = 8;
    isDeadRoomRef.current = false;
    hasReceivedInitialRoomRef.current = false;
    lastInitialSyncTsRef.current = 0;
    handledEventKeysRef.current.clear();
    wsConnectedRef.current = false;
    isPollingRef.current = false;
    setIsConnecting(true);
    setError(null);
    lastEventTsRef.current = 0;

    const cleanCode = roomCode.trim().toUpperCase();
    const guestId = getOrCreateGuestId();
    let pollErrorCount = 0;

    function startHttpPolling() {
      if (!active || isDeadRoomRef.current || isPollingRef.current) return;
      isPollingRef.current = true;
      console.info("Watch party: starting sync for room", cleanCode);

      async function doPoll() {
        if (!active || isDeadRoomRef.current) {
          isPollingRef.current = false;
          return;
        }

        try {
          const res = await pollPartyRoom({
            data: {
              code: cleanCode,
              since: lastEventTsRef.current,
              guestId,
              guestName: viewer?.name,
              guestColor: viewer?.color,
              guestAvatar: viewer?.profilePicture,
            },
          });

          if (!active || isDeadRoomRef.current) {
            isPollingRef.current = false;
            return;
          }

          if (res.ok && res.data) {
            pollErrorCount = 0;
            setIsConnected(true);
            setIsConnecting(false);
            setError(null);

            const data = res.data;
            if (data.yourAccountId !== undefined) {
              currentAccountIdRef.current = data.yourAccountId;
              setCurrentAccountId(data.yourAccountId);
            }
            let roomLastUpdated = 0;
            let wasInitialPollLoad = false;
            if (data.room) {
              const isInitialRoomLoad = !hasReceivedInitialRoomRef.current;
              wasInitialPollLoad = isInitialRoomLoad;
              hasReceivedInitialRoomRef.current = true;
              roomLastUpdated = data.room.state?.lastUpdated ?? 0;
              setRoom(data.room);
              setMembers(data.room.members);

              // If member is not host, synchronize media and initial playback state
              const effectiveId = data.yourAccountId ?? currentAccountIdRef.current;
              const isGuest =
                effectiveId !== null &&
                effectiveId !== undefined &&
                data.room.hostId !== effectiveId;

              if (isGuest) {
                const now = Date.now();
                const shouldInitialSync =
                  isInitialRoomLoad && now - lastInitialSyncTsRef.current > 4000;
                if (onRemoteMediaChangeRef.current) {
                  onRemoteMediaChangeRef.current(
                    data.room.media,
                    data.room.code,
                    shouldInitialSync ? data.room.state.time : undefined,
                  );
                }
                if (shouldInitialSync) {
                  lastInitialSyncTsRef.current = now;
                  withRemoteSync(() => {
                    if (data.room.state.isPlaying) {
                      if (onRemotePlayRef.current)
                        onRemotePlayRef.current(data.room.state.time, false);
                    } else {
                      if (onRemotePauseRef.current) onRemotePauseRef.current(data.room.state.time);
                    }
                  }, 1500);
                }
              }

              if (Array.isArray(data.room.chatHistory) && data.room.chatHistory.length > 0) {
                setChatMessages((prev) =>
                  mergeChatMessages(prev, data.room.chatHistory as ChatMessage[]),
                );
              }
            }

            if (Array.isArray(data.events) && data.events.length > 0) {
              for (const ev of data.events) {
                const evTs =
                  ev &&
                  typeof ev === "object" &&
                  "timestamp" in ev &&
                  typeof ev.timestamp === "number"
                    ? ev.timestamp
                    : 0;
                if (evTs > 0) {
                  lastEventTsRef.current = Math.max(lastEventTsRef.current, evTs);
                }
                // Initial poll already synchronized to data.room.state; skip stale playback events at/before state.lastUpdated
                if (
                  wasInitialPollLoad &&
                  ev &&
                  typeof ev === "object" &&
                  "type" in ev &&
                  (ev.type === "PLAY" ||
                    ev.type === "PAUSE" ||
                    ev.type === "SEEK" ||
                    ev.type === "CHANGE_MEDIA") &&
                  evTs > 0 &&
                  evTs <= roomLastUpdated
                ) {
                  continue;
                }
                handlePartyEvent(ev);
              }
            }
            if (roomLastUpdated > 0) {
              lastEventTsRef.current = Math.max(lastEventTsRef.current, roomLastUpdated);
            }
          } else if (res.message) {
            pollErrorCount++;
            const lower = res.message.toLowerCase();
            if (
              lower.includes("not found") ||
              lower.includes("non trovat") ||
              lower.includes("scadut")
            ) {
              isDeadRoomRef.current = true;
              isPollingRef.current = false;
              setIsConnected(false);
              setIsConnecting(false);
              setError(res.message);
              try {
                sessionStorage.removeItem("cinemagic_watch_party");
              } catch {}
              onRoomNotFoundRef.current?.();
              return;
            } else if (pollErrorCount >= 3) {
              setIsConnecting(false);
              setError(res.message);
            }
          }
        } catch (err) {
          pollErrorCount++;
          if (pollErrorCount >= 3) {
            setIsConnecting(false);
          }
          console.warn("Watch party HTTP poll error:", err);
        }

        if (active && !isDeadRoomRef.current) {
          // If WS is open, poll rarely as fallback backup; otherwise poll every 1.0s
          const nextDelay = wsConnectedRef.current ? 10000 : 1000;
          pollTimerRef.current = setTimeout(doPoll, nextDelay);
        } else {
          isPollingRef.current = false;
        }
      }

      void doPoll();
    }

    function scheduleWsReconnect() {
      if (!active || isDeadRoomRef.current || wsConnectedRef.current) return;
      if (wsReconnectAttempts >= MAX_WS_RECONNECT_ATTEMPTS) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
      }
      const delayMs = Math.min(30000, 3000 * 2 ** wsReconnectAttempts);
      wsReconnectAttempts += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (active && !isDeadRoomRef.current && !wsConnectedRef.current) {
          void initWs();
        }
      }, delayMs);
    }

    async function initWs() {
      if (!active || isDeadRoomRef.current || wsConnectedRef.current || wsConnecting) return;
      wsConnecting = true;
      try {
        let token: string | null = null;
        let scBaseUrl: string | null = null;
        let scPort = "8000";

        try {
          const info = await getPartyConnectionInfo();
          token = info.token;
          scBaseUrl = info.scBaseUrl;
          scPort = info.scPort || "8000";
        } catch {
          // Ignore, fallback to cookie authentication
        }
        if (!active || isDeadRoomRef.current) {
          wsConnecting = false;
          return;
        }

        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        const wsParams = new URLSearchParams();
        if (token) wsParams.set("token", token);
        wsParams.set("guest_id", guestId);
        if (viewer?.name) wsParams.set("guest_name", viewer.name);
        if (viewer?.color) wsParams.set("guest_color", viewer.color);
        if (viewer?.profilePicture) wsParams.set("guest_avatar", viewer.profilePicture);
        const wsQuery = wsParams.toString() ? `?${wsParams.toString()}` : "";

        // 1. Determine primary WebSocket host
        let primaryHost = window.location.host;
        if (scBaseUrl) {
          try {
            const parsed = new URL(scBaseUrl);
            primaryHost = parsed.host;
          } catch {}
        }

        const wsUrl = `${protocol}//${primaryHost}/ws/party/${encodeURIComponent(cleanCode)}${wsQuery}`;

        let attemptedDirectFallback = false;

        function tryConnect(url: string) {
          if (!active || isDeadRoomRef.current) {
            wsConnecting = false;
            return;
          }
          const ws = new WebSocket(url);
          wsRef.current = ws;

          ws.onopen = () => {
            if (wsRef.current !== ws) {
              ws.close(1000);
              return;
            }
            if (!active || isDeadRoomRef.current) {
              ws.close(1000);
              return;
            }
            wsConnecting = false;
            wsReconnectAttempts = 0;
            if (reconnectTimer) {
              clearTimeout(reconnectTimer);
              reconnectTimer = null;
            }
            wsConnectedRef.current = true;
            setIsConnected(true);
            setIsConnecting(false);
            setError(null);
            if (!token) {
              try {
                ws.send(
                  JSON.stringify({
                    type: "AUTH",
                    token: token || undefined,
                    guestId,
                    guestName: viewer?.name,
                    guestColor: viewer?.color,
                    guestAvatar: viewer?.profilePicture,
                  }),
                );
              } catch {}
            }
          };

          ws.onmessage = (event) => {
            if (!active || isDeadRoomRef.current || wsRef.current !== ws) return;
            try {
              const data: PartyEvent = JSON.parse(event.data);
              if ("timestamp" in data && typeof data.timestamp === "number") {
                lastEventTsRef.current = Math.max(lastEventTsRef.current, data.timestamp);
              }
              handlePartyEvent(data);
            } catch (e) {
              console.error("Failed to parse party message:", e);
            }
          };

          ws.onerror = (err) => {
            if (wsRef.current !== ws) return;
            console.error("Watch party WebSocket error connecting to", url, err);
            // If primary host failed on non-standard port, try direct port fallback
            if (
              !attemptedDirectFallback &&
              window.location.port &&
              window.location.port !== scPort &&
              !scBaseUrl
            ) {
              attemptedDirectFallback = true;
              const directPortUrl = `${protocol}//${window.location.hostname}:${scPort}/ws/party/${encodeURIComponent(cleanCode)}${wsQuery}`;
              console.info("Trying direct port fallback for Watch Party:", directPortUrl);
              tryConnect(directPortUrl);
              return;
            }
            // Trigger HTTP polling immediately when WebSocket fails
            if (active && !isDeadRoomRef.current) {
              startHttpPolling();
            }
          };

          ws.onclose = (event) => {
            // Ignore close events from a superseded socket (e.g. primary replaced by directPortUrl)
            if (wsRef.current !== ws) return;
            wsConnecting = false;
            wsConnectedRef.current = false;
            if (!active) return;
            if (isDeadRoomRef.current) {
              setIsConnected(false);
              setIsConnecting(false);
              return;
            }
            if (event.code === 1008) {
              setIsConnected(false);
              setIsConnecting(false);
              setError("Autenticazione richiesta o fallita");
              return;
            }

            // Immediately engage HTTP polling fallback so client is never disconnected
            startHttpPolling();

            if (event.code !== 1000) {
              scheduleWsReconnect();
            }
          };
        }

        tryConnect(wsUrl);

        // Safety fallback timer: if WebSocket is not connected within 1.5s, start HTTP polling
        fallbackTimerRef.current = setTimeout(() => {
          if (active && !wsConnectedRef.current && !isDeadRoomRef.current) {
            startHttpPolling();
          }
        }, 1500);
      } catch (err) {
        wsConnecting = false;
        if (active && !isDeadRoomRef.current) {
          startHttpPolling();
          scheduleWsReconnect();
        }
      }
    }

    // Start HTTP polling immediately so connection and room state resolve without delay
    startHttpPolling();

    function handlePartyEvent(msg: PartyEvent) {
      if (
        msg.type === "PLAY" ||
        msg.type === "PAUSE" ||
        msg.type === "SEEK" ||
        msg.type === "CHANGE_MEDIA" ||
        msg.type === "SYNC_TICK"
      ) {
        const rawId = (msg as { id?: string }).id;
        const evKey =
          rawId ||
          (typeof msg.timestamp === "number" && msg.timestamp > 0
            ? `${msg.type}:${msg.timestamp}`
            : null);
        if (evKey) {
          if (handledEventKeysRef.current.has(evKey)) {
            return;
          }
          handledEventKeysRef.current.add(evKey);
          if (handledEventKeysRef.current.size > 200) {
            const first = handledEventKeysRef.current.values().next().value;
            if (first) handledEventKeysRef.current.delete(first);
          }
        }
      }

      switch (msg.type) {
        case "ROOM_STATE": {
          currentAccountIdRef.current = msg.yourAccountId;
          setCurrentAccountId(msg.yourAccountId);
          setRoom(msg.data);
          setMembers(msg.data.members);
          if (msg.data.state?.lastUpdated) {
            lastEventTsRef.current = Math.max(lastEventTsRef.current, msg.data.state.lastUpdated);
          }
          if (Array.isArray(msg.data.chatHistory)) {
            setChatMessages((prev) =>
              mergeChatMessages(prev, msg.data.chatHistory as ChatMessage[]),
            );
          }

          // If member is not host, synchronize media and initial playback state ONLY ONCE on initial load
          if (msg.yourAccountId !== msg.data.hostId) {
            const isInitialRoomLoad = !hasReceivedInitialRoomRef.current;
            hasReceivedInitialRoomRef.current = true;
            const now = Date.now();
            const shouldInitialSync =
              isInitialRoomLoad && now - lastInitialSyncTsRef.current > 4000;
            if (onRemoteMediaChangeRef.current) {
              onRemoteMediaChangeRef.current(
                msg.data.media,
                msg.data.code,
                shouldInitialSync ? msg.data.state.time : undefined,
              );
            }
            if (shouldInitialSync) {
              lastInitialSyncTsRef.current = now;
              withRemoteSync(() => {
                if (msg.data.state.isPlaying) {
                  if (onRemotePlayRef.current) onRemotePlayRef.current(msg.data.state.time, false);
                } else {
                  if (onRemotePauseRef.current) onRemotePauseRef.current(msg.data.state.time);
                }
              }, 1500);
            }
          }
          break;
        }
        case "MEMBER_JOINED": {
          setMembers(msg.members);
          break;
        }
        case "MEMBER_LEFT": {
          setMembers(msg.members);
          break;
        }
        case "HOST_CHANGED": {
          setRoom((prev) => (prev ? { ...prev, hostId: msg.newHostId } : null));
          setMembers(msg.members);
          break;
        }
        case "PLAY": {
          // Do not re-seek if this client was the sender
          const isSender =
            "senderId" in msg &&
            currentAccountIdRef.current !== null &&
            msg.senderId === currentAccountIdRef.current;
          const isFallbackSelf =
            currentAccountIdRef.current === null &&
            lastSentRef.current?.type === "PLAY" &&
            Date.now() - lastSentRef.current.ts < 2000;
          if (isSender || isFallbackSelf) {
            break;
          }
          const elapsedSec =
            typeof msg.timestamp === "number" && msg.timestamp > 0
              ? Math.max(0, Math.min(2.5, (Date.now() - msg.timestamp) / 1000))
              : 0;
          const targetTime = Math.max(0, msg.time + elapsedSec);
          withRemoteSync(() => {
            if (onRemotePlayRef.current) onRemotePlayRef.current(targetTime, false);
          }, 400);
          setRoom((prev) =>
            prev
              ? {
                  ...prev,
                  state: {
                    ...prev.state,
                    isPlaying: true,
                    time: targetTime,
                    lastUpdated: Date.now(),
                  },
                }
              : null,
          );
          break;
        }
        case "PAUSE": {
          const isSender =
            "senderId" in msg &&
            currentAccountIdRef.current !== null &&
            msg.senderId === currentAccountIdRef.current;
          const isFallbackSelf =
            currentAccountIdRef.current === null &&
            lastSentRef.current?.type === "PAUSE" &&
            Date.now() - lastSentRef.current.ts < 2000;
          if (isSender || isFallbackSelf) {
            break;
          }
          withRemoteSync(() => {
            if (onRemotePauseRef.current) onRemotePauseRef.current(msg.time);
          }, 400);
          setRoom((prev) =>
            prev
              ? {
                  ...prev,
                  state: {
                    ...prev.state,
                    isPlaying: false,
                    time: msg.time,
                    lastUpdated: Date.now(),
                  },
                }
              : null,
          );
          break;
        }
        case "SEEK": {
          const isSender =
            "senderId" in msg &&
            currentAccountIdRef.current !== null &&
            msg.senderId === currentAccountIdRef.current;
          const isFallbackSelf =
            currentAccountIdRef.current === null &&
            lastSentRef.current?.type === "SEEK" &&
            Date.now() - lastSentRef.current.ts < 2000;
          if (isSender || isFallbackSelf) {
            break;
          }
          withRemoteSync(() => {
            if (onRemoteSeekRef.current) onRemoteSeekRef.current(msg.time);
          }, 400);
          setRoom((prev) =>
            prev
              ? { ...prev, state: { ...prev.state, time: msg.time, lastUpdated: Date.now() } }
              : null,
          );
          break;
        }
        case "SYNC_TICK": {
          // Ignore SYNC_TICK if this participant just initiated a local PLAY/PAUSE/SEEK within 5s
          if (lastSentRef.current && Date.now() - lastSentRef.current.ts < 5000) {
            break;
          }
          // Update room state timestamp for UI and newly joining actions without reloading active iframe players
          setRoom((prev) =>
            prev
              ? {
                  ...prev,
                  state: {
                    ...prev.state,
                    time: msg.time,
                    isPlaying: msg.isPlaying,
                    lastUpdated: Date.now(),
                  },
                }
              : null,
          );
          break;
        }
        case "CHANGE_MEDIA": {
          if (
            "senderId" in msg &&
            currentAccountIdRef.current !== null &&
            msg.senderId === currentAccountIdRef.current
          ) {
            break;
          }
          withRemoteSync(() => {
            if (onRemoteMediaChangeRef.current) {
              onRemoteMediaChangeRef.current(msg.media, roomCode || undefined, msg.time);
            }
          }, 1500);
          setRoom((prev) => {
            if (!prev) return null;
            const isDifferentMedia =
              prev.media.slug !== msg.media.slug ||
              (msg.media.type === "tv" &&
                ((prev.media.season ?? 1) !== (msg.media.season ?? 1) ||
                  (prev.media.episode ?? 1) !== (msg.media.episode ?? 1)));
            return {
              ...prev,
              media: msg.media,
              state: {
                isPlaying: isDifferentMedia ? false : prev.state.isPlaying,
                time: msg.time,
                lastUpdated: Date.now(),
              },
            };
          });
          break;
        }
        case "CHAT": {
          const newMsg: ChatMessage = {
            id: msg.id || `${msg.timestamp}-${Math.random().toString(36).substring(2, 7)}`,
            text: msg.text,
            sender: msg.sender,
            timestamp: msg.timestamp,
          };
          setChatMessages((prev) => mergeChatMessages(prev, [newMsg]));
          break;
        }
        case "ERROR": {
          setError(msg.message);
          setIsConnecting(false);
          const lower = (msg.message || "").toLowerCase();
          if (
            lower.includes("not found") ||
            lower.includes("non trovat") ||
            lower.includes("scadut")
          ) {
            isDeadRoomRef.current = true;
            if (reconnectTimer) {
              clearTimeout(reconnectTimer);
              reconnectTimer = null;
            }
            if (pollTimerRef.current) {
              clearTimeout(pollTimerRef.current);
            }
            if (fallbackTimerRef.current) {
              clearTimeout(fallbackTimerRef.current);
            }
            try {
              sessionStorage.removeItem("cinemagic_watch_party");
            } catch {}
            if (onRoomNotFoundRef.current) {
              onRoomNotFoundRef.current();
            }
          }
          break;
        }
      }
    }

    void initWs();

    return () => {
      active = false;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
      }
      if (fallbackTimerRef.current) {
        clearTimeout(fallbackTimerRef.current);
      }
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
      }
      if (wsRef.current) {
        wsRef.current.close(1000);
        wsRef.current = null;
      }
      if (syncTimeoutRef.current) {
        clearTimeout(syncTimeoutRef.current);
      }
    };
  }, [roomCode, withRemoteSync, initialRoom]);

  // Host heartbeat / sync tick (broadcast every 4 seconds)
  const roomCodeForHeartbeat = room?.code ?? null;
  useEffect(() => {
    if (!isConnected || !isHost || !roomCodeForHeartbeat) return;

    const interval = setInterval(() => {
      const currentRoom = roomRef.current;
      const curTime = getCurrentTimeRef.current
        ? getCurrentTimeRef.current()
        : (currentRoom?.state.time ?? 0);
      const playing = getIsPlayingRef.current
        ? getIsPlayingRef.current()
        : (currentRoom?.state.isPlaying ?? false);
      sendSyncTick(curTime, playing);
    }, 4000);

    return () => clearInterval(interval);
  }, [isConnected, isHost, roomCodeForHeartbeat, sendSyncTick]);

  const leaveParty = useCallback(async () => {
    isDeadRoomRef.current = true;
    if (fallbackTimerRef.current) clearTimeout(fallbackTimerRef.current);
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    if (wsRef.current) {
      wsRef.current.close(1000);
      wsRef.current = null;
    }
    const targetCode = (roomCode || room?.code || "").trim().toUpperCase();
    if (targetCode) {
      roomStateCache.delete(targetCode);
      void leavePartyRoom({
        data: {
          code: targetCode,
          guestId: getOrCreateGuestId(),
        },
      });
    }
    setRoom(null);
    setMembers([]);
    setIsConnected(false);
    setIsConnecting(false);
    setError(null);
    setChatMessages([]);
  }, [roomCode, room]);

  return {
    room,
    setRoom,
    members,
    currentAccountId,
    setCurrentAccountId,
    isHost,
    isConnected,
    isConnecting,
    error,
    setError,
    chatMessages,
    isRemoteSyncingRef,
    withRemoteSync,
    sendPlay,
    sendPause,
    sendSeek,
    sendSyncTick,
    sendChangeMedia,
    sendChat,
    leaveParty,
  };
}
