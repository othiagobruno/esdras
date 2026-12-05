/**
 * esdras-ytdl — serviço interno de mídia: importa áudio do YouTube / YouTube Music,
 * separa as faixas (Demucs) e renderiza tom/mix com ffmpeg.
 *
 * - É chamado apenas pela API (esdras-api) via service binding, com X-Internal-Token.
 * - POST /resolve  -> resolve um link (música ou playlist) usando yt-dlp no Container.
 * - POST /enqueue  -> coloca jobs nas filas:
 *     • DOWNLOAD_QUEUE (esdras-downloads): downloads do YouTube, poucos por vez e com pausas,
 *       repetindo erros temporários (limite do YouTube) com espera crescente e em outra instância.
 *     • IMPORT_QUEUE (esdras-imports): separação e renderizações.
 *
 * Separação de playlists grandes: cada música vai para a instância do separador com menos
 * músicas na fila (contadas no Durable Object, sem acordar o container). O job não segura o
 * consumidor da fila: ele envia a música, acompanha ~40 s e se re-agenda (mensagem nova) até
 * terminar. Assim nenhuma música estoura o limite de tempo do consumidor esperando a vez.
 */
import { Container } from '@cloudflare/containers';

export interface Env {
  YTDL: DurableObjectNamespace<YtdlContainer>;
  SEPARATOR: DurableObjectNamespace<SeparatorContainer>;
  BUCKET: R2Bucket;
  IMPORT_QUEUE: Queue<ImportJob>;
  /** Fila só de downloads. Se não existir, os downloads usam a IMPORT_QUEUE. */
  DOWNLOAD_QUEUE?: Queue<ImportJob>;
  API: Fetcher;
  INTERNAL_TOKEN: string;
  YTDLP_COOKIES?: string;
  YTDLP_PROXY?: string;
  MAX_DURATION_SEC?: string;
  CONTAINER_INSTANCES?: string;
  SEPARATOR_INSTANCES?: string;
  /** Tentativas de download antes de desistir (padrão 7, ~50 min no total). */
  DOWNLOAD_MAX_ATTEMPTS?: string;
  /** Somente desenvolvimento: usa um servidor yt-dlp local em vez do Container. */
  DEV_CONTAINER_URL?: string;
  /** Somente desenvolvimento: usa um separador (Demucs) local em vez do Container. */
  DEV_SEPARATOR_URL?: string;
}

/** Download de um vídeo do YouTube. */
export interface DownloadJob {
  type?: 'download';
  songId: string;
  videoId: string;
}

/** Renderização com ffmpeg: faixas com tom alterado ou mix exportado. */
export interface RenderJob {
  type: 'render';
  renderId: string;
  songId: string;
  op: 'pitch' | 'mix';
  semitones: number;
  tempo?: number;
  outputKey?: string;
  inputs: { name: string; url: string; volume?: number; outputKey?: string; formant?: boolean }[];
}

/** Separação em faixas com Demucs (htdemucs_6s) no Container separador. */
export interface SeparateJob {
  type: 'separate';
  songId: string;
  url: string;
  /** instância do separador escolhida (fica fixa: os arquivos ficam nela) */
  instance?: number;
  /** quando a separação começou (ms) */
  since?: number;
  /** quantas vezes o job foi reenviado ao separador (container reiniciou, falha...) */
  restarts?: number;
}

export type ImportJob = DownloadJob | RenderJob | SeparateJob;

export class YtdlContainer extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = '10m';
  enableInternet = true;

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = {
      PORT: '8080',
      INTERNAL_TOKEN: env.INTERNAL_TOKEN ?? '',
      YTDLP_COOKIES: env.YTDLP_COOKIES ?? '',
      YTDLP_PROXY: env.YTDLP_PROXY ?? '',
      MAX_DURATION_SEC: env.MAX_DURATION_SEC ?? '1200',
    };
  }
}

const CLAIM_TTL_MS = 3 * 60 * 60 * 1000;

