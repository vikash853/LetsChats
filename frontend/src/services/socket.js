import { io } from "socket.io-client";

const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || "https://letschats-shw9.onrender.com";

let socket = null;
let currentToken = null;

// Components that need the live socket instance (ChatContext, CallContext,
// WordGameWidget) subscribe here so they never keep listeners on a stale socket.
const subscribers = new Set();

const notify = () => {
  for (const cb of subscribers) {
    try { cb(socket); } catch (_) {}
  }
};

export const subscribeSocket = (cb) => {
  subscribers.add(cb);
  cb(socket);
  return () => subscribers.delete(cb);
};

export const connectSocket = (token) => {
  // Already connected/connecting/reconnecting with the same token: reuse it.
  // (Prevents React StrictMode's double auth check from replacing the socket
  // after other components already attached listeners to it.)
  if (socket && currentToken === token && socket.active) {
    return socket;
  }

  // Disconnect stale socket first
  if (socket) {
    socket.disconnect();
    socket = null;
  }

  currentToken = token;
  socket = io(SOCKET_URL, {
    auth: { token },
    transports: ["polling", "websocket"],
    reconnectionAttempts: 10,
    reconnectionDelay: 1000,
    timeout: 20000,
    forceNew: true,
  });

  socket.on("connect", () => {
    console.log("✅ Socket connected:", socket.id);
  });

  socket.on("connect_error", (err) => {
    console.error("❌ Socket error:", err.message);
  });

  socket.on("disconnect", (reason) => {
    console.log("🔌 Socket disconnected:", reason);
    // Auto reconnect on server disconnect
    if (reason === "io server disconnect") {
      socket.connect();
    }
  });

  notify();
  return socket;
};

export const disconnectSocket = () => {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
  currentToken = null;
  notify();
};

export const getSocket = () => socket;
