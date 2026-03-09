/**
 * TAPE DAW — script.js  (v4 — Full Project Persistence)
 *
 * IndexedDB stores:
 *   "recordings" — audio blobs + metadata (id, name, mimeType, blob, duration, createdAt, size)
 *   "projects"   — project documents (id, name, savedAt, pxPerSec, playheadPos, eq{}, tracks[], clips[])
 *
 * Persistence strategy:
 *   - Clips reference recordings by recId (never store blobs in project doc)
 *   - On load: fetch all recordings first, build a recId→blob map, then restore timeline
 *   - Autosave: debounced 800 ms after any mutating action
 *   - "Current project" id stored in project doc itself; boot picks the most-recently-saved one
 */

'use strict';

/* ═══════════════════════════════════════════════════
   CONSTANTS
═══════════════════════════════════════════════════ */
const TRACK_COLORS = ['#f0a030','#30a8f0','#a855f7','#30c870','#f06060','#f0d030','#40d4d4','#ff7070'];
const DB_NAME      = 'TapeDawDB_v3';
const DB_VER       = 1;
const STORE_RECS   = 'recordings';
const STORE_PROJ   = 'projects';
const RESIZE_ZONE  = 10;   // px edge zone = resize cursor
const MIN_CLIP_W   = 8;    // px
const SNAP_SEC     = 0.1;  // timeline snap grid in seconds
const AUTOSAVE_MS  = 800;  // debounce delay

/* ═══════════════════════════════════════════════════
   APPLICATION STATE
═══════════════════════════════════════════════════ */
const ST = {
  /* Project */
  projectId:    null,
  projectName:  'Untitled Project',

  /* Tracks & Clips */
  tracks:       [],
  selClipId:    null,

  /* Timeline zoom */
  pxPerSec:     80,

  /* Playback */
  isPlaying:    false,
  playCtx:      null,
  playStart:    0,
  playOffset:   0,
  playheadPos:  0,
  playAnimId:   null,
  activeSrcs:   [],

  /* EQ */
  eqBassGain:   0,
  eqMidGain:    0,
  eqTrebleGain: 0,
  eqEnabled:    true,

  /* Recording */
  isRecording:  false,
  micStream:    null,
  mediaRec:     null,
  recChunks:    [],
  recStart:     0,
  recTimerIv:   null,

  /* Library */
  recordings:   [],
  recCounter:   0,
  libAudio:     null,
  libPlayId:    null,
  libURL:       null,
};

/* Flat clip map for O(1) lookup — clipId → clip object */
const clips = new Map();

/* Peak cache — clipId → Float32Array (persists across re-renders) */
const peakCache = new Map();

/* Autosave debounce handle */
let _autosaveTimer = null;

/* ═══════════════════════════════════════════════════
   DOM REFERENCES
═══════════════════════════════════════════════════ */
const $ = id => document.getElementById(id);

const projReel       = $('projReel');
const projNameInput  = $('projNameInput');
const saveDot        = $('saveDot');
const saveLabel      = $('saveLabel');
const btnSaveProject = $('btnSaveProject');
const btnOpenProjects= $('btnOpenProjects');
const btnNewProject  = $('btnNewProject');

const btnRec        = $('btnRec');
const btnStop       = $('btnStop');
const btnPlay       = $('btnPlay');
const btnRewind     = $('btnRewind');
const btnAddTrack   = $('btnAddTrack');
const btnZoomIn     = $('btnZoomIn');
const btnZoomOut    = $('btnZoomOut');
const btnDuplicate  = $('btnDuplicate');
const btnDelete     = $('btnDelete');
const btnExportWAV  = $('btnExportWAV');
const btnExportMP3  = $('btnExportMP3');
const btnTheme      = $('btnTheme');
const clockMain     = $('clockMain');
const clockRec      = $('clockRec');
const channelStrips = $('channelStrips');
const eqEnabled     = $('eqEnabled');
const eqBass        = $('eqBass');
const eqMid         = $('eqMid');
const eqTreble      = $('eqTreble');
const eqBassVal     = $('eqBassVal');
const eqMidVal      = $('eqMidVal');
const eqTrebleVal   = $('eqTrebleVal');
const eqCurveCanvas = $('eqCurveCanvas');
const rulerCanvas   = $('rulerCanvas');
const rulerPlayhead = $('rulerPlayhead');
const lanesScroll   = $('lanesScroll');
const lanesInner    = $('lanesInner');
const playheadLine  = $('playheadLine');
const dropIndicator = $('dropIndicator');
const libList       = $('libList');
const libEmpty      = $('libEmpty');
const libCount      = $('libCount');
const libToggle     = $('libToggle');
const librarySection= $('librarySection');
const libHeader     = $('libHeader');
const toastEl       = $('toast');
const exportOverlay = $('exportOverlay');
const exportStatus  = $('exportStatus');
const exportBar     = $('exportBar');

/* Modal elements */
const projModal         = $('projModal');
const projModalClose    = $('projModalClose');
const projModalCancel   = $('projModalCancel');
const projList          = $('projList');
const projListEmpty     = $('projListEmpty');
const btnDeleteAllProjects = $('btnDeleteAllProjects');
const newProjModal      = $('newProjModal');
const newProjModalClose = $('newProjModalClose');
const newProjCancel     = $('newProjCancel');
const newProjConfirm    = $('newProjConfirm');
const newProjNameInput  = $('newProjNameInput');

/* ═══════════════════════════════════════════════════
   INDEXEDDB
═══════════════════════════════════════════════════ */
let db = null;

async function openDB() {
  return new Promise((res, rej) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = e => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains(STORE_RECS))
        d.createObjectStore(STORE_RECS, { keyPath: 'id' });
      if (!d.objectStoreNames.contains(STORE_PROJ))
        d.createObjectStore(STORE_PROJ, { keyPath: 'id' });
    };
    req.onsuccess = e => { db = e.target.result; res(); };
    req.onerror   = e => rej(e.target.error);
  });
}

function dbTx(storeName, mode, fn) {
  if (!db) return Promise.resolve(null);
  return new Promise((res, rej) => {
    const tx    = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req   = fn(store);
    if (req) {
      req.onsuccess = e => res(e.target.result);
      req.onerror   = e => rej(e.target.error);
    } else {
      tx.oncomplete = () => res(null);
      tx.onerror    = e => rej(e.target.error);
    }
  });
}

const dbPutRec    = rec  => dbTx(STORE_RECS, 'readwrite', s => s.put(rec));
const dbDelRec    = id   => dbTx(STORE_RECS, 'readwrite', s => s.delete(id));
const dbGetAllRecs= ()   => dbTx(STORE_RECS, 'readonly',  s => s.getAll());
const dbPutProj   = proj => dbTx(STORE_PROJ, 'readwrite', s => s.put(proj));
const dbDelProj   = id   => dbTx(STORE_PROJ, 'readwrite', s => s.delete(id));
const dbGetAllProj= ()   => dbTx(STORE_PROJ, 'readonly',  s => s.getAll());

/* ═══════════════════════════════════════════════════
   SHARED AUDIO CONTEXT
═══════════════════════════════════════════════════ */
let _actx = null;
function getActx() {
  if (!_actx || _actx.state === 'closed')
    _actx = new (window.AudioContext || window.webkitAudioContext)();
  if (_actx.state === 'suspended') _actx.resume();
  return _actx;
}

/* ═══════════════════════════════════════════════════
   PROJECT PERSISTENCE — SAVE
═══════════════════════════════════════════════════ */

/** Serialize the full project state (no blobs — use recId refs) */
function buildProjectDoc() {
  const trackDocs = ST.tracks.map(t => ({
    id:     t.id,
    name:   t.name,
    color:  t.color,
    vol:    t.vol,
    muted:  t.muted,
    soloed: t.soloed,
    armed:  t.armed,
    clips:  t.clips.map(c => ({
      id:        c.id,
      recId:     c.recId,
      label:     c.label,
      startSec:  c.startSec,
      duration:  c.duration,
      trimStart: c.trimStart,
      trimEnd:   c.trimEnd,
      vol:       c.vol,
      fadeIn:    c.fadeIn,
      fadeOut:   c.fadeOut,
    })),
  }));

  return {
    id:          ST.projectId,
    name:        ST.projectName,
    savedAt:     new Date().toISOString(),
    pxPerSec:    ST.pxPerSec,
    playheadPos: ST.playheadPos,
    eq: {
      enabled: ST.eqEnabled,
      bass:    ST.eqBassGain,
      mid:     ST.eqMidGain,
      treble:  ST.eqTrebleGain,
    },
    tracks: trackDocs,
  };
}

