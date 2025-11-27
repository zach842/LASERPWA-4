// Defender Pro DryFire Trainer - PWA
// Single-file main logic (imports modular-style inner objects for clarity)

const screens = {
  home: document.getElementById('home-screen'),
  game: document.getElementById('game-screen'),
  replay: document.getElementById('replay-screen'),
  history: document.getElementById('history-screen'),
};

const els = {
  camera: document.getElementById('camera'),
  overlay: document.getElementById('overlay'),
  countdownOverlay: document.getElementById('countdown-overlay'),
  replayCanvas: document.getElementById('replay-canvas'),

  btnBackHome: document.getElementById('back-home-btn'),
  btnHistoryBack: document.getElementById('history-back-btn'),
  btnViewHistory: document.getElementById('view-history-btn'),
  btnReplayBack: document.getElementById('replay-back-btn'),
  btnReplayPlay: document.getElementById('replay-play-btn'),

  btnCalibrate: document.getElementById('calibrate-btn'),
  btnStartRound: document.getElementById('start-round-btn'),
  btnStopRound: document.getElementById('stop-round-btn'),

  roundSizeSelect: document.getElementById('round-size-select'),
  distanceSelect: document.getElementById('distance-select'),

  gameTitle: document.getElementById('game-title'),
  gameStatus: document.getElementById('game-status'),

  statShots: document.getElementById('stat-shots'),
  statScore: document.getElementById('stat-score'),
  statBest: document.getElementById('stat-best'),
  statLast: document.getElementById('stat-last'),

  gameLog: document.getElementById('game-log'),
  replayLog: document.getElementById('replay-log'),
  replayMeta: document.getElementById('replay-meta'),
  historyList: document.getElementById('history-list'),
};

const MODES = {
  bullseye: { id: 'bullseye', label: 'Bullseye' },
  tic: { id: 'tic', label: 'Tic Tac Toe' },
  duel: { id: 'duel', label: 'Draw Duel' },
  intruder: { id: 'intruder', label: 'Intruder' },
};

let state = {
  currentMode: null,
  roundActive: false,
  roundHits: [],
  roundStartTime: 0,
  roundSize: 10,
  roundScore: 0,
  bestScore: null,
  distance: 5,
  calibration: {
    // Ratio based bounds (0-1). For now we assume target roughly centered.
    top: 0.05,
    bottom: 0.95,
    left: 0.05,
    right: 0.95,
  },
  lastFrameBrightness: null,
  spikeCooldown: 0,
  videoStream: null,
  detectionRunning: false,
  history: [], // loaded from localStorage
};

// --- Simple sound engine using Web Audio API ---
const Sound = (() => {
  let ctx;
  function getCtx() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    return ctx;
  }
  function beep(freq = 1000, dur = 0.12, type = 'square', gainVal = 0.2) {
    try {
      const ac = getCtx();
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.frequency.value = freq;
      osc.type = type;
      gain.gain.value = gainVal;
      osc.connect(gain).connect(ac.destination);
      const now = ac.currentTime;
      osc.start(now);
      osc.stop(now + dur);
    } catch (e) {
      console.warn('Audio error', e);
    }
  }
  function steelHit() { beep(900, 0.09, 'square', 0.3); beep(650, 0.12, 'sawtooth', 0.18); }
  function ticX() { beep(700, 0.08, 'triangle', 0.18); }
  function ticO() { beep(520, 0.09, 'triangle', 0.18); }
  function duelStart() { beep(350, 0.15, 'sawtooth', 0.25); }
  function intruderAlert() { beep(900, 0.2, 'square', 0.25); }
  return { beep, steelHit, ticX, ticO, duelStart, intruderAlert };
})();

// --- Screen helpers ---
function showScreen(key) {
  Object.values(screens).forEach(s => s.classList.remove('active'));
  screens[key].classList.add('active');
}

function logLine(text) {
  const p = document.createElement('div');
  p.textContent = text;
  els.gameLog.prepend(p);
}

function resetRoundStats() {
  state.roundHits = [];
  state.roundScore = 0;
  state.roundStartTime = 0;
  els.statShots.textContent = '0';
  els.statScore.textContent = '0';
  els.statLast.textContent = '–';
  els.gameLog.innerHTML = '';
}

