import http from 'node:http';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import dgram from 'node:dgram';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInitialData, createInitialLiveState } from './public/js/data-seed.js';
import { parseLyrics, buildSongSlides, recordSongPlay } from './public/js/lyrics-parser.js';
import {
  versesToSlides,
  BIBLE_DOWNLOAD_CATALOG,
  ensureMultiBibleData,
  getActiveBible,
  setActiveBibleVersion,
  upsertBibleVersion,
  parseImportedBibleJson
} from './public/js/bible-parser.js';
import {
  createInitialMixerState,
  applyMixerScene,
  toggleMixerMuteGroup,
  unmuteAllMixerChannels,
  buildMixerCommandSpec,
  encodeOscPacket,
  validateLocalMixerHost
} from './public/js/mixer-axios.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_BODY_BYTES = 256 * 1024 * 1024; // 256 MB aberto para crescimento da base

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function getLanUrls(port) {
  const urls = [`http://localhost:${port}`];
  const interfaces = os.networkInterfaces();
  for (const ifaceList of Object.values(interfaces)) {
    if (!Array.isArray(ifaceList)) continue;
    for (const iface of ifaceList) {
      if (iface.family === 'IPv4' && !iface.internal) {
        urls.push(`http://${iface.address}:${port}`);
      }
    }
  }
  return urls;
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        aborted = true;
        const err = new Error('Payload muito grande (máximo 15 MB).');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('JSON inválido no corpo da requisição.');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function resolvePlaylistItemToSlides(dbData, item) {
  if (!item) return null;

  if (Array.isArray(item.slides) && item.slides.length > 0) {
    return {
      title: item.title || 'Item',
      type: item.type || 'announcement',
      themeId: item.themeId || dbData.settings?.defaultThemeId || 'theme-amber',
      imageData: item.imageData || '',
      slides: item.slides
    };
  }

  if (item.type === 'song') {
    const song = (dbData.songs || []).find((s) => s.id === item.refId);
    if (!song) return null;
    const slides = buildSongSlides(song);
    return {
      title: song.title,
      type: 'song',
      themeId: song.themeId || dbData.settings?.defaultThemeId || 'theme-amber',
      imageData: '',
      slides: slides.length > 0 ? slides : [{ index: 0, label: 'Título', tag: 'title', isTitleSlide: true, text: song.title }]
    };
  }

  if (item.type === 'bible') {
    const requestedVer = item.bibleVersion ? String(item.bibleVersion).toUpperCase() : '';
    const bibles = Array.isArray(dbData.bibles) ? dbData.bibles : [];
    const targetBible =
      (requestedVer && bibles.find((b) => String(b.version || '').toUpperCase() === requestedVer)) ||
      getActiveBible(dbData);
    const book = (targetBible?.books || []).find((b) => b.id === item.bookId);
    const chapter = book?.chapters?.find((c) => Number(c.chapter) === Number(item.chapterNum));
    if (!book || !chapter) return null;
    let verses = chapter.verses || [];
    if (item.startVerse) {
      const endV = item.endVerse || item.startVerse;
      verses = verses.filter((v) => v.v >= item.startVerse && v.v <= endV);
    }
    const perSlide = Number(dbData.settings?.versesPerSlide) || 1;
    const slides = versesToSlides(book.name, chapter.chapter, verses, perSlide, targetBible?.version || 'ARC');
    return {
      title: item.title || `${book.name} ${chapter.chapter}`,
      type: 'bible',
      themeId: item.themeId || dbData.settings?.defaultThemeId || 'theme-amber',
      imageData: '',
      slides
    };
  }

  if (item.type === 'announcement') {
    const ann = (dbData.announcements || []).find((a) => a.id === item.refId);
    if (!ann) return null;
    return {
      title: ann.title,
      type: 'announcement',
      themeId: ann.themeId || dbData.settings?.defaultThemeId || 'theme-amber',
      imageData: ann.imageData || '',
      slides: ann.slides || []
    };
  }

  return null;
}

function isBlockedImageHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  if (/^(fc|fd|fe80)/i.test(h)) return true;
  return false;
}

function sendUdpDatagram(packet, host, port) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve();
    };
    socket.on('error', finish);
    socket.send(Buffer.from(packet), port, host, (err) => finish(err));
  });
}

