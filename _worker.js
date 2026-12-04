/**
 * 裤佬SVIP音源 → Mireo Open Source API v1 适配器
 *
 * 原音源 JS（裤佬SVIP音源）是一个 LX Music 的 musicUrl 解析器：
 *   通过 http://mcp.nianxinxz.com/share/ceshi/{kg,tx,wy,kw,mg}.php?id=...&level=...
 *   把各平台歌曲 ID 换成真实音频 CDN 直链（302 Location）。
 * Mireo 不执行 JS，只认 HTTP 契约，因此这里把它实现为一个标准 Workers 服务。
 *
 * 链路：
 *   搜索: Mireo → /v1/.../search → 网易云公开搜索 API → track DTO
 *   播放: Mireo → /v1/.../stream → 同源 /v1/audio/{id} → 裤佬 wy.php → 302 → 音频 CDN（透传 Range 206）
 *
 * 音质映射（还原自原 JS 的 qualitys 表）：
 *   128k→standard 320k→exhigh flac→lossless hires→hires master→master atmos→atmos
 */

const SERVICE_ID = 'kulao-svip-mireo';
const SERVICE_NAME = '裤佬SVIP音源 (Mireo)';

// 裤佬解析端点（还原自原 JS，wy 为实测稳定可用的端点）
const KULAO_BASE = 'https://mcp.nianxinxz.com/share/ceshi';
const KULAO_ENDPOINTS = {
  kg: `${KULAO_BASE}/kg.php`, // 酷狗：id=hash
  tx: `${KULAO_BASE}/tx.php`, // QQ音乐：id=songmid
  wy: `${KULAO_BASE}/wy.php`, // 网易云：id=songId
  kw: `${KULAO_BASE}/kw.php`, // 酷我：id=songmid
  mg: `${KULAO_BASE}/mg.php`, // 咪咕：id=songmid
};

// Mireo quality → 裤佬 level（还原自原 JS qualitys 映射表）
const QUALITY_TO_LEVEL = {
  '128k': 'standard',
  '320k': 'exhigh',
  standard: 'standard',
  exhigh: 'exhigh',
  flac: 'lossless',
  lossless: 'lossless',
  hires: 'hires',
  master: 'master',
  atmos: 'atmos',
  jyeffect: 'jyeffect',
  jymaster: 'jymaster',
};

// manifest 对客户端声明的档位（Mireo 合法 quality 字符串）
const DECLARED_QUALITIES = ['standard', 'exhigh', 'lossless', 'hires'];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    },
  });

const err = (code, message, status = 404) => json({ error: { code, message } }, status);

