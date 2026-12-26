import { useEffect, useRef, useState } from "react";
import { useCall } from "../../context/CallContext";
import Avatar from "../ui/Avatar";

const displayName = (u) =>
  u?.username || (u?.email ? u.email.split("@")[0] : "") || "Unknown";

const formatDuration = (total) => {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

export default function CallOverlay() {
  const {
    call, localStream, remoteStream, micOn, camOn,
    acceptCall, rejectCall, endCall, closeCall, toggleMic, toggleCamera,
  } = useCall();

  const remoteRef = useRef(null);
  const localRef  = useRef(null);
  const [seconds, setSeconds] = useState(0);

  // Attach remote stream (video element plays audio too; hidden for voice calls)
  useEffect(() => {
    const el = remoteRef.current;
    if (!el) return;
    if (remoteStream) {
      el.srcObject = remoteStream;
      el.play?.()?.catch?.(() => {});
    } else {
      try { el.srcObject = null; } catch (_) {}
    }
  }, [remoteStream, call?.status, call?.type]);

  // Attach local preview
  useEffect(() => {
    const el = localRef.current;
    if (!el || !localStream) return;
    el.srcObject = localStream;
    el.play?.()?.catch?.(() => {});
  }, [localStream, call?.status, call?.type]);

  // Call duration timer
  useEffect(() => {
    setSeconds(0);
    if (!call || call.status !== "active" || !call.startedAt) return;
    const tick = () => setSeconds(Math.max(0, Math.floor((Date.now() - call.startedAt) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [call?.callId, call?.status, call?.startedAt]);

  if (!call) return null;

  const peer   = call.peer || {};
  const name   = displayName(peer);
  const isVideo = call.type === "video";
  const isEnded = call.status === "ended";

  return (
    <div style={S.overlay}>
      {call.status === "active" ? (
        isVideo ? (
          <div style={S.videoCard}>
            <video ref={remoteRef} autoPlay playsInline style={S.remoteVideo} />
            {localStream && (
              <video ref={localRef} autoPlay playsInline muted style={S.localVideo} />
            )}
            <div style={S.topBar}>
              <div style={S.peerTag}>
                <Avatar user={peer} size="sm" />
                <span>{name}</span>
              </div>
              <span style={S.timer}>● {formatDuration(seconds)}</span>
            </div>
            <div style={{ ...S.controls, ...S.videoControls }}>
              <button onClick={toggleMic} style={S.ctrlBtn} title={micOn ? "Mute" : "Unmute"}>
                <span style={S.ctrlIcon}>{micOn ? "🎤" : "🔇"}</span>
                <span style={S.ctrlLabel}>{micOn ? "Mute" : "Unmute"}</span>
              </button>
              <button onClick={toggleCamera} style={S.ctrlBtn} title={camOn ? "Turn camera off" : "Turn camera on"}>
                <span style={S.ctrlIcon}>{camOn ? "📹" : "🚫"}</span>
                <span style={S.ctrlLabel}>{camOn ? "Camera off" : "Camera on"}</span>
              </button>
              <button onClick={endCall} style={{ ...S.ctrlBtn, ...S.endBtn }} title="End call">
                <span style={S.ctrlIcon}>📞</span>
                <span style={S.ctrlLabel}>End</span>
              </button>
            </div>
          </div>
        ) : (
          <div style={S.card}>
            <video ref={remoteRef} autoPlay playsInline style={{ display: "none" }} />
            <div style={S.audioBody}>
              <div style={S.avatarRing}>
                <Avatar user={peer} size="xl" />
              </div>
              <h3 style={S.name}>{name}</h3>
              <p style={S.sub}>Voice call · {formatDuration(seconds)}</p>
            </div>
            <div style={S.controls}>
              <button onClick={toggleMic} style={S.ctrlBtn} title={micOn ? "Mute" : "Unmute"}>
                <span style={S.ctrlIcon}>{micOn ? "🎤" : "🔇"}</span>
                <span style={S.ctrlLabel}>{micOn ? "Mute" : "Unmute"}</span>
              </button>
              <button onClick={endCall} style={{ ...S.ctrlBtn, ...S.endBtn }} title="End call">
                <span style={S.ctrlIcon}>📞</span>
                <span style={S.ctrlLabel}>End</span>
              </button>
            </div>
          </div>
        )
      ) : isEnded ? (
        <div style={S.card}>
          <div style={S.audioBody}>
            <div style={S.avatarRing}>
              <Avatar user={peer} size="xl" />
            </div>
            <h3 style={S.name}>{name}</h3>
            <p style={S.sub}>{call.message}</p>
          </div>
          <div style={{ ...S.controls, justifyContent: "center" }}>
            <button onClick={closeCall} style={S.primaryBtn}>Close</button>
          </div>
        </div>
      ) : call.status === "incoming" ? (
        <div style={S.card}>
          <div style={S.audioBody}>
            <div style={S.avatarRing}>
              <Avatar user={peer} size="xl" />
            </div>
            <h3 style={S.name}>{name}</h3>
            <p style={S.sub}>{isVideo ? "Incoming video call…" : "Incoming voice call…"}</p>
          </div>
          <div style={S.controls}>
            <button onClick={rejectCall} style={{ ...S.ctrlBtn, ...S.declineBtn }} title="Decline">
              <span style={S.ctrlIcon}>✕</span>
              <span style={S.ctrlLabel}>Decline</span>
            </button>
            <button onClick={acceptCall} style={{ ...S.ctrlBtn, ...S.acceptBtn }} title="Accept">
              <span style={S.ctrlIcon}>{isVideo ? "🎥" : "📞"}</span>
              <span style={S.ctrlLabel}>Accept</span>
            </button>
          </div>
        </div>
      ) : (
        <div style={S.card}>
          <div style={S.audioBody}>
            <div style={S.avatarRing}>
              <Avatar user={peer} size="xl" />
            </div>
            <h3 style={S.name}>{name}</h3>
            <p style={S.sub}>
              {isVideo ? "Video call" : "Voice call"} · {call.status === "connecting" ? "Connecting…" : "Ringing…"}
            </p>
          </div>
          {isVideo && localStream && (
            <div style={S.previewWrap}>
              <video ref={localRef} autoPlay playsInline muted style={S.previewVideo} />
            </div>
          )}
          <div style={S.controls}>
            <button onClick={endCall} style={{ ...S.ctrlBtn, ...S.declineBtn }} title="Cancel call">
              <span style={S.ctrlIcon}>✕</span>
              <span style={S.ctrlLabel}>Cancel</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const S = {
  overlay: {
    position: "fixed", inset: 0, zIndex: 200,
    display: "flex", alignItems: "center", justifyContent: "center", padding: 16,
    background: "rgba(0,0,0,0.72)", backdropFilter: "blur(6px)",
  },
  card: {
    width: "100%", maxWidth: 360, background: "linear-gradient(160deg,#151530,#1a1a2e)",
    border: "1px solid rgba(255,255,255,.1)", borderRadius: 24, padding: "26px 22px 22px",
    color: "#fff", textAlign: "center", boxShadow: "0 30px 80px rgba(0,0,0,.6)",
  },
  videoCard: {
    position: "relative", width: "min(92vw, 760px)", height: "min(78vh, 560px)",
    background: "#000", borderRadius: 24, overflow: "hidden",
    border: "1px solid rgba(255,255,255,.12)", boxShadow: "0 30px 80px rgba(0,0,0,.65)",
  },
  remoteVideo: {
    width: "100%", height: "100%", objectFit: "cover", background: "#000", display: "block",
  },
  localVideo: {
    position: "absolute", top: 62, right: 14, width: 116, height: 150,
    objectFit: "cover", borderRadius: 14, background: "#111",
    border: "2px solid rgba(255,255,255,.35)", boxShadow: "0 8px 24px rgba(0,0,0,.45)",
    transform: "scaleX(-1)",
  },
  topBar: {
    position: "absolute", top: 0, left: 0, right: 0, zIndex: 2,
    display: "flex", alignItems: "center", justifyContent: "space-between",
    padding: "14px 16px", background: "linear-gradient(180deg,rgba(0,0,0,.7),transparent)",
  },
  peerTag: {
    display: "flex", alignItems: "center", gap: 8,
    fontFamily: "'Syne',sans-serif", fontWeight: 700, fontSize: 14, color: "#fff",
  },
  timer: {
    fontSize: 12, fontWeight: 700, color: "#fff", background: "rgba(0,0,0,.45)",
    padding: "5px 10px", borderRadius: 999,
  },
  audioBody: {
    display: "flex", flexDirection: "column", alignItems: "center", gap: 10,
    padding: "18px 0 8px",
  },
  avatarRing: {
    padding: 6, borderRadius: "50%", background: "rgba(99,102,241,.15)",
    border: "1px solid rgba(99,102,241,.4)", boxShadow: "0 0 0 8px rgba(99,102,241,.06)",
  },
  name: {
    fontFamily: "'Syne',sans-serif", fontWeight: 800, fontSize: 20, color: "#fff", margin: 0,
  },
  sub: { fontSize: 13, color: "rgba(255,255,255,.55)", margin: 0 },
  controls: {
    display: "flex", alignItems: "center", justifyContent: "center", gap: 18,
    padding: "18px 12px 4px",
  },
  ctrlBtn: {
    display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 4,
    width: 76, padding: "10px 0", borderRadius: 18, cursor: "pointer", flexShrink: 0,
    background: "rgba(255,255,255,.12)", border: "1px solid rgba(255,255,255,.18)", color: "#fff",
  },
  // Controls inside the video card must be overlaid on top of the video,
  // otherwise they end up below the 100%-height video and get clipped.
  videoControls: {
    position: "absolute", left: 0, right: 0, bottom: 0, zIndex: 3,
    padding: "30px 12px 18px", gap: 14,
    background: "linear-gradient(0deg, rgba(0,0,0,.78) 0%, rgba(0,0,0,.35) 55%, transparent 100%)",
  },
  ctrlIcon: { fontSize: 20, lineHeight: 1 },
  ctrlLabel: { fontSize: 10, fontWeight: 600, color: "rgba(255,255,255,.8)" },
  endBtn: { background: "#ef4444", borderColor: "#ef4444" },
  acceptBtn: { background: "#22c55e", borderColor: "#22c55e" },
  declineBtn: { background: "#ef4444", borderColor: "#ef4444" },
  primaryBtn: {
    padding: "11px 28px", borderRadius: 12, border: "none", cursor: "pointer",
    background: "linear-gradient(135deg,#6366f1,#8b5cf6)", color: "#fff",
    fontFamily: "'Syne',sans-serif", fontWeight: 700, fontSize: 13,
  },
  previewWrap: {
    width: 116, height: 146, margin: "6px auto 0", borderRadius: 14, overflow: "hidden",
    border: "2px solid rgba(255,255,255,.25)", background: "#111",
  },
  previewVideo: {
    width: "100%", height: "100%", objectFit: "cover", transform: "scaleX(-1)", display: "block",
  },
};