function updateStatus(text) {
  els.gameStatus.textContent = text;
}

// --- Camera + detection ---
const Detection = (() => {
  const video = els.camera;
  const overlay = els.overlay;
  const ctx = overlay.getContext('2d');

  const procCanvas = document.createElement('canvas');
  const procCtx = procCanvas.getContext('2d');
  let rafId = null;

  const SPIKE_THRESHOLD = 18; // brightness delta
  const HSV_RED_MIN = { rMin: 150, diffGR: 40, diffBR: 40 };
  const MIN_RED_PIXELS = 20; // area threshold
  const COOLDOWN_FRAMES = 8;

  async function ensureStream() {
    if (state.videoStream) return;
    const constraints = {
      video: {
        width: { ideal: 640 },
        height: { ideal: 480 },
        facingMode: 'environment',
      },
      audio: false,
    };
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    state.videoStream = stream;
    video.srcObject = stream;
    await video.play();
    resizeCanvases();
  }

  function resizeCanvases() {
    const w = video.videoWidth || 640;
    const h = video.videoHeight || 480;
    overlay.width = w;
    overlay.height = h;
    procCanvas.width = 320;
    procCanvas.height = Math.round(h * (320 / w));
    els.replayCanvas.width = w;
    els.replayCanvas.height = h;
  }

  function start() {
    state.detectionRunning = true;
    state.lastFrameBrightness = null;
    state.spikeCooldown = 0;
    loop();
  }

  function stop() {
    state.detectionRunning = false;
    if (rafId) cancelAnimationFrame(rafId);
  }

  function loop() {
    if (!state.detectionRunning) return;
    rafId = requestAnimationFrame(loop);
    if (video.readyState < 2) return;

    const vw = video.videoWidth || 640;
    const vh = video.videoHeight || 480;
    overlay.width = vw;
    overlay.height = vh;
    ctx.clearRect(0,0,vw,vh);

    // Draw video frame into small processing canvas
    procCtx.drawImage(video, 0, 0, procCanvas.width, procCanvas.height);
    const frame = procCtx.getImageData(0, 0, procCanvas.width, procCanvas.height);
    const data = frame.data;
    let sumBrightness = 0;
    const step = 4; // 1 pixel
    for (let i = 0; i < data.length; i += step) {
      const r = data[i];
      const g = data[i+1];
      const b = data[i+2];
      const bright = (r + g + b) / 3;
      sumBrightness += bright;
    }
    const avgBrightness = sumBrightness / (data.length / 4);
    if (state.lastFrameBrightness == null) {
      state.lastFrameBrightness = avgBrightness;
      return;
    }

    const delta = avgBrightness - state.lastFrameBrightness;
    state.lastFrameBrightness = avgBrightness;

    if (state.spikeCooldown > 0) {
      state.spikeCooldown--;
      return;
    }

    if (delta < SPIKE_THRESHOLD) {
      return;
    }

    // Potential spike detected: look for red cluster
    let redCount = 0;
    let sumX = 0;
    let sumY = 0;
    const w = procCanvas.width;
    const h = procCanvas.height;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const r = data[idx];
        const g = data[idx+1];
        const b = data[idx+2];
        const bright = (r + g + b) / 3;
        if (
          r >= HSV_RED_MIN.rMin &&
          (r - g) >= HSV_RED_MIN.diffGR &&
          (r - b) >= HSV_RED_MIN.diffBR &&
          bright > 70
        ) {
          redCount++;
          sumX += x;
          sumY += y;
        }
      }
    }

    if (redCount >= MIN_RED_PIXELS) {
      state.spikeCooldown = COOLDOWN_FRAMES;
      const cx = sumX / redCount;
      const cy = sumY / redCount;
      const normX = cx / w;
      const normY = cy / h;
      handleHit(normX, normY);
    }
  }

  function drawHitMarker(normX, normY, color = '#ff4c75') {
    const w = overlay.width;
    const h = overlay.height;
    const x = normX * w;
    const y = normY * h;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, 14, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x-18, y);
    ctx.lineTo(x+18, y);
    ctx.moveTo(x, y-18);
    ctx.lineTo(x, y+18);
    ctx.stroke();
    ctx.restore();
  }

  function clearOverlay() {
    ctx.clearRect(0,0,overlay.width,overlay.height);
  }

  return { ensureStream, resizeCanvases, start, stop, drawHitMarker, clearOverlay };
})();