async function saveProject(silent = false) {
  setSaveStatus('saving');
  try {
    const doc = buildProjectDoc();
    await dbPutProj(doc);
    setSaveStatus('saved');
    if (!silent) toast('Project saved', 'ok');
  } catch (e) {
    console.error('Save error:', e);
    setSaveStatus('unsaved');
    if (!silent) toast('Save failed', 'err');
  }
}

/** Debounced autosave — call after any state-mutating action */
function autosave() {
  setSaveStatus('unsaved');
  clearTimeout(_autosaveTimer);
  _autosaveTimer = setTimeout(() => saveProject(true), AUTOSAVE_MS);
}

function setSaveStatus(state) {
  saveDot.className   = `save-dot ${state}`;
  saveLabel.className = `save-label ${state}`;
  saveLabel.textContent = { saving:'saving…', saved:'saved', unsaved:'unsaved' }[state] || state;
}

/* ═══════════════════════════════════════════════════
   PROJECT PERSISTENCE — LOAD
═══════════════════════════════════════════════════ */

/** Load a project document, restoring all tracks and clips */
async function loadProject(projDoc) {
  stopPlay();

  // Build recId → recording map from already-loaded ST.recordings
  const recMap = new Map(ST.recordings.map(r => [r.id, r]));

  // Tear down existing UI
  channelStrips.innerHTML = '';
  lanesInner.innerHTML = '';
  // Re-add persistent overlay elements
  lanesInner.appendChild(playheadLine);
  lanesInner.appendChild(dropIndicator);

  ST.tracks    = [];
  ST.selClipId = null;
  clips.clear();
  // Keep peakCache — blobs don't change, saves re-decode on load

  // Restore project metadata
  ST.projectId   = projDoc.id;
  ST.projectName = projDoc.name;
  ST.pxPerSec    = projDoc.pxPerSec    || 80;
  ST.playheadPos = projDoc.playheadPos || 0;
  projNameInput.value = projDoc.name;

  // Restore EQ
  if (projDoc.eq) {
    ST.eqEnabled    = projDoc.eq.enabled !== false;
    ST.eqBassGain   = projDoc.eq.bass   || 0;
    ST.eqMidGain    = projDoc.eq.mid    || 0;
    ST.eqTrebleGain = projDoc.eq.treble || 0;

    eqEnabled.checked = ST.eqEnabled;
    eqBass.value      = ST.eqBassGain;
    eqMid.value       = ST.eqMidGain;
    eqTreble.value    = ST.eqTrebleGain;
    eqBassVal.textContent   = fmtDb(ST.eqBassGain);
    eqMidVal.textContent    = fmtDb(ST.eqMidGain);
    eqTrebleVal.textContent = fmtDb(ST.eqTrebleGain);
  }

  // Restore tracks and clips
  let anyClips = false;
  for (const td of (projDoc.tracks || [])) {
    const track = {
      id:     td.id,
      name:   td.name,
      color:  td.color,
      vol:    td.vol   !== undefined ? td.vol   : 1,
      muted:  td.muted  || false,
      soloed: td.soloed || false,
      armed:  td.armed  || false,
      clips:  [],
    };
    ST.tracks.push(track);
    buildChannelStrip(track);
    buildLane(track);

    for (const cd of (td.clips || [])) {
      const rec = recMap.get(cd.recId);
      if (!rec) {
        console.warn(`Clip ${cd.id} references missing recording ${cd.recId} — skipping`);
        continue;
      }
      const clip = {
        id:        cd.id,
        trackId:   track.id,
        recId:     cd.recId,
        blob:      rec.blob,
        label:     cd.label,
        duration:  cd.duration,
        startSec:  cd.startSec,
        trimStart: cd.trimStart !== undefined ? cd.trimStart : 0,
        trimEnd:   cd.trimEnd   !== undefined ? cd.trimEnd   : 1,
        vol:       cd.vol       !== undefined ? cd.vol       : 1,
        fadeIn:    cd.fadeIn    || 0,
        fadeOut:   cd.fadeOut   || 0,
      };
      clips.set(clip.id, clip);
      track.clips.push(clip);
      renderClip(clip);
      anyClips = true;
    }
  }

  if (ST.tracks.length === 0) {
    // Fallback: always have at least one track
    addTrack('Track 1');
    addTrack('Track 2');
    addTrack('Track 3');
  }

  refreshArmUI();
  if (!ST.tracks.find(t => t.armed)) armTrack(ST.tracks[0]?.id);

  setPlayhead(ST.playheadPos);
  renderRuler();
  drawEQCurve();
  redrawAllWaveforms();

  if (anyClips) enablePlaybackBtns();
  setSaveStatus('saved');
}

/* ═══════════════════════════════════════════════════
   PROJECT MANAGER UI
═══════════════════════════════════════════════════ */
async function openProjectModal() {
  projModal.classList.remove('hidden');
  await refreshProjectList();
}

function closeProjectModal() {
  projModal.classList.add('hidden');
}

async function refreshProjectList() {
  projList.innerHTML = '';
  let allProjects = [];
  try { allProjects = (await dbGetAllProj()) || []; } catch(e) {}
  allProjects.sort((a, b) => new Date(b.savedAt) - new Date(a.savedAt));

  if (!allProjects.length) {
    projList.appendChild(projListEmpty);
    return;
  }

  for (const p of allProjects) {
    const isCurrent = p.id === ST.projectId;
    const li        = document.createElement('li');
    li.className    = `proj-list-row${isCurrent ? ' is-current' : ''}`;

    const trackCount = (p.tracks || []).length;
    const clipCount  = (p.tracks || []).reduce((s, t) => s + (t.clips || []).length, 0);
    const savedAt    = new Date(p.savedAt);

    li.innerHTML = `
      <span class="plr-icon">🎛</span>
      <div class="plr-info">
        <div class="plr-name">${esc(p.name)}</div>
        <div class="plr-meta">${fmtDateShort(savedAt)} · ${trackCount} track${trackCount !== 1 ? 's' : ''} · ${clipCount} clip${clipCount !== 1 ? 's' : ''}</div>
      </div>
      ${isCurrent ? '<span class="plr-badge">CURRENT</span>' : ''}
      <button class="plr-del" data-pid="${p.id}" title="Delete this project">✕</button>
    `;

    // Load on row click (but not delete button)
    li.addEventListener('click', async e => {
      if (e.target.classList.contains('plr-del')) return;
      closeProjectModal();
      await loadProjectById(p.id);
    });

    li.querySelector('.plr-del').addEventListener('click', async e => {
      e.stopPropagation();
      if (!confirm(`Delete project "${p.name}"? This cannot be undone.`)) return;
      await dbDelProj(p.id);
      toast(`Deleted "${p.name}"`);
      await refreshProjectList();
    });

    projList.appendChild(li);
  }
}

async function loadProjectById(id) {
  let doc = null;
  try {
    doc = await dbTx(STORE_PROJ, 'readonly', s => s.get(id));
  } catch(e) {}
  if (!doc) { toast('Project not found', 'err'); return; }
  await loadProject(doc);
  toast(`Loaded "${doc.name}"`, 'ok');
}

/* New project */
function openNewProjectModal() {
  newProjNameInput.value = 'Untitled Project';
  newProjModal.classList.remove('hidden');
  setTimeout(() => { newProjNameInput.focus(); newProjNameInput.select(); }, 60);
}
function closeNewProjectModal() { newProjModal.classList.add('hidden'); }

