import {
  createContext, useContext, useState, useRef, useEffect, useCallback,
} from "react";
import { useAuth } from "./AuthContext";
import { useChat } from "./ChatContext";
import { getSocket, subscribeSocket } from "../services/socket";

const CallContext = createContext(null);

// ─── ICE / TURN configuration ──────────────────────────────────
// STUN alone only works when both peers can reach each other directly.
// On mobile data / strict NAT / different networks a TURN relay is needed.
// Default: Google + Cloudflare STUN + Metered Open Relay (free, best-effort).
// Production: create your own TURN credentials (metered.ca / Cloudflare TURN)
// and set VITE_TURN_URL, VITE_TURN_USERNAME, VITE_TURN_CREDENTIAL (or provide
// the full array via VITE_ICE_SERVERS as JSON).
const DEFAULT_ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
  {
    urls: [
      "turn:openrelay.metered.ca:80",
      "turn:openrelay.metered.ca:80?transport=tcp",
      "turn:openrelay.metered.ca:443",
      "turns:openrelay.metered.ca:443?transport=tcp",
    ],
    username: "openrelayproject",
    credential: "openrelayproject",
  },
];

const buildIceServers = () => {
  const raw = import.meta.env.VITE_ICE_SERVERS;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch (_) {
      console.warn("[call] VITE_ICE_SERVERS is not valid JSON, ignoring");
    }
  }
  const servers = [...DEFAULT_ICE_SERVERS];
  const turnUrls = (import.meta.env.VITE_TURN_URL || "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  if (turnUrls.length) {
    servers.push({
      urls: turnUrls,
      username: import.meta.env.VITE_TURN_USERNAME || "",
      credential: import.meta.env.VITE_TURN_CREDENTIAL || "",
    });
  }
  return servers;
};

const ICE_SERVERS = buildIceServers();

const CONNECT_TIMEOUT_MS = 30000;

const mediaError = (err) => {
  if (err?.name === "NotAllowedError" || err?.name === "SecurityError")
    return "Camera/microphone permission was denied.";
  if (err?.name === "NotFoundError" || err?.name === "DevicesNotFoundError")
    return "No microphone/camera found on this device.";
  if (err?.name === "NotReadableError" || err?.name === "AbortError")
    return "Microphone/camera is already in use by another app.";
  return "Could not access microphone/camera.";
};

const log = (...args) => console.log("[call]", ...args);

