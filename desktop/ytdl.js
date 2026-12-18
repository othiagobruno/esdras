// Baixa o áudio do YouTube pela conexão deste Mac (o YouTube bloqueia o IP do servidor).
// Usa o binário oficial do yt-dlp, guardado em userData/ytdl, conferido pelo SHA-256 publicado na
// release e atualizado no máximo uma vez por dia: o YouTube muda sempre e versões velhas param.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const RELEASE = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
const ASSET = 'yt-dlp_macos';
const DAY = 24 * 3600 * 1000;
const MAX_DURATION = 20 * 60;
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

const PERMANENT = [
  [/private video|is private/i, 'Este vídeo é privado.'],
  [/has been removed|been terminated|copyright/i, 'Este vídeo foi removido do YouTube.'],
  [/members-only|join this channel/i, 'Este vídeo é exclusivo para membros do canal.'],
  [/confirm your age|age-restricted|inappropriate for some/i, 'Conteúdo com restrição de idade não pode ser importado.'],
  [/in your country/i, 'Este vídeo não está disponível no seu país.'],
  [/premieres in|live event|is live/i, 'Transmissões ao vivo não podem ser importadas.'],
  [/does not pass filter/i, 'Vídeo ao vivo ou longo demais (máximo 20 minutos).'],
  [/video is not available|video unavailable/i, 'Este vídeo não está disponível no YouTube.'],
];

/** Transforma a saída de erro do yt-dlp em { message, permanent }. */
function explain(stderr) {
  for (const [re, message] of PERMANENT) if (re.test(stderr)) return { message, permanent: true };
  if (/not a bot|sign in to confirm/i.test(stderr))
    return { message: 'O YouTube pediu uma verificação a esta conexão. Tente de novo mais tarde.', permanent: false };
  return { message: 'Não foi possível baixar do YouTube agora.', permanent: false };
}

