// A throttling HTTP proxy for cold-load measurements (docs/MUNICIPAL.md R8).
// Chrome's CDP Network.emulateNetworkConditions applies to the page target only: requests made by dedicated
// workers (tile-worker.js fetches every leaf and parent input) are not throttled unless each worker target is
// attached and throttled on its own, and then every target has its own link. This proxy sits in front of the
// preview server instead, so every request from the page and its workers shares one link:
// - `mbit`: download throughput in Mbit/s (10^6 bit/s) shared by all responses (0 = unlimited);
// - `latencyMs`: added once per request before the response starts (round trip to the server).
// - `encoding`: how responses are compressed on the wire (see ENCODINGS). The default `cf` mimics the public
//   Cloudflare Workers site: zstd (level 3) when the browser accepts it, else brotli, else gzip, and only for
//   the content types Cloudflare compresses (JSON, JavaScript, CSS, HTML; images and application/octet-stream
//   go uncompressed). Chrome sends `gzip, deflate, br, zstd` to 127.0.0.1 as it does to the public site.
//   `gzip` passes the preview server's own gzip (level 6) through, as the bench did before.
// Each request is logged with its start, first byte and end (epoch ms), the bytes sent to the browser
// (compressed as served) and the decoded size.
import http from 'node:http';
import zlib from 'node:zlib';

const CHUNK = 16384;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const ENCODINGS = ['cf', 'zstd', 'br', 'gzip', 'none'];
// Content types Cloudflare compresses (developers.cloudflare.com/speed/optimization/content/compression/);
// the ones the viewer loads are text/html, text/css, text/javascript and application/json.
const CF_TYPES = /^(text\/|application\/(javascript|x-javascript|json|[\w.-]+\+json|xml|[\w.-]+\+xml|wasm|x-protobuf)\b|image\/(svg\+xml|x-icon|vnd\.microsoft\.icon)\b|font\/(ttf|otf)\b)/i;
// Levels matching the sizes measured on the public site (2026-12-05): zstd 3, brotli 4, gzip 6.
const encoders = {
  zstd: raw => zlib.zstdCompressSync(raw, {params: {[zlib.constants.ZSTD_c_compressionLevel]: 3}}),
  br: raw => zlib.brotliCompressSync(raw, {params: {[zlib.constants.BROTLI_PARAM_QUALITY]: 4,
    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length}}),
  gzip: raw => zlib.gzipSync(raw, {level: 6}),
};
const decoders = {gzip: zlib.gunzipSync, br: zlib.brotliDecompressSync, zstd: raw => zlib.zstdDecompressSync(raw)};
// Encoded bodies by encoding and URL, shared by every proxy in the process so later cold loads do not pay
// for compression again (the site serves them from the edge cache).
const encodedCache = new Map();

function accepts(header, name) {
  return (header ?? '').split(',').some(part => {
    const [token, ...params] = part.trim().toLowerCase().split(';');
    const q = params.map(p => p.trim()).find(p => p.startsWith('q='));
    return token === name && !(q && Number(q.slice(2)) === 0);
  });
}

// The content-encoding to send for one response, or null for none.
export function chooseEncoding(mode, contentType, acceptEncoding) {
  if (mode === 'none' || !CF_TYPES.test(contentType ?? '')) return null;
  const wanted = mode === 'cf' ? ['zstd', 'br', 'gzip'] : [mode];
  return wanted.find(name => accepts(acceptEncoding, name)) ?? null;
}