// --- Game-specific scoring helpers ---
function scoreBullseye(normX, normY) {
  const cx = 0.5;
  const cy = 0.5;
  const dx = normX - cx;
  const dy = normY - cy;
  const r = Math.sqrt(dx*dx + dy*dy);
  // simple ratios tuned for our paper design
  if (r <= 0.06) return 10;
  if (r <= 0.13) return 9;
  if (r <= 0.20) return 8;
  if (r <= 0.27) return 7;
  if (r <= 0.34) return 6;
  return 0;
}

function ticTacToeCell(normX, normY) {
  // ignore top 0.25 and bottom 0.05 as margins
  const yAdj = (normY - 0.25) / 0.7;
  const xAdj = (normX - 0.1) / 0.8;
  if (yAdj < 0 || yAdj > 1 || xAdj < 0 || xAdj > 1) return null;
  const row = Math.floor(yAdj * 3);
  const col = Math.floor(xAdj * 3);
  if (row < 0 || row > 2 || col < 0 || col > 2) return null;
  return { row, col, idx: row * 3 + col };
}

function duelSide(normX, normY) {
  // left vs right half, ignoring margins
  if (normY < 0.2 || normY > 0.9) return null;
  return normX < 0.5 ? 'P1' : 'P2';
}

function intruderHitRegion(normX, normY) {
  // Rough silhouette: circle head at top center; rectangle body below
  const cx = 0.5;
  const headCenterY = 0.22;
  const headR = 0.12;
  const dx = normX - cx;
  const dy = normY - headCenterY;
  const r = Math.sqrt(dx*dx + dy*dy);
  if (r <= headR) return 'HEAD';
  // body rect
  if (normX >= 0.2 && normX <= 0.8 && normY >= 0.3 && normY <= 0.85) {
    return 'BODY';
  }
  return null;
}

// --- Round + history management ---
function saveHistoryRound(round) {
  const existing = JSON.parse(localStorage.getItem('defender_rounds') || '[]');
  existing.unshift(round);
  localStorage.setItem('defender_rounds', JSON.stringify(existing));
  state.history = existing;
}

function loadHistory() {
  state.history = JSON.parse(localStorage.getItem('defender_rounds') || '[]');
}

function renderHistoryList() {
  els.historyList.innerHTML = '';
  if (!state.history.length) {
    const li = document.createElement('li');
    li.textContent = 'No rounds played yet.';
    li.style.color = '#8b9a95';
    els.historyList.appendChild(li);
    return;
  }
  state.history.forEach((r, idx) => {
    const li = document.createElement('li');
    li.className = 'history-item';
    const left = document.createElement('span');
    left.textContent = `${r.modeLabel} – ${r.shots} shots – Score ${r.totalScore}`;
    const right = document.createElement('span');
    right.className = 'meta';
    const date = new Date(r.startedAt);
    right.textContent = `${date.toLocaleDateString()} ${date.toLocaleTimeString()}`;
    li.appendChild(left);
    li.appendChild(right);
    li.addEventListener('click', () => {
      // load into replay
      showReplayForRound(r);
    });
    els.historyList.appendChild(li);
  });
}

// --- Countdown helper ---
function runCountdown(seconds = 3) {
  return new Promise((resolve) => {
    const el = els.countdownOverlay;
    el.classList.remove('hidden');
    let remaining = seconds;
    const tick = () => {
      if (remaining <= 0) {
        el.classList.add('hidden');
        resolve();
        return;
      }
      el.textContent = remaining;
      Sound.beep(800, 0.12);
      remaining -= 1;
      setTimeout(tick, 800);
    };
    tick();
  });
}

