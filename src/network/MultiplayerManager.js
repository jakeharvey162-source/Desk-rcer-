/**
 * Host-Authoritative PeerJS Star Topology Multiplayer Manager (2 to 6 Players).
 * Host runs the authoritative lobby, countdown, combined car state broadcast,
 * and live leaderboard; Guests connect directly to the Host via WebRTC.
 */

const PEER_ID_PREFIX = 'desk-racer-mp-';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 5;
const STATE_SEND_INTERVAL_MS = 33; // ~30Hz sync
const CONNECT_TIMEOUT_MS = 12000;
const PEER_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
];

export const MAX_ROOM_PLAYERS = 6;
export const SLOT_LIVERIES = ['red', 'blue', 'green', 'gold', 'purple', 'orange'];

function createPeerOptions() {
  return {
    debug: 1,
    config: {
      iceServers: PEER_ICE_SERVERS,
    },
  };
}

function formatPeerError(err, code, isHosting) {
  const type = err && err.type;
  if (type === 'peer-unavailable') {
    return `Room ${code} was not found or has ended.`;
  }
  if (type === 'unavailable-id') {
    return `Room code ${code} is already in use. Please try again.`;
  }
  if (type === 'network' || type === 'socket-error' || type === 'socket-closed') {
    return 'Network error reaching signaling server. Check your connection and try again.';
  }
  if (type === 'server-error') {
    return 'Multiplayer signaling server is temporarily unavailable. Please try again.';
  }
  if (type === 'browser-incompatible') {
    return 'WebRTC multiplayer is not supported in this browser.';
  }
  if (type === 'webrtc') {
    return 'Direct peer connection failed (firewall or strict NAT).';
  }
  return (err && err.message) || (isHosting ? 'Unable to host room.' : `Could not join room ${code}.`);
}

function generateRoomCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return code;
}

export function normalizeRoomCode(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

export function sanitizePlayerName(raw, fallback = 'DRIVER') {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 14);
  return cleaned || fallback;
}

export function getGridOffsetForSlot(slot) {
  const s = Math.max(0, Math.min(MAX_ROOM_PLAYERS - 1, Number(slot) || 0));
  const row = Math.floor(s / 2); // 0, 1, 2
  const col = s % 2; // 0 = left, 1 = right
  return {
    lateralOffset: col === 0 ? -0.0056 : 0.0056,
    sOffset: -(row * 0.020 + col * 0.009),
  };
}

function serializeKartState(kartState) {
  return {
    p: [
      Number(kartState.position.x.toFixed(5)),
      Number(kartState.position.y.toFixed(5)),
      Number(kartState.position.z.toFixed(5)),
    ],
    q: [
      Number(kartState.quaternion.x.toFixed(5)),
      Number(kartState.quaternion.y.toFixed(5)),
      Number(kartState.quaternion.z.toFixed(5)),
      Number(kartState.quaternion.w.toFixed(5)),
    ],
    v: Number((kartState.speed || 0).toFixed(4)),
    sa: Number((kartState.steerAngle || 0).toFixed(3)),
    si: Number((kartState.steerInput || 0).toFixed(3)),
    da: Number((kartState.driftAngle || 0).toFixed(3)),
    hh: Number((kartState.hopHeight || 0).toFixed(5)),
    dr: kartState.isDrifting ? 1 : 0,
    ba: Number((kartState.boostActive || 0).toFixed(2)),
    cr: Number((kartState.curbRumble || 0).toFixed(2)),
    s: Number((kartState.s || 0).toFixed(4)),
    lap: kartState.lapCount || 1,
    rt: Number((kartState.totalRaceTime || 0).toFixed(3)),
    fin: kartState.raceFinished ? 1 : 0,
    ft: kartState.finishTotalTime != null ? Number(kartState.finishTotalTime.toFixed(3)) : null,
    bl: kartState.bestLapTime != null ? Number(kartState.bestLapTime.toFixed(3)) : null,
  };
}