/** Container com Demucs em CPU (instância maior: 4 vCPU / 12 GB). */
export class SeparatorContainer extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = '15m';
  enableInternet = true;

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = { PORT: '8080', INTERNAL_TOKEN: env.INTERNAL_TOKEN ?? '', OMP_NUM_THREADS: '4' };
  }

  // Contagem das músicas enviadas a esta instância. Fica no storage do Durable Object, então
  // dá para consultar sem ligar o container (que demora a subir e custa enquanto está ligado).
  private async claims(): Promise<Record<string, number>> {
    const all = (await this.ctx.storage.get<Record<string, number>>('esdras-claims')) ?? {};
    const now = Date.now();
    for (const [k, t] of Object.entries(all)) if (now - t > CLAIM_TTL_MS) delete all[k];
    return all;
  }

  async load(): Promise<number> {
    return Object.keys(await this.claims()).length;
  }

  async claim(songId: string): Promise<number> {
    const all = await this.claims();
    all[songId] = Date.now();
    await this.ctx.storage.put('esdras-claims', all);
    return Object.keys(all).length;
  }

  async release(songId: string): Promise<void> {
    const all = await this.claims();
    delete all[songId];
    await this.ctx.storage.put('esdras-claims', all);
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const STEMS = ['vocals', 'guitar', 'drums', 'bass', 'piano', 'other'];

function hash(s: string) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return Math.abs(h);
}

function intVar(v: string | undefined, def: number) {
  const n = Number(v ?? '');
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
}

/** Erro que vale a pena repetir mais tarde (limite do YouTube, rede, container subindo...). */
class TransientError extends Error {
  constructor(message: string, public reason = 'unknown') {
    super(message);
  }
}

/** Erro definitivo: avisa a API e não repete. */
class PermanentError extends Error {}

/**
 * Encaminha uma chamada ao servidor yt-dlp. `slot` escolhe a instância (o mesmo número cai
 * sempre na mesma instância; números diferentes espalham as tentativas por IPs diferentes).
 */
async function callYtdl(env: Env, path: string, body: unknown, slot?: number): Promise<Response> {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': env.INTERNAL_TOKEN },
    body: JSON.stringify(body),
  };
  if (env.DEV_CONTAINER_URL) {
    return fetch(env.DEV_CONTAINER_URL.replace(/\/$/, '') + path, init);
  }
  const instances = intVar(env.CONTAINER_INSTANCES, 3);
  const idx = (slot ?? Math.floor(Math.random() * instances)) % instances;
  // mesmo nome usado pelo getRandom() de @cloudflare/containers: reaproveita as instâncias
  const stub = env.YTDL.get(env.YTDL.idFromName(`instance-${idx}`));
  return stub.fetch(new Request('http://container' + path, init));
}

async function reportResult(env: Env, payload: Record<string, unknown>, path = '/v1/internal/import-result'): Promise<void> {
  const res = await env.API.fetch('https://esdras-api' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': env.INTERNAL_TOKEN },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`API respondeu ${res.status}: ${await res.text()}`);
  }
}

interface ContainerError {
  error?: string;
  detail?: string;
  reason?: string;
  retryable?: boolean;
}

async function readError(res: Response): Promise<ContainerError> {
  try {
    const data = (await res.json()) as ContainerError;
    if (data.detail) console.error(`container ${res.status} ${data.reason ?? ''}: ${data.error} :: ${data.detail}`);
    return data;
  } catch {
    return {};
  }
}

/** Converte a resposta de erro do container no erro certo (temporário ou definitivo). */
async function containerError(res: Response, fallback: string): Promise<Error> {
  const data = await readError(res);
  const message = data.error || fallback;
  const retryable = data.retryable ?? (res.status >= 500 || res.status === 429);
  return retryable ? new TransientError(message, data.reason) : new PermanentError(message);
}

/**
 * Corpo com tamanho conhecido para o R2: respostas vindas do Container (via Durable Object)
 * não contam como "known length", então passamos por um FixedLengthStream.
 */