// --- HIT HANDLER (central entry) ---
function handleHit(normX, normY) {
  if (!state.roundActive) return;

  const t = performance.now() - state.roundStartTime;
  let info = { x: normX, y: normY, t, score: 0, meta: {} };

  if (state.currentMode === 'bullseye') {
    const s = scoreBullseye(normX, normY);
    info.score = s;
    state.roundScore += s;
    Sound.steelHit();
    Detection.drawHitMarker(normX, normY, '#ff4c75');
    logLine(`Hit at ${(t/1000).toFixed(2)}s – ${s} pts`);
  } else if (state.currentMode === 'tic') {
    // determine whose turn
    const currentPlayer = state.roundHits.filter(h => h.meta.player === 'P1' || h.meta.player === 'P2').length % 2 === 0 ? 'P1' : 'P2';
    const cell = ticTacToeCell(normX, normY);
    if (!cell) {
      logLine('Laser outside grid.');
      return;
    }
    if (!state.ticBoard) {
      state.ticBoard = Array(9).fill(null);
    }
    if (state.ticBoard[cell.idx]) {
      logLine('Cell already taken.');
      return;
    }
    state.ticBoard[cell.idx] = currentPlayer;
    info.meta.player = currentPlayer;
    info.meta.cell = cell;
    info.score = 0;
    if (currentPlayer === 'P1') Sound.ticX(); else Sound.ticO();
    Detection.drawHitMarker(normX, normY, currentPlayer === 'P1' ? '#4CAF50' : '#00bfff');
    logLine(`${currentPlayer} claimed cell (${cell.row+1},${cell.col+1})`);
    checkTicTacToeWin();
  } else if (state.currentMode === 'duel') {
    if (!state.duelFirstHit) {
      const side = duelSide(normX, normY);
      if (!side) {
        logLine('Laser outside duel boxes.');
        return;
      }
      state.duelFirstHit = { side, t };
      info.meta.side = side;
      Sound.steelHit();
      Detection.drawHitMarker(normX, normY, side === 'P1' ? '#4CAF50' : '#ffdd55');
      logLine(`${side} hit in ${(t/1000).toFixed(3)}s`);
      endRound('Duel finished');
    } else {
      return;
    }
  } else if (state.currentMode === 'intruder') {
    const region = intruderHitRegion(normX, normY);
    if (!region) {
      logLine('Miss – outside silhouette.');
      return;
    }
    info.meta.region = region;
    Sound.steelHit();
    Detection.drawHitMarker(normX, normY, '#ff4c75');
    logLine(`Hit ${region} in ${(t/1000).toFixed(3)}s`);
    endRound('Intruder neutralized.');
  }

  state.roundHits.push(info);
  els.statShots.textContent = String(state.roundHits.length);
  els.statScore.textContent = String(state.roundScore);
  els.statLast.textContent = `${info.score || '-'} pts`;

  // auto-stop if we reached shot count in some modes
  if (state.currentMode === 'bullseye') {
    if (state.roundHits.length >= state.roundSize) {
      endRound('Round complete.');
    }
  }
}

// Expose handleHit to detection loop
window.handleHit = handleHit;

// --- Tic Tac Toe win check ---
function checkTicTacToeWin() {
  const b = state.ticBoard;
  const lines = [
    [0,1,2],[3,4,5],[6,7,8],
    [0,3,6],[1,4,7],[2,5,8],
    [0,4,8],[2,4,6],
  ];
  for (const [a,b2,c] of lines) {
    if (b[a] && b[a] === b[b2] && b[a] === b[c]) {
      logLine(`${b[a]} wins!`);
      endRound(`${b[a]} wins.`);
      return;
    }
  }
  if (b.every(Boolean)) {
    logLine('Draw game.');
    endRound('Draw game.');
  }
}

// --- Replay ---
function showReplayForRound(round) {
  state.replayRound = round;
  showScreen('replay');
  els.replayMeta.textContent = `${round.modeLabel} • ${round.shots} shots • Score ${round.totalScore}`;
  els.replayLog.innerHTML = '';
  round.hits.forEach((h, idx) => {
    const div = document.createElement('div');
    div.textContent = `#${idx+1} @ ${(h.t/1000).toFixed(2)}s (${(h.x*100).toFixed(1)}%, ${(h.y*100).toFixed(1)}%) score ${h.score}`;
    els.replayLog.appendChild(div);
  });
  drawReplayFrame(round, -1);
}

