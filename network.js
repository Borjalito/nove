'use strict';

/**
 * Serverless remote matchmaking queue & room sync over public MQTT-over-WSS brokers.
 * Zero backend required — works directly from GitHub Pages.
 */
class RemoteMatchmaker {
  constructor(handlers) {
    this.handlers = handlers || {};
    this.brokers = [
      'wss://broker.emqx.io:8084/mqtt',
      'wss://broker.hivemq.com:8884/mqtt'
    ];
    this.namespace = 'nove9billi/v1';
    this.client = null;
    this.clientId = this._makeId('p');
    this.state = 'idle'; // idle | connecting | searching | offering | in_game
    this.roomId = null;
    this.myPlayer = null; // 1 (host) or 2 (guest)
    this.pendingOffer = null;
    this.seekInterval = null;
    this.pingInterval = null;
    this.watchdogInterval = null;
    this.offerTimeout = null;
    this.lastPeerSeen = 0;
    this.lastSeekSent = 0;
    this.lastSeqReceived = -1;
    this.seqSent = 0;
    this.gridFactory = null;
    this.brokerIndex = 0;

    window.addEventListener('beforeunload', () => {
      if (this.state === 'in_game' && this.roomId) {
        this._publishRoom({ type: 'LEAVE' });
      }
    });
  }

  _makeId(prefix) {
    if (window.crypto && crypto.randomUUID) {
      return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    }
    return `${prefix}_${Math.random().toString(36).slice(2, 12)}`;
  }