export const CallProvider = ({ children }) => {
  const { user } = useAuth();
  const { conversations, activeConversation, selectConversation } = useChat();

  const [call, setCall]                 = useState(null);
  const [localStream, setLocalStream]   = useState(null);
  const [remoteStream, setRemoteStream] = useState(null);
  const [micOn, setMicOn]               = useState(true);
  const [camOn, setCamOn]               = useState(true);
  const [socket, setSocket]             = useState(() => getSocket());

  const callRef         = useRef(null);
  const pcRef           = useRef(null);
  const localStreamRef  = useRef(null);
  const remoteTracksRef = useRef([]);
  const pendingIceRef   = useRef([]);
  const timeoutRef      = useRef(null);

  // Track the live socket instance (it is created asynchronously after login/refresh)
  useEffect(() => subscribeSocket(setSocket), []);

  const updateCall = useCallback((next) => {
    callRef.current = next;
    setCall(next);
  }, []);

  const clearTimer = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const sendDirect = useCallback((recipientId, event, data) => {
    const socket = getSocket();
    if (!socket || !recipientId || !user?._id) {
      console.warn("[call] socket not ready, cannot send", event);
      return;
    }
    log("→", event, recipientId, socket.connected ? "connected" : "NOT-connected");
    socket.emit("message:direct", {
      recipientId,
      event,
      data: { ...data, from: user._id },
    });
  }, [user?._id]);

  const cleanupMedia = useCallback(() => {
    clearTimer();
    if (pcRef.current) {
      try {
        pcRef.current.onicecandidate = null;
        pcRef.current.ontrack = null;
        pcRef.current.onconnectionstatechange = null;
        pcRef.current.oniceconnectionstatechange = null;
        pcRef.current.close();
      } catch (_) {}
      pcRef.current = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    remoteTracksRef.current = [];
    pendingIceRef.current = [];
    setLocalStream(null);
    setRemoteStream(null);
  }, [clearTimer]);

  const endWithMessage = useCallback((message) => {
    cleanupMedia();
    const cur = callRef.current;
    if (cur) updateCall({ ...cur, status: "ended", message, startedAt: null });
  }, [cleanupMedia, updateCall]);

  const startConnectTimer = useCallback((callId, peerId) => {
    clearTimer();
    timeoutRef.current = setTimeout(() => {
      const c = callRef.current;
      if (c && c.callId === callId && c.status !== "active" && c.status !== "ended") {
        log("connect timeout");
        sendDirect(peerId, "call:end", { callId });
        endWithMessage("Connection failed. Try a different network or add a TURN server.");
      }
    }, CONNECT_TIMEOUT_MS);
  }, [clearTimer, sendDirect, endWithMessage]);

  const flushIce = useCallback(async (pc) => {
    const queued = pendingIceRef.current;
    pendingIceRef.current = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn("[call] addIceCandidate:", err.message);
      }
    }
  }, []);

  const createPeer = useCallback((callId, peerId) => {
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    pcRef.current = pc;
    pendingIceRef.current = [];
    remoteTracksRef.current = [];

    const stream = localStreamRef.current;
    if (stream) stream.getTracks().forEach((track) => pc.addTrack(track, stream));

    pc.onicecandidate = (e) => {
      if (e.candidate) sendDirect(peerId, "call:ice", { callId, candidate: e.candidate });
    };

    pc.ontrack = (e) => {
      log("remote track", e.track.kind);
      if (!remoteTracksRef.current.includes(e.track)) remoteTracksRef.current.push(e.track);
      setRemoteStream(new MediaStream(remoteTracksRef.current));
    };

    const markActive = () => {
      const cur = callRef.current;
      if (!cur || cur.callId !== callId) return;
      if (cur.status !== "active") {
        clearTimer();
        log("connected ✅");
        updateCall({ ...cur, status: "active", startedAt: Date.now() });
      }
    };

    pc.onconnectionstatechange = () => {
      const cur = callRef.current;
      if (!cur || cur.callId !== callId) return;
      log("connectionState:", pc.connectionState);
      if (pc.connectionState === "connected") {
        markActive();
      } else if (pc.connectionState === "failed") {
        sendDirect(peerId, "call:end", { callId });
        endWithMessage("Connection failed. Try a different network or add a TURN server.");
      }
    };

    // Safari / older browsers
    pc.oniceconnectionstatechange = () => {
      const cur = callRef.current;
      if (!cur || cur.callId !== callId) return;
      log("iceConnectionState:", pc.iceConnectionState);
      if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
        markActive();
      } else if (pc.iceConnectionState === "failed") {
        sendDirect(peerId, "call:end", { callId });
        endWithMessage("Connection failed. Try a different network or add a TURN server.");
      }
    };

    return pc;
  }, [sendDirect, updateCall, endWithMessage, clearTimer]);

  // ── Outgoing call ────────────────────────────────────────────
  const startCall = useCallback(async (conversation, type = "audio") => {
    if (!user?._id || !conversation || conversation.isGroup) return;
    const cur = callRef.current;
    if (cur && cur.status !== "ended") return;

    const peer = (conversation.participants || []).find((p) => p._id !== user._id);
    if (!peer) return;

    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") {
      updateCall({
        callId: "unsupported", conversationId: conversation._id, type,
        direction: "outgoing", status: "ended", peerId: peer._id, peer,
        message: "Voice/video calls are not supported in this browser.",
        startedAt: null,
      });
      return;
    }

    cleanupMedia();
    const callId = `${user._id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setMicOn(true);
    setCamOn(true);
    updateCall({
      callId, conversationId: conversation._id, type,
      direction: "outgoing", status: "outgoing",
      peerId: peer._id, peer, startedAt: null, message: null,
    });

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: type === "video" ? { facingMode: "user" } : false,
      });
      if (callRef.current?.callId !== callId) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      localStreamRef.current = stream;
      setLocalStream(stream);

      sendDirect(peer._id, "call:invite", {
        callId,
        conversationId: conversation._id,
        type,
        caller: {
          _id: user._id, username: user.username,
          email: user.email, avatar: user.avatar,
        },
      });

      // "No answer" timeout — cancelled once the call becomes active
      clearTimer();
      timeoutRef.current = setTimeout(() => {
        const c = callRef.current;
        if (c && c.callId === callId && (c.status === "outgoing" || c.status === "connecting")) {
          sendDirect(peer._id, "call:end", { callId });
          endWithMessage("No answer");
        }
      }, 45000);
    } catch (err) {
      if (callRef.current?.callId === callId) endWithMessage(mediaError(err));
    }
  }, [user, cleanupMedia, updateCall, sendDirect, endWithMessage, clearTimer]);

  // ── Accept incoming call ─────────────────────────────────────
  const acceptCall = useCallback(async () => {
    const c = callRef.current;
    if (!c || c.direction !== "incoming" || c.status !== "incoming") return;

    if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") {
      sendDirect(c.peerId, "call:reject", { callId: c.callId });
      endWithMessage("Voice/video calls are not supported in this browser.");
      return;
    }

    updateCall({ ...c, status: "connecting" });
    startConnectTimer(c.callId, c.peerId);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: c.type === "video" ? { facingMode: "user" } : false,
      });
      if (callRef.current?.callId !== c.callId) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      localStreamRef.current = stream;
      setLocalStream(stream);
      setMicOn(true);
      setCamOn(true);

      createPeer(c.callId, c.peerId);
      sendDirect(c.peerId, "call:accept", { callId: c.callId });

      // Open the chat with the caller (if we were on another conversation)
      const conv = (conversations || []).find((x) => x._id === c.conversationId);
      if (conv && activeConversation?._id !== conv._id) {
        selectConversation(conv).catch(() => {});
      }
    } catch (err) {
      sendDirect(c.peerId, "call:reject", { callId: c.callId });
      endWithMessage(mediaError(err));
    }
  }, [sendDirect, updateCall, endWithMessage, createPeer, conversations, activeConversation, selectConversation, startConnectTimer]);

  const rejectCall = useCallback(() => {
    const c = callRef.current;
    if (!c || c.direction !== "incoming" || c.status !== "incoming") return;
    sendDirect(c.peerId, "call:reject", { callId: c.callId });
    cleanupMedia();
    updateCall(null);
  }, [sendDirect, cleanupMedia, updateCall]);

  const endCall = useCallback(() => {
    const c = callRef.current;
    if (!c) return;
    if (c.status !== "ended" && c.callId && c.peerId) {
      sendDirect(c.peerId, "call:end", { callId: c.callId });
    }
    cleanupMedia();
    updateCall(null);
  }, [sendDirect, cleanupMedia, updateCall]);

  const closeCall = useCallback(() => {
    cleanupMedia();
    updateCall(null);
  }, [cleanupMedia, updateCall]);

  const toggleMic = useCallback(() => {
    const tracks = localStreamRef.current?.getAudioTracks() || [];
    if (!tracks.length) return;
    const next = !tracks[0].enabled;
    tracks.forEach((t) => { t.enabled = next; });
    setMicOn(next);
  }, []);

  const toggleCamera = useCallback(() => {
    const tracks = localStreamRef.current?.getVideoTracks() || [];
    if (!tracks.length) return;
    const next = !tracks[0].enabled;
    tracks.forEach((t) => { t.enabled = next; });
    setCamOn(next);
  }, []);

  // ── Signaling listeners ──────────────────────────────────────
  useEffect(() => {
    if (!user?._id || !socket) return;

    const matches = (d) => {
      const cur = callRef.current;
      return Boolean(cur && d && d.callId === cur.callId && d.from === cur.peerId);
    };

    const onInvite = (d) => {
      log("← call:invite", d);
      if (!d?.callId || !d?.from) return;
      const cur = callRef.current;
      if (cur && cur.status !== "ended") {
        sendDirect(d.from, "call:busy", { callId: d.callId });
        return;
      }
      cleanupMedia();
      setMicOn(true);
      setCamOn(true);
      updateCall({
        callId: d.callId,
        conversationId: d.conversationId,
        type: d.type === "video" ? "video" : "audio",
        direction: "incoming",
        status: "incoming",
        peerId: d.from,
        peer: d.caller || { _id: d.from },
        startedAt: null,
        message: null,
      });
    };

    const onAccept = async (d) => {
      if (!matches(d)) return;
      log("← call:accept");
      const cur = callRef.current;
      if (cur.direction !== "outgoing") return;
      updateCall({ ...cur, status: "connecting" });
      startConnectTimer(cur.callId, cur.peerId);
      try {
        const pc = createPeer(cur.callId, cur.peerId);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendDirect(cur.peerId, "call:offer", { callId: cur.callId, sdp: pc.localDescription });
      } catch (err) {
        console.error("[call] createOffer failed:", err);
        sendDirect(cur.peerId, "call:end", { callId: cur.callId });
        endWithMessage("Could not start call");
      }
    };

    const onReject = (d) => {
      if (!matches(d)) return;
      log("← call:reject");
      const cur = callRef.current;
      if (cur.direction === "outgoing") endWithMessage("Call declined");
    };

    const onBusy = (d) => {
      if (!matches(d)) return;
      log("← call:busy");
      endWithMessage("User is busy on another call");
    };

    const onOffer = async (d) => {
      if (!matches(d)) return;
      log("← call:offer");
      const cur = callRef.current;
      const pc = pcRef.current;
      if (!pc || cur.direction !== "incoming") return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(d.sdp));
        await flushIce(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendDirect(cur.peerId, "call:answer", { callId: cur.callId, sdp: pc.localDescription });
      } catch (err) {
        console.error("[call] answer failed:", err);
        sendDirect(cur.peerId, "call:end", { callId: cur.callId });
        endWithMessage("Could not connect call");
      }
    };

    const onAnswer = async (d) => {
      if (!matches(d)) return;
      log("← call:answer");
      const cur = callRef.current;
      const pc = pcRef.current;
      if (!pc || cur.direction !== "outgoing") return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(d.sdp));
        await flushIce(pc);
      } catch (err) {
        console.error("[call] setRemoteDescription failed:", err);
        sendDirect(cur.peerId, "call:end", { callId: cur.callId });
        endWithMessage("Could not connect call");
      }
    };

    const onIce = (d) => {
      if (!matches(d) || !d.candidate) return;
      const pc = pcRef.current;
      if (!pc) return;
      if (pc.remoteDescription && pc.remoteDescription.type) {
        pc.addIceCandidate(new RTCIceCandidate(d.candidate)).catch(() => {});
      } else {
        pendingIceRef.current.push(d.candidate);
      }
    };

    const onEnd = (d) => {
      if (!matches(d)) return;
      log("← call:end");
      const cur = callRef.current;
      cleanupMedia();
      if (cur.status === "active") {
        updateCall({ ...cur, status: "ended", message: "Call ended", startedAt: null });
      } else {
        updateCall(null);
      }
    };

    socket.on("call:invite", onInvite);
    socket.on("call:accept", onAccept);
    socket.on("call:reject", onReject);
    socket.on("call:busy", onBusy);
    socket.on("call:offer", onOffer);
    socket.on("call:answer", onAnswer);
    socket.on("call:ice", onIce);
    socket.on("call:end", onEnd);

    return () => {
      socket.off("call:invite", onInvite);
      socket.off("call:accept", onAccept);
      socket.off("call:reject", onReject);
      socket.off("call:busy", onBusy);
      socket.off("call:offer", onOffer);
      socket.off("call:answer", onAnswer);
      socket.off("call:ice", onIce);
      socket.off("call:end", onEnd);
    };
  }, [user?._id, socket, sendDirect, updateCall, cleanupMedia, createPeer, endWithMessage, flushIce, startConnectTimer]);

  // Stop media if provider unmounts
  useEffect(() => () => cleanupMedia(), [cleanupMedia]);

  return (
    <CallContext.Provider value={{
      call, localStream, remoteStream, micOn, camOn,
      startCall, acceptCall, rejectCall, endCall, closeCall,
      toggleMic, toggleCamera,
    }}>
      {children}
    </CallContext.Provider>
  );
};

export const useCall = () => {
  const ctx = useContext(CallContext);
  if (!ctx) throw new Error("useCall must be used inside <CallProvider>");
  return ctx;
};