function drawReplayFrame(round, upToIndex) {
  const ctx = els.replayCanvas.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0,0,els.replayCanvas.width,els.replayCanvas.height);
  // simple crosshair target approximation
  const w = els.replayCanvas.width;
  const h = els.replayCanvas.height;
  ctx.strokeStyle = '#555';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(w/2, 0); ctx.lineTo(w/2, h);
  ctx.moveTo(0, h/2); ctx.lineTo(w, h/2);
  ctx.stroke();
  // plot hits
  for (let i = 0; i <= upToIndex && i < round.hits.length; i++) {
    const hinfo = round.hits[i];
    const x = hinfo.x * w;
    const y = hinfo.y * h;
    ctx.strokeStyle = '#ff4c75';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, 9, 0, Math.PI*2);
    ctx.stroke();
  }
}

async function playReplay() {
  const round = state.replayRound;
  if (!round) return;
  const hits = round.hits.slice().sort((a,b)=>a.t-b.t);
  drawReplayFrame(round, -1);
  let idx = 0;
  const start = performance.now();
  function step() {
    if (idx >= hits.length) return;
    const elapsed = performance.now() - start;
    if (elapsed >= hits[idx].t) {
      drawReplayFrame(round, idx);
      Sound.steelHit();
      idx++;
    }
    if (idx < hits.length) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

// --- Round control ---
async function startRound() {
  if (state.roundActive) return;
  await Detection.ensureStream();
  Detection.resizeCanvases();
  resetRoundStats();
  state.roundSize = parseInt(els.roundSizeSelect.value, 10);
  state.distance = parseInt(els.distanceSelect.value, 10);
  state.roundActive = false;
  updateStatus('Countdown');
  await runCountdown(3);
  state.roundActive = true;
  state.roundStartTime = performance.now();
  updateStatus('Live');
  Detection.start();
  logLine(`Round started (${state.currentMode}, ${state.roundSize} shots).`);
}

function endRound(reason='Stopped') {
  if (!state.roundActive) return;
  state.roundActive = false;
  Detection.stop();
  updateStatus('Ended');
  logLine(`Round ended: ${reason}`);
  const totalScore = state.roundScore;
  if (state.bestScore == null || totalScore > state.bestScore) {
    state.bestScore = totalScore;
    els.statBest.textContent = String(totalScore);
  }
  const roundRecord = {
    id: Date.now(),
    mode: state.currentMode,
    modeLabel: MODES[state.currentMode].label,
    shots: state.roundHits.length,
    totalScore,
    distance: state.distance,
    roundSize: state.roundSize,
    startedAt: Date.now(),
    hits: state.roundHits,
  };
  saveHistoryRound(roundRecord);
  // show replay screen
  showReplayForRound(roundRecord);
}

// --- Calibration (ratio-based stub for now) ---
function calibrateTarget() {
  // For now we simply log and reset calibration to defaults.
  state.calibration = { top:0.05,bottom:0.95,left:0.05,right:0.95 };
  logLine('Calibration reset to default ratios. (Future: add UI handles)');
}

// --- Event wiring ---
function setupEvents() {
  // cards
  document.querySelectorAll('.mode-card').forEach(card => {
    card.addEventListener('click', () => {
      const mode = card.dataset.mode;
      state.currentMode = mode;
      els.gameTitle.textContent = MODES[mode].label;
      updateStatus('Idle');
      resetRoundStats();
      state.ticBoard = null;
      state.duelFirstHit = null;
      Detection.clearOverlay();
      showScreen('game');
    });
  });

  els.btnBackHome.addEventListener('click', () => {
    Detection.stop();
    state.roundActive = false;
    updateStatus('Idle');
    showScreen('home');
  });

  els.btnHistoryBack.addEventListener('click', () => {
    showScreen('home');
  });

  els.btnViewHistory.addEventListener('click', () => {
    loadHistory();
    renderHistoryList();
    showScreen('history');
  });

  els.btnReplayBack.addEventListener('click', () => {
    showScreen('home');
  });

  els.btnReplayPlay.addEventListener('click', () => {
    playReplay();
  });

  els.btnCalibrate.addEventListener('click', () => {
    calibrateTarget();
  });

  els.btnStartRound.addEventListener('click', () => {
    startRound();
  });

  els.btnStopRound.addEventListener('click', () => {
    endRound('Stopped by user.');
  });

  window.addEventListener('resize', () => {
    Detection.resizeCanvases();
  });
}

// --- PWA registration ---
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('service-worker.js').catch(console.error);
  });
}

// init
setupEvents();
loadHistory();
