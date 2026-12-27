'use strict';

(() => {
  const MAX_VALUE = 9;
  const WIN_POINTS = 9;
  const MIN_DIM = 2;
  const MAX_DIM = 10;
  const STALEMATE_MOVE_LIMIT = 24;
  const ANIM_MS = 240;

  // --- Game state ---
  const state = {
    mode: 'local', // 'local' | 'remote'
    phase: 'init', // 'init' | 'queue' | 'game' | 'end'
    dimX: 3,
    dimY: 4,
    grid: [],
    currentPlayer: 1,
    myPlayer: null, // 1 or 2 in remote mode, null in local
    points1: 0,
    points2: 0,
    movesWithoutScore: 0,
    isAnimating: false,
    rematchRequestedByMe: false,
    rematchRequestedByPeer: false
  };

  let drag = null;
  let toastTimer = null;

  // --- DOM refs ---
  const el = {
    connectionBadge: document.getElementById('connectionBadge'),
    phaseInit: document.getElementById('phaseInit'),
    phaseQueue: document.getElementById('phaseQueue'),
    phaseGame: document.getElementById('phaseGame'),
    phaseEnd: document.getElementById('phaseEnd'),
    tabLocal: document.getElementById('tabLocal'),
    tabRemote: document.getElementById('tabRemote'),
    inputDimX: document.getElementById('inputDimX'),
    inputDimY: document.getElementById('inputDimY'),
    remoteRoomCreateBox: document.getElementById('remoteRoomCreateBox'),
    inputRoomName: document.getElementById('inputRoomName'),
    remoteLobby: document.getElementById('remoteLobby'),
    lobbyStatus: document.getElementById('lobbyStatus'),
    roomList: document.getElementById('roomList'),
    btnStart: document.getElementById('btnStart'),
    queueTitle: document.getElementById('queueTitle'),
    queueStatus: document.getElementById('queueStatus'),
    btnCancelQueue: document.getElementById('btnCancelQueue'),
    scoreCard1: document.getElementById('scoreCard1'),
    scoreCard2: document.getElementById('scoreCard2'),
    labelP1: document.getElementById('labelP1'),
    labelP2: document.getElementById('labelP2'),
    points1: document.getElementById('points1'),
    points2: document.getElementById('points2'),
    turnIndicator: document.getElementById('turnIndicator'),
    stallIndicator: document.getElementById('stallIndicator'),
    boardWrapper: document.getElementById('boardWrapper'),
    dragOverlay: document.getElementById('dragOverlay'),
    dragLine: document.getElementById('dragLine'),
    dragHead: document.getElementById('dragHead'),
    gridContainer: document.getElementById('gridContainer'),
    toastMessage: document.getElementById('toastMessage'),
    btnStop: document.getElementById('btnStop'),
    endBadge: document.getElementById('endBadge'),
    endTitle: document.getElementById('endTitle'),
    endReason: document.getElementById('endReason'),
    finalLabel1: document.getElementById('finalLabel1'),
    finalLabel2: document.getElementById('finalLabel2'),
    finalPoints1: document.getElementById('finalPoints1'),
    finalPoints2: document.getElementById('finalPoints2'),
    btnRematch: document.getElementById('btnRematch'),
    btnReset: document.getElementById('btnReset'),
    rematchStatus: document.getElementById('rematchStatus'),
    dragGhost: document.getElementById('dragGhost')
  };

  // --- Remote lobby ---
  const lobby = new window.RemoteLobby({
    onLobbyStatus({ online, text }) {
      el.lobbyStatus.textContent = text;
      el.lobbyStatus.classList.toggle('online', Boolean(online));
    },
    onRoomsUpdated(rooms) {
      renderRoomList(rooms);
    },
    onJoining(room) {
      showPhase('queue');
      el.queueTitle.textContent = `Accesso a "${room.name}"…`;
      el.queueStatus.textContent = 'Connessione alla stanza in corso…';
    },
    onError(errText) {
      if (state.phase === 'queue') {
        showPhase('init');
      }
      alert(errText);
    },
    onMatched({ roomName, myPlayer, dimX, dimY, grid }) {
      state.myPlayer = myPlayer;
      state.dimX = dimX;
      state.dimY = dimY;
      startGameWithGrid(grid);
      updateConnectionBadge(true, `${roomName || 'Online'} · G${myPlayer}`);
      showToast(
        myPlayer === 1 ? 'Avversario entrato! Inizi tu.' : 'Entrato nella stanza! Tocca a Giocatore 1.',
        'success'
      );
    },
    onRemoteMove({ fromR, fromC, toR, toC }) {
      if (state.phase !== 'game') return;
      executeMove(fromR, fromC, toR, toC);
    },
    onRemoteStop() {
      if (state.phase === 'game') {
        finishGame('manual_remote');
      }
    },
    onPeerDisconnected() {
      updateConnectionBadge(false);
      if (state.phase === 'game') {
        finishGame('disconnect');
      } else if (state.phase === 'end') {
        el.btnRematch.classList.add('hidden');
        el.rematchStatus.textContent = 'L\'avversario ha lasciato la stanza.';
        el.rematchStatus.classList.remove('hidden');
      }
    },
    onRematchRequested() {
      state.rematchRequestedByPeer = true;
      if (state.rematchRequestedByMe) {
        if (state.myPlayer === 1) {
          const newGrid = generateGrid(state.dimX, state.dimY);
          lobby.sendRematchStart(state.dimX, state.dimY, newGrid);
          startGameWithGrid(newGrid);
        }
      } else {
        el.rematchStatus.textContent = 'L\'avversario vuole la rivincita! Premi "Rivincita" per iniziare.';
        el.rematchStatus.classList.remove('hidden');
      }
    },
    onRematchStart({ dimX, dimY, grid }) {
      state.dimX = dimX;
      state.dimY = dimY;
      startGameWithGrid(grid);
    }
  });

  // --- Helpers ---
  function clampDim(raw, fallback) {
    const n = parseInt(raw, 10);
    if (Number.isNaN(n)) return fallback;
    return Math.max(MIN_DIM, Math.min(MAX_DIM, n));
  }

  function generateGrid(rows, cols) {
    const grid = [];
    for (let r = 0; r < rows; r++) {
      const row = [];
      for (let c = 0; c < cols; c++) {
        row.push(Math.floor(Math.random() * (MAX_VALUE - 1)) + 1);
      }
      grid.push(row);
    }
    return grid;
  }

  function areAdjacent(r1, c1, r2, c2) {
    return Math.abs(r1 - r2) + Math.abs(c1 - c2) === 1;
  }

  function hasAnyValidMove(grid) {
    for (let r = 0; r < grid.length; r++) {
      for (let c = 0; c < grid[r].length; c++) {
        if (grid[r][c] !== 0) return true;
      }
    }
    return false;
  }

  function isMyTurn() {
    if (state.mode === 'local') return true;
    return state.currentPlayer === state.myPlayer;
  }

  function showPhase(phase) {
    state.phase = phase;
    el.phaseInit.classList.toggle('hidden', phase !== 'init');
    el.phaseQueue.classList.toggle('hidden', phase !== 'queue');
    el.phaseGame.classList.toggle('hidden', phase !== 'game');
    el.phaseEnd.classList.toggle('hidden', phase !== 'end');
  }

  function updateConnectionBadge(visible, text = '') {
    el.connectionBadge.classList.toggle('hidden', !visible);
    el.connectionBadge.classList.toggle('online', visible);
    el.connectionBadge.textContent = text;
  }

  function showToast(msg, type = '') {
    clearTimeout(toastTimer);
    el.toastMessage.textContent = msg;
    el.toastMessage.className = `toast ${type}`.trim();
    if (msg) {
      toastTimer = setTimeout(() => {
        el.toastMessage.textContent = '';
        el.toastMessage.className = 'toast';
      }, 2600);
    }
  }

  // --- Lobby room list ---
  function renderRoomList(rooms) {
    el.roomList.innerHTML = '';
    if (!rooms || rooms.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'room-empty';
      empty.textContent = 'Nessuna stanza attiva al momento. Creane una tu!';
      el.roomList.appendChild(empty);
      return;
    }

    for (const room of rooms) {
      const item = document.createElement('div');
      item.className = 'room-item';

      const meta = document.createElement('div');
      meta.className = 'room-meta';

      const nameEl = document.createElement('span');
      nameEl.className = 'room-name';
      nameEl.textContent = room.name;

      const infoEl = document.createElement('span');
      infoEl.className = 'room-info';
      infoEl.textContent = `Griglia ${room.dimX} × ${room.dimY} · In attesa di 1 giocatore`;

      meta.appendChild(nameEl);
      meta.appendChild(infoEl);

      const joinBtn = document.createElement('button');
      joinBtn.type = 'button';
      joinBtn.className = 'btn btn-join';
      joinBtn.textContent = 'Entra';
      joinBtn.addEventListener('click', () => {
        lobby.joinRoom(room.roomId);
      });

      item.appendChild(meta);
      item.appendChild(joinBtn);
      el.roomList.appendChild(item);
    }
  }

  // --- Mode & Init ---
  function setMode(mode) {
    state.mode = mode;
    const isRemote = mode === 'remote';
    el.tabLocal.classList.toggle('active', !isRemote);
    el.tabLocal.setAttribute('aria-selected', String(!isRemote));
    el.tabRemote.classList.toggle('active', isRemote);
    el.tabRemote.setAttribute('aria-selected', String(isRemote));
    el.remoteRoomCreateBox.classList.toggle('hidden', !isRemote);
    el.remoteLobby.classList.toggle('hidden', !isRemote);
    el.btnStart.textContent = isRemote ? 'Crea stanza' : 'Inizia partita locale';

    if (isRemote) {
      lobby.connectLobby();
    }
  }

  function readAndNormalizeDims() {
    state.dimX = clampDim(el.inputDimX.value, 3);
    state.dimY = clampDim(el.inputDimY.value, 4);
    el.inputDimX.value = String(state.dimX);
    el.inputDimY.value = String(state.dimY);
  }

  function handleStartClick() {
    readAndNormalizeDims();
    if (state.mode === 'local') {
      state.myPlayer = null;
      updateConnectionBadge(false);
      startGameWithGrid(generateGrid(state.dimX, state.dimY));
    } else {
      const roomName = lobby.createRoom({
        name: el.inputRoomName.value,
        dimX: state.dimX,
        dimY: state.dimY,
        gridFactory: generateGrid
      });
      if (roomName) {
        showPhase('queue');
        el.queueTitle.textContent = `Stanza "${roomName}" aperta`;
        el.queueStatus.textContent = `Griglia ${state.dimX} × ${state.dimY} · In attesa che un altro giocatore entri…`;
      }
    }
  }

  function startGameWithGrid(grid) {
    state.grid = grid.map((row) => row.slice());
    state.points1 = 0;
    state.points2 = 0;
    state.currentPlayer = 1;
    state.movesWithoutScore = 0;
    state.isAnimating = false;
    state.rematchRequestedByMe = false;
    state.rematchRequestedByPeer = false;
    cancelDrag();

    if (state.mode === 'remote') {
      el.labelP1.textContent = state.myPlayer === 1 ? 'Tu (G1)' : 'Avversario (G1)';
      el.labelP2.textContent = state.myPlayer === 2 ? 'Tu (G2)' : 'Avversario (G2)';
    } else {
      el.labelP1.textContent = 'Giocatore 1';
      el.labelP2.textContent = 'Giocatore 2';
    }

    showPhase('game');
    renderBoard();
    updateHud();
  }

  function resetToInit() {
    cancelDrag();
    if (state.mode === 'remote') {
      lobby.leaveRoom();
      updateConnectionBadge(false);
    }
    state.grid = [];
    state.points1 = 0;
    state.points2 = 0;
    state.currentPlayer = 1;
    state.myPlayer = null;
    state.movesWithoutScore = 0;
    state.isAnimating = false;
    state.rematchRequestedByMe = false;
    state.rematchRequestedByPeer = false;
    showToast('');
    showPhase('init');
  }

  // --- Rendering ---
  function computeCellSize() {
    const maxBoardW = Math.min(window.innerWidth - 64, 540);
    const gap = 8;
    const raw = Math.floor((maxBoardW - gap * (state.dimY - 1)) / state.dimY);
    return Math.max(38, Math.min(68, raw));
  }

  function renderBoard() {
    const size = computeCellSize();
    el.gridContainer.style.setProperty('--cell-size', `${size}px`);
    el.gridContainer.style.gridTemplateColumns = `repeat(${state.dimY}, ${size}px)`;
    el.gridContainer.innerHTML = '';

    const locked = !isMyTurn();

    for (let r = 0; r < state.dimX; r++) {
      for (let c = 0; c < state.dimY; c++) {
        const val = state.grid[r][c];
        const cell = document.createElement('div');
        cell.className = 'cell';
        if (val === 0) cell.classList.add('is-zero');
        if (locked) cell.classList.add('locked');
        cell.dataset.row = String(r);
        cell.dataset.col = String(c);
        cell.setAttribute('role', 'gridcell');
        cell.setAttribute('draggable', 'false');
        cell.textContent = String(val);
        el.gridContainer.appendChild(cell);
      }
    }
  }

  function getCellEl(r, c) {
    return el.gridContainer.querySelector(`.cell[data-row="${r}"][data-col="${c}"]`);
  }

  function updateHud() {
    el.points1.textContent = String(state.points1);
    el.points2.textContent = String(state.points2);

    el.scoreCard1.classList.toggle('active', state.currentPlayer === 1);
    el.scoreCard2.classList.toggle('active', state.currentPlayer === 2);

    const pClass = `p${state.currentPlayer}`;
    el.turnIndicator.className = `turn-pill ${pClass}`;
    if (state.mode === 'remote') {
      el.turnIndicator.textContent = isMyTurn() ? 'Tocca a te!' : 'Turno avversario…';
    } else {
      el.turnIndicator.textContent = `Turno: Giocatore ${state.currentPlayer}`;
    }

    el.stallIndicator.textContent = `Stallo: ${state.movesWithoutScore}/${STALEMATE_MOVE_LIMIT}`;
    el.stallIndicator.classList.toggle('warn', state.movesWithoutScore >= STALEMATE_MOVE_LIMIT - 6);

    const locked = !isMyTurn();
    el.gridContainer.querySelectorAll('.cell').forEach((c) => {
      c.classList.toggle('locked', locked);
    });
  }

  // --- Drag & Drop (Pointer Events) ---
  function findCellAtPoint(clientX, clientY) {
    const target = document.elementFromPoint(clientX, clientY);
    const direct = target ? target.closest('.cell') : null;
    if (direct) return direct;

    // If pointer is in the small gap between cells, check closest cell within 10px
    const cells = el.gridContainer.querySelectorAll('.cell');
    for (const cell of cells) {
      const rect = cell.getBoundingClientRect();
      if (
        clientX >= rect.left - 5 &&
        clientX <= rect.right + 5 &&
        clientY >= rect.top - 5 &&
        clientY <= rect.bottom + 5
      ) {
        return cell;
      }
    }
    return null;
  }

  function onBoardPointerDown(e) {
    if (state.phase !== 'game' || state.isAnimating || !isMyTurn()) return;
    if (e.button !== undefined && e.button !== 0) return;

    const cell = e.target.closest('.cell');
    if (!cell) return;

    e.preventDefault();
    const r = parseInt(cell.dataset.row, 10);
    const c = parseInt(cell.dataset.col, 10);
    const val = state.grid[r][c];
    const pClass = `p${state.currentPlayer}`;

    drag = {
      pointerId: e.pointerId,
      fromR: r,
      fromC: c,
      fromEl: cell,
      hoverEl: null,
      hoverR: null,
      hoverC: null,
      pClass
    };

    document.body.classList.add('is-dragging');
    cell.classList.add('dragging-source', pClass);

    const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
    for (const [dr, dc] of dirs) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr >= 0 && nr < state.dimX && nc >= 0 && nc < state.dimY) {
        if (!(val === 0 && state.grid[nr][nc] === 0)) {
          const neighbor = getCellEl(nr, nc);
          if (neighbor) neighbor.classList.add('valid-target');
        }
      }
    }

    el.dragGhost.textContent = String(val);
    el.dragGhost.className = `drag-ghost ${pClass}`;
    updateDragVisuals(e.clientX, e.clientY);

    // IMPORTANT: SVG elements must use classList / setAttribute (never .className =)
    el.dragOverlay.classList.remove('p1', 'p2');
    el.dragOverlay.classList.add('visible', pClass);

    window.addEventListener('pointermove', onWindowPointerMove, { passive: false });
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerCancel);
  }

  function updateDragVisuals(clientX, clientY) {
    if (!drag) return;
    el.dragGhost.style.left = `${clientX}px`;
    el.dragGhost.style.top = `${clientY}px`;

    const wrapRect = el.boardWrapper.getBoundingClientRect();
    const fromRect = drag.fromEl.getBoundingClientRect();
    const x1 = fromRect.left + fromRect.width / 2 - wrapRect.left;
    const y1 = fromRect.top + fromRect.height / 2 - wrapRect.top;
    const x2 = clientX - wrapRect.left;
    const y2 = clientY - wrapRect.top;

    el.dragLine.setAttribute('x1', String(x1));
    el.dragLine.setAttribute('y1', String(y1));
    el.dragLine.setAttribute('x2', String(x2));
    el.dragLine.setAttribute('y2', String(y2));
    el.dragHead.setAttribute('cx', String(x2));
    el.dragHead.setAttribute('cy', String(y2));
  }

  function clearHoverHighlight() {
    if (drag && drag.hoverEl) {
      drag.hoverEl.classList.remove('drop-hover', 'drop-forbidden', 'p1', 'p2');
      drag.hoverEl = null;
      drag.hoverR = null;
      drag.hoverC = null;
    }
  }

  function updateHoverAt(clientX, clientY) {
    const cell = findCellAtPoint(clientX, clientY);
    clearHoverHighlight();

    if (!cell || !drag) return;
    const r = parseInt(cell.dataset.row, 10);
    const c = parseInt(cell.dataset.col, 10);
    if (r === drag.fromR && c === drag.fromC) return;

    drag.hoverEl = cell;
    drag.hoverR = r;
    drag.hoverC = c;

    const adj = areAdjacent(drag.fromR, drag.fromC, r, c);
    const bothZero = state.grid[drag.fromR][drag.fromC] === 0 && state.grid[r][c] === 0;

    if (adj && !bothZero) {
      cell.classList.add('drop-hover', drag.pClass);
    } else {
      cell.classList.add('drop-forbidden');
    }
  }

  function onWindowPointerMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    updateDragVisuals(e.clientX, e.clientY);
    updateHoverAt(e.clientX, e.clientY);
  }

  function onWindowPointerUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;

    updateHoverAt(e.clientX, e.clientY);
    const { fromR, fromC, hoverR, hoverC, hoverEl } = drag;
    cancelDrag();

    if (hoverR === null || hoverC === null) return;

    const adj = areAdjacent(fromR, fromC, hoverR, hoverC);
    const bothZero = state.grid[fromR][fromC] === 0 && state.grid[hoverR][hoverC] === 0;

    if (!adj) {
      flashForbidden(hoverEl, 'Puoi trascinare solo su un blocco adiacente.');
      return;
    }
    if (bothZero) {
      flashForbidden(hoverEl, 'Mossa nulla: non puoi combinare 0 con 0.');
      return;
    }

    if (state.mode === 'remote') {
      lobby.sendMove(fromR, fromC, hoverR, hoverC);
    }
    executeMove(fromR, fromC, hoverR, hoverC);
  }

  function onWindowPointerCancel(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    cancelDrag();
  }

  function cancelDrag() {
    if (!drag) return;
    clearHoverHighlight();
    document.body.classList.remove('is-dragging');
    el.gridContainer.querySelectorAll('.cell').forEach((c) => {
      c.classList.remove('dragging-source', 'valid-target', 'drop-hover', 'drop-forbidden', 'p1', 'p2');
    });
    el.dragGhost.classList.add('hidden');
    el.dragOverlay.classList.remove('visible', 'p1', 'p2');
    window.removeEventListener('pointermove', onWindowPointerMove);
    window.removeEventListener('pointerup', onWindowPointerUp);
    window.removeEventListener('pointercancel', onWindowPointerCancel);
    drag = null;
  }

  function flashForbidden(cellEl, reason) {
    if (!cellEl) return;
    cellEl.classList.add('forbidden');
    showToast(reason, 'error');
    setTimeout(() => {
      cellEl.classList.remove('forbidden');
    }, 280);
  }

  // --- Core Move Execution ---
  async function executeMove(fromR, fromC, toR, toC) {
    if (state.isAnimating || state.phase !== 'game') return;
    state.isAnimating = true;

    const player = state.currentPlayer;
    const pClass = `p${player}`;
    const fromEl = getCellEl(fromR, fromC);
    const toEl = getCellEl(toR, toC);

    const fromVal = state.grid[fromR][fromC];
    const toVal = state.grid[toR][toC];
    const sum = fromVal + toVal;

    const newFrom = Math.abs(fromVal - toVal);
    let newTo = (sum % (MAX_VALUE + 1)) + Math.floor(sum / (MAX_VALUE + 1));
    const scored = newTo === MAX_VALUE;

    if (fromEl) fromEl.classList.add('flash-move', pClass);
    if (toEl) toEl.classList.add(scored ? 'nine' : 'flash-move', pClass);

    if (scored) {
      newTo = 0;
      if (player === 1) state.points1 += 1;
      else state.points2 += 1;
      state.movesWithoutScore = 0;
      showToast(`Giocatore ${player} fa 9! (+1 punto)`, 'success');
    } else {
      state.movesWithoutScore += 1;
    }

    await new Promise((resolve) => setTimeout(resolve, ANIM_MS));

    state.grid = state.grid.map((row, r) =>
      row.map((val, c) => {
        if (r === fromR && c === fromC) return newFrom;
        if (r === toR && c === toC) return newTo;
        return val;
      })
    );

    if (fromEl) {
      fromEl.classList.remove('flash-move', 'p1', 'p2');
      fromEl.textContent = String(newFrom);
      fromEl.classList.toggle('is-zero', newFrom === 0);
    }
    if (toEl) {
      toEl.classList.remove('flash-move', 'nine', 'p1', 'p2');
      toEl.textContent = String(newTo);
      toEl.classList.toggle('is-zero', newTo === 0);
    }

    if (state.points1 >= WIN_POINTS || state.points2 >= WIN_POINTS) {
      state.isAnimating = false;
      updateHud();
      finishGame('target');
      return;
    }

    if (!hasAnyValidMove(state.grid)) {
      state.isAnimating = false;
      updateHud();
      finishGame('stalemate_empty');
      return;
    }

    if (state.movesWithoutScore >= STALEMATE_MOVE_LIMIT) {
      state.isAnimating = false;
      updateHud();
      finishGame('stalemate_moves');
      return;
    }

    state.currentPlayer = player === 1 ? 2 : 1;
    state.isAnimating = false;
    updateHud();
  }

  // --- End & Outcome ---
  function finishGame(reason) {
    cancelDrag();
    showPhase('end');

    const p1Name = state.mode === 'remote'
      ? (state.myPlayer === 1 ? 'Tu (G1)' : 'Avversario (G1)')
      : 'Giocatore 1';
    const p2Name = state.mode === 'remote'
      ? (state.myPlayer === 2 ? 'Tu (G2)' : 'Avversario (G2)')
      : 'Giocatore 2';

    el.finalLabel1.textContent = p1Name;
    el.finalLabel2.textContent = p2Name;
    el.finalPoints1.textContent = String(state.points1);
    el.finalPoints2.textContent = String(state.points2);

    const reasons = {
      target: `Raggiunto il traguardo di ${WIN_POINTS} punti!`,
      stalemate_empty: 'Stallo: tutte le celle sono a 0, nessuna mossa utile rimasta.',
      stalemate_moves: `Stallo: ${STALEMATE_MOVE_LIMIT} mosse consecutive senza fare 9.`,
      manual: 'Partita terminata manualmente.',
      manual_remote: 'L\'avversario ha terminato la partita.',
      disconnect: 'L\'avversario si è disconnesso.'
    };
    el.endReason.textContent = reasons[reason] || '';

    if (reason === 'disconnect') {
      el.endBadge.textContent = 'Disconnessione';
      el.endTitle.textContent = 'Partita interrotta';
    } else if (state.points1 === state.points2) {
      el.endBadge.textContent = 'Parità';
      el.endTitle.textContent = 'Pareggio!';
    } else if (state.points1 > state.points2) {
      el.endBadge.textContent = 'Vittoria';
      el.endTitle.textContent = `Vince ${p1Name}!`;
    } else {
      el.endBadge.textContent = 'Vittoria';
      el.endTitle.textContent = `Vince ${p2Name}!`;
    }

    el.rematchStatus.classList.add('hidden');
    el.rematchStatus.textContent = '';
    if (state.mode === 'local' || (state.mode === 'remote' && reason !== 'disconnect')) {
      el.btnRematch.classList.remove('hidden');
      el.btnRematch.disabled = false;
      el.btnRematch.textContent = 'Rivincita';
    } else {
      el.btnRematch.classList.add('hidden');
    }
  }

  function handleRematchClick() {
    if (state.mode === 'local') {
      startGameWithGrid(generateGrid(state.dimX, state.dimY));
      return;
    }

    state.rematchRequestedByMe = true;
    el.btnRematch.disabled = true;
    lobby.sendRematchRequest();

    if (state.rematchRequestedByPeer) {
      if (state.myPlayer === 1) {
        const newGrid = generateGrid(state.dimX, state.dimY);
        lobby.sendRematchStart(state.dimX, state.dimY, newGrid);
        startGameWithGrid(newGrid);
      } else {
        el.rematchStatus.textContent = 'Avvio rivincita in corso…';
        el.rematchStatus.classList.remove('hidden');
      }
    } else {
      el.rematchStatus.textContent = 'In attesa che l\'avversario accetti la rivincita…';
      el.rematchStatus.classList.remove('hidden');
    }
  }

  // --- Event wiring ---
  el.tabLocal.addEventListener('click', () => setMode('local'));
  el.tabRemote.addEventListener('click', () => setMode('remote'));
  el.btnStart.addEventListener('click', handleStartClick);

  el.btnCancelQueue.addEventListener('click', () => {
    lobby.cancelHostedRoom();
    showPhase('init');
  });

  el.btnStop.addEventListener('click', () => {
    if (state.phase !== 'game') return;
    if (state.mode === 'remote') {
      lobby.sendStop();
    }
    finishGame('manual');
  });

  el.btnRematch.addEventListener('click', handleRematchClick);
  el.btnReset.addEventListener('click', resetToInit);

  el.gridContainer.addEventListener('pointerdown', onBoardPointerDown);
  el.gridContainer.addEventListener('dragstart', (e) => e.preventDefault());

  window.addEventListener('resize', () => {
    if (state.phase === 'game') {
      const size = computeCellSize();
      el.gridContainer.style.setProperty('--cell-size', `${size}px`);
      el.gridContainer.style.gridTemplateColumns = `repeat(${state.dimY}, ${size}px)`;
    }
  });

  // Initial state
  setMode('local');
  showPhase('init');
})();