async function createNewProject() {
  const name   = newProjNameInput.value.trim() || 'Untitled Project';
  closeNewProjectModal();

  // Create a blank project document
  const newDoc = {
    id:          `proj_${Date.now()}_${rndStr()}`,
    name,
    savedAt:     new Date().toISOString(),
    pxPerSec:    80,
    playheadPos: 0,
    eq:          { enabled: true, bass: 0, mid: 0, treble: 0 },
    tracks:      [
      { id: `t${rndStr()}`, name: 'Track 1', color: TRACK_COLORS[0], vol:1, muted:false, soloed:false, armed:true,  clips:[] },
      { id: `t${rndStr()}`, name: 'Track 2', color: TRACK_COLORS[1], vol:1, muted:false, soloed:false, armed:false, clips:[] },
      { id: `t${rndStr()}`, name: 'Track 3', color: TRACK_COLORS[2], vol:1, muted:false, soloed:false, armed:false, clips:[] },
    ],
  };

  await loadProject(newDoc);
  await saveProject(true);
  toast(`New project "${name}" created`, 'ok');
}

/* ═══════════════════════════════════════════════════
   TRACK MANAGEMENT
═══════════════════════════════════════════════════ */
function colorForIndex(i) { return TRACK_COLORS[i % TRACK_COLORS.length]; }

function addTrack(name) {
  const idx   = ST.tracks.length;
  const id    = `t${Date.now()}${rndStr()}`;
  const color = colorForIndex(idx);
  const track = {
    id, color,
    name:   name || `Track ${idx + 1}`,
    vol:    1, muted: false, soloed: false, armed: true,
    clips:  [],
  };
  ST.tracks.forEach(t => { t.armed = false; });
  ST.tracks.push(track);
  buildChannelStrip(track);
  buildLane(track);
  refreshArmUI();
  renderRuler();
  autosave();
  return track;
}

function buildChannelStrip(t) {
  const div = document.createElement('div');
  div.className = `channel-strip${t.armed ? ' armed' : ''}`;
  div.id        = `cs-${t.id}`;
  div.style.setProperty('--track-color', t.color);
  div.title     = 'Click to arm for recording';

  div.innerHTML = `
    <div class="cs-top">
      <span class="cs-dot"></span>
      <input class="cs-name" type="text" value="${esc(t.name)}" maxlength="26" spellcheck="false" data-tid="${t.id}"/>
      <button class="cs-del" data-tid="${t.id}" title="Delete track">✕</button>
    </div>
    <div class="cs-btns">
      <button class="cs-btn${t.muted  ? ' muted'  : ''}" data-act="mute"  data-tid="${t.id}">M</button>
      <button class="cs-btn${t.soloed ? ' soloed' : ''}" data-act="solo"  data-tid="${t.id}">S</button>
      <button class="cs-btn${t.armed  ? ' rec-armed':''}" data-act="arm"  data-tid="${t.id}">●</button>
    </div>
    <div class="cs-vol">
      <span class="cs-vol-lbl">VOL</span>
      <input type="range" class="cs-vol-sl" min="0" max="150" value="${Math.round(t.vol*100)}" data-tid="${t.id}"/>
      <span class="cs-vol-val" id="cvv-${t.id}">${Math.round(t.vol*100)}%</span>
    </div>`;

  div.querySelector('.cs-name').addEventListener('change', e => {
    const tr = findTrack(e.target.dataset.tid);
    if (tr) { tr.name = e.target.value.trim() || tr.name; autosave(); }
  });
  div.querySelector('.cs-del').addEventListener('click', e => {
    e.stopPropagation(); deleteTrack(e.target.dataset.tid);
  });
  div.querySelectorAll('.cs-btn').forEach(b => b.addEventListener('click', e => {
    e.stopPropagation();
    const tr = findTrack(e.target.dataset.tid);
    if (!tr) return;
    if (e.target.dataset.act === 'mute')  { tr.muted  = !tr.muted;  e.target.classList.toggle('muted',  tr.muted);  autosave(); }
    if (e.target.dataset.act === 'solo')  { tr.soloed = !tr.soloed; e.target.classList.toggle('soloed', tr.soloed); autosave(); }
    if (e.target.dataset.act === 'arm')   { armTrack(tr.id); }
  }));
  div.querySelector('.cs-vol-sl').addEventListener('input', e => {
    const tr = findTrack(e.target.dataset.tid);
    if (!tr) return;
    tr.vol = e.target.value / 100;
    const vv = $(`cvv-${tr.id}`); if (vv) vv.textContent = e.target.value + '%';
    autosave(); // autosave on volume change
  });
  div.addEventListener('click', () => armTrack(t.id));
  channelStrips.appendChild(div);
}

function buildLane(t) {
  const div       = document.createElement('div');
  div.className   = 'track-lane';
  div.id          = `lane-${t.id}`;
  div.dataset.tid = t.id;

  div.addEventListener('pointerdown', e => {
    if (e.target !== div) return;
    const rect = div.getBoundingClientRect();
    setPlayhead(Math.max(0, snapSec((e.clientX - rect.left) / ST.pxPerSec)));
  });
  div.addEventListener('dragover', e => {
    e.preventDefault(); div.classList.add('drag-over'); positionDropIndicator(div);
  });
  div.addEventListener('dragleave', () => {
    div.classList.remove('drag-over'); dropIndicator.style.display = 'none';
  });
  div.addEventListener('drop', e => {
    e.preventDefault(); div.classList.remove('drag-over'); dropIndicator.style.display = 'none';
    const cid = e.dataTransfer?.getData('clipId');
    if (cid) moveClipToTrack(cid, t.id);
  });

  lanesInner.appendChild(div);
  t.lane = div;
}

function armTrack(id) {
  ST.tracks.forEach(t => { t.armed = (t.id === id); refreshCSArm(t); });
}
function refreshCSArm(t) {
  const cs = $(`cs-${t.id}`); if (!cs) return;
  cs.classList.toggle('armed', t.armed);
  cs.querySelector('[data-act="arm"]').classList.toggle('rec-armed', t.armed);
}
function refreshArmUI() { ST.tracks.forEach(refreshCSArm); }

function deleteTrack(id) {
  if (ST.tracks.length <= 1) { toast('Need at least one track', 'err'); return; }
  const t = findTrack(id); if (!t) return;
  [...t.clips].forEach(c => removeClipFromDOM(c.id));
  t.clips = [];
  ST.tracks = ST.tracks.filter(x => x.id !== id);
  $(`cs-${id}`)?.remove();
  $(`lane-${id}`)?.remove();
  if (!ST.tracks.find(t => t.armed)) armTrack(ST.tracks[0]?.id);
  autosave();
}

function findTrack(id)  { return ST.tracks.find(t => t.id === id); }
function activeTrack()  { return ST.tracks.find(t => t.armed) || ST.tracks[0]; }
function anySoloed()    { return ST.tracks.some(t => t.soloed); }

/* ═══════════════════════════════════════════════════
   CLIP MANAGEMENT
═══════════════════════════════════════════════════ */
function createClip(trackId, blob, duration, label, startSec = 0, recId = null) {
  const id   = `c${Date.now()}${rndStr()}`;
  const clip = {
    id, trackId, blob, duration, recId,
    label:     label || 'Clip',
    startSec,
    trimStart: 0,
    trimEnd:   1,
    vol:       1,
    fadeIn:    0,
    fadeOut:   0,
  };
  clips.set(id, clip);
  const t = findTrack(trackId);
  if (t) t.clips.push(clip);
  renderClip(clip);
  enablePlaybackBtns();
  return clip;
}

function renderClip(clip) {
  $(`clip-${clip.id}`)?.remove();
  const t = findTrack(clip.trackId);
  if (!t || !t.lane) return;

  const visDur = clip.duration * (clip.trimEnd - clip.trimStart);
  const leftPx = clip.startSec * ST.pxPerSec;
  const wPx    = Math.max(MIN_CLIP_W, visDur * ST.pxPerSec);
  const color  = t.color;

  const div = document.createElement('div');
  div.className      = 'audio-clip';
  div.id             = `clip-${clip.id}`;
  div.dataset.clipId = clip.id;
  div.style.cssText  = `left:${leftPx}px;width:${wPx}px;background:${hexRgba(color,.22)};border-color:${hexRgba(color,.38)};`;
  div.draggable      = true;

  const waveCanvas    = document.createElement('canvas');
  waveCanvas.className= 'clip-wave';
  waveCanvas.id       = `cw-${clip.id}`;

  const lbl           = document.createElement('div');
  lbl.className       = 'clip-label';
  lbl.textContent     = clip.label;

  const rL            = document.createElement('div');
  rL.className        = 'clip-resize clip-resize-l';
  rL.dataset.side     = 'left';

  const rR            = document.createElement('div');
  rR.className        = 'clip-resize clip-resize-r';
  rR.dataset.side     = 'right';

  div.append(waveCanvas, lbl, rL, rR);
  t.lane.appendChild(div);

  div.addEventListener('pointerdown', e => {
    if (e.target.classList.contains('clip-resize')) return;
    selectClip(clip.id);
  });
  div.addEventListener('dragstart', e => {
    e.dataTransfer.setData('clipId', clip.id);
    e.dataTransfer.effectAllowed = 'move';
    div.classList.add('dragging');
  });
  div.addEventListener('dragend', () => div.classList.remove('dragging'));

  setupClipPointerDrag(div, clip);
  requestAnimationFrame(() => drawClipWaveform(clip, waveCanvas, color));
}

