/**
 * esdras-ytdl — serviço interno de mídia: importa áudio do YouTube / YouTube Music e
 * renderiza tom/mix com ffmpeg.
 *
 * - É chamado apenas pela API (esdras-api) via service binding, com X-Internal-Token.
 * - POST /resolve  -> resolve um link (música ou playlist) usando yt-dlp no Container.
 * - POST /enqueue  -> coloca downloads na fila; o consumidor baixa o áudio, grava no R2
 *                     e avisa a API em /v1/internal/import-result. Jobs "render" alteram o
 *                     tom das faixas ou exportam o mix e avisam /v1/internal/render-result.
 */
import { Container, getRandom } from '@cloudflare/containers';

export interface Env {
  YTDL: DurableObjectNamespace<YtdlContainer>;
  SEPARATOR: DurableObjectNamespace<SeparatorContainer>;
  BUCKET: R2Bucket;
  IMPORT_QUEUE: Queue<ImportJob>;
  API: Fetcher;
  INTERNAL_TOKEN: string;
  YTDLP_COOKIES?: string;
  YTDLP_PROXY?: string;
  MAX_DURATION_SEC?: string;
  CONTAINER_INSTANCES?: string;
  SEPARATOR_INSTANCES?: string;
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

/** Container com Demucs em CPU (instância maior: 4 vCPU / 12 GB). */
export class SeparatorContainer extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = '15m';
  enableInternet = true;

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = { PORT: '8080', INTERNAL_TOKEN: env.INTERNAL_TOKEN ?? '', OMP_NUM_THREADS: '4' };
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** Encaminha uma chamada ao servidor yt-dlp (Container em produção, URL local em dev). */
async function callYtdl(env: Env, path: string, body: unknown): Promise<Response> {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': env.INTERNAL_TOKEN },
    body: JSON.stringify(body),
  };
  if (env.DEV_CONTAINER_URL) {
    return fetch(env.DEV_CONTAINER_URL.replace(/\/$/, '') + path, init);
  }
  const instances = Math.max(1, Number(env.CONTAINER_INSTANCES ?? '3') || 3);
  const stub = await getRandom(env.YTDL, instances);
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

async function errorMessage(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string; detail?: string };
    if (data.detail) console.error(`container ${res.status}: ${data.error} :: ${data.detail}`);
    if (data.error) return data.error;
  } catch {
    // ignora
  }
  return `Falha ao baixar do YouTube (HTTP ${res.status}).`;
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

/** Chama /process no container (com até 3 tentativas) e grava o MP3 resultante no R2. */
async function renderToR2(env: Env, body: Record<string, unknown>, key: string): Promise<void> {
  let res: Response | null = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = await callYtdl(env, '/process', body);
    if (res.ok) break;
    const message = await errorMessage(res);
    console.error(`render ${key} tentativa ${attempt}: ${res.status} ${message}`);
    if (attempt === 3) {
      throw Object.assign(new Error(message), { permanent: res.status >= 400 && res.status < 500 });
    }
    await sleep(1500 * attempt);
  }
  if (!res) throw new Error('sem resposta do container');
  await env.BUCKET.put(key, await r2Body(res), { httpMetadata: { contentType: 'audio/mpeg' } });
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
      if (!job.outputKey) throw new Error('outputKey ausente');
      await renderToR2(env, { op: 'mix', inputs: job.inputs, semitones: job.semitones, tempo: job.tempo ?? 1 }, job.outputKey);
      outputs.push({ name: 'mix', key: job.outputKey });
    }
    await report({ ok: true, outputs });
  } catch (err) {
    if ((err as { permanent?: boolean }).permanent) {
      await report({ ok: false, error: (err as Error).message });
      return;
    }
    throw err;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const STEMS = ['vocals', 'guitar', 'drums', 'bass', 'piano', 'other'];

function hash(s: string) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
  return Math.abs(h);
}

/** Cliente do separador, preso a UMA instância durante todo o job (os arquivos ficam nela). */
function separatorClient(env: Env, songId: string) {
  const headers = { 'content-type': 'application/json', 'x-internal-token': env.INTERNAL_TOKEN };
  if (env.DEV_SEPARATOR_URL) {
    const base = env.DEV_SEPARATOR_URL.replace(/\/$/, '');
    return (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers });
  }
  const n = Math.max(1, Number(env.SEPARATOR_INSTANCES ?? '3') || 3);
  const stub = env.SEPARATOR.get(env.SEPARATOR.idFromName(`sep-${hash(songId) % n}`));
  return (path: string, init: RequestInit = {}) => stub.fetch(new Request('http://separator' + path, { ...init, headers }));
}

