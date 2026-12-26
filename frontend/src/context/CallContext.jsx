import {
  createContext, useContext, useState, useRef, useEffect, useCallback,
} from "react";
import { useAuth } from "./AuthContext";
import { useChat } from "./ChatContext";
import { getSocket } from "../services/socket";

const CallContext = createContext(null);

// STUN servers are enough for most home/mobile networks.
// For strict/symmetric NATs, add TURN credentials via env vars:
// VITE_TURN_URL, VITE_TURN_USERNAME, VITE_TURN_CREDENTIAL
const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];
if (import.meta.env.VITE_TURN_URL) {
  ICE_SERVERS.push({
    urls: import.meta.env.VITE_TURN_URL,
    username: import.meta.env.VITE_TURN_USERNAME,
    credential: import.meta.env.VITE_TURN_CREDENTIAL,
  });
}

const mediaError = (err) => {
  if (err?.name === "NotAllowedError" || err?.name === "SecurityError")
    return "Camera/microphone permission was denied.";
  if (err?.name === "NotFoundError" || err?.name === "DevicesNotFoundError")
    return "No microphone/camera found on this device.";
  if (err?.name === "NotReadableError" || err?.name === "AbortError")
    return "Microphone/camera is already in use by another app.";
  return "Could not access microphone/camera.";
};

export const CallProvider = ({ children }) => {
  const { user } = useAuth();
  const { conversations, activeConversation, selectConversation } = useChat();

  const [call, setCall]                 = useState(null);
  const [localStream, setLocalStream]   = useState(null);
  const [remoteStream, setRemoteStream] = useState(null);
  const [micOn, setMicOn]               = useState(true);
  const [camOn, setCamOn]               = useState(true);
  const [socketReady, setSocketReady]   = useState(() => Boolean(getSocket()));

  const callRef         = useRef(null);
  const pcRef           = useRef(null);
  const localStreamRef  = useRef(null);
  const remoteTracksRef = useRef([]);
  const pendingIceRef   = useRef([]);
  const timeoutRef      = useRef(null);

  // The socket is created asynchronously after login/refresh; wait for it.
  useEffect(() => {
    if (socketReady) return;
    const t = setInterval(() => {
      if (getSocket()) setSocketReady(true);
    }, 300);
    return () => clearInterval(t);
  }, [socketReady]);

  const updateCall = useCallback((next) => {
    callRef.current = next;
    setCall(next);
  }, []);

  const sendDirect = useCallback((recipientId, event, data) => {
    const socket = getSocket();
    if (!socket || !recipientId || !user?._id) return;
    socket.emit("message:direct", {
      recipientId,
      event,
      data: { ...data, from: user._id },
    });
  }, [user?._id]);

  const cleanupMedia = useCallback(() => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
    if (pcRef.current) {
      try {
        pcRef.current.onicecandidate = null;
        pcRef.current.ontrack = null;
        pcRef.current.onconnectionstatechange = null;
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
  }, []);

  const endWithMessage = useCallback((message) => {
    cleanupMedia();
    const cur = callRef.current;
    if (cur) updateCall({ ...cur, status: "ended", message, startedAt: null });
  }, [cleanupMedia, updateCall]);

  const flushIce = useCallback(async (pc) => {
    const queued = pendingIceRef.current;
    pendingIceRef.current = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.error("addIceCandidate:", err);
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
      if (!remoteTracksRef.current.includes(e.track)) remoteTracksRef.current.push(e.track);
      setRemoteStream(new MediaStream(remoteTracksRef.current));
    };

    pc.onconnectionstatechange = () => {
      const cur = callRef.current;
      if (!cur || cur.callId !== callId) return;
      if (pc.connectionState === "connected") {
        if (cur.status !== "active") {
          updateCall({ ...cur, status: "active", startedAt: Date.now() });
        }
      } else if (pc.connectionState === "failed") {
        sendDirect(peerId, "call:end", { callId });
        endWithMessage("Connection failed");
      }
    };

    return pc;
  }, [sendDirect, updateCall, endWithMessage]);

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
        message: "Voice/video calls are not supported in this browser.", startedAt: null,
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
  }, [user, cleanupMedia, updateCall, sendDirect, endWithMessage]);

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
  }, [sendDirect, updateCall, endWithMessage, createPeer, conversations, activeConversation, selectConversation]);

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
    if (!user?._id || !socketReady) return;
    const socket = getSocket();
    if (!socket) return;

    const matches = (d) => {
      const cur = callRef.current;
      return Boolean(cur && d && d.callId === cur.callId && d.from === cur.peerId);
    };

    const onInvite = (d) => {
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
      const cur = callRef.current;
      if (cur.direction !== "outgoing") return;
      updateCall({ ...cur, status: "connecting" });
      try {
        const pc = createPeer(cur.callId, cur.peerId);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        sendDirect(cur.peerId, "call:offer", { callId: cur.callId, sdp: pc.localDescription });
      } catch (err) {
        sendDirect(cur.peerId, "call:end", { callId: cur.callId });
        endWithMessage("Could not start call");
      }
    };

    const onReject = (d) => {
      if (!matches(d)) return;
      const cur = callRef.current;
      if (cur.direction === "outgoing") endWithMessage("Call declined");
    };

    const onBusy = (d) => {
      if (!matches(d)) return;
      endWithMessage("User is busy on another call");
    };

    const onOffer = async (d) => {
      if (!matches(d)) return;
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
        sendDirect(cur.peerId, "call:end", { callId: cur.callId });
        endWithMessage("Could not connect call");
      }
    };

    const onAnswer = async (d) => {
      if (!matches(d)) return;
      const cur = callRef.current;
      const pc = pcRef.current;
      if (!pc || cur.direction !== "outgoing") return;
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(d.sdp));
        await flushIce(pc);
      } catch (err) {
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
  }, [user?._id, socketReady, sendDirect, updateCall, cleanupMedia, createPeer, endWithMessage, flushIce]);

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