function setupClipPointerDrag(div, clip) {
  div.addEventListener('pointerdown', e => {
    if (e.target.classList.contains('clip-resize')) {
      e.stopPropagation();
      setupResizeDrag(e, clip, e.target.dataset.side);
      return;
    }
    const rect   = div.getBoundingClientRect();
    const relX   = e.clientX - rect.left;
    if (relX < RESIZE_ZONE) { setupResizeDrag(e, clip, 'left');  return; }
    if (relX > rect.width - RESIZE_ZONE) { setupResizeDrag(e, clip, 'right'); return; }

    selectClip(clip.id);
    e.preventDefault();
    const state = { startX: e.clientX, origStart: clip.startSec };
    div.setPointerCapture(e.pointerId);
    div.classList.add('dragging');

    function onMove(ev) {
      const newSec  = Math.max(0, snapSec(state.origStart + (ev.clientX - state.startX) / ST.pxPerSec));
      clip.startSec = newSec;
      div.style.left= (newSec * ST.pxPerSec) + 'px';
    }
    function onUp() {
      div.classList.remove('dragging');
      div.removeEventListener('pointermove', onMove);
      div.removeEventListener('pointerup',   onUp);
      div.removeEventListener('pointercancel', onUp);
      autosave(); // autosave after move
    }
    div.addEventListener('pointermove', onMove);
    div.addEventListener('pointerup',   onUp);
    div.addEventListener('pointercancel', onUp);
  });
}

function setupResizeDrag(e, clip, side) {
  e.preventDefault();
  const div      = $(`clip-${clip.id}`);
  const origL    = clip.trimStart;
  const origR    = clip.trimEnd;
  const origStart= clip.startSec;
  const startX   = e.clientX;
  const fullDur  = clip.duration;

  div.setPointerCapture(e.pointerId);
  div.classList.add('dragging');

  function onMove(ev) {
    const dSec = (ev.clientX - startX) / ST.pxPerSec;
    if (side === 'left') {
      const dFrac    = dSec / fullDur;
      const newTS    = Math.max(0, Math.min(origL + dFrac, origR - 0.01));
      clip.trimStart = newTS;
      clip.startSec  = Math.max(0, origStart + (newTS - origL) * fullDur);
    } else {
      const dFrac  = dSec / fullDur;
      clip.trimEnd = Math.min(1, Math.max(origR + dFrac, origL + 0.01));
    }
    const visDur     = clip.duration * (clip.trimEnd - clip.trimStart);
    div.style.left   = (clip.startSec * ST.pxPerSec) + 'px';
    div.style.width  = Math.max(MIN_CLIP_W, visDur * ST.pxPerSec) + 'px';
    const cw = $(`cw-${clip.id}`);
    const t  = findTrack(clip.trackId);
    if (cw && t) requestAnimationFrame(() => drawClipWaveform(clip, cw, t.color));
  }
  function onUp() {
    div.classList.remove('dragging');
    div.removeEventListener('pointermove', onMove);
    div.removeEventListener('pointerup',   onUp);
    div.removeEventListener('pointercancel', onUp);
    autosave(); // autosave after trim
  }
  div.addEventListener('pointermove', onMove);
  div.addEventListener('pointerup',   onUp);
  div.addEventListener('pointercancel', onUp);
}

function moveClipToTrack(clipId, newTrackId) {
  const clip = clips.get(clipId);
  const oldT = findTrack(clip.trackId);
  const newT = findTrack(newTrackId);
  if (!clip || !oldT || !newT || oldT.id === newT.id) return;
  oldT.clips   = oldT.clips.filter(c => c.id !== clipId);
  clip.trackId = newTrackId;
  newT.clips.push(clip);
  $(`clip-${clipId}`)?.remove();
  renderClip(clip);
  selectClip(clipId);
  toast(`Moved to ${newT.name}`, 'ok');
  autosave();
}

function selectClip(id) {
  if (ST.selClipId) $(`clip-${ST.selClipId}`)?.classList.remove('selected');
  ST.selClipId = id;
  const el = $(`clip-${id}`);
  if (el) el.classList.add('selected');
  const has = id && clips.has(id);
  btnDuplicate.disabled = !has;
  btnDelete.disabled    = !has;
}

function removeClipFromDOM(id) {
  $(`clip-${id}`)?.remove();
  clips.delete(id);
  peakCache.delete(id);
}

function duplicateSelectedClip() {
  const c = clips.get(ST.selClipId); if (!c) return;
  const visDur = c.duration * (c.trimEnd - c.trimStart);
  const nc = createClip(c.trackId, c.blob, c.duration, c.label + ' (copy)',
    c.startSec + visDur + 0.05, c.recId);
  nc.trimStart = c.trimStart; nc.trimEnd = c.trimEnd;
  nc.vol = c.vol; nc.fadeIn = c.fadeIn; nc.fadeOut = c.fadeOut;
  selectClip(nc.id);
  toast('Clip duplicated', 'ok');
  autosave();
}

function deleteSelectedClip() {
  const c = clips.get(ST.selClipId); if (!c) return;
  const t = findTrack(c.trackId);
  if (t) t.clips = t.clips.filter(x => x.id !== c.id);
  removeClipFromDOM(ST.selClipId);
  ST.selClipId = null;
  btnDuplicate.disabled = true;
  btnDelete.disabled    = true;
  toast('Clip deleted');
  autosave();
}

/* ═══════════════════════════════════════════════════
   WAVEFORM DRAWING
═══════════════════════════════════════════════════ */
async function drawClipWaveform(clip, canvas, color) {
  if (!clip.blob) return;
  const w = Math.max(1, canvas.offsetWidth  || parseInt($(`clip-${clip.id}`)?.style.width) || 60);
  const h = Math.max(1, canvas.offsetHeight || 64);
  canvas.width  = w;
  canvas.height = h;

  const ctx   = canvas.getContext('2d');
  const peaks = await getPeaks(clip.blob, w, clip.id);
  if (!peaks) { ctx.clearRect(0,0,w,h); return; }

  const sIdx = Math.floor(peaks.length * clip.trimStart);
  const eIdx = Math.ceil( peaks.length * clip.trimEnd);
  const vis  = peaks.slice(sIdx, eIdx);

  ctx.clearRect(0, 0, w, h);
  const grd = ctx.createLinearGradient(0, 0, 0, h);
  grd.addColorStop(0,   hexRgba(color, .55));
  grd.addColorStop(0.5, hexRgba(color, .75));
  grd.addColorStop(1,   hexRgba(color, .55));

  const mid = h / 2;
  ctx.strokeStyle = grd;
  ctx.lineWidth   = 1;
  vis.forEach((v, i) => {
    const x   = (i / Math.max(vis.length - 1, 1)) * w;
    const amp = v * mid * .9;
    ctx.beginPath();
    ctx.moveTo(x + .5, mid - amp);
    ctx.lineTo(x + .5, mid + amp);
    ctx.stroke();
  });
}

async function getPeaks(blob, bins, cacheKey) {
  if (peakCache.has(cacheKey)) return peakCache.get(cacheKey);
  try {
    const ab   = await blob.arrayBuffer();
    const actx = new (window.AudioContext || window.webkitAudioContext)();
    const buf  = await actx.decodeAudioData(ab);
    actx.close();
    const data = buf.getChannelData(0);
    const sz   = Math.floor(data.length / bins);
    const out  = new Float32Array(bins);
    for (let b = 0; b < bins; b++) {
      let mx = 0;
      for (let i = b * sz; i < Math.min((b+1)*sz, data.length); i++) {
        const v = Math.abs(data[i]); if (v > mx) mx = v;
      }
      out[b] = mx;
    }
    peakCache.set(cacheKey, out);
    return out;
  } catch(e) { console.warn('Peak error:', e); return null; }
}

