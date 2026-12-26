import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import { useChat } from "../../context/ChatContext";
import { useAuth } from "../../context/AuthContext";
import { getSocket, subscribeSocket } from "../../services/socket";

const WIN_LINES = [
  [0,1,2],[3,4,5],[6,7,8],
  [0,3,6],[1,4,7],[2,5,8],
  [0,4,8],[2,4,6],
];

const checkWinner = (board) => {
  for (const [a,b,c] of WIN_LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c])
      return { winner: board[a], line: [a,b,c] };
  }
  return null;
};

const EMPTY_BOARD = Array(9).fill(null);

const playerName = (participant, fallback) =>
  participant?.username || (participant?.email ? participant.email.split("@")[0] : "") || fallback;

const freshGame = (scores = { X: 0, O: 0 }) => ({
  board: [...EMPTY_BOARD],
  turn: "X",
  scores: { ...scores },
});

/**
 * Online Tic Tac Toe
 *
 * Both players open the game in the same conversation and play from their
 * own devices. Sync uses the already-deployed `message:direct` socket relay,
 * so no backend redeploy is required.
 *
 * Roles are assigned deterministically from participants:
 *   - smallest userId  -> host, plays X, owns the authoritative game state
 *   - next userId      -> guest, plays O, sends move requests to the host
 *   - everyone else    -> spectator
 */