export async function startThrottle(target, {mbit = 0, latencyMs = 40, encoding = 'cf'} = {}) {
  if (!ENCODINGS.includes(encoding)) throw new Error(`Unknown encoding ${encoding}`);
  if (encoding === 'zstd' || encoding === 'cf') {
    if (!zlib.zstdCompressSync) throw new Error(`--encoding ${encoding} needs Node with zstd (22.15+)`);
  }
  const passThrough = encoding === 'gzip';
  const upstream = new URL(target);
  const bytesPerMs = mbit > 0 ? mbit * 1e6 / 8 / 1000 : Infinity;
  let linkFreeAt = 0;
  // Reserve n bytes on the shared link; resolves when they have been "sent".
  const reserve = n => {
    if (!Number.isFinite(bytesPerMs)) return 0;
    const now = Date.now();
    linkFreeAt = Math.max(now, linkFreeAt) + n / bytesPerMs;
    return Math.max(0, linkFreeAt - now);
  };
  const requests = [];
  const chunks = [];  // [epoch ms, wire bytes] as delivered to the browser
  const server = http.createServer((req, res) => {
    const entry = {url: req.url, method: req.method, referer: req.headers.referer ?? null, start: Date.now(), firstByte: null, end: null,
      status: null, encoding: null, wireBytes: 0, decodedBytes: null};
    requests.push(entry);
    const headers = {...req.headers, host: upstream.host};
    // Other modes take the identity body from the preview server and compress it here.
    if (!passThrough) headers['accept-encoding'] = 'identity';
    const forward = () => {
      const upstreamReq = http.request({host: upstream.hostname, port: upstream.port, path: req.url, method: req.method,
        headers}, async upstreamRes => {
        entry.status = upstreamRes.statusCode;
        entry.encoding = upstreamRes.headers['content-encoding'] ?? null;
        entry.contentType = upstreamRes.headers['content-type'] ?? null;
        const responseHeaders = {...upstreamRes.headers};
        if (responseHeaders.location) responseHeaders.location = responseHeaders.location.replace(upstream.origin, '');
        let source = upstreamRes;
        let decodedBytes = null;
        if (!passThrough) {
          const raw = [];
          try {
            for await (const data of upstreamRes) raw.push(data);
          } catch (error) {
            entry.error = String(error.message ?? error);
            res.destroy();
            return;
          }
          const identity = Buffer.concat(raw);
          decodedBytes = identity.length;
          entry.encoding = req.method === 'HEAD' || !identity.length ? null
            : chooseEncoding(encoding, entry.contentType, req.headers['accept-encoding']);
          let body = identity;
          if (entry.encoding) {
            const key = `${entry.encoding} ${req.url} ${identity.length}`;
            body = encodedCache.get(key) ?? encoders[entry.encoding](identity);
            encodedCache.set(key, body);
            responseHeaders['content-encoding'] = entry.encoding;
            responseHeaders.vary = 'Accept-Encoding';
          } else delete responseHeaders['content-encoding'];
          if (req.method !== 'HEAD') responseHeaders['content-length'] = String(body.length);
          source = [body];
        }
        res.writeHead(upstreamRes.statusCode, responseHeaders);
        entry.firstByte = Date.now();
        const body = [];
        try {
          for await (const data of source) {
            for (let offset = 0; offset < data.length; offset += CHUNK) {
              const piece = data.subarray(offset, offset + CHUNK);
              const wait = reserve(piece.length);
              if (wait > 1) await sleep(wait);
              if (res.destroyed) throw new Error('client closed');
              if (!res.write(piece)) await new Promise(resolve => res.once('drain', resolve));
              entry.wireBytes += piece.length;
              chunks.push([Date.now(), piece.length]);
              body.push(piece);
            }
          }
          res.end();
          entry.end = Date.now();
          const raw = Buffer.concat(body);
          entry.decodedBytes = decodedBytes ?? (entry.encoding && raw.length ? decoders[entry.encoding](raw).length : raw.length);
        } catch (error) {
          entry.error = String(error.message ?? error);
          res.destroy();
        }
      });
      upstreamReq.on('error', error => { entry.error = String(error.message); res.destroy(); });
      req.pipe(upstreamReq);
    };
    if (latencyMs > 0) setTimeout(forward, latencyMs); else forward();
  });
  server.keepAliveTimeout = 60000;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    encoding,
    url: origin + upstream.pathname + upstream.search,
    requests,
    // Wire bytes delivered to the browser up to an epoch time.
    bytesBefore: time => chunks.reduce((sum, [at, n]) => at <= time ? sum + n : sum, 0),
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

// File groups for the request table (docs/MUNICIPAL.md R8).
export function requestGroup(url) {
  const name = decodeURIComponent(new URL(url, 'http://x').pathname).split('/').pop();
  if (name === 'scene.json') return 'manifest';
  if (/^tile-.*\.(json|ctb)$/.test(name)) return 'leaf render';
  if (/^pack-.*\.(json|ctb)$/.test(name)) return 'tile pack';
  if (/^hlod-.*\.bin$/.test(name)) return 'baked parent';
  if (/^props-.*\.json$/.test(name)) return 'props';
  if (/^graph-.*\.bin$/.test(name)) return 'routing graph';
  if (/^traffic-network-/.test(name)) return 'traffic network';
  if (/^transit-/.test(name)) return 'transit timetable';
  if (/^base-/.test(name)) return 'base layer';
  if (/\.(png|jpe?g|webp|ktx2|basis)$/i.test(name)) return 'textures';
  if (/\.(js|mjs|wasm)$/.test(name)) return 'js/wasm';
  if (/\.(woff2?|ttf|otf)$/.test(name)) return 'fonts';
  if (/\.(html|css)$/.test(name) || name === '') return 'page';
  return 'other';
}