/* ═══════════════════════════════════════════════════
   RULER
═══════════════════════════════════════════════════ */
function renderRuler() {
  const wrap  = $('rulerWrap');
  const w     = wrap.clientWidth || 800;
  const h     = 28;
  rulerCanvas.width  = w;
  rulerCanvas.height = h;

  const ctx = rulerCanvas.getContext('2d');
  const cs  = getComputedStyle(document.documentElement);
  const fg  = cs.getPropertyValue('--acc').trim() || '#f0a030';
  const dim = cs.getPropertyValue('--tx2').trim() || '#3a4560';
  const bg  = cs.getPropertyValue('--bg1').trim() || '#0f1117';

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const pps   = ST.pxPerSec;
  const total = w / pps + 1;
  let tick = 1;
  if (pps < 15) tick = 10; else if (pps < 30) tick = 5;
  else if (pps < 60) tick = 2; else if (pps > 200) tick = 0.5;

  ctx.font = '9px "Share Tech Mono",monospace';
  for (let t = 0; t <= total + tick; t += tick) {
    const x   = Math.round(t * pps) + 0.5;
    const maj = t % 1 === 0;
    ctx.strokeStyle = maj ? fg : dim;
    ctx.lineWidth   = 1;
    ctx.beginPath(); ctx.moveTo(x, h); ctx.lineTo(x, maj ? h - 12 : h - 6); ctx.stroke();
    if (maj) { ctx.fillStyle = fg; ctx.fillText(fmtTime(t), x + 3, h - 14); }
  }
}

$('rulerWrap').addEventListener('pointerdown', e => {
  e.preventDefault();
  const rect = $('rulerWrap').getBoundingClientRect();
  const get  = ev => Math.max(0, (ev.clientX - rect.left) / ST.pxPerSec);
  setPlayhead(get(e));
  function onMove(ev) { setPlayhead(get(ev)); }
  function onUp()     { document.removeEventListener('pointermove', onMove); document.removeEventListener('pointerup', onUp); }
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup',   onUp);
});

/* ═══════════════════════════════════════════════════
   PLAYHEAD
═══════════════════════════════════════════════════ */
function setPlayhead(sec, updateState = true) {
  if (updateState) {
    ST.playheadPos = sec;
    clockMain.textContent = fmtTimeMs(sec);
  }
  const px = sec * ST.pxPerSec;
  playheadLine.style.left  = px + 'px';
  rulerPlayhead.style.left = px + 'px';
  playheadLine.style.display = 'block';
  const viewW = lanesScroll.clientWidth;
  if (px < lanesScroll.scrollLeft || px > lanesScroll.scrollLeft + viewW - 40)
    lanesScroll.scrollLeft = Math.max(0, px - viewW * 0.3);
}

function positionDropIndicator(laneEl) {
  const r  = laneEl.getBoundingClientRect();
  const ir = lanesInner.getBoundingClientRect();
  dropIndicator.style.cssText = `display:block;top:${r.top - ir.top}px`;
}

/* ═══════════════════════════════════════════════════
   TIMELINE ZOOM
═══════════════════════════════════════════════════ */
function zoomTimeline(factor) {
  ST.pxPerSec = Math.max(10, Math.min(600, ST.pxPerSec * factor));
  clips.forEach(c => renderClip(c));
  setPlayhead(ST.playheadPos);
  renderRuler();
  redrawAllWaveforms();
}

function redrawAllWaveforms() {
  clips.forEach(clip => {
    const cw = $(`cw-${clip.id}`);
    const t  = findTrack(clip.trackId);
    if (cw && t) requestAnimationFrame(() => drawClipWaveform(clip, cw, t.color));
  });
}

/* ═══════════════════════════════════════════════════
   EQ
═══════════════════════════════════════════════════ */
function buildEQChain(ctx, destination) {
  if (!ST.eqEnabled) return destination;
  const bass = ctx.createBiquadFilter();
  bass.type = 'lowshelf'; bass.frequency.value = 80; bass.gain.value = ST.eqBassGain;
  const mid  = ctx.createBiquadFilter();
  mid.type  = 'peaking';  mid.frequency.value = 1000; mid.Q.value = 1; mid.gain.value = ST.eqMidGain;
  const treble = ctx.createBiquadFilter();
  treble.type = 'highshelf'; treble.frequency.value = 10000; treble.gain.value = ST.eqTrebleGain;
  bass.connect(mid); mid.connect(treble); treble.connect(destination);
  return bass;
}

function drawEQCurve() {
  const canvas = eqCurveCanvas;
  const w = canvas.clientWidth || 180, h = canvas.clientHeight || 48;
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  const cs  = getComputedStyle(document.documentElement);
  ctx.fillStyle = cs.getPropertyValue('--bg0').trim() || '#0a0b0e';
  ctx.fillRect(0, 0, w, h);
  const dim = cs.getPropertyValue('--bdr2').trim() || '#2e3a54';
  ctx.strokeStyle = dim; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, h/2); ctx.lineTo(w, h/2); ctx.stroke();
  if (!ST.eqEnabled) return;
  ctx.strokeStyle = cs.getPropertyValue('--acc').trim() || '#f0a030';
  ctx.lineWidth = 2; ctx.beginPath();
  for (let i = 0; i <= w; i++) {
    const hz  = Math.pow(10, 1.6 + (i/w) * 2.7);
    const db  = lsR(hz,80,ST.eqBassGain) + pkR(hz,1000,1,ST.eqMidGain) + hsR(hz,10000,ST.eqTrebleGain);
    const y   = h/2 - (db/18) * (h/2 - 4);
    i === 0 ? ctx.moveTo(i, y) : ctx.lineTo(i, y);
  }
  ctx.stroke();
}
const lsR = (f,fc,g) => { if(!g) return 0; const r=f/fc; return r<.5?g:r>2?0:g*(1-(r-.5)/1.5); };
const hsR = (f,fc,g) => { if(!g) return 0; const r=f/fc; return r>2?g:r<.5?0:g*((r-.5)/1.5); };
const pkR = (f,fc,Q,g) => { if(!g) return 0; const bw=fc/Q; const d=Math.abs(f-fc); return g*Math.exp(-(d*d)/(2*bw*bw)); };

[
  [eqBass,   eqBassVal,   v => { ST.eqBassGain   = v; }],
  [eqMid,    eqMidVal,    v => { ST.eqMidGain    = v; }],
  [eqTreble, eqTrebleVal, v => { ST.eqTrebleGain = v; }],
].forEach(([el, valEl, setter]) => {
  el.addEventListener('input', () => {
    const v = parseFloat(el.value);
    setter(v);
    valEl.textContent = fmtDb(v);
    drawEQCurve();
    autosave(); // autosave on EQ change
  });
});

eqEnabled.addEventListener('change', () => {
  ST.eqEnabled = eqEnabled.checked;
  drawEQCurve();
  autosave();
});

/* ═══════════════════════════════════════════════════
   MICROPHONE
═══════════════════════════════════════════════════ */
async function initMic() {
  try {
    ST.micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: false, sampleRate: 48000 },
      video: false,
    });
    btnRec.disabled = false;
    toast('Microphone ready', 'ok');
  } catch(e) {
    console.error('Mic denied:', e);
    toast('Microphone access denied', 'err');
  }
}

/* ═══════════════════════════════════════════════════
   RECORDING
═══════════════════════════════════════════════════ */
async function startRec() {
  if (ST.isRecording) return;
  const track = activeTrack(); if (!track) return;
  if (!ST.micStream || ST.micStream.getTracks().every(t => t.readyState === 'ended')) {
    await initMic(); if (!ST.micStream) return;
  }
  const mime = getSupportedMime();
  ST.recChunks = [];
  ST.mediaRec  = new MediaRecorder(ST.micStream, { mimeType: mime });
  ST.mediaRec.ondataavailable = e => { if (e.data?.size > 0) ST.recChunks.push(e.data); };
  ST.mediaRec.onstop = () => finalizeRec(mime, track);
  ST.mediaRec.start(100);
  ST.isRecording = true;
  ST.recStart    = Date.now();
  btnRec.classList.add('recording');
  btnRec.disabled  = true;
  btnStop.disabled = false;
  clockRec.classList.add('visible');
  ST.recTimerIv = setInterval(() => {
    clockRec.textContent = '● ' + fmtTimer((Date.now() - ST.recStart) / 1000);
  }, 100);
  toast(`● Recording on "${track.name}"`, 'ok');
}