  _topicQueue() {
    return `${this.namespace}/queue`;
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

  startQueue(gridFactory) {
    this.disconnect();
    this.gridFactory = gridFactory;
    this.brokerIndex = 0;
    this._connectNextBroker();
  }

  _connectNextBroker() {
    if (typeof window.mqtt === 'undefined') {
      this._emit('onError', 'Libreria di rete non caricata. Controlla la connessione internet.');
      return;
    }

    const url = this.brokers[this.brokerIndex];
    this.state = 'connecting';
    this._emit('onStatus', `Connessione al relay (${this.brokerIndex + 1}/${this.brokers.length})…`);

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
          this._emit('onError', 'Impossibile raggiungere il server di matchmaking. Riprova tra poco.');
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
      this._enterQueue();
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
          this._emit('onError', 'Errore di connessione al matchmaking online.');
        }
      }
    });

    client.on('message', (topic, rawPayload) => {
      let msg;
      try {
        msg = JSON.parse(rawPayload.toString());
      } catch {
        return;
      }
      if (!msg || msg.sender === this.clientId) return;
      this._handleMessage(topic, msg);
    });
  }

  _enterQueue() {
    this.state = 'searching';
    this.roomId = null;
    this.myPlayer = null;
    this.pendingOffer = null;
    this.lastSeqReceived = -1;
    this.seqSent = 0;

    this.client.subscribe([this._topicQueue(), this._topicInbox(this.clientId)], { qos: 0 }, (err) => {
      if (err) {
        this._emit('onError', 'Errore durante l\'iscrizione alla coda.');
        this.disconnect();
        return;
      }
      this._emit('onStatus', 'In coda: in attesa di un altro giocatore…');
      this._publishSeek();
      this.seekInterval = setInterval(() => {
        if (this.state === 'searching') {
          this._publishSeek();
        }
      }, 2000);
    });
  }

  _publishSeek(force = false) {
    if (!this.client || !this.client.connected) return;
    const now = Date.now();
    if (!force && now - this.lastSeekSent < 500) return;
    this.lastSeekSent = now;
    this.client.publish(
      this._topicQueue(),
      JSON.stringify({ type: 'SEEK', sender: this.clientId, ts: now }),
      { qos: 0 }
    );
  }

  _handleMessage(topic, msg) {
    // 1. Queue discovery
    if (topic === this._topicQueue() && msg.type === 'SEEK' && this.state === 'searching') {
      // Deterministic tie-breaker: smaller clientId becomes Host (Player 1)
      if (this.clientId < msg.sender) {
        this._sendOffer(msg.sender);
      } else {
        // Reply immediately so the peer with smaller clientId doesn't wait for the next 2s tick
        this._publishSeek();
      }
      return;
    }

    // 2. Direct inbox handshake
    if (topic === this._topicInbox(this.clientId)) {
      if (msg.type === 'OFFER' && this.state === 'searching') {
        this._acceptOffer(msg);
      } else if (msg.type === 'ACCEPT' && this.state === 'offering' && this.pendingOffer && msg.roomId === this.pendingOffer.roomId) {
        clearTimeout(this.offerTimeout);
        const offer = this.pendingOffer;
        this.pendingOffer = null;
        this._startRoom(offer.roomId, 1, offer.dimX, offer.dimY, offer.grid);
      }
      return;
    }

    // 3. Active room messages
    if (this.state === 'in_game' && this.roomId && topic === this._topicRoom(this.roomId)) {
      this.lastPeerSeen = Date.now();

      if (msg.type === 'PING') return;

      if (msg.type === 'MOVE') {
        if (typeof msg.seq === 'number' && msg.seq <= this.lastSeqReceived) return;
        this.lastSeqReceived = msg.seq;
        this._emit('onRemoteMove', {
          fromR: msg.fromR,
          fromC: msg.fromC,
          toR: msg.toR,
          toC: msg.toC
        });
      } else if (msg.type === 'STOP') {
        this._emit('onRemoteStop');
      } else if (msg.type === 'LEAVE') {
        this._emit('onPeerDisconnected');
        this.disconnect();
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

  _sendOffer(guestId) {
    this.state = 'offering';
    const roomId = this._makeId('r');
    const initial = this.gridFactory();
    this.pendingOffer = {
      roomId,
      guestId,
      dimX: initial.dimX,
      dimY: initial.dimY,
      grid: initial.grid
    };

    this._emit('onStatus', 'Avversario trovato! Creazione partita…');

    this.client.publish(
      this._topicInbox(guestId),
      JSON.stringify({
        type: 'OFFER',
        sender: this.clientId,
        roomId,
        dimX: initial.dimX,
        dimY: initial.dimY,
        grid: initial.grid
      }),
      { qos: 1 }
    );

    // If guest doesn't accept in 4s (e.g. already paired), return to queue
    this.offerTimeout = setTimeout(() => {
      if (this.state === 'offering') {
        this.pendingOffer = null;
        this.state = 'searching';
        this._emit('onStatus', 'In coda: in attesa di un altro giocatore…');
      }
    }, 4000);
  }

  _acceptOffer(offer) {
    this.client.publish(
      this._topicInbox(offer.sender),
      JSON.stringify({
        type: 'ACCEPT',
        sender: this.clientId,
        roomId: offer.roomId
      }),
      { qos: 1 }
    );
    this._startRoom(offer.roomId, 2, offer.dimX, offer.dimY, offer.grid);
  }

  _startRoom(roomId, myPlayer, dimX, dimY, grid) {
    clearInterval(this.seekInterval);
    this.seekInterval = null;
    this.state = 'in_game';
    this.roomId = roomId;
    this.myPlayer = myPlayer;
    this.lastPeerSeen = Date.now();
    this.lastSeqReceived = -1;
    this.seqSent = 0;

    this.client.unsubscribe(this._topicQueue());
    this.client.subscribe(this._topicRoom(roomId), { qos: 1 }, () => {
      this._startHeartbeat();
      this._emit('onMatched', {
        roomId,
        myPlayer,
        dimX,
        dimY,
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
        this._emit('onPeerDisconnected');
        this.disconnect();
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

  sendMove(fromR, fromC, toR, toC) {
    this.seqSent += 1;
    this._publishRoom({
      type: 'MOVE',
      fromR,
      fromC,
      toR,
      toC,
      seq: this.seqSent
    });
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
    this.disconnect();
  }

  _teardownClient() {
    clearInterval(this.seekInterval);
    clearInterval(this.pingInterval);
    clearInterval(this.watchdogInterval);
    clearTimeout(this.offerTimeout);
    this.seekInterval = null;
    this.pingInterval = null;
    this.watchdogInterval = null;
    this.offerTimeout = null;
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
    this._teardownClient();
    this.state = 'idle';
    this.roomId = null;
    this.myPlayer = null;
    this.pendingOffer = null;
  }
}

window.RemoteMatchmaker = RemoteMatchmaker;
