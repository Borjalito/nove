'use strict';

/**
 * Serverless remote room lobby & game sync over public MQTT-over-WSS brokers.
 * Supports creating named rooms, listing currently open rooms, and joining a room.
 */
class RemoteLobby {
  constructor(handlers) {
    this.handlers = handlers || {};
    this.brokers = [
      'wss://broker.emqx.io:8084/mqtt',
      'wss://broker.hivemq.com:8884/mqtt'
    ];
    this.namespace = 'nove9billi/v2';
    this.roomTtlMs = 15000;

    this.client = null;
    this.clientId = this._makeId('p');
    this.state = 'idle'; // idle | connecting | lobby | hosting | joining | in_game
    this.brokerIndex = 0;

    this.rooms = new Map(); // roomId -> { roomId, name, hostId, dimX, dimY, ts }
    this.hostedRoom = null; // { roomId, name, dimX, dimY, refreshConfig, gridFactory }
    this.pendingStart = null; // Host waits for Guest READY on room topic before starting
    this.readyTimeout = null;
    this.roomId = null;
    this.myPlayer = null; // 1 (host) or 2 (guest)

    this.hostAnnounceInterval = null;
    this.pruneInterval = null;
    this.joinTimeout = null;
    this.pingInterval = null;
    this.watchdogInterval = null;

    this.lastPeerSeen = 0;
    this.lastSeqReceived = -1;
    this.seqSent = 0;

    window.addEventListener('beforeunload', () => {
      if (this.state === 'hosting' && this.hostedRoom) {
        this._clearHostedRoomListing();
      } else if (this.state === 'in_game' && this.roomId) {
        this._publishRoom({ type: 'LEAVE' }, 0);
      }
    });
  }

  _makeId(prefix) {
    if (window.crypto && crypto.randomUUID) {
      return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    }
    return `${prefix}_${Math.random().toString(36).slice(2, 12)}`;
  }

  _topicRoomsWildcard() {
    return `${this.namespace}/rooms/+`;
  }

  _topicRoomListing(roomId) {
    return `${this.namespace}/rooms/${roomId}`;
  }

  _topicInbox(id) {
    return `${this.namespace}/inbox/${id}`;
  }

  _topicRoom(roomId) {
    return `${this.namespace}/room/${roomId}`;
  }

  _emit(name, payload) {
    if (typeof this.handlers[name] === 'function') {
      this.handlers[name](payload);
    }
  }

  connectLobby() {
    if (this.client && this.client.connected) {
      if (this.state === 'idle') {
        this._enterLobby();
      }
      return;
    }
    if (this.state === 'connecting') return;
    this.brokerIndex = 0;
    this._connectNextBroker();
  }