function r2Body(res: Response): ReadableStream | Promise<ArrayBuffer> {
  const len = Number(res.headers.get('content-length') ?? '');
  if (res.body && Number.isFinite(len) && len > 0) {
    const { readable, writable } = new FixedLengthStream(len);
    void res.body.pipeTo(writable);
    return readable;
  }
  return res.arrayBuffer();
}

// ---------------------------------------------------------------- download

/** Espera antes de cada nova tentativa (s): ~50 min no total, para o YouTube liberar o IP. */
const DOWNLOAD_BACKOFF = [45, 120, 240, 420, 720, 1020];

function downloadDelay(attempt: number) {
  const base = DOWNLOAD_BACKOFF[Math.min(attempt - 1, DOWNLOAD_BACKOFF.length - 1)];
  return Math.round(base * (0.85 + Math.random() * 0.3));
}

async function processDownload(env: Env, job: DownloadJob, attempt: number): Promise<void> {
  // cada tentativa vai para outra instância (outro IP), começando por uma fixa por vídeo
  const res = await callYtdl(env, '/download', { id: job.videoId }, hash(job.videoId) + attempt - 1);
  if (!res.ok) throw await containerError(res, 'Falha ao baixar do YouTube.');
  const ext = (res.headers.get('x-ext') ?? 'm4a').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'm4a';
  const contentType = res.headers.get('content-type') ?? 'audio/mp4';
  let meta: Record<string, unknown> = {};
  try {
    meta = JSON.parse(atob(res.headers.get('x-meta') ?? '')) as Record<string, unknown>;
  } catch {
    // metadados são opcionais
  }
  const key = `originals/${job.songId}.${ext}`;
  const obj = await env.BUCKET.put(key, await r2Body(res), { httpMetadata: { contentType } });
  if (!obj || obj.size < 16 * 1024) throw new TransientError('O áudio baixado veio incompleto.', 'empty');
  await reportResult(env, {
    songId: job.songId,
    ok: true,
    key,
    ext,
    contentType,
    sizeBytes: obj.size,
    title: meta.title ?? '',
    artist: meta.artist ?? '',
  });
}

async function handleDownload(env: Env, msg: Message<ImportJob>, job: DownloadJob): Promise<void> {
  const maxAttempts = intVar(env.DOWNLOAD_MAX_ATTEMPTS, 7);
  try {
    await processDownload(env, job, msg.attempts);
    msg.ack();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`download ${job.songId} (${job.videoId}) tentativa ${msg.attempts}/${maxAttempts}: ${message}`);
    if (err instanceof PermanentError) {
      await reportResult(env, { songId: job.songId, ok: false, error: message }).catch((e) => console.error('reportar', e));
      msg.ack();
      return;
    }
    if (msg.attempts >= maxAttempts) {
      await reportResult(env, {
        songId: job.songId,
        ok: false,
        error: 'O YouTube está limitando os downloads do servidor agora. Toque em tentar de novo daqui a alguns minutos.',
      }).catch((e) => console.error('reportar', e));
      msg.ack();
      return;
    }
    const delaySeconds = downloadDelay(msg.attempts);
    // avisa a API (a música continua "baixando", com a explicação da espera)
    await reportResult(env, {
      songId: job.songId,
      ok: true,
      retrying: true,
      attempt: msg.attempts + 1,
      maxAttempts,
      retryInSec: delaySeconds,
      reason: err instanceof TransientError ? err.reason : 'network',
      error: message,
    }).catch(() => {});
    msg.retry({ delaySeconds });
  }
}

// ---------------------------------------------------------------- render

/** Chama /process no container (com até 3 tentativas em instâncias diferentes) e grava o MP3 no R2. */
async function renderToR2(env: Env, body: Record<string, unknown>, key: string): Promise<void> {
  let lastErr: Error | null = null;
  const start = Math.floor(Math.random() * 1000);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await callYtdl(env, '/process', body, start + attempt);
    if (res.ok) {
      await env.BUCKET.put(key, await r2Body(res), { httpMetadata: { contentType: 'audio/mpeg' } });
      return;
    }
    lastErr = await containerError(res, 'Falha ao processar o áudio.');
    console.error(`render ${key} tentativa ${attempt}: ${res.status} ${lastErr.message}`);
    if (lastErr instanceof PermanentError) throw lastErr;
    await sleep(1500 * attempt);
  }
  throw lastErr ?? new TransientError('sem resposta do container');
}