export function createServer({
  dataFile = path.join(__dirname, 'data', 'db.json'),
  port = Number(process.env.PORT) || 3000,
  fetchImpl = globalThis.fetch,
  udpSendImpl = null
} = {}) {
  const resolvedDataFile = path.resolve(dataFile);
  fs.mkdirSync(path.dirname(resolvedDataFile), { recursive: true });
  const songsTxtDir = path.join(path.dirname(resolvedDataFile), 'louvores');
  const externalSlidesDir = path.join(path.dirname(resolvedDataFile), 'slides-externos');
  fs.mkdirSync(songsTxtDir, { recursive: true });
  fs.mkdirSync(externalSlidesDir, { recursive: true });

  function slugifySongFilename(song) {
    const cleanTitle = String(song.title || 'louvor')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'louvor';
    const prefix = song.number && !song.isLoose
      ? String(song.number).padStart(3, '0')
      : 'avulso';
    return `${prefix}-${cleanTitle}.txt`;
  }

  function formatSongAsTxt(song) {
    const lines = [
      `# ID: ${song.id || ''}`,
      `# Tipo: ${song.number && !song.isLoose ? 'Numerada' : 'Avulso'}`,
      `# Numero: ${song.number && !song.isLoose ? song.number : ''}`,
      `# Titulo: ${song.title || 'Sem título'}`,
      `# Artista: ${song.artist || ''}`,
      `# Tom: ${song.key || ''}`,
      `# Categoria: ${song.tag || 'Adoração'}`,
      `# Fonte: ${song.fontFamily || ''}`,
      '',
      String(song.lyrics || '').trim()
    ];
    return `${lines.join('\n')}\n`;
  }

  function parseSongFromTxt(rawText, fallbackName) {
    const text = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    const meta = {};
    let bodyStart = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(/^#\s*([^:]+):\s*(.*)$/);
      if (m) {
        meta[m[1].trim().toLowerCase()] = m[2].trim();
        bodyStart = i + 1;
      } else if (lines[i].trim() === '' && bodyStart === i) {
        bodyStart = i + 1;
        break;
      } else {
        break;
      }
    }
    const lyrics = lines.slice(bodyStart).join('\n').trim();
    const numParsed = parseInt(meta.numero || '', 10);
    const hasNum = Number.isFinite(numParsed) && numParsed > 0 && (meta.tipo || '').toLowerCase() !== 'avulso';
    return {
      id: meta.id || `txt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      number: hasNum ? numParsed : null,
      isLoose: !hasNum,
      title: meta.titulo || fallbackName.replace(/\.txt$/i, '').replace(/^\d+-|^avulso-/i, '').replace(/-/g, ' '),
      artist: meta.artista || '',
      key: meta.tom || '',
      bpm: null,
      tag: meta.categoria || 'Adoração',
      fontFamily: meta.fonte || '',
      themeId: 'theme-amber',
      playCount: 0,
      lastSungAt: '',
      playHistory: [],
      lyrics
    };
  }

  function syncSongsToTxtDir(songs) {
    try {
      fs.mkdirSync(songsTxtDir, { recursive: true });
      const written = new Set();
      for (const song of songs || []) {
        let fname = slugifySongFilename(song);
        if (written.has(fname)) {
          fname = fname.replace(/\.txt$/, `-${String(song.id || '').slice(-4)}.txt`);
        }
        written.add(fname);
        fs.writeFileSync(path.join(songsTxtDir, fname), formatSongAsTxt(song), 'utf8');
      }
      for (const existing of fs.readdirSync(songsTxtDir)) {
        if (existing.endsWith('.txt') && !written.has(existing)) {
          try { fs.unlinkSync(path.join(songsTxtDir, existing)); } catch { /* ignore */ }
        }
      }
    } catch {
      // ignora erro de permissão em disco somente leitura
    }
  }

  let dbData;
  if (fs.existsSync(resolvedDataFile)) {
    try {
      const raw = fs.readFileSync(resolvedDataFile, 'utf8');
      dbData = JSON.parse(raw);
    } catch {
      dbData = createInitialData();
      fs.writeFileSync(resolvedDataFile, JSON.stringify(dbData, null, 2), 'utf8');
    }
  } else {
    dbData = createInitialData();
    fs.writeFileSync(resolvedDataFile, JSON.stringify(dbData, null, 2), 'utf8');
  }

  // Carrega louvores .txt adicionais colocados manualmente em data/louvores/
  try {
    const existingIds = new Set((dbData.songs || []).map((s) => s.id));
    const existingTitles = new Set((dbData.songs || []).map((s) => String(s.title || '').toLowerCase().trim()));
    for (const fname of fs.readdirSync(songsTxtDir)) {
      if (!fname.endsWith('.txt')) continue;
      const parsed = parseSongFromTxt(fs.readFileSync(path.join(songsTxtDir, fname), 'utf8'), fname);
      if (!parsed.lyrics) continue;
      if (!existingIds.has(parsed.id) && !existingTitles.has(parsed.title.toLowerCase().trim())) {
        dbData.songs.push(parsed);
        existingIds.add(parsed.id);
        existingTitles.add(parsed.title.toLowerCase().trim());
      }
    }
  } catch {
    // ignore
  }
  syncSongsToTxtDir(dbData.songs);

  ensureMultiBibleData(dbData);

  // Hidrata automaticamente ARC, NVI e ARA com os 66 livros completos a partir de data/bibles/
  try {
    const localHydrateMap = [
      { file: 'acf.json', version: 'ARC', name: 'Almeida Revista e Corrigida / Fiel (66 livros)' },
      { file: 'nvi.json', version: 'NVI', name: 'Nova Versão Internacional (66 livros)' },
      { file: 'aa.json', version: 'ARA', name: 'Almeida Revisada / Atualizada (66 livros)' }
    ];
    let hydratedAny = false;
    for (const item of localHydrateMap) {
      const fpath = path.join(__dirname, 'data', 'bibles', item.file);
      if (!fs.existsSync(fpath)) continue;
      const existingIdx = (dbData.bibles || []).findIndex(
        (b) => String(b.version || '').toUpperCase() === item.version
      );
      const existingBooks = existingIdx >= 0 ? (dbData.bibles[existingIdx].books || []).length : 0;
      if (existingBooks >= 66) continue;
      const parsed = parseImportedBibleJson(fs.readFileSync(fpath, 'utf8'), item.version);
      if (parsed?.books?.length >= 66) {
        parsed.version = item.version;
        parsed.name = item.name;
        if (existingIdx >= 0) dbData.bibles[existingIdx] = parsed;
        else dbData.bibles.push(parsed);
        hydratedAny = true;
      }
    }
    if (hydratedAny) {
      const activeVer = dbData.activeBibleVersion || 'ARC';
      const activeObj = dbData.bibles.find((b) => b.version === activeVer) || dbData.bibles[0];
      if (activeObj) dbData.bible = activeObj;
    }
  } catch {
    // fallback silencioso para amostra inicial se arquivo local não existir
  }

  if (!dbData.mixer || !Array.isArray(dbData.mixer.channels)) {
    dbData.mixer = createInitialMixerState();
  }

  let liveState = createInitialLiveState(dbData);
  const sseClients = new Set();

  function saveDbData(nextData) {
    ensureMultiBibleData(nextData);
    if (!nextData.mixer || !Array.isArray(nextData.mixer.channels)) {
      nextData.mixer = createInitialMixerState();
    }
    dbData = nextData;
    const tempFile = `${resolvedDataFile}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(dbData, null, 2), 'utf8');
    fs.renameSync(tempFile, resolvedDataFile);
    syncSongsToTxtDir(dbData.songs);
  }

  function broadcastSse(eventName, payload) {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const clientRes of sseClients) {
      try {
        clientRes.write(chunk);
      } catch {
        sseClients.delete(clientRes);
      }
    }
  }

  function updateLiveState(patch, replace = false) {
    if (replace) {
      liveState = { ...patch, updatedAt: Date.now() };
    } else {
      liveState = {
        ...liveState,
        ...patch,
        camera: patch.camera ? { ...(liveState.camera || {}), ...patch.camera } : liveState.camera,
        alert: patch.alert ? { ...liveState.alert, ...patch.alert } : liveState.alert,
        stageMessage: patch.stageMessage
          ? { ...liveState.stageMessage, ...patch.stageMessage }
          : liveState.stageMessage,
        timer: patch.timer ? { ...liveState.timer, ...patch.timer } : liveState.timer,
        updatedAt: Date.now()
      };
    }
    broadcastSse('state_update', liveState);
    return liveState;
  }

  async function applyAndDispatchMixerCommand(action, payload = {}, configPatch = null) {
    if (!dbData.mixer || !Array.isArray(dbData.mixer.channels)) {
      dbData.mixer = createInitialMixerState();
    }
    const mixer = dbData.mixer;

    if (configPatch && typeof configPatch === 'object') {
      if (configPatch.ip != null) mixer.ip = String(configPatch.ip).trim();
      if (configPatch.httpPort != null) mixer.httpPort = Number(configPatch.httpPort) || 80;
      if (configPatch.bridgePort != null) mixer.bridgePort = Number(configPatch.bridgePort) || 10024;
      if (configPatch.protocol) mixer.protocol = String(configPatch.protocol);
      if (configPatch.model) mixer.model = String(configPatch.model);
      if (typeof configPatch.autoSceneSync === 'boolean') mixer.autoSceneSync = configPatch.autoSceneSync;
      if (typeof configPatch.demoMode === 'boolean') mixer.demoMode = configPatch.demoMode;
      if (typeof configPatch.connected === 'boolean') mixer.connected = configPatch.connected;
    }

    let specPayload = { ...payload };
    switch (action) {
      case 'set_channel_fader': {
        const ch = (mixer.channels || []).find((c) => c.ch === Number(payload.ch));
        if (ch) ch.fader = Math.max(0, Math.min(1, Number(payload.fader) || 0));
        break;
      }
      case 'set_channel_mute': {
        const ch = (mixer.channels || []).find((c) => c.ch === Number(payload.ch));
        if (ch) ch.mute = Boolean(payload.mute);
        break;
      }
      case 'set_channel_solo': {
        const ch = (mixer.channels || []).find((c) => c.ch === Number(payload.ch));
        if (ch) ch.solo = Boolean(payload.solo);
        break;
      }
      case 'set_aux_fader': {
        const aux = (mixer.auxes || []).find((a) => a.aux === Number(payload.aux));
        if (aux) aux.fader = Math.max(0, Math.min(1, Number(payload.fader) || 0));
        break;
      }
      case 'set_aux_mute': {
        const aux = (mixer.auxes || []).find((a) => a.aux === Number(payload.aux));
        if (aux) aux.mute = Boolean(payload.mute);
        break;
      }
      case 'set_master_fader': {
        mixer.master = mixer.master || { fader: 0.75, mute: false };
        mixer.master.fader = Math.max(0, Math.min(1, Number(payload.fader) || 0));
        break;
      }
      case 'set_master_mute': {
        mixer.master = mixer.master || { fader: 0.75, mute: false };
        mixer.master.mute = Boolean(payload.mute);
        break;
      }
      case 'recall_scene': {
        const scene = applyMixerScene(mixer, payload.sceneId);
        if (scene) specPayload = { ...specPayload, sceneIndex: scene.index, sceneId: scene.id };
        break;
      }
      case 'toggle_mute_group': {
        const grp = toggleMixerMuteGroup(mixer, payload.groupId, payload.muted);
        if (grp) specPayload = { ...specPayload, groupIndex: grp.index, muted: grp.muted };
        break;
      }
      case 'unmute_all': {
        unmuteAllMixerChannels(mixer);
        break;
      }
      case 'update_config':
      default:
        break;
    }

    const spec = buildMixerCommandSpec(action, specPayload);
    if (action !== 'update_config') {
      mixer.lastCommandLog = spec.summary;
    }

    const dispatched = {
      protocol: mixer.protocol || 'web_demo',
      oscPath: spec.oscPath,
      summary: spec.summary,
      sent: false
    };

    if (mixer.protocol === 'osc_udp' && action !== 'update_config') {
      const hostCheck = validateLocalMixerHost(mixer.ip);
      if (!hostCheck.valid) {
        dispatched.error = hostCheck.reason;
      } else {
        const packet = encodeOscPacket(spec.oscPath, spec.oscArgs);
        const targetPort = Number(mixer.bridgePort) || 10024;
        try {
          if (typeof udpSendImpl === 'function') {
            await udpSendImpl({ host: hostCheck.normalized, port: targetPort, packet, spec });
          } else {
            await sendUdpDatagram(packet, hostCheck.normalized, targetPort);
          }
          dispatched.sent = true;
        } catch (err) {
          dispatched.error = err?.message || 'Erro no envio OSC UDP';
        }
      }
    } else if (mixer.protocol === 'http_bridge' && action !== 'update_config') {
      const hostCheck = validateLocalMixerHost(mixer.ip);
      if (!hostCheck.valid) {
        dispatched.error = hostCheck.reason;
      } else {
        try {
          const bridgeUrl = `http://${hostCheck.normalized}:${Number(mixer.bridgePort) || 80}/api/lumina/mixer`;
          const resp = await fetchImpl(bridgeUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, payload: specPayload, oscPath: spec.oscPath, oscArgs: spec.oscArgs }),
            signal: AbortSignal.timeout(2000)
          });
          dispatched.sent = Boolean(resp && resp.ok);
        } catch (err) {
          dispatched.error = err?.message || 'Bridge HTTP da mesa indisponível';
        }
      }
    }

    saveDbData(dbData);
    broadcastSse('library_update', dbData);
    return { mixer, dispatched };
  }

  function handleRemoteAction(action, payload = {}) {
    const slides = Array.isArray(liveState.slides) ? liveState.slides : [];
    const total = slides.length;

    switch (action) {
      case 'next_slide': {
        if (total > 0) {
          const nextIdx = Math.min(total - 1, (liveState.currentSlideIndex || 0) + 1);
          return updateLiveState({ currentSlideIndex: nextIdx, mode: 'live' });
        }
        return liveState;
      }
      case 'prev_slide': {
        if (total > 0) {
          const prevIdx = Math.max(0, (liveState.currentSlideIndex || 0) - 1);
          return updateLiveState({ currentSlideIndex: prevIdx, mode: 'live' });
        }
        return liveState;
      }
      case 'goto_slide': {
        const idx = Number(payload.index);
        if (Number.isFinite(idx) && idx >= 0 && idx < total) {
          return updateLiveState({ currentSlideIndex: idx, mode: 'live' });
        }
        return liveState;
      }
      case 'set_mode': {
        const allowed = ['live', 'clear', 'black', 'logo'];
        if (allowed.includes(payload.mode)) {
          return updateLiveState({ mode: payload.mode });
        }
        return liveState;
      }
      case 'exit_projection': {
        return updateLiveState({
          mode: 'clear',
          alert: { active: false },
          camera: { active: false },
          exitProjectionAt: Date.now()
        });
      }
      case 'toggle_frozen': {
        return updateLiveState({
          frozen: typeof payload.frozen === 'boolean' ? payload.frozen : !liveState.frozen
        });
      }
      case 'toggle_obs': {
        return updateLiveState({
          obsMode: typeof payload.obsMode === 'boolean' ? payload.obsMode : !liveState.obsMode
        });
      }
      case 'set_camera': {
        return updateLiveState({
          camera: payload && typeof payload === 'object' ? payload : {}
        });
      }
      case 'select_playlist_item': {
        const playlistId = payload.playlistId || liveState.activePlaylistId;
        const playlist = (dbData.playlists || []).find((p) => p.id === playlistId) || dbData.playlists?.[0];
        if (!playlist) return liveState;
        const item = (playlist.items || []).find((it) => it.id === payload.itemId);
        if (!item) return liveState;
        const resolved = resolvePlaylistItemToSlides(dbData, item);
        if (!resolved) return liveState;
        return updateLiveState({
          activePlaylistId: playlist.id,
          activeItemId: item.id,
          currentSlideIndex: 0,
          slides: resolved.slides,
          itemTitle: resolved.title,
          itemType: resolved.type,
          themeId: resolved.themeId,
          imageData: resolved.imageData,
          mode: 'live'
        });
      }
      case 'project_song': {
        const song = (dbData.songs || []).find((s) => s.id === payload.songId);
        if (!song) return liveState;
        const songSlides = buildSongSlides(song);
        if (payload.incrementPlay !== false) {
          recordSongPlay(song);
          saveDbData(dbData);
          broadcastSse('library_update', dbData);
        }
        const safeIdx = Math.min(Math.max(0, Number(payload.slideIndex) || 0), Math.max(0, songSlides.length - 1));
        return updateLiveState({
          activeItemId: song.id,
          currentSlideIndex: safeIdx,
          slides: songSlides,
          itemTitle: song.title,
          itemType: 'song',
          themeId: song.themeId || dbData.settings?.defaultThemeId || 'theme-amber',
          imageData: '',
          mode: 'live'
        });
      }
      case 'select_bible_version': {
        if (setActiveBibleVersion(dbData, payload.version)) {
          saveDbData(dbData);
          broadcastSse('library_update', dbData);
        }
        return liveState;
      }
      case 'project_bible': {
        if (payload.version) {
          setActiveBibleVersion(dbData, payload.version);
        }
        const activeBible = getActiveBible(dbData);
        const book = (activeBible?.books || []).find((b) => b.id === payload.bookId);
        const chapNum = Number(payload.chapterNum);
        const chapter = book?.chapters?.find((c) => Number(c.chapter) === chapNum);
        if (!book || !chapter) return liveState;
        const perSlide = Number(dbData.settings?.versesPerSlide) || 1;
        const bibleSlides = versesToSlides(
          book.name,
          chapter.chapter,
          chapter.verses || [],
          perSlide,
          activeBible.version || 'ARC'
        );
        if (!bibleSlides.length) return liveState;
        const startV = payload.startVerse ? Number(payload.startVerse) : null;
        const foundIdx = startV
          ? bibleSlides.findIndex((s) => startV >= s.verseStart && startV <= s.verseEnd)
          : 0;
        const targetIdx = Math.max(0, foundIdx);
        saveDbData(dbData);
        broadcastSse('library_update', dbData);
        return updateLiveState({
          activeItemId: `bible-${book.id}-${chapter.chapter}`,
          currentSlideIndex: targetIdx,
          slides: bibleSlides,
          itemTitle: `${book.name} ${chapter.chapter}`,
          itemType: 'bible',
          themeId: dbData.settings?.defaultThemeId || 'theme-amber',
          imageData: '',
          mode: 'live'
        });
      }
      case 'project_announcement': {
        const ann = (dbData.announcements || []).find((a) => a.id === payload.annId);
        if (!ann) return liveState;
        const annSlides = ann.slides || [];
        const safeIdx = Math.min(Math.max(0, Number(payload.slideIndex) || 0), Math.max(0, annSlides.length - 1));
        return updateLiveState({
          activeItemId: ann.id,
          currentSlideIndex: safeIdx,
          slides: annSlides,
          itemTitle: ann.title,
          itemType: 'announcement',
          themeId: ann.themeId || dbData.settings?.defaultThemeId || 'theme-amber',
          imageData: ann.imageData || '',
          mode: 'live'
        });
      }
      case 'mixer_recall_scene': {
        applyAndDispatchMixerCommand('recall_scene', { sceneId: payload.sceneId }).catch(() => {});
        return liveState;
      }
      case 'mixer_toggle_mute_group': {
        applyAndDispatchMixerCommand('toggle_mute_group', { groupId: payload.groupId, muted: payload.muted }).catch(() => {});
        return liveState;
      }
      case 'mixer_set_master': {
        if (typeof payload.fader === 'number') {
          applyAndDispatchMixerCommand('set_master_fader', { fader: payload.fader }).catch(() => {});
        }
        if (typeof payload.mute === 'boolean') {
          applyAndDispatchMixerCommand('set_master_mute', { mute: payload.mute }).catch(() => {});
        }
        return liveState;
      }
      case 'mixer_set_channel': {
        if (typeof payload.fader === 'number') {
          applyAndDispatchMixerCommand('set_channel_fader', { ch: payload.ch, fader: payload.fader }).catch(() => {});
        }
        if (typeof payload.mute === 'boolean') {
          applyAndDispatchMixerCommand('set_channel_mute', { ch: payload.ch, mute: payload.mute }).catch(() => {});
        }
        return liveState;
      }
      case 'send_stage_message': {
        const text = String(payload.text || '').trim();
        return updateLiveState({
          stageMessage: {
            active: Boolean(text),
            text,
            blink: Boolean(payload.blink)
          }
        });
      }
      case 'clear_stage_message': {
        return updateLiveState({
          stageMessage: { active: false, text: '', blink: false }
        });
      }
      case 'set_alert': {
        const text = String(payload.text || '').trim();
        return updateLiveState({
          alert: {
            active: Boolean(text),
            text,
            position: payload.position === 'top' ? 'top' : 'bottom',
            marquee: Boolean(payload.marquee)
          }
        });
      }
      case 'clear_alert': {
        return updateLiveState({
          alert: { active: false, text: '', position: liveState.alert?.position || 'bottom', marquee: false }
        });
      }
      default:
        return liveState;
    }
  }

  const heartbeatTimer = setInterval(() => {
    for (const clientRes of sseClients) {
      try {
        clientRes.write(': ping\n\n');
      } catch {
        sseClients.delete(clientRes);
      }
    }
  }, 25000);
  heartbeatTimer.unref();

  let currentPort = port;

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(reqUrl.pathname);

    try {
      // API Routes
      if (pathname === '/api/info' && req.method === 'GET') {
        const addr = server.address();
        const activePort = typeof addr === 'object' && addr ? addr.port : currentPort;
        const lanUrls = getLanUrls(activePort);
        const primaryLanUrl = lanUrls.find((u) => !u.includes('localhost')) || lanUrls[0];
        return sendJson(res, 200, {
          port: activePort,
          lanUrls,
          primaryLanUrl,
          remoteUrl: `${primaryLanUrl}/remote.html`,
          consoleUrl: `${primaryLanUrl}/`,
          stageUrl: `${primaryLanUrl}/stage.html`,
          projectionUrl: `${lanUrls[0]}/projection.html`,
          obsUrl: `${lanUrls[0]}/projection.html?mode=obs`,
          connectedClients: sseClients.size
        });
      }

      if (pathname === '/api/data' && req.method === 'GET') {
        return sendJson(res, 200, dbData);
      }

      if (pathname === '/api/data' && req.method === 'PUT') {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || !Array.isArray(body.songs) || !Array.isArray(body.themes)) {
          return sendJson(res, 400, { error: 'Estrutura de biblioteca inválida.' });
        }
        saveDbData(body);
        broadcastSse('library_update', dbData);
        return sendJson(res, 200, { ok: true, data: dbData });
      }

      if (pathname === '/api/state' && req.method === 'GET') {
        return sendJson(res, 200, liveState);
      }

      if (pathname === '/api/state' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object') {
          return sendJson(res, 400, { error: 'Estado inválido.' });
        }
        const replace = Boolean(body._replace);
        const cleanBody = { ...body };
        delete cleanBody._replace;
        const next = updateLiveState(cleanBody, replace);
        return sendJson(res, 200, { ok: true, state: next });
      }

      if (pathname === '/api/remote/action' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body || !body.action) {
          return sendJson(res, 400, { error: 'Ação obrigatória não informada.' });
        }
        const next = handleRemoteAction(body.action, body.payload || {});
        return sendJson(res, 200, { ok: true, state: next });
      }

      if (pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });

        sseClients.add(res);
        res.write(`event: init\ndata: ${JSON.stringify({ state: liveState, data: dbData })}\n\n`);

        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (pathname === '/api/lyrics/search' && req.method === 'GET') {
        const q = (reqUrl.searchParams.get('q') || '').trim();
        if (!q) {
          return sendJson(res, 400, { error: 'Informe um título, trecho ou artista em ?q=' });
        }
        try {
          const remoteUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`;
          const upstream = await fetchImpl(remoteUrl, {
            headers: {
              Accept: 'application/json',
              'User-Agent': 'LuminaWorship/1.0'
            },
            signal: AbortSignal.timeout(5000)
          });
          if (!upstream || !upstream.ok) {
            return sendJson(res, 200, {
              query: q,
              results: [],
              source: 'lrclib',
              offline: true,
              error: `Serviço de letras retornou status ${upstream?.status || 'indisponível'}.`
            });
          }
          const jsonList = await upstream.json();
          const results = Array.isArray(jsonList)
            ? jsonList
                .map((item) => {
                  const syncedClean = typeof item.syncedLyrics === 'string'
                    ? item.syncedLyrics.replace(/\[\d{1,3}:\d{2}(?:\.\d{1,3})?\]\s*/g, '').trim()
                    : '';
                  const lyrics = String(item.plainLyrics || syncedClean || '').trim();
                  return {
                    title: String(item.trackName || item.name || q).trim(),
                    artist: String(item.artistName || 'Desconhecido').trim(),
                    album: String(item.albumName || '').trim(),
                    lyrics
                  };
                })
                .filter((r) => r.lyrics.length > 0)
                .slice(0, 12)
            : [];
          return sendJson(res, 200, {
            query: q,
            results,
            source: 'lrclib',
            offline: false
          });
        } catch (err) {
          return sendJson(res, 200, {
            query: q,
            results: [],
            source: 'lrclib',
            offline: true,
            error: err?.message || 'Sem conexão com a internet no momento.'
          });
        }
      }

      if (pathname === '/api/lyrics/fetch-url' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const targetUrl = String(body?.url || '').trim();
        let parsedUrl;
        try {
          parsedUrl = new URL(targetUrl);
        } catch {
          return sendJson(res, 400, { error: 'URL inválida.' });
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          return sendJson(res, 400, { error: 'Apenas URLs http:// ou https:// são permitidas.' });
        }
        if (isBlockedImageHost(parsedUrl.hostname)) {
          return sendJson(res, 400, { error: 'Host local ou privado bloqueado por segurança.' });
        }
        try {
          const upstream = await fetchImpl(parsedUrl.href, {
            headers: {
              Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
              'User-Agent': 'Mozilla/5.0 (compatible; LuminaWorship/1.0)'
            },
            signal: AbortSignal.timeout(8000)
          });
          if (!upstream || !upstream.ok) {
            return sendJson(res, 502, { error: `Não foi possível acessar a página (status ${upstream?.status || 'erro'}).` });
          }
          const html = await upstream.text();
          const decodeEnt = (s) =>
            String(s || '')
              .replace(/&nbsp;/gi, ' ')
              .replace(/&amp;/gi, '&')
              .replace(/&lt;/gi, '<')
              .replace(/&gt;/gi, '>')
              .replace(/&quot;/gi, '"')
              .replace(/&#39;|&apos;/gi, "'")
              .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

          const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
          const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          const rawTitle = decodeEnt((h1Match?.[1] || titleTagMatch?.[1] || 'Louvor Importado').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
          const titleParts = rawTitle.split(/\s+[-–|]\s+/);
          const title = (titleParts[0] || rawTitle).replace(/\s*\(letra.*?\)/i, '').trim();
          const artist = (titleParts[1] || '').replace(/LETRAS\.MUS\.BR|CIFRA CLUB|VAGALUME/gi, '').trim();

          const lyricBlockMatch =
            html.match(/<div[^>]+class="[^"]*(?:lyric-original|cnt-letra|lyrics|letra)[^"]*"[^>]*>([\s\S]*?)<\/div>/i) ||
            html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i) ||
            html.match(/<article[^>]*>([\s\S]*?)<\/article>/i);

          let rawLyricHtml = lyricBlockMatch ? lyricBlockMatch[1] : html;
          rawLyricHtml = rawLyricHtml
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/p>/gi, '\n\n')
            .replace(/<\/div>/gi, '\n')
            .replace(/<[^>]+>/g, '');

          const lyrics = decodeEnt(rawLyricHtml)
            .replace(/\r\n/g, '\n')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();

          if (!lyrics || lyrics.length < 15) {
            return sendJson(res, 422, { error: 'Não foi possível extrair a letra desta página. Copie e cole o texto abaixo.' });
          }

          return sendJson(res, 200, {
            ok: true,
            title: title || 'Louvor da Internet',
            artist,
            lyrics: lyrics.slice(0, 12000),
            url: parsedUrl.href
          });
        } catch (err) {
          return sendJson(res, 502, { error: err?.message || 'Erro ao buscar a letra pela URL.' });
        }
      }

      if (pathname === '/api/images/search' && req.method === 'GET') {
        const q = (reqUrl.searchParams.get('q') || '').trim();
        if (!q) {
          return sendJson(res, 400, { error: 'Informe um tema para buscar imagens em ?q=' });
        }
        try {
          const searchTerm = `${q} filetype:bitmap`;
          const remoteUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(searchTerm)}&gsrlimit=12&prop=imageinfo&iiprop=url|mime|size|extmetadata&iiurlwidth=1280&format=json&origin=*`;
          const upstream = await fetchImpl(remoteUrl, {
            headers: {
              Accept: 'application/json',
              'User-Agent': 'LuminaWorship/1.0'
            },
            signal: AbortSignal.timeout(6000)
          });
          if (!upstream || !upstream.ok) {
            return sendJson(res, 200, {
              query: q,
              results: [],
              source: 'wikimedia',
              offline: true,
              error: `Busca de imagens retornou status ${upstream?.status || 'indisponível'}.`
            });
          }
          const payload = await upstream.json();
          const pages = Object.values(payload?.query?.pages || {});
          const results = pages
            .map((p) => {
              const info = Array.isArray(p.imageinfo) ? p.imageinfo[0] : null;
              if (!info || !String(info.mime || '').startsWith('image/')) return null;
              const mime = String(info.mime || '').toLowerCase();
              if (mime.includes('tiff') || mime.includes('djvu')) return null;
              const cleanTitle = String(p.title || 'Imagem').replace(/^File:/i, '').replace(/\.[^.]+$/, '');
              const authorRaw = info.extmetadata?.Artist?.value || '';
              const author = String(authorRaw).replace(/<[^>]+>/g, '').trim().slice(0, 80);
              const license = String(info.extmetadata?.LicenseShortName?.value || 'CC / Commons').replace(/<[^>]+>/g, '').trim();
              return {
                id: `wm-${p.pageid || cleanTitle}`,
                title: cleanTitle,
                thumbUrl: info.thumburl || info.url,
                fullUrl: info.thumburl || info.url,
                width: info.thumbwidth || info.width || 1280,
                height: info.thumbheight || info.height || 720,
                author,
                license,
                source: 'wikimedia'
              };
            })
            .filter(Boolean)
            .slice(0, 12);
          return sendJson(res, 200, {
            query: q,
            results,
            source: 'wikimedia',
            offline: false
          });
        } catch (err) {
          return sendJson(res, 200, {
            query: q,
            results: [],
            source: 'wikimedia',
            offline: true,
            error: err?.message || 'Sem conexão com a internet no momento.'
          });
        }
      }

      if (pathname === '/api/images/fetch' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const rawUrl = String(body?.url || '').trim();
        let parsedUrl;
        try {
          parsedUrl = new URL(rawUrl);
        } catch {
          return sendJson(res, 400, { error: 'URL de imagem inválida.' });
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          return sendJson(res, 400, { error: 'Apenas URLs http:// ou https:// são permitidas.' });
        }
        if (isBlockedImageHost(parsedUrl.hostname)) {
          return sendJson(res, 400, { error: 'Host local ou privado bloqueado por segurança.' });
        }

        try {
          const upstream = await fetchImpl(parsedUrl.href, {
            headers: {
              Accept: 'image/*',
              'User-Agent': 'LuminaWorship/1.0'
            },
            signal: AbortSignal.timeout(10000)
          });
          if (!upstream || !upstream.ok) {
            return sendJson(res, 502, { error: `Não foi possível baixar a imagem (HTTP ${upstream?.status || 'erro'}).` });
          }
          const contentType = String(upstream.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
          if (!contentType.startsWith('image/')) {
            return sendJson(res, 400, { error: 'O endereço informado não retornou uma imagem válida.' });
          }
          const arrBuf = await upstream.arrayBuffer();
          const buf = Buffer.from(arrBuf);
          if (buf.length > 8 * 1024 * 1024) {
            return sendJson(res, 413, { error: 'Imagem maior que o limite permitido (8 MB).' });
          }
          const dataUrl = `data:${contentType};base64,${buf.toString('base64')}`;
          return sendJson(res, 200, {
            ok: true,
            title: String(body?.title || 'Imagem Baixada').trim(),
            mimeType: contentType,
            dataUrl
          });
        } catch (err) {
          return sendJson(res, 502, { error: err?.message || 'Falha ao baixar imagem.' });
        }
      }

      if (pathname === '/api/cameras/system' && req.method === 'GET') {
        const drivers = [];
        try {
          if (process.platform === 'linux' && fs.existsSync('/sys/class/video4linux')) {
            for (const entry of fs.readdirSync('/sys/class/video4linux')) {
              const namePath = path.join('/sys/class/video4linux', entry, 'name');
              if (fs.existsSync(namePath)) {
                const name = fs.readFileSync(namePath, 'utf8').trim();
                if (name && !drivers.some((d) => d.name === name)) {
                  drivers.push({ name, source: 'v4l2' });
                }
              }
            }
          } else if (process.platform === 'win32') {
            const psCmd =
              "Get-PnpDevice -Class Camera,Image,Media -Status OK -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -match 'cam|video|obs|capture|ndi|droid|iriun|usb|hdmi|elgato|blackmagic|vmix|manycam|virtual|epoc' } | Select-Object -ExpandProperty FriendlyName";
            const out = await new Promise((resolve) => {
              execFile('powershell.exe', ['-NoProfile', '-Command', psCmd], { timeout: 2500 }, (_err, stdout) => {
                resolve(String(stdout || ''));
              });
            });
            for (const line of out.split(/\r?\n/)) {
              const name = line.trim();
              if (name && !drivers.some((d) => d.name === name)) {
                drivers.push({ name, source: 'windows-pnp' });
              }
            }
          }
        } catch {
          // fallback silencioso
        }
        return sendJson(res, 200, { drivers });
      }

      if (pathname === '/api/monitors/system' && req.method === 'GET') {
        const monitors = [];
        try {
          if (process.platform === 'win32') {
            const psCmd =
              "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object { [PSCustomObject]@{ label = $_.DeviceName; isPrimary = $_.Primary; left = $_.Bounds.X; top = $_.Bounds.Y; width = $_.Bounds.Width; height = $_.Bounds.Height; availLeft = $_.WorkingArea.X; availTop = $_.WorkingArea.Y; availWidth = $_.WorkingArea.Width; availHeight = $_.WorkingArea.Height } } | ConvertTo-Json -Compress";
            const out = await new Promise((resolve) => {
              execFile('powershell.exe', ['-NoProfile', '-Command', psCmd], { timeout: 3000 }, (_err, stdout) => {
                resolve(String(stdout || '').trim());
              });
            });
            if (out) {
              const parsed = JSON.parse(out);
              const arr = Array.isArray(parsed) ? parsed : [parsed];
              arr.forEach((m, idx) => {
                if (!m) return;
                monitors.push({
                  index: idx,
                  label: String(m.label || (m.isPrimary ? 'Monitor Principal' : `Monitor ${idx + 1}`)).replace(/^\\\\\.\\/, ''),
                  isPrimary: Boolean(m.isPrimary),
                  left: Number(m.left) || 0,
                  top: Number(m.top) || 0,
                  width: Number(m.width) || 1920,
                  height: Number(m.height) || 1080,
                  availLeft: Number(m.availLeft ?? m.left) || 0,
                  availTop: Number(m.availTop ?? m.top) || 0,
                  availWidth: Number(m.availWidth ?? m.width) || 1920,
                  availHeight: Number(m.availHeight ?? m.height) || 1080,
                  source: 'windows-os'
                });
              });
            }
          } else if (process.platform === 'linux') {
            const out = await new Promise((resolve) => {
              execFile('xrandr', ['--query'], { timeout: 2000 }, (_err, stdout) => {
                resolve(String(stdout || ''));
              });
            });
            let idx = 0;
            for (const line of out.split(/\r?\n/)) {
              const m = line.match(/^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(\d+)\+(\d+)/);
              if (m) {
                monitors.push({
                  index: idx++,
                  label: m[1],
                  isPrimary: Boolean(m[2]),
                  left: Number(m[5]),
                  top: Number(m[6]),
                  width: Number(m[3]),
                  height: Number(m[4]),
                  availLeft: Number(m[5]),
                  availTop: Number(m[6]),
                  availWidth: Number(m[3]),
                  availHeight: Number(m[4]),
                  source: 'linux-xrandr'
                });
              }
            }
          }
        } catch {
          // fallback silencioso
        }
        return sendJson(res, 200, { monitors });
      }

      if (pathname === '/api/external-slides' && req.method === 'GET') {
        const allowedExt = /\.(pptx|ppt|ppsx|pps|pptm|ppsm|potx|potm|pot|odp|otp|pdf)$/i;
        let files = [];
        try {
          fs.mkdirSync(externalSlidesDir, { recursive: true });
          files = fs.readdirSync(externalSlidesDir)
            .filter((name) => allowedExt.test(name))
            .map((name) => {
              const st = fs.statSync(path.join(externalSlidesDir, name));
              return { name, size: st.size, mtimeMs: st.mtimeMs };
            })
            .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
        } catch {
          files = [];
        }
        return sendJson(res, 200, { folder: externalSlidesDir, files });
      }

      if (pathname === '/api/external-slides/file' && req.method === 'GET') {
        const reqName = path.basename(String(urlObj.searchParams.get('name') || ''));
        const fullPath = path.join(externalSlidesDir, reqName);
        if (!reqName || !fs.existsSync(fullPath)) {
          return sendJson(res, 404, { error: 'Arquivo não encontrado na pasta slides-externos.' });
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return fs.createReadStream(fullPath).pipe(res);
      }

      if (pathname === '/api/external-slides/open' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const reqName = path.basename(String(body?.name || ''));
        const fullPath = path.join(externalSlidesDir, reqName);
        if (!reqName || !fs.existsSync(fullPath)) {
          return sendJson(res, 404, { error: 'Arquivo não encontrado na pasta data/slides-externos.' });
        }
        try {
          if (process.platform === 'win32') {
            execFile('cmd.exe', ['/c', 'start', '', fullPath], () => {});
          } else if (process.platform === 'darwin') {
            execFile('open', [fullPath], () => {});
          } else {
            execFile('xdg-open', [fullPath], () => {});
          }
          return sendJson(res, 200, { ok: true, opened: reqName });
        } catch (err) {
          return sendJson(res, 500, { error: err?.message || 'Não foi possível abrir o arquivo no sistema.' });
        }
      }

      if (pathname === '/api/external-slides/open-upload' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const reqName = path.basename(String(body?.name || 'apresentacao.pptx')).replace(/[<>:"/\\|?*]/g, '_');
        const b64 = String(body?.base64 || '');
        if (!reqName || !b64) {
          return sendJson(res, 400, { error: 'Arquivo inválido.' });
        }
        try {
          fs.mkdirSync(externalSlidesDir, { recursive: true });
          const fullPath = path.join(externalSlidesDir, reqName);
          fs.writeFileSync(fullPath, Buffer.from(b64, 'base64'));
          if (process.platform === 'win32') {
            execFile('cmd.exe', ['/c', 'start', '', fullPath], () => {});
          } else if (process.platform === 'darwin') {
            execFile('open', [fullPath], () => {});
          } else {
            execFile('xdg-open', [fullPath], () => {});
          }
          return sendJson(res, 200, { ok: true, opened: reqName, path: fullPath });
        } catch (err) {
          return sendJson(res, 500, { error: err?.message || 'Não foi possível abrir o arquivo no Windows.' });
        }
      }

      if (pathname === '/api/external-slides/save' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const reqName = path.basename(String(body?.name || 'apresentacao.pptx')).replace(/[<>:"/\\|?*]/g, '_');
        const b64 = String(body?.base64 || '');
        if (!reqName || !b64) {
          return sendJson(res, 400, { error: 'Arquivo inválido.' });
        }
        try {
          fs.mkdirSync(externalSlidesDir, { recursive: true });
          const fullPath = path.join(externalSlidesDir, reqName);
          if (!fs.existsSync(fullPath)) {
            fs.writeFileSync(fullPath, Buffer.from(b64, 'base64'));
          }
          return sendJson(res, 200, { ok: true, saved: reqName, path: fullPath });
        } catch (err) {
          return sendJson(res, 500, { error: err?.message || 'Não foi possível salvar o arquivo.' });
        }
      }

      if (pathname === '/api/external-slides' && req.method === 'DELETE') {
        const reqName = path.basename(String(urlObj.searchParams.get('name') || ''));
        const fullPath = path.join(externalSlidesDir, reqName);
        if (reqName && fs.existsSync(fullPath)) {
          try { fs.unlinkSync(fullPath); } catch { /* ignore */ }
        }
        return sendJson(res, 200, { ok: true, deleted: reqName });
      }

      if (pathname === '/api/update/apply-file' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const b64 = String(body?.contentBase64 || '');
        if (!b64) return sendJson(res, 400, { error: 'Arquivo inválido.' });
        try {
          const targetHtml = path.join(__dirname, 'lumina_worship.html');
          if (fs.existsSync(targetHtml)) fs.copyFileSync(targetHtml, `${targetHtml}.bak`);
          fs.writeFileSync(targetHtml, Buffer.from(b64, 'base64'));
          return sendJson(res, 200, { ok: true, message: 'Atualização aplicada sem perder dados!' });
        } catch (err) {
          return sendJson(res, 500, { error: err?.message || 'Erro ao aplicar atualização.' });
        }
      }

      if (pathname === '/api/update/apply-url' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const url = String(body?.url || '').trim();
        if (!/^https?:\/\//i.test(url)) return sendJson(res, 400, { error: 'URL inválida.' });
        try {
          const r = await fetch(url);
          if (!r.ok) return sendJson(res, 502, { error: `Falha ao baixar (HTTP ${r.status}).` });
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length < 50000) return sendJson(res, 400, { error: 'Arquivo baixado parece inválido ou incompleto.' });
          const targetHtml = path.join(__dirname, 'lumina_worship.html');
          if (fs.existsSync(targetHtml)) fs.copyFileSync(targetHtml, `${targetHtml}.bak`);
          fs.writeFileSync(targetHtml, buf);
          return sendJson(res, 200, { ok: true, message: 'Atualizado pela nuvem sem perder dados!' });
        } catch (err) {
          return sendJson(res, 500, { error: err?.message || 'Erro ao baixar atualização.' });
        }
      }

      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, status: 'ready' });
      }

      if (pathname === '/api/update/check' && req.method === 'GET') {
        let localManifest = { version: '1.0.0', releaseDate: '', notes: '' };
        try {
          const vp = path.join(__dirname, 'version.json');
          if (fs.existsSync(vp)) localManifest = JSON.parse(fs.readFileSync(vp, 'utf8'));
        } catch { /* ignore */ }

        let updateAvailable = false;
        let remoteVersion = localManifest.version;
        let source = 'local';
        let message = `Você está na versão ${localManifest.version} (atualizado).`;

        // 1. Se instalado via Git (GitHub), verifica commits mais recentes automaticamente
        if (fs.existsSync(path.join(__dirname, '.git'))) {
          source = 'git';
          const behindCount = await new Promise((resolve) => {
            execFile('git', ['fetch', '--quiet'], { cwd: __dirname, timeout: 6000 }, () => {
              execFile('git', ['rev-list', '--count', 'HEAD..@{u}'], { cwd: __dirname, timeout: 3000 }, (err, stdout) => {
                if (err) return resolve(0);
                resolve(parseInt(String(stdout || '0').trim(), 10) || 0);
              });
            });
          });
          if (behindCount > 0) {
            updateAvailable = true;
            remoteVersion = `${localManifest.version}+${behindCount}`;
            message = `Nova atualização encontrada (${behindCount} melhoria(s) disponível(is))!`;
          }
        } else if (dbData?.settings?.updateManifestUrl && /^https:\/\//i.test(dbData.settings.updateManifestUrl)) {
          // 2. Ou verifica manifesto JSON remoto HTTPS configurado pela igreja
          source = 'manifest';
          try {
            const resp = await fetch(dbData.settings.updateManifestUrl, { signal: AbortSignal.timeout(5000) });
            if (resp.ok) {
              const rem = await resp.json();
              if (rem?.version && String(rem.version) !== String(localManifest.version)) {
                updateAvailable = true;
                remoteVersion = String(rem.version);
                message = `Nova versão ${remoteVersion} disponível!`;
              }
            }
          } catch {
            // sem internet no momento
          }
        }

        return sendJson(res, 200, {
          currentVersion: localManifest.version,
          remoteVersion,
          updateAvailable,
          source,
          message,
          notes: localManifest.notes || ''
        });
      }

      if (pathname === '/api/update/apply' && req.method === 'POST') {
        if (!fs.existsSync(path.join(__dirname, '.git'))) {
          return sendJson(res, 400, {
            error: 'Para atualizar automaticamente, mantenha a pasta sincronizada via Git/GitHub ou execute o novo INSTALAR-NO-PC.bat (que preserva todos os seus louvores e Bíblias).'
          });
        }
        const pullResult = await new Promise((resolve) => {
          execFile('git', ['pull', '--ff-only'], { cwd: __dirname, timeout: 15000 }, (err, stdout, stderr) => {
            if (err) resolve({ ok: false, output: String(stderr || err.message || 'Erro ao atualizar.') });
            else resolve({ ok: true, output: String(stdout || 'Atualizado com sucesso!') });
          });
        });
        if (!pullResult.ok) {
          return sendJson(res, 500, { error: pullResult.output });
        }
        return sendJson(res, 200, {
          ok: true,
          message: 'Sistema atualizado com sucesso! Recarregue a página para usar a nova versão.',
          output: pullResult.output
        });
      }

      if (pathname === '/api/bible/catalog' && req.method === 'GET') {
        ensureMultiBibleData(dbData);
        return sendJson(res, 200, {
          activeVersion: dbData.activeBibleVersion,
          catalog: BIBLE_DOWNLOAD_CATALOG,
          installed: (dbData.bibles || []).map((b) => ({
            id: b.id,
            version: b.version,
            name: b.name,
            bookCount: b.bookCount || b.books?.length || 0,
            isComplete: Boolean(b.isComplete || (b.books?.length || 0) >= 66)
          }))
        });
      }

      if (pathname === '/api/bible/download' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const reqId = String(body?.id || '').toLowerCase().trim();
        const entry = BIBLE_DOWNLOAD_CATALOG.find(
          (item) => item.id === reqId || item.version.toLowerCase() === reqId
        );
        if (!entry) {
          return sendJson(res, 400, { error: 'Tradução não encontrada no catálogo oficial de download.' });
        }

        // 1. Verifica cópia local em data/bibles/<id>.json (LucasOlmedo/biblia-database-xml-sql-json)
        const localBiblePath = path.join(__dirname, 'data', 'bibles', `${entry.id}.json`);
        if (fs.existsSync(localBiblePath)) {
          try {
            const rawLocal = fs.readFileSync(localBiblePath, 'utf8');
            const parsedJson = JSON.parse(String(rawLocal || '').replace(/^\uFEFF/, ''));
            const bibleObj = parseImportedBibleJson(parsedJson, entry.version);
            bibleObj.name = entry.name;
            const installed = upsertBibleVersion(dbData, bibleObj);
            saveDbData(dbData);
            broadcastSse('library_update', dbData);
            return sendJson(res, 200, {
              ok: true,
              version: installed.version,
              name: installed.name,
              bookCount: installed.bookCount,
              isComplete: installed.isComplete,
              bible: installed,
              data: dbData,
              source: 'local-cache'
            });
          } catch {
            // se falhar leitura local, segue para download online
          }
        }

        const urlsToTry = [entry.url, ...(entry.fallbackUrls || [])];
        let lastErr = 'Sem conexão com a internet.';
        for (const targetUrl of urlsToTry) {
          try {
            const upstream = await fetchImpl(targetUrl, {
              headers: {
                Accept: 'application/json, text/plain',
                'User-Agent': 'LuminaWorship/1.0'
              },
              signal: AbortSignal.timeout(20000)
            });
            if (!upstream || !upstream.ok) {
              lastErr = `Status HTTP ${upstream?.status || 'indisponível'}`;
              continue;
            }
            const rawText = await upstream.text();
            const parsedJson = JSON.parse(String(rawText || '').replace(/^\uFEFF/, ''));
            const bibleObj = parseImportedBibleJson(parsedJson, entry.version);
            bibleObj.name = entry.name;
            const installed = upsertBibleVersion(dbData, bibleObj);
            saveDbData(dbData);
            broadcastSse('library_update', dbData);
            return sendJson(res, 200, {
              ok: true,
              version: installed.version,
              name: installed.name,
              bookCount: installed.bookCount,
              isComplete: installed.isComplete,
              bible: installed,
              data: dbData
            });
          } catch (err) {
            lastErr = err?.message || 'Erro de rede ao baixar Bíblia.';
          }
        }

        return sendJson(res, 200, {
          ok: false,
          offline: true,
          error: lastErr
        });
      }

      if (pathname === '/api/mixer/state' && req.method === 'GET') {
        if (!dbData.mixer) dbData.mixer = createInitialMixerState();
        return sendJson(res, 200, dbData.mixer);
      }

      if (pathname === '/api/mixer/ping' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const rawIp = body?.ip ?? dbData.mixer?.ip ?? '172.14.45.1';
        const httpPort = Number(body?.httpPort ?? dbData.mixer?.httpPort ?? 80) || 80;
        const check = validateLocalMixerHost(rawIp);
        if (!check.valid) {
          return sendJson(res, 400, { ok: false, reachable: false, error: check.reason });
        }
        const webUrl = `http://${check.normalized}${httpPort === 80 ? '' : `:${httpPort}`}/`;
        const started = Date.now();
        try {
          const upstream = await fetchImpl(webUrl, {
            method: 'GET',
            signal: AbortSignal.timeout(2500)
          });
          const latencyMs = Date.now() - started;
          const reachable = Boolean(upstream);
          dbData.mixer.ip = check.normalized;
          dbData.mixer.httpPort = httpPort;
          dbData.mixer.connected = reachable;
          dbData.mixer.lastLatencyMs = latencyMs;
          dbData.mixer.lastCommandLog = `Mesa respondendo em ${check.normalized} (${latencyMs}ms)`;
          saveDbData(dbData);
          broadcastSse('library_update', dbData);
          return sendJson(res, 200, {
            ok: true,
            reachable,
            ip: check.normalized,
            httpPort,
            webUrl,
            latencyMs,
            status: upstream?.status || 200
          });
        } catch (err) {
          const latencyMs = Date.now() - started;
          dbData.mixer.ip = check.normalized;
          dbData.mixer.httpPort = httpPort;
          dbData.mixer.connected = false;
          dbData.mixer.lastLatencyMs = null;
          saveDbData(dbData);
          return sendJson(res, 200, {
            ok: false,
            reachable: false,
            ip: check.normalized,
            httpPort,
            webUrl,
            latencyMs,
            error: err?.message || `Sem resposta de ${check.normalized} na rede atual.`
          });
        }
      }

      if (pathname === '/api/mixer/command' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const action = String(body?.action || '').trim();
        if (!action) {
          return sendJson(res, 400, { error: 'Informe a ação da mesa em body.action.' });
        }
        if (body?.config?.ip != null) {
          const hostCheck = validateLocalMixerHost(body.config.ip);
          if (!hostCheck.valid) {
            return sendJson(res, 400, { error: hostCheck.reason });
          }
          body.config.ip = hostCheck.normalized;
        }
        const result = await applyAndDispatchMixerCommand(action, body.payload || {}, body.config || null);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'Endpoint não encontrado.' });
      }

      // Static file server with strict path traversal protection
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const normalized = path.normalize(relPath);
      if (normalized.startsWith('..') || path.isAbsolute(normalized)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      const targetPath = path.resolve(PUBLIC_DIR, normalized);
      if (!targetPath.startsWith(PUBLIC_DIR + path.sep) && targetPath !== PUBLIC_DIR) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      if (!fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(targetPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const content = fs.readFileSync(targetPath);

      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache'
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(content);
      }
    } catch (err) {
      const status = err.statusCode || 500;
      sendJson(res, status, { error: err.message || 'Erro interno do servidor.' });
    }
  });

  function listen(listenPort = currentPort) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort, '0.0.0.0', () => {
        server.removeListener('error', reject);
        const addr = server.address();
        currentPort = typeof addr === 'object' && addr ? addr.port : listenPort;
        resolve({
          port: currentPort,
          lanUrls: getLanUrls(currentPort)
        });
      });
    });
  }

  function close() {
    clearInterval(heartbeatTimer);
    for (const clientRes of sseClients) {
      try {
        clientRes.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return {
    server,
    listen,
    close,
    getData: () => dbData,
    getState: () => liveState
  };
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();

if (isDirectRun) {
  const app = createServer({
    port: Number(process.env.PORT) || 3000
  });
  app
    .listen()
    .then(({ port, lanUrls }) => {
      console.log(`\n✨ Lumina Worship rodando na porta ${port}`);
      console.log(`   Painel do Operador: ${lanUrls[0]}/`);
      console.log(`   Telão (Projeção):   ${lanUrls[0]}/projection.html`);
      console.log(`   OBS Lower-Thirds:   ${lanUrls[0]}/projection.html?mode=obs`);
      console.log(`   Retorno de Palco:   ${lanUrls[0]}/stage.html`);
      console.log(`   Controle Remoto:    ${lanUrls[0]}/remote.html`);
      if (lanUrls.length > 1) {
        console.log(`   Rede Local (Wi-Fi): ${lanUrls.slice(1).join(', ')}/remote.html`);
      }
    })
    .catch((err) => {
      console.error('Erro ao iniciar servidor Lumina Worship:', err);
      process.exit(1);
    });
}