function stopRec() {
  if (!ST.mediaRec || ST.mediaRec.state === 'inactive') return;
  ST.mediaRec.stop();
  ST.isRecording = false;
  clearInterval(ST.recTimerIv);
  btnRec.classList.remove('recording');
  btnRec.disabled  = false;
  btnStop.disabled = true;
  clockRec.classList.remove('visible');
}

async function finalizeRec(mime, track) {
  if (!ST.recChunks.length) { toast('No audio captured', 'err'); return; }
  const blob = new Blob(ST.recChunks, { type: mime });
  ST.recCounter++;
  const name = `Recording_${ST.recCounter}`;
  let duration = 0;
  try {
    const ab = await blob.arrayBuffer();
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    const bf = await ac.decodeAudioData(ab); duration = bf.duration; ac.close();
  } catch(e) {}

  const rec = { id: `r${Date.now()}${rndStr()}`, name, blob, mimeType: mime, duration, createdAt: new Date().toISOString(), size: blob.size };
  try { await dbPutRec(rec); } catch(e) { console.warn('DB save error:', e); }
  ST.recordings.push(rec);
  ST.recCounter = ST.recordings.length;

  addLibRow(rec);
  updateLibCount();

  const clip = createClip(track.id, blob, duration, name, ST.playheadPos, rec.id);
  selectClip(clip.id);
  toast(`${name} saved`, 'ok');
  autosave(); // autosave after recording
}

/* ═══════════════════════════════════════════════════
   MULTI-TRACK PLAYBACK
═══════════════════════════════════════════════════ */
async function startPlay() {
  if (ST.isPlaying) return;
  ST.isPlaying = true;
  const actx = getActx();
  ST.playCtx = actx;
  const now  = actx.currentTime;
  ST.playStart  = now;
  ST.playOffset = ST.playheadPos;

  btnPlay.classList.add('playing');
  btnPlay.querySelector('.play-ico').textContent = '⏸';
  btnPlay.querySelector('.play-lbl').textContent = 'PAUSE';

  const soloed = anySoloed();
  for (const track of ST.tracks) {
    if (track.muted || (soloed && !track.soloed)) continue;
    for (const clip of track.clips) {
      const clipEnd = clip.startSec + clip.duration * (clip.trimEnd - clip.trimStart);
      if (clipEnd <= ST.playOffset) continue;
      try {
        const ab  = await clip.blob.arrayBuffer();
        const buf = await actx.decodeAudioData(ab);
        const src = actx.createBufferSource(); src.buffer = buf;
        const gain = actx.createGain(); gain.gain.value = track.vol * clip.vol;
        const dur  = buf.duration * (clip.trimEnd - clip.trimStart);
        if (clip.fadeIn > 0) {
          const fi = Math.min(clip.fadeIn / 1000, dur);
          gain.gain.setValueAtTime(0, now);
          gain.gain.linearRampToValueAtTime(track.vol * clip.vol, now + fi);
        }
        if (clip.fadeOut > 0) {
          const fo   = clip.fadeOut / 1000;
          const foAt = now + dur - fo;
          if (foAt > now) { gain.gain.setValueAtTime(track.vol * clip.vol, foAt); gain.gain.linearRampToValueAtTime(0, now + dur); }
        }
        const eqIn = buildEQChain(actx, actx.destination);
        src.connect(gain); gain.connect(eqIn);
        src.start(now + Math.max(0, clip.startSec - ST.playOffset), clip.duration * clip.trimStart);
        ST.activeSrcs.push({ source: src, gain });
      } catch(e) { console.warn('Clip play err:', e); }
    }
  }
  playheadLine.style.display = 'block';
  function tick() {
    if (!ST.isPlaying) return;
    const pos = ST.playOffset + (actx.currentTime - ST.playStart);
    ST.playheadPos = pos;
    clockMain.textContent = fmtTimeMs(pos);
    setPlayhead(pos, false);
    ST.playAnimId = requestAnimationFrame(tick);
  }
  tick();
}

function stopPlay() {
  if (!ST.isPlaying) return;
  ST.isPlaying = false;
  cancelAnimationFrame(ST.playAnimId);
  ST.activeSrcs.forEach(({ source }) => { try { source.stop(); } catch(e){} });
  ST.activeSrcs = [];
  btnPlay.classList.remove('playing');
  btnPlay.querySelector('.play-ico').textContent = '▶';
  btnPlay.querySelector('.play-lbl').textContent = 'PLAY';
}

function togglePlay() { ST.isPlaying ? stopPlay() : startPlay(); }
function rewindToStart() { stopPlay(); setPlayhead(0); }
function enablePlaybackBtns() {
  btnPlay.disabled    = false;
  btnExportWAV.disabled = false;
  btnExportMP3.disabled = false;
}

/* ═══════════════════════════════════════════════════
   EXPORT
═══════════════════════════════════════════════════ */
async function exportAs(format) {
  stopPlay();
  exportOverlay.classList.remove('hidden');
  exportStatus.textContent = 'Calculating timeline…';
  exportBar.style.width = '0%';
  try {
    let totalDur = 0;
    clips.forEach(c => { const e = c.startSec + c.duration*(c.trimEnd-c.trimStart); if(e>totalDur) totalDur=e; });
    if (totalDur <= 0) throw new Error('No clips on timeline');

    const sr  = 48000, ch = 2;
    const off = new OfflineAudioContext(ch, Math.ceil(totalDur * sr), sr);
    const soloed = ST.tracks.some(t => t.soloed);
    let done = 0;
    const total = clips.size;

    for (const track of ST.tracks) {
      if (track.muted || (soloed && !track.soloed)) continue;
      for (const clip of track.clips) {
        exportStatus.textContent = `Rendering: ${clip.label}…`;
        try {
          const ab  = await clip.blob.arrayBuffer();
          const buf = await off.decodeAudioData(ab);
          const src = off.createBufferSource(); src.buffer = buf;
          const gain = off.createGain(); gain.gain.value = track.vol * clip.vol;
          src.connect(gain); gain.connect(buildEQChain(off, off.destination));
          src.start(clip.startSec, clip.duration*clip.trimStart, clip.duration*(clip.trimEnd-clip.trimStart));
        } catch(e) { console.warn('Export clip err:', e); }
        done++;
        exportBar.style.width = Math.round((done/total)*70) + '%';
      }
    }
    exportStatus.textContent = 'Final render…';
    exportBar.style.width    = '80%';
    const rendered = await off.startRendering();
    exportBar.style.width    = '95%';
    let blob;
    if (format === 'mp3') {
      exportStatus.textContent = 'Encoding MP3…';
      await loadScript('https://cdnjs.cloudflare.com/ajax/libs/lamejs/1.2.1/lame.min.js');
      blob = audioBufferToMp3(rendered);
    } else {
      blob = audioBufferToWav(rendered);
    }
    exportBar.style.width = '100%';
    download(blob, `${sanit(ST.projectName)}.${format}`);
    toast(`Exported as ${format.toUpperCase()}!`, 'ok');
  } catch(e) {
    console.error('Export error:', e);
    toast('Export failed: ' + e.message, 'err');
  } finally { exportOverlay.classList.add('hidden'); }
}

/* ═══════════════════════════════════════════════════
   RECORDINGS LIBRARY
═══════════════════════════════════════════════════ */
function renderLibrary(recs) {
  libEmpty.remove?.();
  libList.innerHTML = '';
  if (!recs?.length) { libList.appendChild(libEmpty); updateLibCount(); return; }
  recs.forEach(r => addLibRow(r));
  updateLibCount();
}

