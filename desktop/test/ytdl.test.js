// node --test desktop/test — sem rede: releases e binário são de mentira.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { YtDl, normalizeUrl, explain, toResolve } = require('../ytdl.js');

const FAKE = `#!/bin/sh
for a in "$@"; do case "$a" in *audio.%*) out="$a";; *unavailable*) ;; esac; last="$a"; done
case "$last" in
  *watch?v=gone*) echo "ERROR: Video unavailable. This video is not available" >&2; exit 1;;
  *playlist*) echo '{"_type":"playlist","id":"PL1","title":"Louvor","entries":[{"id":"aaaaaaaaaaa","title":"Um","channel":"Banda - Topic","duration":61.4},{"id":"ruim"}]}';;
  *) printf 'audio' > "$(dirname "$out")/audio.m4a";;
esac
`;

function make(digest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esdras test '));
  const calls = [];
  const sha = crypto.createHash('sha256').update(FAKE).digest('hex');
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('api.github.com'))
      return Response.json({ tag_name: 'v1', assets: [{ name: 'yt-dlp_macos', digest: `sha256:${digest ?? sha}`, browser_download_url: 'https://x/bin' }] });
    return new Response(FAKE);
  };
  return { y: new YtDl(dir, process.execPath, fetchImpl), calls, dir };
}

test('instala uma vez, baixa, lê playlist e explica erro', async () => {
  const { y, calls } = make();
  const [a, b] = await Promise.all([y.download('aaaaaaaaaaa'), y.resolve('https://www.youtube.com/playlist?list=PL1')]);
  assert.deepEqual([a.ok, a.ext, a.data.toString()], [true, 'm4a', 'audio']);
  assert.equal(b.result.entries.length, 1);
  assert.deepEqual([b.result.entries[0].artist, b.result.entries[0].durationSec], ['Banda', 61]);
  assert.equal(calls.length, 2);
  const gone = await y.download('goneaaaaaaa');
  assert.deepEqual([gone.ok, gone.permanent], [false, true]);
  assert.equal((await y.download('--exec=rm x')).ok, false);
});

test('recusa binário com SHA-256 diferente', async () => {
  const { y } = make('0'.repeat(64));
  assert.equal((await y.download('aaaaaaaaaaa')).ok, false);
  assert.equal(fs.existsSync(y.bin), false);
});

test('links', () => {
  assert.equal(normalizeUrl('https://music.youtube.com/watch?v=aaaaaaaaaaa&list=PL1'), 'https://www.youtube.com/playlist?list=PL1');
  assert.equal(normalizeUrl('youtu.be/aaaaaaaaaaa?si=x'), 'https://www.youtube.com/watch?v=aaaaaaaaaaa');
  assert.equal(normalizeUrl('https://example.com/watch?v=aaaaaaaaaaa'), null);
  assert.equal(explain("Sign in to confirm you're not a bot").permanent, false);
  assert.equal(toResolve({ id: 'aaaaaaaaaaa', title: 'T' }).kind, 'video');
});