// ---------- 搜索：网易云公开 API ----------
async function neteaseSearch(keyword, page, limit) {
  const offset = (page - 1) * limit;
  const url = `https://music.163.com/api/search/get?s=${encodeURIComponent(keyword)}&type=1&offset=${offset}&limit=${limit}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' },
    cf: { cacheTtl: 300 },
  });
  if (!res.ok) throw new Error(`netease search HTTP ${res.status}`);
  const data = await res.json();
  const songs = data?.result?.songs ?? [];
  const total = data?.result?.songCount ?? 0;
  return { songs, total };
}

function toTrack(song) {
  const id = song.id;
  const artists = (song.artists || []).map((a) => a.name).filter(Boolean);
  const album = song.album || {};
  // 网易云搜索的 picUrl 常为 null，用一个稳定的公开占位封面
  const artworkUrl = album.picUrl
    ? String(album.picUrl).replace(/^http:/, 'https:')
    : 'https://p1.music.126.net/6y-UleORITEDbvrOLV0Q8A==/5639395138885805.jpg';
  return {
    id: `wy_${id}`,
    title: song.name || '未知歌曲',
    artist: artists.join('、') || '未知歌手',
    artistNames: artists,
    album: album.name || '',
    duration: song.duration ? Math.round(song.duration / 1000) : null,
    artworkUrl,
    fileExtension: 'mp3',
  };
}

// ---------- 音频代理：裤佬端点 → 302 → CDN，透传 Range ----------
// 后端1：裤佬端点（原 JS 逻辑）——返回 302 Location 即音频直链
async function resolveViaKulao(songId, quality) {
  const level = QUALITY_TO_LEVEL[quality] || 'standard';
  const upstream = `${KULAO_ENDPOINTS.wy}?id=${encodeURIComponent(songId)}&level=${encodeURIComponent(level)}&type=mp3`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(upstream, {
      headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' },
      redirect: 'manual',
    });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      let resolved = location;
      if (resolved.startsWith('//')) resolved = `https:${resolved}`;
      else if (resolved.startsWith('/')) resolved = `${KULAO_BASE}${resolved}`;
      if (resolved.includes('/None') || resolved.endsWith('/None')) return null;
      return resolved;
    }
    const text = await res.text().catch(() => '');
    try {
      const j = JSON.parse(text);
      if (j && typeof j.url === 'string' && j.url.startsWith('http')) return j.url;
    } catch { /* 非 JSON */ }
    if (res.ok || (res.status >= 300 && res.status < 400)) return null;
    await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
  }
  return null;
}

// 后端2：网易云官方 player/url 接口（兜底，免费歌曲可直连）
async function resolveViaNetease(songId, quality) {
  const brMap = { standard: 128000, exhigh: 320000, lossless: 999000, hires: 999000 };
  const br = brMap[quality] || 128000;
  const url = `https://music.163.com/api/song/enhance/player/url?ids=%5B${encodeURIComponent(songId)}%5D&br=${br}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' },
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const item = data?.data?.[0];
  if (item && typeof item.url === 'string' && item.url.startsWith('http')) {
    return item.url.replace(/^http:/, 'https:');
  }
  return null;
}

// 解析音频直链：裤佬优先，失败回退网易云官方
async function resolveAudioUrl(songId, quality) {
  try {
    const u = await resolveViaKulao(songId, quality);
    if (u) return u;
  } catch { /* 尝试兜底 */ }
  try {
    const u = await resolveViaNetease(songId, quality);
    if (u) return u;
  } catch { /* 兜底失败 */ }
  throw new Error('上游未返回可用音频地址（该歌曲可能下架或无版权）');
}

async function proxyAudio(request, songId, quality) {
  let audioUrl;
  try {
    audioUrl = await resolveAudioUrl(songId, quality);
  } catch (e) {
    return err('upstream_error', e.message, 502);
  }

  // 把客户端的 Range / If-Range 透传给 CDN，CDN 原生支持 206
  const headers = new Headers();
  const range = request.headers.get('range');
  if (range) headers.set('Range', range);
  const ifRange = request.headers.get('if-range');
  if (ifRange) headers.set('If-Range', ifRange);
  headers.set('User-Agent', UA);

  try {
    const upstream = await fetch(audioUrl, { headers, redirect: 'follow' });
    const outHeaders = new Headers();
    for (const key of [
      'content-type', 'content-length', 'content-range', 'accept-ranges',
      'etag', 'last-modified', 'cache-control',
    ]) {
      const v = upstream.headers.get(key);
      if (v) outHeaders.set(key, v);
    }
    outHeaders.set('access-control-allow-origin', '*');
    if (!outHeaders.has('accept-ranges')) outHeaders.set('accept-ranges', 'bytes');
    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  } catch (e) {
    return err('audio_fetch_error', e.message, 502);
  }
}