function addLibRow(rec) {
  document.querySelector(`.lib-row[data-id="${rec.id}"]`)?.remove();
  const li  = document.createElement('li');
  li.className  = 'lib-row';
  li.dataset.id = rec.id;
  const idx   = ST.recordings.indexOf(rec) + 1;
  const dt    = new Date(rec.createdAt);
  const isPlay= ST.libPlayId === rec.id;

  li.innerHTML = `
    <span class="lib-row-n">${String(idx).padStart(2,'0')}</span>
    <div class="lib-row-name-cell">
      <input class="lib-name-inp" type="text" value="${esc(rec.name)}" maxlength="48" spellcheck="false" data-id="${rec.id}"/>
      <span class="lib-row-sub">${(rec.mimeType||'').split('/')[1]?.toUpperCase()||'AUDIO'} · ${fmtBytes(rec.size)}</span>
    </div>
    <span class="lib-row-date">${fmtDateShort(dt)}</span>
    <span class="lib-row-dur">${fmtTime(rec.duration||0)}</span>
    <span class="lib-row-size">${fmtBytes(rec.size)}</span>
    <div class="lib-row-acts">
      <button class="lib-btn lib-btn-play${isPlay?' playing':''}" data-id="${rec.id}">${isPlay?'■ STOP':'▶ PLAY'}</button>
      <button class="lib-btn lib-btn-add" data-id="${rec.id}" title="Add to active track">+ ADD</button>
      <button class="lib-btn lib-btn-wav" data-id="${rec.id}">↓ WAV</button>
      <button class="lib-btn lib-btn-del" data-id="${rec.id}">✕</button>
    </div>`;

  li.querySelector('.lib-name-inp').addEventListener('change', async e => {
    const r = ST.recordings.find(x => x.id === e.target.dataset.id);
    if (r) { r.name = e.target.value.trim() || r.name; try { await dbPutRec(r); } catch(ex){} }
  });
  li.querySelector('.lib-name-inp').addEventListener('click', e => e.stopPropagation());
  li.querySelector('.lib-btn-play').addEventListener('click', e => { e.stopPropagation(); toggleLibPlay(rec.id); });
  li.querySelector('.lib-btn-add').addEventListener('click',  e => { e.stopPropagation(); addRecToTimeline(rec.id); });
  li.querySelector('.lib-btn-wav').addEventListener('click',  e => { e.stopPropagation(); libExportWAV(rec.id); });
  li.querySelector('.lib-btn-del').addEventListener('click',  e => { e.stopPropagation(); deleteRec(rec.id); });
  libList.appendChild(li);
}

function updateLibCount() {
  const n = ST.recordings.length;
  libCount.textContent = String(n);
  if (n === 0 && !libList.contains(libEmpty)) libList.appendChild(libEmpty);
}

function toggleLibPlay(id) {
  if (ST.libAudio) {
    ST.libAudio.pause(); ST.libAudio = null;
    if (ST.libURL) { URL.revokeObjectURL(ST.libURL); ST.libURL = null; }
    const was = ST.libPlayId === id; ST.libPlayId = null; refreshLibPlayBtn(id);
    if (was) return;
  }
  const rec = ST.recordings.find(r => r.id === id); if (!rec) return;
  ST.libURL   = URL.createObjectURL(rec.blob);
  ST.libAudio = new Audio(ST.libURL); ST.libPlayId = id;
  ST.libAudio.addEventListener('ended', () => {
    ST.libAudio = null; ST.libPlayId = null;
    if (ST.libURL) { URL.revokeObjectURL(ST.libURL); ST.libURL = null; }
    refreshLibPlayBtn(id);
  });
  ST.libAudio.play().catch(() => toast('Playback error', 'err'));
  refreshLibPlayBtn(id);
}

function refreshLibPlayBtn(id) {
  const row = document.querySelector(`.lib-row[data-id="${id}"]`); if (!row) return;
  const btn = row.querySelector('.lib-btn-play'); if (!btn) return;
  const p   = ST.libPlayId === id;
  btn.textContent = p ? '■ STOP' : '▶ PLAY';
  btn.classList.toggle('playing', p);
}

function addRecToTimeline(id) {
  const rec   = ST.recordings.find(r => r.id === id); if (!rec) return;
  const track = activeTrack(); if (!track) return;
  const clip  = createClip(track.id, rec.blob, rec.duration || 5, rec.name, ST.playheadPos, rec.id);
  selectClip(clip.id);
  toast(`Added "${rec.name}" to ${track.name}`, 'ok');
  autosave();
}

async function libExportWAV(id) {
  const rec = ST.recordings.find(r => r.id === id); if (!rec) return;
  toast('Rendering WAV…');
  try {
    const ab   = await rec.blob.arrayBuffer();
    const ac   = new (window.AudioContext || window.webkitAudioContext)();
    const buf  = await ac.decodeAudioData(ab); ac.close();
    download(audioBufferToWav(buf), sanit(rec.name) + '.wav');
    toast('WAV downloaded!', 'ok');
  } catch(e) { toast('Export failed', 'err'); }
}

async function deleteRec(id) {
  if (ST.libPlayId === id && ST.libAudio) {
    ST.libAudio.pause(); ST.libAudio = null; ST.libPlayId = null;
    if (ST.libURL) { URL.revokeObjectURL(ST.libURL); ST.libURL = null; }
  }
  ST.recordings = ST.recordings.filter(r => r.id !== id);
  try { await dbDelRec(id); } catch(e) {}
  document.querySelector(`.lib-row[data-id="${id}"]`)?.remove();
  updateLibCount();
  toast('Recording deleted');
}

/* ═══════════════════════════════════════════════════
   AUDIO ENCODING
═══════════════════════════════════════════════════ */
function audioBufferToWav(buf) {
  const nCh=buf.numberOfChannels, sr=buf.sampleRate, len=buf.length;
  const bA=nCh*2, dLen=len*bA, ab=new ArrayBuffer(44+dLen), v=new DataView(ab);
  const ws=(o,s)=>{for(let i=0;i<s.length;i++)v.setUint8(o+i,s.charCodeAt(i));};
  ws(0,'RIFF'); v.setUint32(4,36+dLen,true); ws(8,'WAVE'); ws(12,'fmt ');
  v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,nCh,true);
  v.setUint32(24,sr,true); v.setUint32(28,sr*bA,true);
  v.setUint16(32,bA,true); v.setUint16(34,16,true);
  ws(36,'data'); v.setUint32(40,dLen,true);
  let o=44;
  for(let i=0;i<len;i++) for(let c=0;c<nCh;c++){
    const s=Math.max(-1,Math.min(1,buf.getChannelData(c)[i]));
    v.setInt16(o,s<0?s*32768:s*32767,true); o+=2;
  }
  return new Blob([ab],{type:'audio/wav'});
}

function audioBufferToMp3(buf) {
  const ch=buf.numberOfChannels, sr=buf.sampleRate;
  // eslint-disable-next-line no-undef
  const enc=new lamejs.Mp3Encoder(ch,sr,128);
  const f=(f32)=>{ const a=new Int16Array(f32.length); for(let i=0;i<f32.length;i++){const s=Math.max(-1,Math.min(1,f32[i]));a[i]=s<0?s*32768:s*32767;} return a; };
  const L=f(buf.getChannelData(0)), R=ch>1?f(buf.getChannelData(1)):L;
  const out=[];
  for(let i=0;i<L.length;i+=1152){
    const bl=L.subarray(i,i+1152), br=R.subarray(i,i+1152);
    const b=ch>1?enc.encodeBuffer(bl,br):enc.encodeBuffer(bl);
    if(b.length) out.push(new Int8Array(b));
  }
  const t=enc.flush(); if(t.length) out.push(new Int8Array(t));
  return new Blob(out,{type:'audio/mp3'});
}