export default function WordGameWidget({ onClose }) {
  const { sendMessage, activeConversation } = useChat();
  const { user } = useAuth();

  const conversationId = activeConversation?._id;

  const { role, hostId, guestId, hostName, guestName, otherIds, participantKey } = useMemo(() => {
    const participants = activeConversation?.participants || [];
    const sorted = [...participants].sort((a, b) => String(a._id).localeCompare(String(b._id)));
    const host = sorted[0] || null;
    const guest = sorted[1] || null;
    const role = host && host._id === user._id ? "host"
      : guest && guest._id === user._id ? "guest"
      : "spectator";
    return {
      role,
      hostId: host?._id || null,
      guestId: guest?._id || null,
      hostName: playerName(host, "Player X"),
      guestName: playerName(guest, "Player O"),
      otherIds: participants.filter((p) => p._id !== user._id).map((p) => p._id),
      participantKey: participants.map((p) => p._id).join(","),
    };
  }, [activeConversation, user._id]);

  const [game, setGame] = useState(() => freshGame());
  const [socket, setSocket] = useState(() => getSocket());
  const [guestPresent, setGuestPresent] = useState(false);
  const [synced, setSynced] = useState(role === "host");
  const [shared, setShared] = useState(false);
  const [invited, setInvited] = useState(false);

  const gameRef = useRef(game);
  useEffect(() => { gameRef.current = game; }, [game]);
  useEffect(() => subscribeSocket(setSocket), []);
  const invitingRef = useRef(false);

  const emitTo = useCallback((recipientId, event, data) => {
    const socket = getSocket();
    if (!socket || !recipientId || !conversationId) return;
    socket.emit("message:direct", {
      recipientId,
      event,
      data: { ...data, conversationId, from: user._id },
    });
  }, [conversationId, user._id]);

  const broadcastState = useCallback((state) => {
    const socket = getSocket();
    if (!socket || !conversationId) return;
    otherIds.forEach((id) => {
      socket.emit("message:direct", {
        recipientId: id,
        event: "game:update",
        data: { ...state, conversationId, from: user._id },
      });
    });
  }, [conversationId, user._id, participantKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const commitHostState = useCallback((nextState) => {
    gameRef.current = nextState;
    setGame(nextState);
    broadcastState(nextState);
  }, [broadcastState]);

  // Host applies a move for whoever's turn it is (server-side authority)
  const hostApplyMove = useCallback((index) => {
    const g = gameRef.current;
    if (!Number.isInteger(index) || index < 0 || index > 8) return;
    if (g.board[index]) return;
    if (checkWinner(g.board) || g.board.every(Boolean)) return;

    const nextBoard = [...g.board];
    nextBoard[index] = g.turn;
    const res = checkWinner(nextBoard);
    const draw = !res && nextBoard.every(Boolean);
    const nextState = {
      board: nextBoard,
      turn: res || draw ? g.turn : (g.turn === "X" ? "O" : "X"),
      scores: res ? { ...g.scores, [res.winner]: g.scores[res.winner] + 1 } : { ...g.scores },
    };
    commitHostState(nextState);
  }, [commitHostState]);

  // ── Socket sync ──────────────────────────────────────────────
  useEffect(() => {
    if (!socket || !conversationId) return;

    setShared(false);
    setInvited(false);

    const onUpdate = (data) => {
      if (!data || data.conversationId !== conversationId || role === "host") return;
      const next = {
        board: Array.isArray(data.board) ? data.board : [...EMPTY_BOARD],
        turn: data.turn || "X",
        scores: data.scores || { X: 0, O: 0 },
      };
      gameRef.current = next;
      setGame(next);
      setSynced(true);
      setShared(false);
      // Tell the host we are here and in sync (prevents the host waiting forever
      // when the guest opened the game before the host did).
      if (role === "guest" && hostId) {
        socket.emit("message:direct", {
          recipientId: hostId,
          event: "game:ready",
          data: { conversationId, from: user._id },
        });
      }
    };

    const onStateRequest = (data) => {
      if (role !== "host" || !data || data.conversationId !== conversationId) return;
      if (data.from !== guestId && !otherIds.includes(data.from)) return;
      if (data.from === guestId) setGuestPresent(true);
      broadcastState(gameRef.current);
    };

    const onGuestReady = (data) => {
      if (role !== "host" || !data || data.conversationId !== conversationId) return;
      if (data.from !== guestId) return;
      setGuestPresent(true);
    };

    const onGuestMove = (data) => {
      if (role !== "host" || !data || data.conversationId !== conversationId) return;
      if (data.from !== guestId) return;
      setGuestPresent(true);
      if (gameRef.current.turn !== "O") return;
      hostApplyMove(data.index);
    };

    const onGuestReset = (data) => {
      if (role !== "host" || !data || data.conversationId !== conversationId) return;
      if (data.from !== guestId) return;
      setGuestPresent(true);
      commitHostState(freshGame(gameRef.current.scores));
    };

    const onGuestLeave = (data) => {
      if (role !== "host" || !data || data.conversationId !== conversationId) return;
      if (data.from !== guestId) return;
      setGuestPresent(false);
    };

    const onHostLeft = (data) => {
      if (role !== "guest" || !data || data.conversationId !== conversationId) return;
      setSynced(false);
    };

    if (role === "host") {
      socket.on("game:request", onStateRequest);
      socket.on("game:ready", onGuestReady);
      socket.on("game:move", onGuestMove);
      socket.on("game:reset", onGuestReset);
      socket.on("game:leave", onGuestLeave);
    } else {
      socket.on("game:update", onUpdate);
      if (role === "guest") socket.on("game:left", onHostLeft);
    }

    const doHandshake = () => {
      // Auto-open the game on the other player's device
      if (role !== "spectator") {
        otherIds.forEach((id) => emitTo(id, "game:invite", {}));
      }
      if (role === "host") broadcastState(gameRef.current);
      else if (hostId && hostId !== user._id) emitTo(hostId, "game:request", {});
    };

    socket.on("connect", doHandshake);
    doHandshake();

    return () => {
      if (role === "host") {
        socket.off("game:request", onStateRequest);
        socket.off("game:ready", onGuestReady);
        socket.off("game:move", onGuestMove);
        socket.off("game:reset", onGuestReset);
        socket.off("game:leave", onGuestLeave);
        otherIds.forEach((id) => {
          socket.emit("message:direct", {
            recipientId: id,
            event: "game:left",
            data: { conversationId, from: user._id },
          });
        });
      } else {
        socket.off("game:update", onUpdate);
        if (role === "guest") {
          socket.off("game:left", onHostLeft);
          if (hostId) {
            socket.emit("message:direct", {
              recipientId: hostId,
              event: "game:leave",
              data: { conversationId, from: user._id },
            });
          }
        }
      }
      socket.off("connect", doHandshake);
    };
  }, [conversationId, role, hostId, guestId, user._id, socket, emitTo, broadcastState, hostApplyMove, commitHostState, participantKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Derived state ────────────────────────────────────────────
  const board = game.board;
  const result = checkWinner(board);
  const winner = result?.winner;
  const winLine = result?.line || [];
  const isDraw = !winner && board.every(Boolean);
  const gameOver = Boolean(winner || isDraw);

  const mySymbol = role === "host" ? "X" : role === "guest" ? "O" : null;

  const opponentReady = role === "host" ? guestPresent : role === "guest" ? synced : false;

  const isMyTurn = !gameOver && (
    (role === "host" && guestPresent && game.turn === "X") ||
    (role === "guest" && synced && game.turn === "O")
  );

  const canPlay = Boolean(mySymbol) && isMyTurn;

  const handleClick = useCallback((i) => {
    if (!mySymbol || !conversationId) return;
    const g = gameRef.current;
    if (g.board[i]) return;
    if (checkWinner(g.board) || g.board.every(Boolean)) return;

    if (role === "host") {
      if (!guestPresent || g.turn !== "X") return;
      hostApplyMove(i);
    } else if (role === "guest") {
      if (!synced || g.turn !== "O") return;
      emitTo(hostId, "game:move", { index: i });
    }
  }, [mySymbol, conversationId, role, guestPresent, synced, hostId, hostApplyMove, emitTo]);

  const reset = () => {
    if (role === "spectator" || !conversationId) return;
    setShared(false);
    if (role === "host") {
      commitHostState(freshGame(gameRef.current.scores));
    } else if (role === "guest" && synced) {
      emitTo(hostId, "game:reset", {});
    }
  };

  const shareResult = async () => {
    const emoji = board.map(v => v === "X" ? "❌" : v === "O" ? "⭕" : "⬜");
    const grid  = [
      emoji.slice(0,3).join(""),
      emoji.slice(3,6).join(""),
      emoji.slice(6,9).join(""),
    ].join("\n");
    const winnerName = winner === "X" ? hostName : guestName;
    const msg = winner
      ? `🎮 Tic Tac Toe — ${winner === "X" ? "❌" : "⭕"} ${winnerName} wins!\n\n${grid}`
      : `🎮 Tic Tac Toe — It's a draw!\n\n${grid}`;
    await sendMessage(msg, "text");
    setShared(true);
    setTimeout(onClose, 800);
  };

  const invite = async () => {
    if (invited || invitingRef.current) return;
    invitingRef.current = true;
    try {
      otherIds.forEach((id) => emitTo(id, "game:invite", {}));
      await sendMessage("🎮 Let's play Tic Tac Toe! Open + → Word Game in this chat to play with me.", "text");
      setInvited(true);
    } finally {
      invitingRef.current = false;
    }
  };

  const waitingInvite = (role === "host" && !guestPresent) || (role === "guest" && !synced) || role === "spectator";

  const labelFor = (symbol) => {
    const name = symbol === "X" ? hostName : guestName;
    return symbol === mySymbol ? `${name} (You)` : name;
  };

  let statusContent;
  if (role === "spectator") {
    statusContent = <span>👀 You're watching this game</span>;
  } else if (role === "host" && !guestPresent) {
    statusContent = <span>Waiting for <strong>{guestName}</strong> to open the game…</span>;
  } else if (role === "guest" && !synced) {
    statusContent = <span>Waiting for <strong>{hostName}</strong> to open the game…</span>;
  } else if (gameOver) {
    statusContent = winner
      ? <span style={{color:winner==="X"?"#818cf8":"#c084fc",fontWeight:700}}>{winner==="X"?"❌":"⭕"} {winner === "X" ? hostName : guestName} wins! 🎉</span>
      : <span style={{color:"#f59e0b",fontWeight:700}}>It's a draw! 🤝</span>;
  } else if (isMyTurn) {
    statusContent = <span style={{fontWeight:700,color:mySymbol==="X"?"#818cf8":"#c084fc"}}>Your turn ({mySymbol==="X"?"❌":"⭕"})</span>;
  } else {
    const otherName = role === "host" ? guestName : hostName;
    statusContent = <span>Waiting for <strong>{otherName}</strong>…</span>;
  }

  return (
    <div style={S.overlay} onClick={e => e.target === e.currentTarget && onClose()}>
      <div style={S.modal}>
        <div style={S.header}>
          <div style={{display:"flex",alignItems:"center",gap:10}}>
            <span style={{fontSize:24}}>🎮</span>
            <div>
              <h3 style={S.title}>Tic Tac Toe</h3>
              <p style={S.sub}>Online · play from your own device</p>
            </div>
          </div>
          <button onClick={onClose} style={S.closeBtn}>✕</button>
        </div>

        <div style={S.scores}>
          <div style={{...S.scoreBox,...(game.turn==="X"&&!gameOver?S.scoreActive:{})}}>
            <span style={{fontSize:22}}>❌</span>
            <span style={S.scoreNum}>{game.scores.X}</span>
            <span style={S.scoreLabel}>{labelFor("X")}</span>
          </div>
          <div style={S.vs}>VS</div>
          <div style={{...S.scoreBox,...(game.turn==="O"&&!gameOver?S.scoreActive:{})}}>
            <span style={{fontSize:22}}>⭕</span>
            <span style={S.scoreNum}>{game.scores.O}</span>
            <span style={S.scoreLabel}>{labelFor("O")}</span>
          </div>
        </div>

        <div style={S.status}>{statusContent}</div>

        <div style={S.board}>
          {board.map((cell,i) => {
            const clickable = canPlay && !cell;
            return (
              <button key={i} onClick={() => handleClick(i)} disabled={!clickable}
                style={{...S.cell,...(winLine.includes(i)?S.cellWin:{}),cursor:clickable?"pointer":"default",fontSize:cell?32:14,opacity:clickable||cell||gameOver?1:0.65}}>
                {cell==="X"?"❌":cell==="O"?"⭕":""}
              </button>
            );
          })}
        </div>

        <div style={S.actions}>
          <button onClick={reset} disabled={role === "spectator" || (role === "guest" && !synced)} style={{...S.resetBtn,opacity:role === "spectator" || (role === "guest" && !synced) ? 0.5 : 1}}>🔄 New Game</button>
          {waitingInvite && role !== "spectator" && (
            <button onClick={invite} disabled={invited} style={{...S.inviteBtn,opacity:invited?0.6:1}}>
              {invited ? "Invite sent ✓" : "📨 Invite opponent"}
            </button>
          )}
          {gameOver && opponentReady && role !== "spectator" && (
            <button onClick={shareResult} disabled={shared} style={S.shareBtn}>
              {shared?"Shared! ✓":"📤 Share result"}
            </button>
          )}
        </div>

        {!mySymbol && role !== "spectator" && (
          <p style={S.hint}>This chat needs two participants to play.</p>
        )}
        {role === "spectator" && (
          <p style={S.hint}>Only the first two participants of this chat can play.</p>
        )}
      </div>
    </div>
  );
}

const S = {
  overlay:     {position:"fixed",inset:0,zIndex:50,display:"flex",alignItems:"center",justifyContent:"center",padding:16,background:"rgba(0,0,0,0.6)"},
  modal:       {width:"100%",maxWidth:380,background:"#1a1a2e",border:"1px solid rgba(255,255,255,.1)",borderRadius:24,overflow:"hidden",boxShadow:"0 25px 60px rgba(0,0,0,0.5)"},
  header:      {display:"flex",alignItems:"center",justifyContent:"space-between",padding:"20px 20px 16px",borderBottom:"1px solid rgba(255,255,255,.08)"},
  title:       {fontFamily:"'Syne',sans-serif",fontWeight:800,fontSize:18,color:"#fff",margin:0},
  sub:         {fontSize:11,color:"rgba(255,255,255,.35)",margin:"2px 0 0"},
  closeBtn:    {background:"none",border:"none",color:"rgba(255,255,255,.4)",fontSize:18,cursor:"pointer",padding:4,lineHeight:1},
  scores:      {display:"flex",alignItems:"center",justifyContent:"center",gap:12,padding:"16px 20px"},
  scoreBox:    {display:"flex",flexDirection:"column",alignItems:"center",gap:4,padding:"12px 12px",borderRadius:14,background:"rgba(255,255,255,.04)",border:"2px solid transparent",transition:"all .2s",flex:1,minWidth:0},
  scoreActive: {border:"2px solid rgba(99,102,241,.5)",background:"rgba(99,102,241,.1)"},
  scoreNum:    {fontFamily:"'Syne',sans-serif",fontWeight:900,fontSize:28,color:"#fff",lineHeight:1},
  scoreLabel:  {fontSize:10,color:"rgba(255,255,255,.45)",textTransform:"uppercase",letterSpacing:".04em",textAlign:"center",maxWidth:"100%",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"},
  vs:          {fontSize:12,fontWeight:700,color:"rgba(255,255,255,.2)",flexShrink:0},
  status:      {textAlign:"center",padding:"0 20px 14px",fontSize:14,color:"rgba(255,255,255,.6)",minHeight:20},
  board:       {display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:8,padding:"0 20px 20px"},
  cell:        {aspectRatio:"1",borderRadius:14,background:"rgba(255,255,255,.06)",border:"1.5px solid rgba(255,255,255,.1)",display:"flex",alignItems:"center",justifyContent:"center",transition:"all .15s"},
  cellWin:     {background:"rgba(99,102,241,.2)",border:"1.5px solid rgba(99,102,241,.5)"},
  actions:     {display:"flex",flexWrap:"wrap",gap:8,padding:"0 20px 20px"},
  resetBtn:    {flex:"1 1 120px",padding:"11px 0",borderRadius:12,background:"rgba(255,255,255,.06)",border:"1px solid rgba(255,255,255,.12)",color:"#fff",fontFamily:"'Syne',sans-serif",fontWeight:700,fontSize:13,cursor:"pointer"},
  inviteBtn:   {flex:"1 1 140px",padding:"11px 0",borderRadius:12,background:"rgba(99,102,241,.18)",border:"1px solid rgba(99,102,241,.5)",color:"#c7d2fe",fontFamily:"'Syne',sans-serif",fontWeight:700,fontSize:13,cursor:"pointer"},
  shareBtn:    {flex:"1 1 120px",padding:"11px 0",borderRadius:12,background:"linear-gradient(135deg,#6366f1,#8b5cf6)",border:"none",color:"#fff",fontFamily:"'Syne',sans-serif",fontWeight:700,fontSize:13,cursor:"pointer"},
  hint:        {margin:0,padding:"0 20px 16px",fontSize:11,color:"rgba(255,255,255,.35)",textAlign:"center"},
};
