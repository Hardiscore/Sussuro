/**
 * Sussurro RPG — Cloudflare Worker Proxy para Cloudflare Realtime SFU & Avatares R2 (100% Grátis)
 *
 * COMO IMPLANTAR NA CLOUDFLARE (100.000 requisições grátis/dia + 10 GB grátis no R2):
 * 1. No painel da Cloudflare, vá em "Workers & Pages" -> "Create" -> "Create Worker".
 * 2. Dê um nome (ex: "sussurro-sfu") e clique em "Deploy", depois em "Edit code".
 * 3. Apague o código inicial, cole TODO este arquivo e clique em "Deploy".
 * 4. Em Settings -> Variables and Secrets do Worker, adicione como "Secret":
 *      CF_APP_ID      = (App ID do seu app em Realtime > Calls / SFU)
 *      CF_APP_SECRET  = (API Token / App Secret do seu app em Realtime > Calls / SFU)
 *    (Opcional, para telemetria oficial da Cloudflare no Painel Admin):
 *      CF_ACCOUNT_ID       = (Account ID da sua conta Cloudflare)
 *      CF_ANALYTICS_TOKEN  = (Token com permissão Account > Account Analytics: Read)
 * 5. Para avatares persistentes no Cloudflare R2 (10 GB grátis / download grátis):
 *      - Crie um bucket em "R2 Object Storage" (ex: "sussurro-avatars").
 *      - No Worker -> Settings -> Bindings -> Add -> R2 Bucket:
 *          Variable name = AVATARS_BUCKET
 *          R2 bucket     = sussurro-avatars
 * 6. Copie a URL do Worker (ex: https://sussurro-sfu.seu-subdominio.workers.dev)
 *    e cole no Painel Admin do Sussurro -> Cloudflare Realtime SFU.
 */

const CF_CALLS_BASE = 'https://rtc.live.cloudflare.com/v1/apps';
const CF_GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
const DEFAULT_FIREBASE_DB_URL = 'https://sussurro-4ef44-default-rtdb.firebaseio.com';
const DEFAULT_FIREBASE_PROJECT_ID = 'sussurro-4ef44';
const GOOGLE_SECURETOKEN_JWK_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const SAFE_UID_RE = /^[A-Za-z0-9_-]{6,128}$/;
const SAFE_AVATAR_FILENAME_RE = /^[a-f0-9]{8,32}\.(webp|png|jpe?g|gif)$/i;
const MAX_AVATAR_BYTES = 256 * 1024; // 256 KB máx. por avatar (o cliente reduz/comprime para ~40-160 KB)

let cachedJwksByKid = null;
let cachedJwksExpiresAt = 0;

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store'
  };
}

function jsonResponse(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(request)
    }
  });
}

async function readJsonBody(request, maxBytes = 2 * 1024 * 1024) {
  const text = await request.text();
  if (!text) return {};
  if (text.length > maxBytes) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  return JSON.parse(text);
}