/* ═══════════════════════════════════════════════════
   HELPERS
═══════════════════════════════════════════════════ */
function fmtTime(s)   { if(!isFinite(s)||s<0) return '0:00'; return `${Math.floor(s/60)}:${String(Math.floor(s%60)).padStart(2,'0')}`; }
function fmtTimeMs(s) { if(!isFinite(s)||s<0) return '0:00.000'; const m=Math.floor(s/60),sc=Math.floor(s%60),ms=Math.floor((s%1)*1000); return `${m}:${String(sc).padStart(2,'0')}.${String(ms).padStart(3,'0')}`; }
function fmtTimer(s)  { const m=Math.floor(s/60),sc=Math.floor(s%60),t=Math.floor((s%1)*10); return `${String(m).padStart(2,'0')}:${String(sc).padStart(2,'0')}.${t}`; }
function fmtDateShort(d) { if(!(d instanceof Date)||isNaN(d)) return '—'; return d.toLocaleDateString(undefined,{month:'short',day:'numeric'})+' '+d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'}); }
function fmtBytes(b)  { if(!b||b<1024) return (b||0)+' B'; if(b<1048576) return (b/1024).toFixed(0)+' KB'; return (b/1048576).toFixed(1)+' MB'; }
function fmtDb(v)     { return (v >= 0 ? '+' : '') + Number(v).toFixed(1) + ' dB'; }
function esc(s)       { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function sanit(n)     { return (n||'audio').replace(/[/\\?%*:|"<>]/g,'_').replace(/\s+/g,'_'); }
function hexRgba(h,a) { const r=parseInt(h.slice(1,3),16),g=parseInt(h.slice(3,5),16),b=parseInt(h.slice(5,7),16); return `rgba(${r},${g},${b},${a})`; }
function getSupportedMime() { const t=['audio/webm;codecs=opus','audio/webm','audio/ogg;codecs=opus','audio/ogg','audio/mp4']; return t.find(x=>MediaRecorder.isTypeSupported(x))||''; }
function loadScript(src) {
  return new Promise((res,rej)=>{
    if(document.querySelector(`script[src="${src}"]`)){res();return;}
    const s=Object.assign(document.createElement('script'),{src});
    s.onload=res; s.onerror=()=>rej(new Error('Script load failed')); document.head.appendChild(s);
  });
}
function download(blob,name) {
  const u=URL.createObjectURL(blob), a=Object.assign(document.createElement('a'),{href:u,download:name});
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(()=>URL.revokeObjectURL(u),6000);
}
function rndStr()   { return Math.random().toString(36).slice(2,6); }
function snapSec(s) { return Math.round(s / SNAP_SEC) * SNAP_SEC; }

let _tt;
function toast(msg, type='') {
  toastEl.textContent = msg;
  toastEl.className   = `toast show ${type}`;
  clearTimeout(_tt);
  _tt = setTimeout(() => { toastEl.className = 'toast'; }, 2800);
}

/* ═══════════════════════════════════════════════════
   KEYBOARD SHORTCUTS
═══════════════════════════════════════════════════ */
document.addEventListener('keydown', e => {
  if (['INPUT','TEXTAREA'].includes(document.activeElement.tagName)) return;
  if (e.ctrlKey || e.metaKey) {
    if (e.key === 's') { e.preventDefault(); saveProject(); return; }
  }
  switch (e.key) {
    case 'r': case 'R': if (!ST.isRecording) startRec(); break;
    case 's': case 'S': if (ST.isRecording) stopRec(); else stopPlay(); break;
    case ' ': e.preventDefault(); togglePlay(); break;
    case 'Home': rewindToStart(); break;
    case '+': case '=': e.preventDefault(); zoomTimeline(1.4); break;
    case '-': case '_': e.preventDefault(); zoomTimeline(0.7); break;
    case 'd': case 'D': if (!btnDuplicate.disabled) duplicateSelectedClip(); break;
    case 'Delete': case 'Backspace':
      if (!btnDelete.disabled) { e.preventDefault(); deleteSelectedClip(); }
      break;
    case 'Escape': selectClip(null); break;
  }
});

/* ═══════════════════════════════════════════════════
   BUTTON WIRING
═══════════════════════════════════════════════════ */
btnRec.addEventListener('click',         startRec);
btnStop.addEventListener('click',        () => { if (ST.isRecording) stopRec(); else stopPlay(); });
btnPlay.addEventListener('click',        togglePlay);
btnRewind.addEventListener('click',      rewindToStart);
btnAddTrack.addEventListener('click',    () => addTrack());
btnZoomIn.addEventListener('click',      () => zoomTimeline(1.4));
btnZoomOut.addEventListener('click',     () => zoomTimeline(0.7));
btnDuplicate.addEventListener('click',   duplicateSelectedClip);
btnDelete.addEventListener('click',      deleteSelectedClip);
btnExportWAV.addEventListener('click',   () => exportAs('wav'));
btnExportMP3.addEventListener('click',   () => exportAs('mp3'));
btnTheme.addEventListener('click',       () => document.body.classList.toggle('light'));

/* Project bar */
btnSaveProject.addEventListener('click',  () => saveProject());
btnOpenProjects.addEventListener('click', openProjectModal);
btnNewProject.addEventListener('click',   openNewProjectModal);

projNameInput.addEventListener('input', () => {
  ST.projectName = projNameInput.value || 'Untitled Project';
  autosave();
});

/* Project modal */
projModalClose.addEventListener('click',  closeProjectModal);
projModalCancel.addEventListener('click', closeProjectModal);
projModal.addEventListener('click', e => { if (e.target === projModal) closeProjectModal(); });

btnDeleteAllProjects.addEventListener('click', async () => {
  if (!confirm('Delete ALL saved projects? This cannot be undone.')) return;
  try {
    const all = (await dbGetAllProj()) || [];
    for (const p of all) await dbDelProj(p.id);
    toast('All projects deleted');
    refreshProjectList();
  } catch(e) { toast('Error deleting projects', 'err'); }
});

/* New project modal */
newProjModalClose.addEventListener('click', closeNewProjectModal);
newProjCancel.addEventListener('click',     closeNewProjectModal);
newProjModal.addEventListener('click', e => { if (e.target === newProjModal) closeNewProjectModal(); });
newProjConfirm.addEventListener('click', createNewProject);
newProjNameInput.addEventListener('keydown', e => { if (e.key === 'Enter') createNewProject(); });

/* Library collapse */
libHeader.addEventListener('click', () => {
  librarySection.classList.toggle('collapsed');
  libToggle.textContent = librarySection.classList.contains('collapsed') ? '▲' : '▼';
});

/* Resize observers */
if (window.ResizeObserver) {
  new ResizeObserver(() => { renderRuler(); redrawAllWaveforms(); }).observe($('timelineCol'));
  new ResizeObserver(() => drawEQCurve()).observe(eqCurveCanvas);
}
window.addEventListener('resize', () => { renderRuler(); redrawAllWaveforms(); drawEQCurve(); });

/* ═══════════════════════════════════════════════════
   BOOT
═══════════════════════════════════════════════════ */
async function boot() {
  /* 1. Open IndexedDB */
  try { await openDB(); }
  catch(e) { console.error('IndexedDB unavailable:', e); toast('Storage unavailable — changes will not persist', 'err'); }

  /* 2. Load all recordings (blobs live here) */
  let savedRecs = [];
  if (db) {
    try {
      savedRecs = (await dbGetAllRecs()) || [];
      savedRecs.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    } catch(e) { console.error('dbGetAllRecs error:', e); }
  }
  ST.recordings = savedRecs;
  ST.recCounter = savedRecs.length;
  renderLibrary(savedRecs);

  /* 3. Find the most-recently-saved project and restore it */
  let lastProject = null;
  if (db) {
    try {
      const allProjs = (await dbGetAllProj()) || [];
      if (allProjs.length > 0) {
        allProjs.sort((a, b) => new Date(b.savedAt) - new Date(a.savedAt));
        lastProject = allProjs[0];
      }
    } catch(e) { console.error('dbGetAllProj error:', e); }
  }

  if (lastProject) {
    await loadProject(lastProject);
    const clipCount = clips.size;
    toast(`Project "${lastProject.name}" restored${clipCount ? ` — ${clipCount} clip${clipCount !== 1 ? 's' : ''}` : ''}`, 'ok');
  } else {
    /* Fresh install: create default project */
    ST.projectId   = `proj_${Date.now()}_${rndStr()}`;
    ST.projectName = 'Untitled Project';
    projNameInput.value = ST.projectName;

    addTrack('Track 1');
    addTrack('Track 2');
    addTrack('Track 3');
    armTrack(ST.tracks[0].id);

    renderRuler();
    drawEQCurve();
    toast('TAPE DAW ready — press R to record', 'ok');
  }

  /* 4. Request microphone */
  btnRec.disabled = true;
  initMic();

  /* 5. Mark saved */
  setSaveStatus('saved');
}

boot();