// ---------- 路由 ----------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/v1/manifest') {
      return json({
        protocolVersion: '1.0',
        service: {
          id: SERVICE_ID,
          name: SERVICE_NAME,
          description: '裤佬SVIP音源的 Mireo Open Source API v1 适配版，搜索走网易云、播放走裤佬解析端点。',
          homepage: 'https://jsnzkpg.com',
        },
        auth: { methods: ['none'] },
        channels: [
          {
            id: 'kulao',
            displayName: '裤佬SVIP音源',
            qualities: DECLARED_QUALITIES,
            capabilities: {
              search: true,
              searchAlbums: false,
              searchArtists: false,
              searchPlaylists: false,
              lyrics: false,
              chorus: false,
              discover: false,
              charts: false,
              radio: false,
              writePlaylists: false,
              syncFavorites: false,
              scrobble: false,
            },
          },
        ],
      });
    }

    // 搜索
    const searchMatch = path.match(/^\/v1\/channels\/([^/]+)\/tracks\/search$/);
    if (searchMatch) {
      if (searchMatch[1] !== 'kulao') return err('channel_not_found', `Unknown channel "${searchMatch[1]}".`);
      const q = (url.searchParams.get('q') || '').trim();
      const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
      const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get('limit') || '20', 10) || 20));
      if (!q) return json({ tracks: [], nextPage: null });
      try {
        const { songs, total } = await neteaseSearch(q, page, limit);
        const tracks = songs.map(toTrack);
        const nextPage = page * limit < total ? page + 1 : null;
        return json({ tracks, nextPage });
      } catch (e) {
        return err('search_error', e.message, 502);
      }
    }

    // stream 描述：返回同源代理路径，ID 稳定、无过期签名
    const streamMatch = path.match(/^\/v1\/channels\/([^/]+)\/tracks\/([^/]+)\/stream$/);
    if (streamMatch) {
      if (streamMatch[1] !== 'kulao') return err('channel_not_found', `Unknown channel "${streamMatch[1]}".`);
      const trackId = decodeURIComponent(streamMatch[2]);
      if (!trackId.startsWith('wy_')) return err('track_not_found', 'Unsupported track id.');
      const quality = url.searchParams.get('quality') || 'standard';
      const level = QUALITY_TO_LEVEL[quality];
      if (!level) return err('quality_unsupported', `Unsupported quality "${quality}".`, 403);
      const songId = trackId.slice(3);
      // 让 Mireo 客户端直连裤佬解析端点并自行跟随 302 到 CDN。
      // 音频流不再经过 Worker 出口，规避 Cloudflare Worker 访问国内解析端点返回 520 的限制。
      const audioPath = `https://mcp.nianxinxz.com/share/ceshi/wy.php?id=${encodeURIComponent(songId)}&level=${encodeURIComponent(level)}&type=mp3`;
      return json({
        url: audioPath,
        quality,
        mimeType: 'audio/mpeg',
        fileExtension: 'mp3',
        requiresAuth: false,
      });
    }

    // 实际音频流（同源，透传 Range）
    const audioMatch = path.match(/^\/v1\/audio\/([^/]+)$/);
    if (audioMatch) {
      const trackId = decodeURIComponent(audioMatch[1]);
      if (!trackId.startsWith('wy_')) return err('track_not_found', 'Unsupported track id.');
      const songId = trackId.slice(3);
      const quality = url.searchParams.get('quality') || 'standard';
      return proxyAudio(request, songId, quality);
    }

    // 封面代理（网易云图片走 https，客户端可直接访问；这里做一次转发避免混合内容）
    const artMatch = path.match(/^\/v1\/artwork\/(.+)$/);
    if (artMatch) {
      return err('not_implemented', 'Artwork proxy not needed; artworkUrl is direct https.', 404);
    }

    if (path === '/health') {
      return json({ ok: true, service: SERVICE_ID, protocol: 'mireo.source.v1' });
    }

    // 首页（内联，避免依赖静态资源）
    if (path === '/' || path === '/index.html') {
      const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>裤佬SVIP音源 · Mireo 音源服务</title><style>body{font-family:-apple-system,"PingFang SC",sans-serif;max-width:720px;margin:60px auto;padding:0 20px;color:#222;line-height:1.7}h1{font-size:24px}code{background:#f4f4f5;padding:2px 6px;border-radius:4px}.ok{color:#16a34a;font-weight:600}a{color:#2563eb}</style></head><body><h1>裤佬SVIP音源 · Mireo 音源服务</h1><p class="ok">✅ 服务已部署成功。</p><p>符合 <a href="https://openapi.mmusic.vip">Mireo Open Source API v1</a> 契约，供 Mireo（觅乐）导入。</p><p>自检接口：<code>/v1/manifest</code> · <code>/v1/health</code></p></body></html>`;
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }

    // advanced mode 下其余请求回退到静态资源
    if (env && env.ASSETS) {
      const asset = await env.ASSETS.fetch(request);
      if (asset && asset.status !== 404) return asset;
    }
    return err('not_found', `No route for ${path}.`);
  },
};
