import express, { type Request, type Response } from "express";
import path from "path";
import fs from "fs";

interface PeerInfo {
  id: string;
  name: string;
  role: string;
  audioMuted: boolean;
  videoOff: boolean;
  joinedAt: number;
  appVersion?: string;
}

interface RoomPeer {
  peerId: string;
  userInfo: PeerInfo;
  lastSeen: number;
  sseRes: Response | null;
  queuedSignals: Array<any>;
}

interface Room {
  id: string;
  peers: Map<string, RoomPeer>;
  requiredVersion?: string;
  diceBlockedForAll?: boolean;
  isPrivate?: boolean;
}

const rooms = new Map<string, Room>();

function getOrCreateRoom(roomId: string): Room {
  const normId = roomId.trim().toLowerCase().replace(/[\.#$\[\]\/]/g, '-').replace(/\s+/g, '-');
  let room = rooms.get(normId);
  if (!room) {
    room = { id: normId, peers: new Map() };
    rooms.set(normId, room);
  }
  return room;
}

function sendToPeer(peer: RoomPeer, payload: any) {
  if (peer.sseRes && !peer.sseRes.writableEnded) {
    try {
      peer.sseRes.write(`data: ${JSON.stringify(payload)}\n\n`);
      return;
    } catch (err) {
      peer.sseRes = null;
    }
  }
  // Se SSE não estiver ativo no momento, enfileira para a próxima requisição de polling/reconexão
  peer.queuedSignals.push(payload);
  if (peer.queuedSignals.length > 100) {
    peer.queuedSignals.shift();
  }
}

function broadcastToRoom(room: Room, payload: any, excludePeerId: string = '') {
  for (const [id, peer] of room.peers.entries()) {
    if (id !== excludePeerId) {
      sendToPeer(peer, payload);
    }
  }
}

function getPort(): number {
  const portIndex = process.argv.indexOf("--port");
  if (portIndex !== -1 && process.argv[portIndex + 1]) {
    const val = parseInt(process.argv[portIndex + 1], 10);
    if (!isNaN(val)) return val;
  }
  return Number(process.env.PORT) || 3000;
}

async function startServer() {
  const app = express();
  const PORT = getPort();

  app.use(express.json({ limit: "25mb" }));
  app.use(express.urlencoded({ extended: true, limit: "25mb" }));

  const backgroundsDir = path.join(process.cwd(), "public", "backgrounds");
  const accessoriesDir = path.join(process.cwd(), "public", "accessories");
  const avatarsDir = path.join(process.cwd(), "public", "avatars");

  if (!fs.existsSync(backgroundsDir)) fs.mkdirSync(backgroundsDir, { recursive: true });
  if (!fs.existsSync(accessoriesDir)) fs.mkdirSync(accessoriesDir, { recursive: true });
  if (!fs.existsSync(avatarsDir)) fs.mkdirSync(avatarsDir, { recursive: true });

  // Servir estáticos de cenários, adereços e avatares com CORS
  app.use("/backgrounds", express.static(backgroundsDir, {
    setHeaders: (res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=3600");
    }
  }));
  app.use("/accessories", express.static(accessoriesDir, {
    setHeaders: (res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=3600");
    }
  }));
  app.use("/avatars", express.static(avatarsDir, {
    setHeaders: (res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", "public, max-age=3600");
    }
  }));

  function formatAssetTitle(fileName: string): string {
    const nameWithoutExt = fileName.replace(/\.[^/.]+$/, "");
    return nameWithoutExt
      .replace(/[_-]+/g, " ")
      .replace(/\b\w/g, (l) => l.toUpperCase());
  }

  function detectDefaultAnchor(fileName: string): string {
    const lower = fileName.toLowerCase();
    if (/chapeu|coroa|elmo|chifre|tiara|topo|head|wizard|helm|crown|cap/i.test(lower)) return "head";
    if (/oculos|tapa_olho|olho|eye|glasses/i.test(lower)) return "eyes";
    if (/mascara|barba|bigode|boca|queixo|mouth|beard|mask/i.test(lower)) return "mouth";
    if (/peito|colar|armadura|ombro|chest/i.test(lower)) return "chest";
    if (/dragao|mascote|asa|lateral|side|pet|wing/i.test(lower)) return "side";
    return "head";
  }

  // 0. API para listar e gerenciar cenários, adereços e avatares de RPG das pastas locais
  app.get("/api/custom-assets/list", (_req: Request, res: Response) => {
    try {
      const validImgRegex = /\.(png|jpe?g|webp|svg)$/i;

      const bgFiles = fs.readdirSync(backgroundsDir).filter(f => validImgRegex.test(f));
      const accFiles = fs.readdirSync(accessoriesDir).filter(f => validImgRegex.test(f));
      const avatarFiles = fs.readdirSync(avatarsDir).filter(f => validImgRegex.test(f));

      const backgrounds = bgFiles.map(file => {
        const stat = fs.statSync(path.join(backgroundsDir, file));
        return {
          id: file.replace(/\.[^/.]+$/, "").toLowerCase().replace(/[^a-z0-9_-]/g, "_"),
          name: formatAssetTitle(file),
          fileName: file,
          url: `/backgrounds/${file}`,
          size: stat.size,
          mtime: stat.mtimeMs
        };
      });

      const accessories = accFiles.map(file => {
        const stat = fs.statSync(path.join(accessoriesDir, file));
        return {
          id: file.replace(/\.[^/.]+$/, "").toLowerCase().replace(/[^a-z0-9_-]/g, "_"),
          name: formatAssetTitle(file),
          fileName: file,
          url: `/accessories/${file}`,
          defaultAnchor: detectDefaultAnchor(file),
          size: stat.size,
          mtime: stat.mtimeMs
        };
      });

      const avatars = avatarFiles.map(file => {
        const stat = fs.statSync(path.join(avatarsDir, file));
        return {
          id: file.replace(/\.[^/.]+$/, "").toLowerCase().replace(/[^a-z0-9_-]/g, "_"),
          name: formatAssetTitle(file),
          fileName: file,
          url: `/avatars/${file}`,
          size: stat.size,
          mtime: stat.mtimeMs
        };
      });

      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.json({ success: true, backgrounds, accessories, avatars });
    } catch (err: any) {
      console.error("[Assets API] Erro ao listar mídias:", err);
      res.status(500).json({ success: false, error: "Falha ao escanear pastas de mídias locais." });
    }
  });

  // Upload e salvamento direto na pasta correspondente com validação completa
  app.post("/api/custom-assets/upload", (req: Request, res: Response) => {
    try {
      const { type, fileName, dataUrl, anchor } = req.body;
      if (!type || !fileName || !dataUrl) {
        return res.status(400).json({ success: false, error: "Parâmetros obrigatórios ausentes." });
      }

      if (type !== "background" && type !== "accessory") {
        return res.status(400).json({ success: false, error: "Tipo de mídia inválido. Use 'background' ou 'accessory'." });
      }

      // 1. Validação e sanitização rigorosa do nome do arquivo (máx 35 caracteres)
      const rawExt = path.extname(fileName).toLowerCase();
      let allowedExts = type === "background" ? [".jpg", ".jpeg", ".png", ".webp"] : [".png", ".webp"];
      if (!allowedExts.includes(rawExt)) {
        if (type === "accessory") {
          return res.status(400).json({
            success: false,
            error: "Acessórios de RPG devem ser arquivos PNG ou WebP com transparência. Arquivos JPG possuem fundo sólido."
          });
        } else {
          return res.status(400).json({
            success: false,
            error: "Formato de imagem inválido para cenário. Use JPG, PNG ou WebP."
          });
        }
      }

      // Normaliza nome, remove acentos, espaços e caracteres que possam quebrar caminhos ou layout
      const rawBase = path.basename(fileName, rawExt)
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "_")
        .replace(/_+/g, "_")
        .slice(0, 32); // Limite de 32 chars no nome base

      const safeBaseName = rawBase.length > 0 ? rawBase : "item";
      const finalFileName = `${safeBaseName}${rawExt}`;
      const targetDir = type === "background" ? backgroundsDir : accessoriesDir;
      const targetPath = path.join(targetDir, finalFileName);

      // 2. Validação de dados Base64 e tamanho máximo
      const matches = dataUrl.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
      if (!matches || !matches[2]) {
        return res.status(400).json({ success: false, error: "Estrutura de imagem Base64 corrompida ou inválida." });
      }

      const mime = matches[1].toLowerCase();
      if (!mime.startsWith("image/")) {
        return res.status(400).json({ success: false, error: "O arquivo enviado não é uma imagem." });
      }

      const buffer = Buffer.from(matches[2], "base64");
      const maxSize = type === "background" ? 10 * 1024 * 1024 : 6 * 1024 * 1024; // 10MB fundo, 6MB acessório

      if (buffer.length > maxSize) {
        return res.status(400).json({
          success: false,
          error: `Arquivo excede o limite máximo permitido (${type === "background" ? "10 MB" : "6 MB"}).`
        });
      }

      if (buffer.length < 64) {
        return res.status(400).json({ success: false, error: "Arquivo vazio ou inválido." });
      }

      fs.writeFileSync(targetPath, buffer);
      console.log(`[Assets API] Nova mídia validada e salva: ${type} -> ${finalFileName} (${buffer.length} bytes)`);

      const fileInfo = {
        id: safeBaseName,
        name: formatAssetTitle(finalFileName),
        fileName: finalFileName,
        url: `/${type === "background" ? "backgrounds" : "accessories"}/${finalFileName}`,
        defaultAnchor: anchor || detectDefaultAnchor(finalFileName)
      };

      res.json({ success: true, file: fileInfo });
    } catch (err: any) {
      console.error("[Assets API] Falha ao processar upload:", err);
      res.status(500).json({ success: false, error: err.message || "Erro ao salvar arquivo em disco." });
    }
  });

  // Remoção de mídia da pasta
  app.delete("/api/custom-assets/:type/:fileName", (req: Request, res: Response) => {
    try {
      const { type, fileName } = req.params;
      const targetDir = type === "background" ? backgroundsDir : accessoriesDir;
      const safeFileName = path.basename(fileName);
      const targetPath = path.join(targetDir, safeFileName);

      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
        console.log(`[Assets API] Mídia excluída: ${type} -> ${safeFileName}`);
        return res.json({ success: true });
      }
      res.status(404).json({ success: false, error: "Arquivo não encontrado." });
    } catch (err: any) {
      console.error("[Assets API] Erro ao excluir mídia:", err);
      res.status(500).json({ success: false, error: "Erro ao excluir arquivo." });
    }
  });

  function getAppVersion(): string {
    try {
      const pkgPath = path.join(process.cwd(), "package.json");
      if (fs.existsSync(pkgPath)) {
        const data = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (data && data.version) return String(data.version).trim();
      }
    } catch (e) {}
    return "2.1.5";
  }

  // API de Saúde e Versão (Usada pelo Auto-Updater do PWA)
  app.get("/api/health", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.json({ status: "ok", version: getAppVersion(), activeRooms: rooms.size });
  });

  app.get("/api/version", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.json({ version: getAppVersion(), updatedAt: new Date().toLocaleDateString('pt-BR') });
  });

  // Rota Permanente para Download do Instalador Windows (.exe) da Release marcada como Latest no GitHub
  app.get("/api/download/windows", async (_req: Request, res: Response) => {
    try {
      const ghRes = await fetch("https://api.github.com/repos/Hardiscore/Sussuro/releases/latest", {
        headers: {
          "Accept": "application/vnd.github.v3+json",
          "User-Agent": "Sussurro-RPG-Server"
        }
      });
      if (ghRes.ok) {
        const releaseData: any = await ghRes.json();
        const assets: any[] = Array.isArray(releaseData?.assets) ? releaseData.assets : [];
        const exeAsset = assets.find((a) => typeof a?.name === "string" && a.name.toLowerCase().endsWith(".exe"));
        if (exeAsset && exeAsset.browser_download_url) {
          return res.redirect(302, exeAsset.browser_download_url);
        }
      }
    } catch (err) {
      console.warn("[DownloadRedirect] Erro ao consultar GitHub API:", err);
    }
    // Fallback direto para o link permanente do GitHub Latest
    return res.redirect(302, "https://github.com/Hardiscore/Sussuro/releases/latest");
  });

  // ============================================================================
  // CLOUDFLARE REALTIME SFU PROXY (SEGREDOS APENAS NO SERVIDOR)
  // ============================================================================
  const SAFE_CF_SESSION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
  const CF_CALLS_BASE = "https://rtc.live.cloudflare.com/v1/apps";
  const DEFAULT_FIREBASE_DB_URL = "https://sussurro-4ef44-default-rtdb.firebaseio.com";

  function getCfCreds() {
    const appId = String(process.env.CLOUDFLARE_SFU_APP_ID || "").trim();
    const appSecret = String(process.env.CLOUDFLARE_SFU_APP_SECRET || "").trim();
    return { appId, appSecret, configured: Boolean(appId && appSecret) };
  }

  async function forwardCfCalls(endpointPath: string, method: string, bodyObj?: any) {
    const { appId, appSecret, configured } = getCfCreds();
    if (!configured) {
      return {
        status: 503,
        data: { error: "CF_NOT_CONFIGURED", message: "Cloudflare SFU não configurado neste servidor." }
      };
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${appSecret}`
    };
    const init: RequestInit = { method, headers };
    if (bodyObj !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(bodyObj);
    }
    const upstream = await fetch(`${CF_CALLS_BASE}/${encodeURIComponent(appId)}/${endpointPath}`, init);
    const txt = await upstream.text();
    let parsed: any = {};
    try {
      parsed = txt ? JSON.parse(txt) : {};
    } catch {
      parsed = { raw: txt.slice(0, 500) };
    }
    return { status: upstream.status, data: parsed };
  }

  app.get("/api/cloudflare/sfu/status", (_req: Request, res: Response) => {
    const { configured } = getCfCreds();
    const analyticsConfigured = Boolean(
      String(process.env.CLOUDFLARE_ACCOUNT_ID || "").trim() &&
      String(process.env.CLOUDFLARE_ANALYTICS_TOKEN || "").trim()
    );
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, provider: "cloudflare-sfu", configured, analyticsConfigured });
  });

  app.post("/api/cloudflare/sfu/sessions/new", async (_req: Request, res: Response) => {
    try {
      const out = await forwardCfCalls("sessions/new", "POST");
      return res.status(out.status).json(out.data);
    } catch (err: any) {
      return res.status(502).json({ error: "Falha ao criar sessão SFU.", detail: err?.message || "network" });
    }
  });

  app.post("/api/cloudflare/sfu/sessions/:sessionId/tracks/new", async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId || "").trim();
    if (!SAFE_CF_SESSION_ID_RE.test(sessionId)) {
      return res.status(400).json({ error: "sessionId inválido." });
    }
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (Array.isArray(body.tracks) && body.tracks.length > 64) {
      return res.status(400).json({ error: "Limite de faixas por operação excedido." });
    }
    try {
      const out = await forwardCfCalls(`sessions/${encodeURIComponent(sessionId)}/tracks/new`, "POST", body);
      return res.status(out.status).json(out.data);
    } catch (err: any) {
      return res.status(502).json({ error: "Falha ao negociar faixas SFU.", detail: err?.message || "network" });
    }
  });

  app.put("/api/cloudflare/sfu/sessions/:sessionId/renegotiate", async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId || "").trim();
    if (!SAFE_CF_SESSION_ID_RE.test(sessionId)) {
      return res.status(400).json({ error: "sessionId inválido." });
    }
    const body = req.body && typeof req.body === "object" ? req.body : {};
    try {
      const out = await forwardCfCalls(`sessions/${encodeURIComponent(sessionId)}/renegotiate`, "PUT", body);
      return res.status(out.status).json(out.data);
    } catch (err: any) {
      return res.status(502).json({ error: "Falha ao renegociar sessão SFU.", detail: err?.message || "network" });
    }
  });

  app.put("/api/cloudflare/sfu/sessions/:sessionId/tracks/close", async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId || "").trim();
    if (!SAFE_CF_SESSION_ID_RE.test(sessionId)) {
      return res.status(400).json({ error: "sessionId inválido." });
    }
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (Array.isArray(body.tracks) && body.tracks.length > 64) {
      return res.status(400).json({ error: "Limite de faixas excedido." });
    }
    try {
      const out = await forwardCfCalls(`sessions/${encodeURIComponent(sessionId)}/tracks/close`, "PUT", body);
      return res.status(out.status).json(out.data);
    } catch (err: any) {
      return res.status(502).json({ error: "Falha ao fechar faixas SFU.", detail: err?.message || "network" });
    }
  });

  app.put("/api/cloudflare/sfu/sessions/:sessionId/tracks/update", async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId || "").trim();
    if (!SAFE_CF_SESSION_ID_RE.test(sessionId)) {
      return res.status(400).json({ error: "sessionId inválido." });
    }
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (Array.isArray(body.tracks) && body.tracks.length > 64) {
      return res.status(400).json({ error: "Limite de faixas excedido." });
    }
    try {
      const out = await forwardCfCalls(`sessions/${encodeURIComponent(sessionId)}/tracks/update`, "PUT", body);
      return res.status(out.status).json(out.data);
    } catch (err: any) {
      return res.status(502).json({ error: "Falha ao atualizar camada simulcast SFU.", detail: err?.message || "network" });
    }
  });

  app.get("/api/cloudflare/usage", async (req: Request, res: Response) => {
    try {
      const authHdr = String(req.headers.authorization || "");
      const match = authHdr.match(/^Bearer\s+([A-Za-z0-9._-]+)$/);
      if (!match || !match[1]) {
        return res.status(401).json({ ok: false, error: "Token Firebase ausente." });
      }
      const idToken = match[1];
      const dbUrl = String(process.env.FIREBASE_DATABASE_URL || DEFAULT_FIREBASE_DB_URL).replace(/\/$/, "");
      const adminCheck = await fetch(`${dbUrl}/admins.json?shallow=true&auth=${encodeURIComponent(idToken)}`);
      if (!adminCheck.ok) {
        return res.status(403).json({ ok: false, error: "Acesso restrito a administradores autenticados." });
      }

      const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
      const apiToken = String(process.env.CLOUDFLARE_ANALYTICS_TOKEN || "").trim();
      if (!accountId || !apiToken) {
        return res.json({ ok: true, configured: false });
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
                sum { egressBytes ingressBytes }
              }
              callsTurnUsageAdaptiveGroups(
                limit: 1000
                filter: { datetimeHour_geq: $start, datetimeHour_lt: $end }
              ) {
                sum { egressBytes ingressBytes }
              }
            }
          }
        }
      `;
      const gqlRes = await fetch("https://api.cloudflare.com/client/v4/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json"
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
        return res.json({ ok: true, configured: true, available: false, status: gqlRes.status });
      }
      const json: any = await gqlRes.json().catch(() => null);
      const acc = json?.data?.viewer?.accounts?.[0];
      if (!acc) {
        return res.json({ ok: true, configured: true, available: false });
      }
      const sumGroup = (arr: any[]) =>
        (Array.isArray(arr) ? arr : []).reduce(
          (tot, item) => {
            tot.egressBytes += Number(item?.sum?.egressBytes) || 0;
            tot.ingressBytes += Number(item?.sum?.ingressBytes) || 0;
            return tot;
          },
          { egressBytes: 0, ingressBytes: 0 }
        );
      const sfu = sumGroup(acc.callsUsageAdaptiveGroups);
      const turn = sumGroup(acc.callsTurnUsageAdaptiveGroups);
      return res.json({
        ok: true,
        configured: true,
        available: true,
        monthStartIso: monthStart.toISOString(),
        sfuEgressBytes: sfu.egressBytes,
        sfuIngressBytes: sfu.ingressBytes,
        turnEgressBytes: turn.egressBytes,
        turnIngressBytes: turn.ingressBytes,
        totalEgressBytes: sfu.egressBytes + turn.egressBytes
      });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: err?.message || "Erro ao consultar uso Cloudflare." });
    }
  });

  // 1. Entrar na sala de RPG
  app.post("/api/rooms/:roomId/join", (req: Request, res: Response) => {
    const { roomId } = req.params;
    const { peerId, userInfo, isPrivate } = req.body;

    if (!peerId) {
      return res.status(400).json({ error: "peerId é obrigatório" });
    }

    const room = getOrCreateRoom(roomId);
    const clientVersion = (userInfo && userInfo.appVersion) ? String(userInfo.appVersion).trim() : '1.1.0';

    // Verificação estrita de versão: não permite entrar em sala com versão incompatível
    if (room.peers.size > 0 && room.requiredVersion && room.requiredVersion !== clientVersion) {
      console.warn(`[Signaling Server] Entrada negada ao peer ${peerId}: Versão incompatível (${clientVersion} vs ${room.requiredVersion}) na sala "${room.id}"`);
      return res.status(409).json({
        error: "VERSION_MISMATCH",
        yourVersion: clientVersion,
        requiredVersion: room.requiredVersion,
        message: `Versão incompatível. Sua versão é v${clientVersion} e a chamada requer v${room.requiredVersion}.`
      });
    }

    if (room.peers.size === 0) {
      room.requiredVersion = clientVersion;
      room.isPrivate = !!(isPrivate || userInfo?.roomPrivate);
    }

    const existingPeers = Array.from(room.peers.values())
      .filter(p => p.peerId !== peerId)
      .map(p => ({ peerId: p.peerId, userInfo: p.userInfo }));

    let currentPeer = room.peers.get(peerId);
    if (!currentPeer) {
      currentPeer = {
        peerId,
        userInfo: userInfo || { id: peerId, name: 'Aventureiro', role: 'jogador', appVersion: clientVersion },
        lastSeen: Date.now(),
        sseRes: null,
        queuedSignals: []
      };
      room.peers.set(peerId, currentPeer);
    } else {
      currentPeer.userInfo = { ...currentPeer.userInfo, ...userInfo, appVersion: clientVersion };
      currentPeer.lastSeen = Date.now();
    }

    // Notifica todos os outros membros sobre a chegada do novo aventureiro
    broadcastToRoom(room, {
      type: 'peer-joined',
      peerId,
      userInfo: currentPeer.userInfo
    }, peerId);

    console.log(`[Signaling Server] Peer ${peerId} (${currentPeer.userInfo.name} - v${clientVersion}) entrou na sala "${room.id}". Total: ${room.peers.size}`);

    res.json({
      success: true,
      roomId: room.id,
      requiredVersion: room.requiredVersion,
      diceBlockedForAll: !!room.diceBlockedForAll,
      isPrivate: !!room.isPrivate,
      peers: existingPeers
    });
  });

  // 2. Stream de eventos em tempo real (Server-Sent Events)
  app.get("/api/rooms/:roomId/events", (req: Request, res: Response) => {
    const { roomId } = req.params;
    const peerId = (req.query.peerId as string) || '';

    if (!peerId) {
      return res.status(400).send("peerId query param é obrigatório");
    }

    const room = getOrCreateRoom(roomId);
    let peer = room.peers.get(peerId);
    if (!peer) {
      peer = {
        peerId,
        userInfo: { id: peerId, name: 'Aventureiro', role: 'jogador', audioMuted: false, videoOff: true, joinedAt: Date.now() },
        lastSeen: Date.now(),
        sseRes: null,
        queuedSignals: []
      };
      room.peers.set(peerId, peer);
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    peer.sseRes = res;
    peer.lastSeen = Date.now();

    // Envia confirmação de conexão
    res.write(`data: ${JSON.stringify({ type: 'connected', peerId, roomId: room.id })}\n\n`);

    // Despeja sinais enfileirados enquanto o peer não tinha SSE ativo
    while (peer.queuedSignals.length > 0) {
      const queued = peer.queuedSignals.shift();
      res.write(`data: ${JSON.stringify(queued)}\n\n`);
    }

    req.on('close', () => {
      if (peer && peer.sseRes === res) {
        peer.sseRes = null;
      }
    });
  });

  // 3. Enviar sinal WebRTC (Offer, Answer, Candidate) para outro participante
  app.post("/api/rooms/:roomId/signal", (req: Request, res: Response) => {
    const { roomId } = req.params;
    const { from, to, signal } = req.body;

    if (!from || !to || !signal) {
      return res.status(400).json({ error: "from, to e signal são obrigatórios" });
    }

    const room = getOrCreateRoom(roomId);
    const targetPeer = room.peers.get(to);

    if (targetPeer) {
      sendToPeer(targetPeer, {
        type: 'signal',
        from,
        signal
      });
    }

    const fromPeer = room.peers.get(from);
    if (fromPeer) fromPeer.lastSeen = Date.now();

    res.json({ success: true });
  });

  // 4. Atualizar metadata do usuário (Mute, Câmera, Papel de RPG)
  app.post("/api/rooms/:roomId/meta", (req: Request, res: Response) => {
    const { roomId } = req.params;
    const { peerId, userInfo } = req.body;

    const room = getOrCreateRoom(roomId);
    const peer = room.peers.get(peerId);
    if (peer) {
      peer.userInfo = { ...peer.userInfo, ...userInfo };
      peer.lastSeen = Date.now();
      broadcastToRoom(room, {
        type: 'peer-meta',
        from: peerId,
        userInfo: peer.userInfo
      }, peerId);
    }

    res.json({ success: true });
  });

  // 5. Ação de RPG ou Comando de Mestre (Rolagem de dados D20, Silenciar jogador)
  app.post("/api/rooms/:roomId/action", (req: Request, res: Response) => {
    const { roomId } = req.params;
    const { from, data } = req.body;

    const room = getOrCreateRoom(roomId);
    if (data && data.type === 'gm-toggle-dice-rolling') {
      room.diceBlockedForAll = !!data.blocked;
      console.log(`[Signaling Server] Mestre ${from} alterou bloqueio de dados na sala ${roomId} para: ${room.diceBlockedForAll}`);
    }

    broadcastToRoom(room, {
      type: 'rpg-action',
      from,
      data
    }, from);

    res.json({ success: true });
  });

  // 6. Polling fallback para proxies que não sustentam conexões longas de SSE
  app.get("/api/rooms/:roomId/poll", (req: Request, res: Response) => {
    const { roomId } = req.params;
    const peerId = (req.query.peerId as string) || '';

    const room = getOrCreateRoom(roomId);
    const peer = room.peers.get(peerId);

    if (!peer) {
      return res.json({ signals: [] });
    }

    peer.lastSeen = Date.now();
    const signals = peer.queuedSignals.splice(0);
    res.json({ signals });
  });

  // 7. Sair da sala
  app.post("/api/rooms/:roomId/leave", (req: Request, res: Response) => {
    const { roomId } = req.params;
    const { peerId } = req.body;

    const room = getOrCreateRoom(roomId);
    if (room.peers.has(peerId)) {
      const leavingPeer = room.peers.get(peerId);
      if (leavingPeer?.sseRes) {
        try { leavingPeer.sseRes.end(); } catch (e) {}
      }
      room.peers.delete(peerId);
      broadcastToRoom(room, {
        type: 'peer-left',
        peerId
      }, peerId);
      console.log(`[Signaling Server] Peer ${peerId} saiu da sala "${room.id}". Restantes: ${room.peers.size}`);
    }

    if (room.peers.size === 0) {
      rooms.delete(room.id);
    }

    res.json({ success: true });
  });

  // Limpeza periódica de conexões inativas (Ping SSE a cada 10s e expulsão após 35s sem heartbeat)
  setInterval(() => {
    const now = Date.now();
    for (const [roomId, room] of rooms.entries()) {
      for (const [peerId, peer] of room.peers.entries()) {
        // Envia ping SSE se conectado
        if (peer.sseRes && !peer.sseRes.writableEnded) {
          try {
            peer.sseRes.write(": ping\n\n");
          } catch (e) {
            peer.sseRes = null;
          }
        }

        // Se o peer ficou mais de 35 segundos sem contato nem SSE, remove da sala
        if (now - peer.lastSeen > 35000 && !peer.sseRes) {
          console.log(`[Signaling Server] Prunando peer inativo: ${peerId} da sala ${roomId}`);
          room.peers.delete(peerId);
          broadcastToRoom(room, { type: 'peer-left', peerId }, peerId);
        }
      }

      if (room.peers.size === 0) {
        rooms.delete(roomId);
      }
    }
  }, 10000);

  // Página pública de Política de Privacidade (necessária para Microsoft Store e PWA)
  app.get(["/privacidade", "/privacidade/"], (_req: Request, res: Response) => {
    const prodFile = path.join(process.cwd(), "dist", "privacidade", "index.html");
    const devFile = path.join(process.cwd(), "public", "privacidade", "index.html");
    const targetFile = (process.env.NODE_ENV === "production" && fs.existsSync(prodFile)) ? prodFile : devFile;
    if (fs.existsSync(targetFile)) {
      return res.sendFile(targetFile);
    }
    return res.status(404).send("Página de privacidade não encontrada.");
  });

  // Vite middleware para desenvolvimento / estático para produção
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Sussurro Server] Servidor executando em http://localhost:${PORT}`);
  });
}

startServer().catch(err => {
  console.error("[Sussurro Server] Falha catastrófica ao iniciar:", err);
});
