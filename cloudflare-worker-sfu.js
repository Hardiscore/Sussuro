/**
 * Sussurro RPG — Cloudflare Worker Proxy para Cloudflare Realtime SFU (100% Grátis)
 *
 * COMO IMPLANTAR NA CLOUDFLARE (100.000 requisições grátis/dia):
 * 1. No painel da Cloudflare, vá em "Workers & Pages" -> "Create" -> "Create Worker".
 * 2. Dê um nome (ex: "sussurro-sfu") e clique em "Deploy", depois em "Edit code".
 * 3. Apague o código inicial, cole TODO este arquivo e clique em "Deploy".
 * 4. Em Settings -> Variables and Secrets do Worker, adicione como "Secret":
 *      CF_APP_ID      = (App ID do seu app em Realtime > Calls / SFU)
 *      CF_APP_SECRET  = (API Token / App Secret do seu app em Realtime > Calls / SFU)
 *    (Opcional, para telemetria oficial da Cloudflare no Painel Admin):
 *      CF_ACCOUNT_ID       = (Account ID da sua conta Cloudflare)
 *      CF_ANALYTICS_TOKEN  = (Token com permissão Account > Account Analytics: Read)
 * 5. Copie a URL do Worker (ex: https://sussurro-sfu.seu-subdominio.workers.dev)
 *    e cole no Painel Admin do Sussurro -> Cloudflare Realtime SFU.
 */

const CF_CALLS_BASE = 'https://rtc.live.cloudflare.com/v1/apps';
const CF_GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
const DEFAULT_FIREBASE_DB_URL = 'https://sussurro-4ef44-default-rtdb.firebaseio.com';
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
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

async function readJsonBody(request, maxBytes = 512 * 1024) {
  const text = await request.text();
  if (!text) return {};
  if (text.length > maxBytes) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  return JSON.parse(text);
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

    if (request.method === 'GET' && (pathname === '/' || pathname === '/status')) {
      return jsonResponse(request, {
        ok: true,
        provider: 'cloudflare-sfu',
        configured: Boolean(String(env.CF_APP_ID || '').trim() && String(env.CF_APP_SECRET || '').trim()),
        analyticsConfigured: Boolean(String(env.CF_ACCOUNT_ID || '').trim() && String(env.CF_ANALYTICS_TOKEN || '').trim())
      });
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

    return jsonResponse(request, { error: 'Rota não encontrada neste Worker.' }, 404);
  }
};