export function createMultiplayerManager() {
  let peer = null;
  let hostConn = null; // Used by Guest to talk to Host
  const guestConns = new Map(); // Used by Host: peerId -> DataConnection
  const players = new Map(); // playerId -> { id, name, slot, livery, isHost }
  const carStates = new Map(); // Host authoritative car states: playerId -> serialized car state
  let connectTimeoutId = null;
  let lastBroadcastAt = 0;
  let hostRetryCount = 0;

  let trackConfig = {
    startFinishArc: 0,
    totalLength: 3.8371,
  };

  const state = {
    status: 'idle', // 'idle' | 'hosting' | 'joining' | 'connected' | 'error'
    role: null, // 'host' | 'guest' | null
    selfId: '',
    roomCode: '',
    racePhase: 'lobby', // 'lobby' | 'countdown' | 'racing' | 'finished'
    countdownLabel: '',
    errorMessage: '',
    leaderboard: [],
  };

  let onStateChangeCallback = null;
  let onPlayersChangeCallback = null;
  let onWorldStateCallback = null;
  let onCountdownStepCallback = null;
  let onReturnToLobbyCallback = null;

  function getSortedPlayers() {
    return Array.from(players.values()).sort((a, b) => a.slot - b.slot);
  }

  function emitStateChange() {
    if (onStateChangeCallback) {
      onStateChangeCallback({
        ...state,
        players: getSortedPlayers(),
      });
    }
  }

  function emitPlayersChange() {
    if (onPlayersChangeCallback) {
      onPlayersChangeCallback(getSortedPlayers());
    }
  }

  function clearConnectTimeout() {
    if (connectTimeoutId !== null) {
      clearTimeout(connectTimeoutId);
      connectTimeoutId = null;
    }
  }

  function cleanupNetwork(preserveError = false) {
    clearConnectTimeout();
    if (hostConn) {
      try {
        hostConn.close();
      } catch (_e) {
        // Ignore
      }
      hostConn = null;
    }
    for (const c of guestConns.values()) {
      try {
        c.close();
      } catch (_e) {
        // Ignore
      }
    }
    guestConns.clear();
    players.clear();
    carStates.clear();
    if (peer) {
      try {
        peer.destroy();
      } catch (_e) {
        // Ignore
      }
      peer = null;
    }
    state.role = null;
    state.selfId = '';
    state.roomCode = '';
    state.racePhase = 'lobby';
    state.countdownLabel = '';
    state.leaderboard = [];
    if (!preserveError) {
      state.status = 'idle';
      state.errorMessage = '';
    }
  }

  function getPeerConstructor() {
    return typeof window !== 'undefined' ? window.Peer : null;
  }

  function computeTrackProgress(car) {
    if (!car) return -10;
    const totalLen = Math.max(0.1, trackConfig.totalLength || 3.8371);
    const sfArc = trackConfig.startFinishArc || 0;
    const lap = Math.max(1, Number(car.lap) || 1);
    const sVal = Number(car.s) || 0;
    let relS = ((sVal - sfArc) % totalLen + totalLen) % totalLen;
    if (lap === 1 && relS > totalLen - 0.25 && (Number(car.rt) || 0) < 4.5) {
      relS -= totalLen;
    }
    return (lap - 1) * totalLen + relS;
  }

  function computeLeaderboard() {
    const entries = [];
    for (const p of getSortedPlayers()) {
      const car = carStates.get(p.id);
      const finished = Boolean(car && car.fin);
      const finishTime = car && car.ft != null ? Number(car.ft) : null;
      const lap = car ? Math.min(3, Math.max(1, Number(car.lap) || 1)) : 1;
      const progress = computeTrackProgress(car);
      entries.push({
        id: p.id,
        name: p.name,
        slot: p.slot,
        livery: p.livery,
        isHost: p.isHost,
        lap,
        progress,
        finished,
        finishTime,
      });
    }
    entries.sort((a, b) => {
      if (a.finished && b.finished) {
        return (a.finishTime ?? Infinity) - (b.finishTime ?? Infinity);
      }
      if (a.finished !== b.finished) {
        return a.finished ? -1 : 1;
      }
      if (Math.abs(b.progress - a.progress) > 1e-4) {
        return b.progress - a.progress;
      }
      return a.slot - b.slot;
    });
    for (let i = 0; i < entries.length; i++) {
      entries[i].rank = i + 1;
    }
    return entries;
  }

  function broadcastToGuests(packet) {
    for (const [guestId, c] of guestConns.entries()) {
      if (!c || !c.open) continue;
      try {
        c.send(packet);
      } catch (_e) {
        guestConns.delete(guestId);
      }
    }
  }

  function broadcastLobbyUpdate() {
    const list = getSortedPlayers();
    broadcastToGuests({
      t: 'lobby_update',
      players: list,
      phase: state.racePhase,
      cd: state.countdownLabel,
    });
    emitPlayersChange();
    emitStateChange();
  }

  function buildWorldSnapshot() {
    const cars = [];
    for (const p of getSortedPlayers()) {
      const c = carStates.get(p.id);
      if (c) {
        cars.push({ id: p.id, slot: p.slot, ...c });
      }
    }
    const lb = computeLeaderboard();
    state.leaderboard = lb;
    return {
      t: 'world_state',
      cars,
      leaderboard: lb,
      phase: state.racePhase,
      cd: state.countdownLabel,
    };
  }

  function findNextFreeSlot() {
    const used = new Set();
    for (const p of players.values()) {
      used.add(p.slot);
    }
    for (let slot = 0; slot < MAX_ROOM_PLAYERS; slot++) {
      if (!used.has(slot)) return slot;
    }
    return -1;
  }

  function hostRoom(rawPlayerName) {
    const PeerCtor = getPeerConstructor();
    if (!PeerCtor) {
      state.status = 'error';
      state.errorMessage = 'PeerJS failed to load. Check your connection and refresh.';
      emitStateChange();
      return;
    }

    cleanupNetwork(false);
    hostRetryCount = 0;
    const hostName = sanitizePlayerName(rawPlayerName, 'HOST');

    const tryCreateHost = () => {
      const code = generateRoomCode();
      const hostId = `${PEER_ID_PREFIX}${code}`;

      state.status = 'hosting';
      state.role = 'host';
      state.selfId = hostId;
      state.roomCode = code;
      state.racePhase = 'lobby';
      state.countdownLabel = '';
      state.errorMessage = '';

      players.clear();
      players.set(hostId, {
        id: hostId,
        name: hostName,
        slot: 0,
        livery: SLOT_LIVERIES[0],
        isHost: true,
      });
      emitPlayersChange();
      emitStateChange();

      clearConnectTimeout();
      connectTimeoutId = setTimeout(() => {
        if (peer !== localPeer || state.status !== 'hosting') return;
        cleanupNetwork(true);
        state.status = 'error';
        state.errorMessage =
          'Timed out connecting to PeerJS signaling server. Check your internet connection and try again.';
        emitPlayersChange();
        emitStateChange();
      }, CONNECT_TIMEOUT_MS);

      const localPeer = new PeerCtor(hostId, createPeerOptions());
      peer = localPeer;
      let reconnectAttempted = false;

      localPeer.on('open', (openedId) => {
        if (peer !== localPeer) return;
        clearConnectTimeout();
        reconnectAttempted = false;
        const prevHost = players.get(hostId);
        if (openedId && openedId !== hostId && prevHost) {
          players.delete(hostId);
          players.set(openedId, { ...prevHost, id: openedId });
          state.selfId = openedId;
        }
        state.status = 'connected';
        state.role = 'host';
        state.roomCode = code;
        state.errorMessage = '';
        emitPlayersChange();
        emitStateChange();
      });

      localPeer.on('disconnected', () => {
        if (peer !== localPeer || localPeer.destroyed) return;
        if (state.status === 'connected' && !reconnectAttempted) {
          reconnectAttempted = true;
          try {
            localPeer.reconnect();
          } catch (_e) {
            // Active WebRTC guest DataChannels continue working even if signaling drops
          }
        }
      });

      localPeer.on('connection', (incomingConn) => {
        if (peer !== localPeer) {
          try {
            incomingConn.close();
          } catch (_e) {
            // Ignore
          }
          return;
        }

        const guestPeerId = incomingConn.peer;
        let joinAccepted = false;
        const handshakeTimer = setTimeout(() => {
          if (!joinAccepted) {
            try {
              incomingConn.close();
            } catch (_e) {
              // Ignore
            }
          }
        }, 10000);

        const handleDisconnect = () => {
          clearTimeout(handshakeTimer);
          if (guestConns.get(guestPeerId) === incomingConn) {
            guestConns.delete(guestPeerId);
          }
          if (players.has(guestPeerId)) {
            players.delete(guestPeerId);
            carStates.delete(guestPeerId);
            broadcastLobbyUpdate();
          }
        };

        incomingConn.on('data', (packet) => {
          if (peer !== localPeer || !packet || typeof packet !== 'object') return;

          if (packet.t === 'join') {
            if (joinAccepted) return;
            clearTimeout(handshakeTimer);
            const slot = findNextFreeSlot();
            if (slot === -1) {
              try {
                incomingConn.send({
                  t: 'join_rejected',
                  reason: `Room ${code} is full (max ${MAX_ROOM_PLAYERS} players).`,
                });
              } catch (_e) {
                // Ignore
              }
              setTimeout(() => {
                try {
                  incomingConn.close();
                } catch (_e) {
                  // Ignore
                }
              }, 120);
              return;
            }

            joinAccepted = true;
            guestConns.set(guestPeerId, incomingConn);
            const fallbackName = `RACER ${slot + 1}`;
            const guestName = sanitizePlayerName(packet.name, fallbackName);
            players.set(guestPeerId, {
              id: guestPeerId,
              name: guestName,
              slot,
              livery: SLOT_LIVERIES[slot],
              isHost: false,
            });

            const list = getSortedPlayers();
            try {
              incomingConn.send({
                t: 'welcome',
                selfId: guestPeerId,
                roomCode: code,
                players: list,
                phase: state.racePhase,
                cd: state.countdownLabel,
              });
            } catch (_e) {
              // Ignore
            }
            broadcastLobbyUpdate();
            return;
          }

          if (!joinAccepted || !players.has(guestPeerId)) return;

          if (packet.t === 'input_state') {
            const prev = carStates.get(guestPeerId);
            const merged = { ...packet };
            delete merged.t;
            // Preserve authoritative finish time once recorded in current race
            if (prev && prev.fin && prev.ft != null) {
              merged.fin = 1;
              merged.ft = prev.ft;
              merged.bl = prev.bl;
            }
            carStates.set(guestPeerId, merged);
          } else if (packet.t === 'finish_report') {
            const prev = carStates.get(guestPeerId) || {};
            if (!prev.fin) {
              carStates.set(guestPeerId, {
                ...prev,
                fin: 1,
                ft: packet.ft != null ? Number(packet.ft) : prev.rt || 0,
                bl: packet.bl != null ? Number(packet.bl) : prev.bl ?? null,
              });
              const snapshot = buildWorldSnapshot();
              broadcastToGuests(snapshot);
              if (onWorldStateCallback) onWorldStateCallback(snapshot);
            }
          }
        });

        incomingConn.on('close', handleDisconnect);
        incomingConn.on('error', handleDisconnect);
      });

      localPeer.on('error', (err) => {
        if (peer !== localPeer) return;
        clearConnectTimeout();
        if (err && err.type === 'unavailable-id' && hostRetryCount < 3) {
          hostRetryCount += 1;
          try {
            localPeer.destroy();
          } catch (_e) {
            // Ignore
          }
          tryCreateHost();
          return;
        }
        cleanupNetwork(true);
        state.status = 'error';
        state.errorMessage = formatPeerError(err, code, true);
        emitPlayersChange();
        emitStateChange();
      });
    };

    tryCreateHost();
  }

  function joinRoom(rawCode, rawPlayerName) {
    const code = normalizeRoomCode(rawCode);
    if (code.length < 4) {
      state.status = 'error';
      state.errorMessage = 'Enter a 4-to-6 character room code.';
      emitStateChange();
      return;
    }

    const PeerCtor = getPeerConstructor();
    if (!PeerCtor) {
      state.status = 'error';
      state.errorMessage = 'PeerJS failed to load. Check your connection and refresh.';
      emitStateChange();
      return;
    }

    cleanupNetwork(false);
    const guestName = sanitizePlayerName(rawPlayerName, 'RACER');
    state.status = 'joining';
    state.role = 'guest';
    state.roomCode = code;
    state.errorMessage = '';
    emitPlayersChange();
    emitStateChange();

    const localPeer = new PeerCtor(undefined, createPeerOptions());
    peer = localPeer;

    connectTimeoutId = setTimeout(() => {
      if (peer !== localPeer || state.status === 'connected') return;
      cleanupNetwork(true);
      state.status = 'error';
      state.errorMessage = `Timed out connecting to room ${code}. Check that the host is still in the lobby and try again.`;
      emitPlayersChange();
      emitStateChange();
    }, CONNECT_TIMEOUT_MS);

    localPeer.on('open', () => {
      if (peer !== localPeer) return;
      const dataConn = localPeer.connect(`${PEER_ID_PREFIX}${code}`, {
        reliable: true,
        serialization: 'json',
      });
      hostConn = dataConn;

      const sendJoinHandshake = () => {
        if (hostConn !== dataConn) return;
        try {
          dataConn.send({ t: 'join', name: guestName });
        } catch (_e) {
          // Ignore
        }
      };

      if (dataConn.open) {
        sendJoinHandshake();
      } else {
        dataConn.on('open', sendJoinHandshake);
      }

      dataConn.on('iceStateChanged', (iceState) => {
        if (hostConn !== dataConn) return;
        if (iceState === 'failed') {
          clearConnectTimeout();
          cleanupNetwork(true);
          state.status = 'error';
          state.errorMessage =
            'Peer-to-peer connection failed (firewall or strict NAT). Try another network.';
          emitPlayersChange();
          emitStateChange();
        }
      });

      dataConn.on('data', (packet) => {
        if (hostConn !== dataConn || !packet || typeof packet !== 'object') return;

        if (packet.t === 'join_rejected') {
          clearConnectTimeout();
          cleanupNetwork(true);
          state.status = 'error';
          state.errorMessage = packet.reason || 'Unable to join room.';
          emitPlayersChange();
          emitStateChange();
          return;
        }

        if (packet.t === 'welcome') {
          clearConnectTimeout();
          state.status = 'connected';
          state.role = 'guest';
          state.selfId = packet.selfId || localPeer.id;
          state.roomCode = packet.roomCode || code;
          state.racePhase = packet.phase || 'lobby';
          state.countdownLabel = packet.cd || '';
          state.errorMessage = '';

          players.clear();
          for (const p of packet.players || []) {
            players.set(p.id, p);
          }
          emitPlayersChange();
          emitStateChange();
          return;
        }

        if (packet.t === 'lobby_update') {
          state.racePhase = packet.phase || state.racePhase;
          state.countdownLabel = packet.cd ?? state.countdownLabel;
          players.clear();
          for (const p of packet.players || []) {
            players.set(p.id, p);
          }
          emitPlayersChange();
          emitStateChange();
          return;
        }

        if (packet.t === 'back_to_lobby') {
          state.racePhase = 'lobby';
          state.countdownLabel = '';
          state.leaderboard = [];
          if (Array.isArray(packet.players)) {
            players.clear();
            for (const p of packet.players) {
              players.set(p.id, p);
            }
          }
          if (onReturnToLobbyCallback) {
            onReturnToLobbyCallback();
          }
          emitPlayersChange();
          emitStateChange();
          return;
        }

        if (packet.t === 'race_countdown') {
          const step = String(packet.step || '');
          state.countdownLabel = step;
          state.racePhase = step === 'GO' || step === '' ? 'racing' : 'countdown';
          if (step === '3' && packet.reset) {
            state.leaderboard = [];
          }
          if (Array.isArray(packet.players)) {
            players.clear();
            for (const p of packet.players) {
              players.set(p.id, p);
            }
            emitPlayersChange();
          }
          if (onCountdownStepCallback) {
            onCountdownStepCallback(step, Boolean(packet.reset));
          }
          emitStateChange();
          return;
        }

        if (packet.t === 'world_state') {
          state.racePhase = packet.phase || state.racePhase;
          state.countdownLabel = packet.cd ?? state.countdownLabel;
          if (Array.isArray(packet.leaderboard)) {
            state.leaderboard = packet.leaderboard;
          }
          if (onWorldStateCallback) {
            onWorldStateCallback(packet);
          }
        }
      });

      dataConn.on('close', () => {
        if (hostConn !== dataConn) return;
        const wasJoining = state.status === 'joining';
        clearConnectTimeout();
        cleanupNetwork(true);
        state.status = 'error';
        state.errorMessage = wasJoining
          ? `Could not connect to room ${code}. Check the code and try again.`
          : 'Host closed the room or disconnected.';
        emitPlayersChange();
        emitStateChange();
      });

      dataConn.on('error', (err) => {
        if (hostConn !== dataConn) return;
        clearConnectTimeout();
        cleanupNetwork(true);
        state.status = 'error';
        state.errorMessage = formatPeerError(err, code, false);
        emitPlayersChange();
        emitStateChange();
      });
    });

    localPeer.on('error', (err) => {
      if (peer !== localPeer) return;
      clearConnectTimeout();
      cleanupNetwork(true);
      state.status = 'error';
      state.errorMessage = formatPeerError(err, code, false);
      emitPlayersChange();
      emitStateChange();
    });
  }

  function disconnect() {
    cleanupNetwork(false);
    emitPlayersChange();
    emitStateChange();
  }

  function isActiveRoom() {
    return state.status === 'connected';
  }

  function isHost() {
    return state.role === 'host';
  }

  function getSelfPlayer() {
    return players.get(state.selfId) || null;
  }

  function getPlayerCount() {
    return players.size;
  }

  function setTrackConfig(cfg) {
    if (cfg && typeof cfg === 'object') {
      trackConfig = {
        startFinishArc: Number(cfg.startFinishArc) || 0,
        totalLength: Number(cfg.totalLength) || 3.8371,
      };
    }
  }

  function hostStartCountdown() {
    if (!isHost() || players.size < 2) return false;
    for (const [pid, car] of carStates.entries()) {
      carStates.set(pid, {
        ...car,
        fin: 0,
        ft: null,
        bl: null,
        lap: 1,
        rt: 0,
      });
    }
    state.racePhase = 'countdown';
    state.countdownLabel = '3';
    state.leaderboard = [];
    broadcastToGuests({
      t: 'race_countdown',
      step: '3',
      reset: true,
      players: getSortedPlayers(),
    });
    if (onCountdownStepCallback) {
      onCountdownStepCallback('3', true);
    }
    emitStateChange();
    return true;
  }

  function hostReturnToLobby() {
    if (!isHost()) return false;
    for (const [pid, car] of carStates.entries()) {
      carStates.set(pid, {
        ...car,
        fin: 0,
        ft: null,
        bl: null,
        lap: 1,
        rt: 0,
      });
    }
    state.racePhase = 'lobby';
    state.countdownLabel = '';
    state.leaderboard = [];
    broadcastToGuests({
      t: 'back_to_lobby',
      players: getSortedPlayers(),
      phase: 'lobby',
      cd: '',
    });
    if (onReturnToLobbyCallback) {
      onReturnToLobbyCallback();
    }
    emitPlayersChange();
    emitStateChange();
    return true;
  }

  function hostSetCountdownStep(stepLabel) {
    if (!isHost()) return;
    const step = String(stepLabel || '');
    state.countdownLabel = step;
    state.racePhase = step === 'GO' || step === '' ? 'racing' : 'countdown';
    broadcastToGuests({
      t: 'race_countdown',
      step,
      reset: false,
    });
    if (onCountdownStepCallback) {
      onCountdownStepCallback(step, false);
    }
  }

  function syncLocalCarState(kartState, force = false) {
    if (!isActiveRoom() || !state.selfId) return false;
    const now = performance.now();
    if (!force && now - lastBroadcastAt < STATE_SEND_INTERVAL_MS) {
      return false;
    }
    lastBroadcastAt = now;

    const compact = serializeKartState(kartState);

    if (isHost()) {
      const prev = carStates.get(state.selfId);
      if (prev && prev.fin && prev.ft != null && !compact.fin) {
        // Race restarted locally, allow overwrite
      } else if (prev && prev.fin && prev.ft != null && compact.fin) {
        compact.ft = prev.ft;
        compact.bl = prev.bl;
      }
      carStates.set(state.selfId, compact);
      const snapshot = buildWorldSnapshot();
      broadcastToGuests(snapshot);
      if (onWorldStateCallback) {
        onWorldStateCallback(snapshot);
      }
      return true;
    }

    if (hostConn && hostConn.open) {
      try {
        hostConn.send({ t: 'input_state', ...compact });
        return true;
      } catch (_e) {
        return false;
      }
    }
    return false;
  }

  function reportLocalFinish(finishTotalTime, bestLapTime) {
    if (!isActiveRoom() || !state.selfId) return;
    if (isHost()) {
      const prev = carStates.get(state.selfId) || {};
      carStates.set(state.selfId, {
        ...prev,
        fin: 1,
        ft: finishTotalTime,
        bl: bestLapTime,
      });
      const snapshot = buildWorldSnapshot();
      broadcastToGuests(snapshot);
      if (onWorldStateCallback) {
        onWorldStateCallback(snapshot);
      }
    } else if (hostConn && hostConn.open) {
      try {
        hostConn.send({
          t: 'finish_report',
          ft: finishTotalTime,
          bl: bestLapTime,
        });
      } catch (_e) {
        // Ignore
      }
    }
  }

  return {
    state,
    getPlayers: getSortedPlayers,
    getSelfPlayer,
    getPlayerCount,
    isActiveRoom,
    isHost,
    setTrackConfig,
    hostRoom,
    joinRoom,
    disconnect,
    hostStartCountdown,
    hostReturnToLobby,
    hostSetCountdownStep,
    syncLocalCarState,
    reportLocalFinish,
    onStateChange: (cb) => {
      onStateChangeCallback = cb;
    },
    onPlayersChange: (cb) => {
      onPlayersChangeCallback = cb;
    },
    onWorldState: (cb) => {
      onWorldStateCallback = cb;
    },
    onCountdownStep: (cb) => {
      onCountdownStepCallback = cb;
    },
    onReturnToLobby: (cb) => {
      onReturnToLobbyCallback = cb;
    },
  };
}