function base64UrlToUint8Array(str) {
  const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const b64 = padded + '='.repeat(padLen);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function fetchFirebaseJwks(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedJwksByKid && now < cachedJwksExpiresAt) {
    return cachedJwksByKid;
  }
  const res = await fetch(GOOGLE_SECURETOKEN_JWK_URL, { cf: { cacheTtl: 3600 } });
  if (!res.ok) {
    throw new Error(`JWK fetch HTTP ${res.status}`);
  }
  const data = await res.json();
  const keys = Array.isArray(data?.keys) ? data.keys : [];
  const map = new Map();
  for (const jwk of keys) {
    if (jwk && jwk.kid) {
      map.set(jwk.kid, jwk);
    }
  }
  const cc = res.headers.get('Cache-Control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Math.max(300, Math.min(21600, parseInt(maxAgeMatch[1], 10))) : 3600;
  cachedJwksByKid = map;
  cachedJwksExpiresAt = now + maxAgeSec * 1000;
  return map;
}

async function verifyFirebaseUserToken(request, env) {
  const authHdr = request.headers.get('Authorization') || '';
  const match = authHdr.match(/^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/);
  if (!match || !match[1]) {
    return { ok: false, status: 401, error: 'Token Firebase ausente ou inválido.' };
  }

  const token = match[1];
  const parts = token.split('.');
  if (parts.length !== 3) {
    return { ok: false, status: 401, error: 'JWT malformado.' };
  }

  let header;
  let payload;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(parts[1])));
  } catch (e) {
    return { ok: false, status: 401, error: 'JWT ilegível.' };
  }

  if (!header || header.alg !== 'RS256' || !header.kid) {
    return { ok: false, status: 401, error: 'Algoritmo JWT inválido.' };
  }

  const projectId = String(env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    !payload ||
    payload.aud !== projectId ||
    payload.iss !== `https://securetoken.google.com/${projectId}` ||
    typeof payload.exp !== 'number' ||
    payload.exp <= nowSec - 30 ||
    typeof payload.sub !== 'string' ||
    !SAFE_UID_RE.test(payload.sub)
  ) {
    return { ok: false, status: 401, error: 'Token expirado ou inválido para este aplicativo.' };
  }

  try {
    let jwks = await fetchFirebaseJwks(false);
    let jwk = jwks.get(header.kid);
    if (!jwk) {
      jwks = await fetchFirebaseJwks(true);
      jwk = jwks.get(header.kid);
    }
    if (!jwk) {
      return { ok: false, status: 401, error: 'Chave pública Firebase não encontrada.' };
    }

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const signature = base64UrlToUint8Array(parts[2]);
    const validSig = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, signedData);
    if (!validSig) {
      return { ok: false, status: 401, error: 'Assinatura do token Firebase inválida.' };
    }
    return { ok: true, uid: payload.sub };
  } catch (err) {
    return { ok: false, status: 500, error: 'Erro ao validar token Firebase.' };
  }
}

function detectImageMimeAndExt(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return null;
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  // PNG: 89 50 4E 47
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
    return { mime: 'image/png', ext: 'png' };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 &&
    bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return { mime: 'image/gif', ext: 'gif' };
  }
  return null;
}

async function sha256ShortHex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const arr = Array.from(new Uint8Array(digest));
  return arr.slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function deleteOldUserAvatars(bucket, uid, keepKey = null) {
  const prefix = `avatars/${uid}/`;
  let cursor = undefined;
  let guard = 0;
  do {
    const listed = await bucket.list({ prefix, limit: 100, cursor });
    const keysToDelete = (listed?.objects || [])
      .map((obj) => obj?.key)
      .filter((key) => key && key !== keepKey);
    if (keysToDelete.length > 0) {
      await bucket.delete(keysToDelete);
    }
    cursor = listed?.truncated ? listed.cursor : undefined;
    guard++;
  } while (cursor && guard < 10);
}

async function verifyFirebaseAdmin(request, env) {
  const authHdr = request.headers.get('Authorization') || '';
  const match = authHdr.match(/^Bearer\s+([A-Za-z0-9._-]+)$/);
  if (!match || !match[1]) return { ok: false, status: 401, error: 'Token Firebase ausente.' };

  const idToken = match[1];
  const dbUrl = String(env.FIREBASE_DB_URL || DEFAULT_FIREBASE_DB_URL).replace(/\/$/, '');
  const res = await fetch(`${dbUrl}/admins.json?shallow=true&auth=${encodeURIComponent(idToken)}`, {
    method: 'GET'
  });
  if (!res.ok) {
    return { ok: false, status: 403, error: 'Acesso restrito a administradores autenticados.' };
  }
  return { ok: true };
}

async function proxyCloudflareCalls(env, endpointPath, method, bodyObj = undefined) {
  const appId = String(env.CF_APP_ID || '').trim();
  const appSecret = String(env.CF_APP_SECRET || '').trim();
  if (!appId || !appSecret) {
    return { status: 503, data: { error: 'CF_NOT_CONFIGURED', message: 'Worker sem CF_APP_ID ou CF_APP_SECRET configurado.' } };
  }

  const upstreamUrl = `${CF_CALLS_BASE}/${encodeURIComponent(appId)}/${endpointPath}`;
  const init = {
    method,
    headers: {
      'Authorization': `Bearer ${appSecret}`
    }
  };
  if (bodyObj !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(bodyObj);
  }

  const upstreamRes = await fetch(upstreamUrl, init);
  const rawText = await upstreamRes.text();
  let parsed = null;
  try {
    parsed = rawText ? JSON.parse(rawText) : {};
  } catch (e) {
    parsed = { raw: rawText.slice(0, 500) };
  }
  return { status: upstreamRes.status, data: parsed };
}