async function processSeparate(env: Env, job: SeparateJob): Promise<void> {
  const report = (payload: Record<string, unknown>) =>
    reportResult(env, { songId: job.songId, ...payload }, '/v1/internal/separation-result');
  const call = separatorClient(env, job.songId);
  const jobId = job.songId;

  const start = await call('/jobs', { method: 'POST', body: JSON.stringify({ id: jobId, url: job.url }) });
  if (start.status !== 202) throw new Error(`separador recusou o job: ${start.status} ${await start.text()}`);

  // acompanha o progresso (o consumidor da fila pode rodar até 15 min)
  const deadline = Date.now() + 13 * 60_000;
  let lastProgress = -1;
  let lastReport = 0;
  let status = { status: 'queued', progress: 0, error: '', stems: [] as string[] };
  while (Date.now() < deadline) {
    await sleep(4000);
    const res = await call(`/jobs/${jobId}`);
    if (!res.ok) throw new Error(`status do separador: ${res.status}`);
    status = (await res.json()) as typeof status;
    if (status.status === 'done' || status.status === 'failed') break;
    if (status.progress !== lastProgress && Date.now() - lastReport > 8000) {
      lastProgress = status.progress;
      lastReport = Date.now();
      await report({ ok: true, done: false, progress: status.progress }).catch(() => {});
    }
  }
  if (status.status === 'failed') {
    await report({ ok: false, error: 'A separação falhou. Verifique se o arquivo é uma música válida.' });
    return;
  }
  if (status.status !== 'done') throw new Error('separação ainda em andamento após o limite do consumidor');

  const outputs: { name: string; key: string }[] = [];
  for (const name of STEMS.filter((s) => status.stems.includes(s))) {
    const res = await call(`/jobs/${jobId}/${name}`);
    if (!res.ok) throw new Error(`download da faixa ${name}: ${res.status}`);
    const key = `stems/${job.songId}/${name}.mp3`;
    await env.BUCKET.put(key, await r2Body(res), { httpMetadata: { contentType: 'audio/mpeg' } });
    outputs.push({ name, key });
  }
  await report({ ok: true, done: true, outputs });
  await call(`/jobs/${jobId}`, { method: 'DELETE' }).catch(() => {});
}

async function processJob(env: Env, job: ImportJob): Promise<void> {
  if (job.type === 'render') return processRender(env, job);
  if (job.type === 'separate') return processSeparate(env, job);
  const res = await callYtdl(env, '/download', { id: job.videoId });
  if (!res.ok) {
    const message = await errorMessage(res);
    // Erros 4xx são definitivos (vídeo privado, longo demais...): avisa a API sem repetir.
    if (res.status >= 400 && res.status < 500) {
      await reportResult(env, { songId: job.songId, ok: false, error: message });
      return;
    }
    throw new Error(message);
  }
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
  await reportResult(env, {
    songId: job.songId,
    ok: true,
    key,
    ext,
    contentType,
    sizeBytes: obj?.size ?? 0,
    title: meta.title ?? '',
    artist: meta.artist ?? '',
  });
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
      const res = await callYtdl(env, '/resolve', { url: link ?? '' });
      return new Response(res.body, {
        status: res.status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    if (request.method === 'POST' && url.pathname === '/enqueue') {
      const { jobs } = (await request.json()) as { jobs?: ImportJob[] };
      const valid = (jobs ?? []).filter(
        (j) =>
          j &&
          typeof j.songId === 'string' &&
          (j.type === 'render'
            ? typeof j.renderId === 'string' && Array.isArray(j.inputs)
            : j.type === 'separate'
              ? typeof j.url === 'string'
              : /^[\w-]{11}$/.test(j.videoId))
      );
      if (valid.length === 0) return json(400, { error: 'nenhum item válido' });
      for (let i = 0; i < valid.length; i += 100) {
        await env.IMPORT_QUEUE.sendBatch(valid.slice(i, i + 100).map((body) => ({ body })));
      }
      return json(202, { queued: valid.length });
    }
    return json(404, { error: 'not found' });
  },

  async queue(batch: MessageBatch<ImportJob>, env: Env): Promise<void> {
    for (const msg of batch.messages) {
      try {
        await processJob(env, msg.body);
        msg.ack();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`import ${msg.body.songId} tentativa ${msg.attempts}: ${message}`);
        if (msg.attempts >= 3) {
          try {
            const job = msg.body;
            if (job.type === 'separate') {
              await reportResult(env, { songId: job.songId, ok: false, error: 'Não foi possível separar as faixas. Tente novamente.' }, '/v1/internal/separation-result');
            } else if (job.type === 'render') {
              await reportResult(env, { renderId: job.renderId, ok: false, error: 'Não foi possível processar o áudio. Tente novamente.' }, '/v1/internal/render-result');
            } else {
              await reportResult(env, { songId: job.songId, ok: false, error: 'Não foi possível baixar do YouTube. Tente novamente mais tarde.' });
            }
          } catch (e) {
            console.error('falha ao reportar erro', e);
          }
          msg.ack();
        } else {
          msg.retry({ delaySeconds: 30 * msg.attempts });
        }
      }
    }
  },
} satisfies ExportedHandler<Env, ImportJob>;