async function processRender(env: Env, job: RenderJob): Promise<void> {
  const report = (payload: Record<string, unknown>) =>
    reportResult(env, { renderId: job.renderId, ...payload }, '/v1/internal/render-result');
  try {
    const outputs: { name: string; key: string }[] = [];
    if (job.op === 'pitch') {
      // as faixas são processadas em paralelo (espalhadas entre as instâncias do Container)
      const inputs = job.inputs.filter((i) => i.outputKey);
      const queue = [...inputs];
      const worker = async () => {
        for (let input = queue.shift(); input; input = queue.shift()) {
          await renderToR2(env, { op: 'pitch', url: input.url, semitones: job.semitones, formant: !!input.formant }, input.outputKey!);
        }
      };
      await Promise.all([worker(), worker(), worker()]); // até 3 faixas ao mesmo tempo
      inputs.forEach((i) => outputs.push({ name: i.name, key: i.outputKey! }));
    } else {
      if (!job.outputKey) throw new PermanentError('outputKey ausente');
      await renderToR2(env, { op: 'mix', inputs: job.inputs, semitones: job.semitones, tempo: job.tempo ?? 1 }, job.outputKey);
      outputs.push({ name: 'mix', key: job.outputKey });
    }
    await report({ ok: true, outputs });
  } catch (err) {
    if (err instanceof PermanentError) {
      await report({ ok: false, error: err.message });
      return;
    }
    throw err;
  }
}

// ---------------------------------------------------------------- separação

/** Tempo máximo de uma separação, contando a espera na fila do separador. */
const SEPARATION_MAX_MS = 5 * 60 * 60 * 1000;
/** Quanto tempo cada mensagem acompanha o separador antes de se re-agendar. */
const POLL_WINDOW_MS = 40_000;
const POLL_EVERY_MS = 4_000;

function separatorCount(env: Env) {
  return env.DEV_SEPARATOR_URL ? 1 : intVar(env.SEPARATOR_INSTANCES, 3);
}

function separatorStub(env: Env, instance: number) {
  return env.SEPARATOR.get(env.SEPARATOR.idFromName(`sep-${instance}`));
}

/** Escolhe a instância com menos músicas na fila (empate: a de menor carga pelo hash da música). */
async function pickSeparator(env: Env, songId: string): Promise<number> {
  const n = separatorCount(env);
  if (env.DEV_SEPARATOR_URL || n === 1) return 0;
  const loads = await Promise.all(
    Array.from({ length: n }, (_, i) => separatorStub(env, i).load().catch(() => Number.MAX_SAFE_INTEGER))
  );
  const offset = hash(songId) % n;
  let best = offset;
  for (let k = 0; k < n; k++) {
    const i = (offset + k) % n;
    if (loads[i] < loads[best]) best = i;
  }
  await separatorStub(env, best).claim(songId).catch(() => {});
  return best;
}

async function releaseSeparator(env: Env, instance: number | undefined, songId: string) {
  if (env.DEV_SEPARATOR_URL || instance === undefined) return;
  await separatorStub(env, instance).release(songId).catch(() => {});
}

/** Cliente HTTP do separador, preso a UMA instância (os arquivos da música ficam nela). */
function separatorClient(env: Env, instance: number) {
  const headers = { 'content-type': 'application/json', 'x-internal-token': env.INTERNAL_TOKEN };
  if (env.DEV_SEPARATOR_URL) {
    const base = env.DEV_SEPARATOR_URL.replace(/\/$/, '');
    return (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers });
  }
  const stub = separatorStub(env, instance);
  return (path: string, init: RequestInit = {}) => stub.fetch(new Request('http://separator' + path, { ...init, headers }));
}

interface SepStatus {
  status: 'queued' | 'running' | 'done' | 'failed';
  progress: number;
  position?: number;
  error: string;
  stems: string[];
}