async function fetchCloudflareGraphqlUsage(env) {
  const accountId = String(env.CF_ACCOUNT_ID || '').trim();
  const apiToken = String(env.CF_ANALYTICS_TOKEN || '').trim();
  if (!accountId || !apiToken) {
    return { configured: false };
  }

  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0));
  const query = `
    query GetCallsMonthlyUsage($accountTag: String!, $start: Time!, $end: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          callsUsageAdaptiveGroups(
            limit: 1000
            filter: { datetimeHour_geq: $start, datetimeHour_lt: $end }
          ) {
            sum {
              egressBytes
              ingressBytes
            }
          }
          callsTurnUsageAdaptiveGroups(
            limit: 1000
            filter: { datetimeHour_geq: $start, datetimeHour_lt: $end }
          ) {
            sum {
              egressBytes
              ingressBytes
            }
          }
        }
      }
    }
  `;

  const gqlRes = await fetch(CF_GRAPHQL_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      query,
      variables: {
        accountTag: accountId,
        start: monthStart.toISOString(),
        end: now.toISOString()
      }
    })
  });

  if (!gqlRes.ok) {
    return { configured: true, available: false, status: gqlRes.status };
  }
  const json = await gqlRes.json().catch(() => null);
  const acc = json?.data?.viewer?.accounts?.[0];
  if (!acc) {
    return { configured: true, available: false, errors: json?.errors || null };
  }

  const sumGroup = (arr) => (Array.isArray(arr) ? arr : []).reduce(
    (tot, item) => {
      tot.egressBytes += Number(item?.sum?.egressBytes) || 0;
      tot.ingressBytes += Number(item?.sum?.ingressBytes) || 0;
      return tot;
    },
    { egressBytes: 0, ingressBytes: 0 }
  );

  const sfu = sumGroup(acc.callsUsageAdaptiveGroups);
  const turn = sumGroup(acc.callsTurnUsageAdaptiveGroups);
  return {
    configured: true,
    available: true,
    monthStartIso: monthStart.toISOString(),
    sfuEgressBytes: sfu.egressBytes,
    sfuIngressBytes: sfu.ingressBytes,
    turnEgressBytes: turn.egressBytes,
    turnIngressBytes: turn.ingressBytes,
    totalEgressBytes: sfu.egressBytes + turn.egressBytes
  };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const hasR2 = Boolean(env.AVATARS_BUCKET && typeof env.AVATARS_BUCKET.put === 'function');

    if (request.method === 'GET' && (pathname === '/' || pathname === '/status')) {
      return jsonResponse(request, {
        ok: true,
        provider: 'cloudflare-sfu',
        configured: Boolean(String(env.CF_APP_ID || '').trim() && String(env.CF_APP_SECRET || '').trim()),
        analyticsConfigured: Boolean(String(env.CF_ACCOUNT_ID || '').trim() && String(env.CF_ANALYTICS_TOKEN || '').trim()),
        r2Configured: hasR2,
        maxAvatarBytes: MAX_AVATAR_BYTES
      });
    }

    // Download público e com cache imutável de avatares no R2
    const avatarGetMatch = pathname.match(/^\/avatar\/([^/]+)\/([^/]+)$/);
    if (request.method === 'GET' && avatarGetMatch) {
      if (!hasR2) {
        return jsonResponse(request, { ok: false, error: 'R2_NOT_CONFIGURED' }, 503);
      }
      const uid = decodeURIComponent(avatarGetMatch[1]);
      const filename = decodeURIComponent(avatarGetMatch[2]);
      if (!SAFE_UID_RE.test(uid) || !SAFE_AVATAR_FILENAME_RE.test(filename)) {
        return jsonResponse(request, { ok: false, error: 'Caminho de avatar inválido.' }, 400);
      }
      const key = `avatars/${uid}/${filename}`;
      const object = await env.AVATARS_BUCKET.get(key);
      if (!object) {
        return new Response('Avatar não encontrado.', {
          status: 404,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store'
          }
        });
      }
      const headers = new Headers();
      headers.set('Content-Type', object.httpMetadata?.contentType || 'image/webp');
      headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
      if (object.httpEtag) headers.set('ETag', object.httpEtag);
      return new Response(object.body, { status: 200, headers });
    }

    // Upload de avatar customizado autenticado para R2 (1 arquivo ativo por UID, máx. 256 KB)
    if ((request.method === 'POST' || request.method === 'PUT') && pathname === '/avatar') {
      if (!hasR2) {
        return jsonResponse(request, { ok: false, error: 'R2_NOT_CONFIGURED', message: 'Binding AVATARS_BUCKET não configurado no Worker.' }, 503);
      }
      const userAuth = await verifyFirebaseUserToken(request, env);
      if (!userAuth.ok) {
        return jsonResponse(request, { ok: false, error: userAuth.error }, userAuth.status);
      }

      let bytes;
      const ctype = (request.headers.get('Content-Type') || '').toLowerCase();
      try {
        if (ctype.includes('application/json')) {
          const body = await readJsonBody(request, 512 * 1024);
          const rawUrl = String(body?.dataUrl || '');
          const m = rawUrl.match(/^data:image\/(?:webp|png|jpeg|jpg|gif);base64,([A-Za-z0-9+/=]+)$/i);
          if (!m || !m[1]) {
            return jsonResponse(request, { ok: false, error: 'Formato dataUrl inválido.' }, 400);
          }
          bytes = base64ToUint8Array(m[1]);
        } else {
          const rawLen = parseInt(request.headers.get('Content-Length') || '0', 10);
          if (rawLen > MAX_AVATAR_BYTES) {
            return jsonResponse(request, { ok: false, error: `Imagem excede o limite de ${Math.round(MAX_AVATAR_BYTES / 1024)} KB.` }, 413);
          }
          const buf = await request.arrayBuffer();
          bytes = new Uint8Array(buf);
        }
      } catch (err) {
        return jsonResponse(request, { ok: false, error: err?.message === 'PAYLOAD_TOO_LARGE' ? 'Avatar excede o tamanho máximo.' : 'Corpo de imagem inválido.' }, 400);
      }

      if (!bytes || bytes.byteLength < 64) {
        return jsonResponse(request, { ok: false, error: 'Arquivo de imagem vazio ou inválido.' }, 400);
      }
      if (bytes.byteLength > MAX_AVATAR_BYTES) {
        return jsonResponse(request, { ok: false, error: `Imagem excede o limite de ${Math.round(MAX_AVATAR_BYTES / 1024)} KB.` }, 413);
      }

      const detected = detectImageMimeAndExt(bytes);
      if (!detected) {
        return jsonResponse(request, { ok: false, error: 'Formato não suportado. Use WebP, PNG, JPG ou GIF.' }, 415);
      }

      const hash = await sha256ShortHex(bytes);
      const key = `avatars/${userAuth.uid}/${hash}.${detected.ext}`;
      await env.AVATARS_BUCKET.put(key, bytes, {
        httpMetadata: {
          contentType: detected.mime,
          cacheControl: 'public, max-age=31536000, immutable'
        }
      });
      await deleteOldUserAvatars(env.AVATARS_BUCKET, userAuth.uid, key).catch(() => {});

      const avatarPath = `/avatar/${encodeURIComponent(userAuth.uid)}/${hash}.${detected.ext}`;
      return jsonResponse(request, {
        ok: true,
        hash,
        sizeBytes: bytes.byteLength,
        contentType: detected.mime,
        path: avatarPath,
        url: `${url.origin}${avatarPath}`
      });
    }

    // Remoção do avatar do usuário no R2
    if (request.method === 'DELETE' && pathname === '/avatar') {
      if (!hasR2) {
        return jsonResponse(request, { ok: false, error: 'R2_NOT_CONFIGURED' }, 503);
      }
      const userAuth = await verifyFirebaseUserToken(request, env);
      if (!userAuth.ok) {
        return jsonResponse(request, { ok: false, error: userAuth.error }, userAuth.status);
      }
      await deleteOldUserAvatars(env.AVATARS_BUCKET, userAuth.uid, null);
      return jsonResponse(request, { ok: true });
    }

    if (request.method === 'GET' && pathname === '/usage') {
      const adminCheck = await verifyFirebaseAdmin(request, env);
      if (!adminCheck.ok) {
        return jsonResponse(request, { ok: false, error: adminCheck.error }, adminCheck.status);
      }
      const usage = await fetchCloudflareGraphqlUsage(env);
      return jsonResponse(request, { ok: true, ...usage });
    }

    if (request.method === 'POST' && pathname === '/sessions/new') {
      const out = await proxyCloudflareCalls(env, 'sessions/new', 'POST');
      return jsonResponse(request, out.data, out.status);
    }

    const tracksNewMatch = pathname.match(/^\/sessions\/([^/]+)\/tracks\/new$/);
    if (request.method === 'POST' && tracksNewMatch) {
      const sessionId = decodeURIComponent(tracksNewMatch[1]);
      if (!SAFE_SESSION_ID_RE.test(sessionId)) {
        return jsonResponse(request, { error: 'sessionId inválido.' }, 400);
      }
      try {
        const body = await readJsonBody(request);
        if (Array.isArray(body.tracks) && body.tracks.length > 64) {
          return jsonResponse(request, { error: 'Limite de faixas por operação excedido.' }, 400);
        }
        const out = await proxyCloudflareCalls(env, `sessions/${encodeURIComponent(sessionId)}/tracks/new`, 'POST', body);
        return jsonResponse(request, out.data, out.status);
      } catch (err) {
        return jsonResponse(request, { error: err?.message === 'PAYLOAD_TOO_LARGE' ? 'Payload muito grande.' : 'JSON inválido.' }, 400);
      }
    }

    const renegMatch = pathname.match(/^\/sessions\/([^/]+)\/renegotiate$/);
    if (request.method === 'PUT' && renegMatch) {
      const sessionId = decodeURIComponent(renegMatch[1]);
      if (!SAFE_SESSION_ID_RE.test(sessionId)) {
        return jsonResponse(request, { error: 'sessionId inválido.' }, 400);
      }
      try {
        const body = await readJsonBody(request);
        const out = await proxyCloudflareCalls(env, `sessions/${encodeURIComponent(sessionId)}/renegotiate`, 'PUT', body);
        return jsonResponse(request, out.data, out.status);
      } catch (err) {
        return jsonResponse(request, { error: 'JSON inválido.' }, 400);
      }
    }

    const closeMatch = pathname.match(/^\/sessions\/([^/]+)\/tracks\/close$/);
    if (request.method === 'PUT' && closeMatch) {
      const sessionId = decodeURIComponent(closeMatch[1]);
      if (!SAFE_SESSION_ID_RE.test(sessionId)) {
        return jsonResponse(request, { error: 'sessionId inválido.' }, 400);
      }
      try {
        const body = await readJsonBody(request);
        if (Array.isArray(body.tracks) && body.tracks.length > 64) {
          return jsonResponse(request, { error: 'Limite de faixas excedido.' }, 400);
        }
        const out = await proxyCloudflareCalls(env, `sessions/${encodeURIComponent(sessionId)}/tracks/close`, 'PUT', body);
        return jsonResponse(request, out.data, out.status);
      } catch (err) {
        return jsonResponse(request, { error: 'JSON inválido.' }, 400);
      }
    }

    const updateMatch = pathname.match(/^\/sessions\/([^/]+)\/tracks\/update$/);
    if (request.method === 'PUT' && updateMatch) {
      const sessionId = decodeURIComponent(updateMatch[1]);
      if (!SAFE_SESSION_ID_RE.test(sessionId)) {
        return jsonResponse(request, { error: 'sessionId inválido.' }, 400);
      }
      try {
        const body = await readJsonBody(request);
        if (Array.isArray(body.tracks) && body.tracks.length > 64) {
          return jsonResponse(request, { error: 'Limite de faixas excedido.' }, 400);
        }
        const out = await proxyCloudflareCalls(env, `sessions/${encodeURIComponent(sessionId)}/tracks/update`, 'PUT', body);
        return jsonResponse(request, out.data, out.status);
      } catch (err) {
        return jsonResponse(request, { error: 'JSON inválido.' }, 400);
      }
    }

    return jsonResponse(request, { error: 'Rota não encontrada neste Worker.' }, 404);
  }
};