/** Só YouTube; watch?v=X&list=Y vira a playlist inteira (mesma regra do servidor). */
function normalizeUrl(raw) {
  let u;
  try {
    u = new URL(/^https?:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (!HOSTS.has(u.hostname.toLowerCase())) return null;
  const list = u.searchParams.get('list');
  const id = u.hostname === 'youtu.be' ? u.pathname.split('/')[1] : u.searchParams.get('v');
  if (list && /^[A-Za-z0-9_-]+$/.test(list) && u.hostname !== 'youtu.be') return `https://www.youtube.com/playlist?list=${list}`;
  if (id) return ID_RE.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
  return `https://www.youtube.com${u.pathname}${u.search}`;
}

function entry(e) {
  const artist = (e.artists && e.artists[0]) || e.artist || e.channel || e.uploader || '';
  return {
    id: e.id,
    title: e.track || e.title || e.id,
    artist: String(artist).replace(/\s*-\s*Topic$/, '').trim(),
    durationSec: Math.round(e.duration || 0),
    thumbnail: `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
    url: `https://www.youtube.com/watch?v=${e.id}`,
  };
}

function toResolve(info) {
  if (info._type === 'playlist' || info.entries) {
    return {
      kind: 'playlist',
      id: info.id || '',
      title: info.title || 'Playlist',
      author: info.uploader || info.channel || '',
      entries: (info.entries || []).filter((e) => e && ID_RE.test(String(e.id))).map(entry),
    };
  }
  const e = entry(info);
  return { kind: 'video', id: e.id, title: e.title, author: e.artist, entries: [e] };
}

class YtDl {
  /** @param {string} dir pasta de dados  @param {string} execPath executável do Electron (faz o papel do Node) */
  constructor(dir, execPath, fetchImpl = fetch) {
    this.dir = dir;
    this.bin = path.join(dir, ASSET);
    this.meta = path.join(dir, 'version.json');
    this.node = path.join(dir, 'node');
    this.execPath = execPath;
    this.fetch = fetchImpl;
    this.children = new Set();
    this.ready = null;
  }

  /** Garante o binário (uma vez por vez). Sem internet para atualizar, usa o que já existe. */
  ensure() {
    this.ready ??= this._ensure().finally(() => (this.ready = null));
    return this.ready;
  }

  async _ensure() {
    await fsp.mkdir(this.dir, { recursive: true });
    const meta = await fsp.readFile(this.meta, 'utf8').then(JSON.parse).catch(() => ({}));
    const have = fs.existsSync(this.bin);
    if (have && Date.now() - (meta.checkedAt || 0) < DAY) return;
    try {
      const rel = await (await this._get(RELEASE)).json();
      if (!have || rel.tag_name !== meta.version) await this._install(rel);
      await fsp.writeFile(this.meta, JSON.stringify({ version: rel.tag_name, checkedAt: Date.now() }));
    } catch (e) {
      if (!have) throw new Error('Não foi possível preparar o download do YouTube. Verifique sua internet.', { cause: e });
    }
  }

  async _get(url) {
    const res = await this.fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} em ${url}`);
    return res;
  }

  async _install(rel) {
    const asset = (rel.assets || []).find((a) => a.name === ASSET);
    const want = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest || '')?.[1];
    if (!want) throw new Error('release do yt-dlp sem SHA-256');
    const data = Buffer.from(await (await this._get(asset.browser_download_url)).arrayBuffer());
    const got = crypto.createHash('sha256').update(data).digest('hex');
    if (got !== want) throw new Error('SHA-256 do yt-dlp não confere');
    const tmp = `${this.bin}.tmp`;
    await fsp.writeFile(tmp, data, { mode: 0o755 });
    await fsp.rename(tmp, this.bin);
  }

  async _run(args, timeoutMs) {
    await this.ensure();
    // o yt-dlp precisa de um JavaScript para ler o player: o próprio Electron serve de Node
    await fsp.writeFile(this.node, '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "$ESDRAS_EXEC" "$@"\n', { mode: 0o755 });
    return new Promise((resolve, reject) => {
      const child = spawn(
        this.bin,
        ['--ignore-config', '--no-progress', '--no-js-runtimes', '--js-runtimes', `node:${this.node}`, ...args],
        { env: { ...process.env, ESDRAS_EXEC: this.execPath }, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      this.children.add(child);
      const out = [];
      let err = '';
      const timer = setTimeout(() => child.kill(), timeoutMs);
      child.stdout.on('data', (d) => out.push(d));
      child.stderr.on('data', (d) => (err = (err + d).slice(-8000)));
      child.on('error', reject);
      child.on('close', (code) => {
        clearTimeout(timer);
        this.children.delete(child);
        resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: err });
      });
    });
  }

  /** Baixa o áudio de um vídeo. Devolve { ok, ext, data } ou { ok: false, message, permanent }. */
  async download(id) {
    if (!ID_RE.test(String(id))) return { ok: false, message: 'Vídeo inválido.', permanent: true };
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'esdras-'));
    try {
      const r = await this._run(
        [
          '--no-playlist', '-f', 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio', '--max-filesize', '95M',
          '--match-filters', `duration <=? ${MAX_DURATION} & !is_live`, '-o', path.join(tmp, 'audio.%(ext)s'),
          '--', `https://www.youtube.com/watch?v=${id}`,
        ],
        10 * 60 * 1000
      );
      const file = (await fsp.readdir(tmp)).find((f) => /^audio\.(m4a|webm|opus|mp3|ogg|mp4)$/.test(f));
      if (r.code !== 0 || !file) return { ok: false, ...explain(r.stderr + r.stdout) };
      return { ok: true, ext: path.extname(file).slice(1), data: await fsp.readFile(path.join(tmp, file)) };
    } catch (e) {
      return { ok: false, message: e.message, permanent: false };
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  }

  /** Lê um link (vídeo ou playlist) sem baixar. Devolve { ok, result } ou { ok: false, message }. */
  async resolve(raw) {
    const url = normalizeUrl(String(raw).trim());
    if (!url) return { ok: false, message: 'Cole um link válido do YouTube ou YouTube Music.' };
    try {
      const r = await this._run(['-J', '--flat-playlist', '--playlist-end', '200', '--', url], 90 * 1000);
      if (r.code !== 0) return { ok: false, message: explain(r.stderr).message };
      return { ok: true, result: toResolve(JSON.parse(r.stdout)) };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  }

  stop() {
    for (const c of this.children) c.kill();
  }
}

module.exports = { YtDl, normalizeUrl, explain, toResolve };