async function processSeparate(env: Env, job: SeparateJob): Promise<void> {
  const report = (payload: Record<string, unknown>) =>
    reportResult(env, { songId: job.songId, ...payload }, '/v1/internal/separation-result');
  const since = job.since ?? Date.now();
  let restarts = job.restarts ?? 0;
  const instance = job.instance ?? (await pickSeparator(env, job.songId));
  const call = separatorClient(env, instance);
  const jobId = job.songId;

  const fail = async (error: string) => {
    await report({ ok: false, error });
    await call(`/jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
    await releaseSeparator(env, instance, job.songId);
  };

  if (Date.now() - since > SEPARATION_MAX_MS) {
    await fail('A separação demorou demais. Toque em tentar de novo.');
    return;
  }

  const submit = async () => {
    const start = await call('/jobs', { method: 'POST', body: JSON.stringify({ id: jobId, url: job.url }) });
    if (start.status !== 202) throw new TransientError(`separador recusou o job: ${start.status} ${await start.text()}`);
  };

  // primeira vez: envia a música (o POST é idempotente). Se falhar, solta a vaga reservada
  // para a próxima tentativa escolher de novo.
  if (job.instance === undefined) {
    try {
      await submit();
    } catch (err) {
      await releaseSeparator(env, instance, job.songId);
      throw err;
    }
  }

  const deadline = Date.now() + POLL_WINDOW_MS;
  let status: SepStatus = { status: 'queued', progress: 0, error: '', stems: [] };
  for (;;) {
    const res = await call(`/jobs/${jobId}`);
    if (res.status === 404) {
      // o container reiniciou e perdeu a fila: reenvia a música
      if (restarts >= 4) {
        await fail('O separador reiniciou várias vezes. Toque em tentar de novo.');
        return;
      }
      restarts++;
      console.warn(`separação ${jobId}: job sumiu da instância ${instance}, reenviando (${restarts})`);
      await submit();
    } else if (!res.ok) {
      throw new TransientError(`status do separador: ${res.status}`);
    } else {
      status = (await res.json()) as SepStatus;
      if (status.status === 'done') break;
      if (status.status === 'failed') {
        if (restarts < 1 && !/grande|vazio|inválid/i.test(status.error)) {
          // uma segunda chance (ex.: falha de rede ao baixar a entrada)
          restarts++;
          await call(`/jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
          await submit();
        } else {
          console.error(`separação ${jobId} falhou: ${status.error}`);
          await fail(
            /mem[óo]ria/i.test(status.error)
              ? 'A música é longa demais para separar. Tente um trecho menor.'
              : 'A separação falhou. Verifique se o arquivo é uma música válida.'
          );
          return;
        }
      }
    }
    if (Date.now() + POLL_EVERY_MS > deadline) break;
    await sleep(POLL_EVERY_MS);
  }

  if (status.status !== 'done') {
    // ainda na fila ou separando: avisa o progresso e se re-agenda sem segurar o consumidor
    await report({
      ok: true,
      done: false,
      progress: status.status === 'running' ? status.progress : 0,
      state: status.status,
      position: status.position ?? 0,
    }).catch(() => {});
    await env.IMPORT_QUEUE.send({ ...job, instance, since, restarts }, { delaySeconds: 10 });
    return;
  }

  const outputs: { name: string; key: string }[] = [];
  for (const name of STEMS.filter((s) => status.stems.includes(s))) {
    const res = await call(`/jobs/${jobId}/${name}`);
    if (!res.ok) throw new TransientError(`download da faixa ${name}: ${res.status}`);
    const key = `stems/${job.songId}/${name}.mp3`;
    await env.BUCKET.put(key, await r2Body(res), { httpMetadata: { contentType: 'audio/mpeg' } });
    outputs.push({ name, key });
  }
  await report({ ok: true, done: true, outputs });
  await call(`/jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
  await releaseSeparator(env, instance, job.songId);
}

// ---------------------------------------------------------------- fila

async function processJob(env: Env, job: ImportJob): Promise<void> {
  if (job.type === 'render') return processRender(env, job);
  if (job.type === 'separate') return processSeparate(env, job);
  throw new PermanentError('job de download na fila errada');
}

async function reportGiveUp(env: Env, job: ImportJob) {
  if (job.type === 'separate') {
    await reportResult(env, { songId: job.songId, ok: false, error: 'Não foi possível separar as faixas. Toque em tentar de novo.' }, '/v1/internal/separation-result');
    await releaseSeparator(env, job.instance, job.songId);
  } else if (job.type === 'render') {
    await reportResult(env, { renderId: job.renderId, ok: false, error: 'Não foi possível processar o áudio. Tente novamente.' }, '/v1/internal/render-result');
  } else {
    await reportResult(env, { songId: job.songId, ok: false, error: 'Não foi possível baixar do YouTube. Tente novamente mais tarde.' });
  }
}

function validJob(j: ImportJob | null | undefined): j is ImportJob {
  if (!j || typeof j.songId !== 'string') return false;
  if (j.type === 'render') return typeof j.renderId === 'string' && Array.isArray(j.inputs);
  if (j.type === 'separate') return typeof j.url === 'string';
  return typeof (j as DownloadJob).videoId === 'string' && /^[\w-]{11}$/.test((j as DownloadJob).videoId);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return json(200, { ok: true, name: 'esdras-ytdl' });
    }
    if (!env.INTERNAL_TOKEN || request.headers.get('x-internal-token') !== env.INTERNAL_TOKEN) {
      return json(401, { error: 'unauthorized' });
    }
    if (request.method === 'POST' && url.pathname === '/resolve') {
      const { url: link } = (await request.json()) as { url?: string };
      // se uma instância estiver limitada pelo YouTube, tenta outra
      const first = Math.floor(Math.random() * 1000);
      let res = await callYtdl(env, '/resolve', { url: link ?? '' }, first);
      if (res.status >= 500 && !env.DEV_CONTAINER_URL) {
        await sleep(1500);
        res = await callYtdl(env, '/resolve', { url: link ?? '' }, first + 1);
      }
      return new Response(res.body, {
        status: res.status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    if (request.method === 'POST' && url.pathname === '/enqueue') {
      const { jobs } = (await request.json()) as { jobs?: ImportJob[] };
      const valid = (jobs ?? []).filter(validJob);
      if (valid.length === 0) return json(400, { error: 'nenhum item válido' });
      const downloads = valid.filter((j) => !j.type || j.type === 'download');
      const others = valid.filter((j) => j.type === 'render' || j.type === 'separate');
      const dq = env.DOWNLOAD_QUEUE ?? env.IMPORT_QUEUE;
      for (let i = 0; i < downloads.length; i += 100) {
        await dq.sendBatch(downloads.slice(i, i + 100).map((body) => ({ body })));
      }
      for (let i = 0; i < others.length; i += 100) {
        await env.IMPORT_QUEUE.sendBatch(others.slice(i, i + 100).map((body) => ({ body })));
      }
      return json(202, { queued: valid.length });
    }
    return json(404, { error: 'not found' });
  },

  async queue(batch: MessageBatch<ImportJob>, env: Env): Promise<void> {
    for (const msg of batch.messages) {
      const job = msg.body;
      if (!validJob(job)) {
        console.error('job inválido descartado', JSON.stringify(job).slice(0, 300));
        msg.ack();
        continue;
      }
      if (!job.type || job.type === 'download') {
        await handleDownload(env, msg, job);
        continue;
      }
      try {
        await processJob(env, job);
        msg.ack();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`${job.type} ${job.songId} tentativa ${msg.attempts}: ${message}`);
        if (err instanceof PermanentError || msg.attempts >= 4) {
          await reportGiveUp(env, job).catch((e) => console.error('falha ao reportar erro', e));
          msg.ack();
        } else {
          msg.retry({ delaySeconds: 20 * msg.attempts });
        }
      }
    }
  },
} satisfies ExportedHandler<Env, ImportJob>;