  _connectNextBroker() {
    if (typeof window.mqtt === 'undefined') {
      this._emit('onLobbyStatus', { online: false, text: 'Libreria di rete non disponibile' });
      return;
    }

    const url = this.brokers[this.brokerIndex];
    this.state = 'connecting';
    this._emit('onLobbyStatus', {
      online: false,
      text: `Connessione (${this.brokerIndex + 1}/${this.brokers.length})…`
    });

    let settled = false;
    const connectTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        this._teardownClient();
        if (this.brokerIndex + 1 < this.brokers.length) {
          this.brokerIndex++;
          this._connectNextBroker();
        } else {
          this.state = 'idle';
          this._emit('onLobbyStatus', { online: false, text: 'Server non raggiungibile' });
        }
      }
    }, 6000);

    const client = window.mqtt.connect(url, {
      clientId: `nove_${this.clientId}_${Math.floor(Math.random() * 1000)}`,
      clean: true,
      connectTimeout: 5500,
      reconnectPeriod: 0
    });
    this.client = client;

    client.on('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      this._enterLobby();
    });

    client.on('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
        this._teardownClient();
        if (this.brokerIndex + 1 < this.brokers.length) {
          this.brokerIndex++;
          this._connectNextBroker();
        } else {
          this.state = 'idle';
          this._emit('onLobbyStatus', { online: false, text: 'Errore di connessione' });
        }
      }
    });

    client.on('message', (topic, rawPayload) => {
      const str = rawPayload ? rawPayload.toString() : '';
      // Empty retained message means room was closed/removed
      if (topic.startsWith(`${this.namespace}/rooms/`)) {
        const roomId = topic.slice(`${this.namespace}/rooms/`.length);
        if (!str) {
          if (this.rooms.delete(roomId)) {
            this._emitRooms();
          }
          return;
        }
        let info;
        try {
          info = JSON.parse(str);
        } catch {
          return;
        }
        if (!info || !info.roomId || !info.hostId) return;
        if (Date.now() - (info.ts || 0) > this.roomTtlMs) {
          this.rooms.delete(roomId);
          this._emitRooms();
          return;
        }
        if (info.hostId === this.clientId) return;
        this.rooms.set(roomId, {
          roomId: info.roomId,
          name: info.name || 'Stanza',
          hostId: info.hostId,
          dimX: info.dimX,
          dimY: info.dimY,
          refreshConfig: info.refreshConfig || { mode: 'seconds', value: 120 },
          seenAt: Date.now()
        });
        this._emitRooms();
        return;
      }

      if (!str) return;
      let msg;
      try {
        msg = JSON.parse(str);
      } catch {
        return;
      }
      if (!msg || msg.sender === this.clientId) return;
      this._handleMessage(topic, msg);
    });
  }

  _enterLobby() {
    this.state = 'lobby';
    this.rooms.clear();
    this.client.subscribe([this._topicRoomsWildcard(), this._topicInbox(this.clientId)], { qos: 0 }, (err) => {
      if (err) {
        this._emit('onLobbyStatus', { online: false, text: 'Errore lobby' });
        return;
      }
      this._emit('onLobbyStatus', { online: true, text: 'Connesso · Live' });
      this._emitRooms();

      clearInterval(this.pruneInterval);
      this.pruneInterval = setInterval(() => {
        const now = Date.now();
        let changed = false;
        for (const [id, r] of this.rooms.entries()) {
          if (now - r.seenAt > this.roomTtlMs) {
            this.rooms.delete(id);
            changed = true;
          }
        }
        if (changed) this._emitRooms();
      }, 3000);
    });
  }

  _emitRooms() {
    const list = Array.from(this.rooms.values()).sort((a, b) => b.seenAt - a.seenAt);
    this._emit('onRoomsUpdated', list);
  }

  createRoom({ name, dimX, dimY, refreshConfig, gridFactory }) {
    if (!this.client || !this.client.connected) {
      this._emit('onError', 'Non connesso alla lobby online. Riprova tra un attimo.');
      return false;
    }

    const roomId = this._makeId('r');
    const cleanName = (name || '').trim() || `Stanza #${Math.floor(1000 + Math.random() * 9000)}`;

    this.state = 'hosting';
    this.hostedRoom = {
      roomId,
      name: cleanName,
      dimX,
      dimY,
      refreshConfig,
      gridFactory
    };

    const announce = () => {
      if (this.state !== 'hosting' || !this.client || !this.client.connected || !this.hostedRoom) return;
      this.client.publish(
        this._topicRoomListing(roomId),
        JSON.stringify({
          roomId,
          name: cleanName,
          hostId: this.clientId,
          dimX,
          dimY,
          refreshConfig,
          ts: Date.now()
        }),
        { qos: 0, retain: true }
      );
    };

    announce();
    clearInterval(this.hostAnnounceInterval);
    this.hostAnnounceInterval = setInterval(announce, 4000);

    return cleanName;
  }

  cancelHostedRoom() {
    clearInterval(this.hostAnnounceInterval);
    this.hostAnnounceInterval = null;
    this._clearHostedRoomListing();
    this.hostedRoom = null;
    if (this.client && this.client.connected) {
      this.state = 'lobby';
    } else {
      this.state = 'idle';
    }
  }

  _clearHostedRoomListing() {
    if (!this.hostedRoom || !this.client || !this.client.connected) return;
    this.client.publish(this._topicRoomListing(this.hostedRoom.roomId), '', { qos: 0, retain: true });
  }

  joinRoom(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) {
      this._emit('onError', 'Questa stanza non è più disponibile.');
      return;
    }
    if (!this.client || !this.client.connected) {
      this._emit('onError', 'Non connesso alla lobby online.');
      return;
    }

    this.state = 'joining';
    this._emit('onJoining', room);

    this.client.publish(
      this._topicInbox(room.hostId),
      JSON.stringify({
        type: 'JOIN',
        sender: this.clientId,
        roomId: room.roomId
      }),
      { qos: 1 }
    );

    clearTimeout(this.joinTimeout);
    this.joinTimeout = setTimeout(() => {
      if (this.state === 'joining') {
        this.state = 'lobby';
        this.rooms.delete(roomId);
        this._emitRooms();
        this._emit('onError', 'La stanza non ha risposto (potrebbe essere già chiusa).');
      }
    }, 5000);
  }

  _handleMessage(topic, msg) {
    // Direct inbox handshake
    if (topic === this._topicInbox(this.clientId)) {
      if (msg.type === 'JOIN') {
        if (this.state === 'hosting' && this.hostedRoom && msg.roomId === this.hostedRoom.roomId) {
          const room = this.hostedRoom;
          clearInterval(this.hostAnnounceInterval);
          this.hostAnnounceInterval = null;
          this._clearHostedRoomListing();
          this.hostedRoom = null;

          const grid = room.gridFactory(room.dimX, room.dimY);
          // Subscribe to room topic FIRST, then send START and wait for Guest READY
          this.state = 'starting';
          this.roomId = room.roomId;
          this.myPlayer = 1;
          this.lastPeerSeen = Date.now();
          this.lastSeqReceived = -1;
          this.seqSent = 0;
          this.pendingStart = {
            roomId: room.roomId,
            roomName: room.name,
            dimX: room.dimX,
            dimY: room.dimY,
            refreshConfig: room.refreshConfig,
            grid
          };

          this.client.subscribe(this._topicRoom(room.roomId), { qos: 1 }, () => {
            this.client.publish(
              this._topicInbox(msg.sender),
              JSON.stringify({
                type: 'START',
                sender: this.clientId,
                roomId: room.roomId,
                name: room.name,
                dimX: room.dimX,
                dimY: room.dimY,
                refreshConfig: room.refreshConfig,
                grid
              }),
              { qos: 1 }
            );
          });

          // Fallback if READY is delayed or lost (start after 2.5s anyway)
          clearTimeout(this.readyTimeout);
          this.readyTimeout = setTimeout(() => {
            if (this.state === 'starting' && this.pendingStart) {
              this._finalizeHostStart();
            }
          }, 2500);
        } else {
          this.client.publish(
            this._topicInbox(msg.sender),
            JSON.stringify({
              type: 'FULL',
              sender: this.clientId,
              roomId: msg.roomId
            }),
            { qos: 1 }
          );
        }
        return;
      }

      if (msg.type === 'START' && this.state === 'joining') {
        clearTimeout(this.joinTimeout);
        this.rooms.delete(msg.roomId);
        this._emitRooms();
        this._startRoom(msg.roomId, msg.name, 2, msg.dimX, msg.dimY, msg.refreshConfig, msg.grid);
        return;
      }

      if (msg.type === 'FULL' && this.state === 'joining') {
        clearTimeout(this.joinTimeout);
        this.state = 'lobby';
        this.rooms.delete(msg.roomId);
        this._emitRooms();
        this._emit('onError', 'Stanza già occupata o chiusa.');
        return;
      }
      return;
    }

    // Active room messages
    if ((this.state === 'in_game' || this.state === 'starting') && this.roomId && topic === this._topicRoom(this.roomId)) {
      this.lastPeerSeen = Date.now();

      if (msg.type === 'READY' && this.state === 'starting' && this.pendingStart) {
        clearTimeout(this.readyTimeout);
        this._finalizeHostStart();
        return;
      }

      if (this.state !== 'in_game') return;

      if (msg.type === 'PING') return;

      if (msg.type === 'MOVE') {
        if (typeof msg.seq === 'number' && msg.seq <= this.lastSeqReceived) return;
        this.lastSeqReceived = msg.seq;
        this._emit('onRemoteMove', {
          fromR: msg.fromR,
          fromC: msg.fromC,
          toR: msg.toR,
          toC: msg.toC,
          player: msg.player
        });
      } else if (msg.type === 'REFRESH_GRID') {
        this._emit('onRemoteRefreshGrid', { grid: msg.grid });
      } else if (msg.type === 'STOP') {
        this._emit('onRemoteStop');
      } else if (msg.type === 'LEAVE') {
        this._leaveRoomInternal();
        this._emit('onPeerDisconnected');
      } else if (msg.type === 'REMATCH_REQ') {
        this._emit('onRematchRequested');
      } else if (msg.type === 'REMATCH_START') {
        this.lastSeqReceived = -1;
        this.seqSent = 0;
        this._emit('onRematchStart', {
          dimX: msg.dimX,
          dimY: msg.dimY,
          grid: msg.grid
        });
      }
    }
  }

  _finalizeHostStart() {
    const info = this.pendingStart;
    this.pendingStart = null;
    if (!info) return;
    this.state = 'in_game';
    this.lastPeerSeen = Date.now();
    this._startHeartbeat();
    this._emit('onMatched', {
      roomId: info.roomId,
      roomName: info.roomName,
      myPlayer: 1,
      dimX: info.dimX,
      dimY: info.dimY,
      refreshConfig: info.refreshConfig || { mode: 'seconds', value: 120 },
      grid: info.grid
    });
  }

  _startRoom(roomId, roomName, myPlayer, dimX, dimY, refreshConfig, grid) {
    this.state = 'in_game';
    this.roomId = roomId;
    this.myPlayer = myPlayer;
    this.lastPeerSeen = Date.now();
    this.lastSeqReceived = -1;
    this.seqSent = 0;

    this.client.subscribe(this._topicRoom(roomId), { qos: 1 }, () => {
      if (myPlayer === 2) {
        // Tell Host we are subscribed and ready to receive Move 1
        this._publishRoom({ type: 'READY' }, 1);
      }
      this._startHeartbeat();
      this._emit('onMatched', {
        roomId,
        roomName,
        myPlayer,
        dimX,
        dimY,
        refreshConfig: refreshConfig || { mode: 'seconds', value: 120 },
        grid
      });
    });
  }

  _startHeartbeat() {
    clearInterval(this.pingInterval);
    clearInterval(this.watchdogInterval);

    this.pingInterval = setInterval(() => {
      if (this.state === 'in_game') {
        this._publishRoom({ type: 'PING' }, 0);
      }
    }, 4000);

    this.watchdogInterval = setInterval(() => {
      if (this.state === 'in_game' && Date.now() - this.lastPeerSeen > 16000) {
        this._leaveRoomInternal();
        this._emit('onPeerDisconnected');
      }
    }, 3000);
  }

  _publishRoom(payload, qos = 1) {
    if (!this.client || !this.client.connected || !this.roomId) return;
    this.client.publish(
      this._topicRoom(this.roomId),
      JSON.stringify({ ...payload, sender: this.clientId }),
      { qos }
    );
  }

  sendMove(fromR, fromC, toR, toC, player) {
    this.seqSent += 1;
    this._publishRoom({
      type: 'MOVE',
      fromR,
      fromC,
      toR,
      toC,
      player,
      seq: this.seqSent
    });
  }

  sendRefreshGrid(grid) {
    this._publishRoom({ type: 'REFRESH_GRID', grid });
  }

  sendStop() {
    this._publishRoom({ type: 'STOP' });
  }

  sendRematchRequest() {
    this._publishRoom({ type: 'REMATCH_REQ' });
  }

  sendRematchStart(dimX, dimY, grid) {
    this.lastSeqReceived = -1;
    this.seqSent = 0;
    this._publishRoom({
      type: 'REMATCH_START',
      dimX,
      dimY,
      grid
    });
  }

  leaveRoom() {
    if (this.state === 'in_game' && this.roomId) {
      this._publishRoom({ type: 'LEAVE' }, 0);
    }
    if (this.state === 'hosting') {
      this.cancelHostedRoom();
      return;
    }
    this._leaveRoomInternal();
  }

  _leaveRoomInternal() {
    clearTimeout(this.readyTimeout);
    this.readyTimeout = null;
    this.pendingStart = null;
    clearInterval(this.pingInterval);
    clearInterval(this.watchdogInterval);
    this.pingInterval = null;
    this.watchdogInterval = null;

    if (this.roomId && this.client && this.client.connected) {
      this.client.unsubscribe(this._topicRoom(this.roomId));
    }
    this.roomId = null;
    this.myPlayer = null;
    this.state = this.client && this.client.connected ? 'lobby' : 'idle';
  }

  _teardownClient() {
    clearInterval(this.hostAnnounceInterval);
    clearInterval(this.pruneInterval);
    clearInterval(this.pingInterval);
    clearInterval(this.watchdogInterval);
    clearTimeout(this.joinTimeout);
    this.hostAnnounceInterval = null;
    this.pruneInterval = null;
    this.pingInterval = null;
    this.watchdogInterval = null;
    this.joinTimeout = null;
    if (this.client) {
      try {
        this.client.end(true);
      } catch {
        // ignore
      }
      this.client = null;
    }
  }

  disconnect() {
    if (this.state === 'hosting') {
      this._clearHostedRoomListing();
    } else if (this.state === 'in_game' && this.roomId) {
      this._publishRoom({ type: 'LEAVE' }, 0);
    }
    this._teardownClient();
    this.rooms.clear();
    this.hostedRoom = null;
    this.roomId = null;
    this.myPlayer = null;
    this.state = 'idle';
  }
}

window.RemoteLobby = RemoteLobby;
