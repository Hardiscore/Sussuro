/**
 * Chat da sala.
 *  - Texto e "avisos de arquivo" (com miniatura) ficam no Firebase Realtime Database em rooms/<sala>/chat,
 *    então quem entra depois vê o histórico. Tudo some junto com a sala quando o último participante sai.
 *  - O conteúdo dos arquivos NÃO vai para o Firebase: é enviado direto de pessoa para pessoa (WebRTC).
 *  - Sem Firebase (modo servidor), o texto cai para o DataChannel e não há histórico.
 *
 * Arquivos: o remetente anuncia o arquivo e só envia os dados quando alguém clica em "Baixar"
 * (assim ninguém recebe arquivo pesado sem querer, e o remetente precisa continuar na sala).
 */

import { ref, set, remove, onChildAdded, queryLast } from './firebase-config.js';

const MAX_FILE_BYTES = 200 * 1024 * 1024; // 200 MB por arquivo (limite prático: memória de quem baixa)
const MAX_RELAY_BYTES = 4 * 1024 * 1024;  // 4 MB via relay de sinalização (P2P direto segue até 200 MB)
const CHUNK_BYTES = 12 * 1024;           // tamanho de cada pedaço no DataChannel (antes do base64)
const RELAY_CHUNK_BYTES = 48 * 1024;     // pedaço maior no fallback de sinalização (~64 KB em base64)
const RELAY_CONCURRENCY = 3;
const BUFFER_HIGH = 1024 * 1024;         // pausa o envio se o canal tiver >1MB pendente
const TRANSFER_IDLE_TIMEOUT_MS = 18000;  // evita barra travada se o envio cair no meio

function isImageMeta(mime, name) {
  return /^image\/(png|jpe?g|gif|webp|bmp|avif)$/i.test(mime || '') ||
    /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name || '');
}

const CSS = `
#chat-toggle-btn { position: relative; }
#chat-unread-badge { position: absolute; top: -4px; right: -4px; min-width: 16px; height: 16px; padding: 0 4px;
  border-radius: 8px; background: #ed4245; color: #fff; font-size: 10px; font-weight: 700; line-height: 16px;
  text-align: center; box-sizing: border-box; font-variant-numeric: tabular-nums; }
#chat-unread-badge.hidden { display: none; }
#chat-panel { position: fixed; right: 12px; bottom: 84px; width: min(350px, calc(100vw - 24px)); height: min(470px, 62vh);
  background: linear-gradient(155deg, #16181d 0%, #101217 100%); border: 1px solid rgba(56, 189, 248, 0.34); border-radius: 16px;
  box-shadow: 0 20px 50px rgba(0,0,0,.78), 0 0 32px rgba(56, 189, 248, 0.14); display: flex; flex-direction: column; z-index: 900; overflow: hidden; }
#chat-panel.hidden { display: none; }
#chat-panel .chat-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px;
  background: rgba(11, 13, 18, 0.85); border-bottom: 1px solid rgba(56, 189, 248, 0.18);
  font-size: 13px; font-weight: 700; color: var(--text-bright, #f8fafc); }
#chat-panel .chat-head button { background: none; border: 0; color: var(--text-muted, #94a3b8); cursor: pointer; font-size: 16px; padding: 2px 6px; border-radius: 6px; }
#chat-panel .chat-head button:hover { color: #fff; background: rgba(255, 255, 255, 0.08); }
#chat-messages { flex: 1; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; font-size: 13px; }
#chat-messages .chat-empty { color: var(--text-muted, #94a3b8); font-size: 12px; text-align: center; margin-top: 12px; }
.chat-msg .chat-meta { font-size: 11px; color: var(--text-muted, #94a3b8); margin-bottom: 1px; }
.chat-msg .chat-meta b { color: var(--text-bright, #f8fafc); }
.chat-msg.mine .chat-meta b { color: var(--accent-gold, #f0b232); }
.chat-msg .chat-text { color: var(--text-normal, #cbd5e1); white-space: pre-wrap; word-break: break-word; }
.chat-msg.system .chat-text { color: var(--text-muted, #94a3b8); font-style: italic; font-size: 12px; }
.chat-file { margin-top: 2px; padding: 9px; border-radius: 10px; background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(56, 189, 248, 0.22); display: flex; flex-direction: column; gap: 6px; }
.chat-file .chat-file-name { font-weight: 600; word-break: break-all; color: #f8fafc; }
.chat-file .chat-file-size { font-size: 11px; color: var(--text-muted, #94a3b8); }
.chat-file button, .chat-file a.chat-dl { align-self: flex-start; background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%); color: #fff; border: 0;
  border-radius: 8px; padding: 5px 11px; font-size: 12px; font-weight: 600; cursor: pointer; text-decoration: none; }
.chat-file button:disabled { opacity: .6; cursor: default; }
.chat-file img { max-width: 100%; max-height: 180px; border-radius: 8px; object-fit: contain; }
.chat-file .chat-bar { height: 4px; border-radius: 2px; background: var(--bg-input, #0d0f14); overflow: hidden; }
.chat-file .chat-bar > i { display: block; height: 100%; width: 0; background: var(--accent-cyan, #38bdf8); }
#chat-lightbox { position: fixed; inset: 0; background: rgba(6, 8, 12, .88); backdrop-filter: blur(6px); z-index: 2000; display: flex; align-items: center; justify-content: center; cursor: zoom-out; }
#chat-lightbox img { max-width: 94vw; max-height: 90vh; object-fit: contain; border-radius: 8px; }
#chat-lightbox .lb-actions { position: fixed; top: 12px; right: 16px; display: flex; gap: 8px; }
#chat-lightbox .lb-actions a, #chat-lightbox .lb-actions button { background: rgba(17, 19, 24, .85); color: #fff; border: 1px solid rgba(56, 189, 248, 0.35); border-radius: 8px; padding: 6px 12px; font-size: 13px; cursor: pointer; text-decoration: none; }
.chat-file img.chat-thumb { cursor: zoom-in; }
.chat-text a { color: #38bdf8; text-decoration: underline; }
#chat-panel.chat-drop-active { outline: 2px dashed #38bdf8; outline-offset: -6px; }
#chat-panel.chat-drop-active #chat-messages::after { content: 'Solte o arquivo para compartilhar'; position: sticky; bottom: 0; align-self: center;
  background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%); color: #fff; padding: 6px 12px; border-radius: 8px; font-size: 12px; }
#chat-form { display: flex; gap: 6px; padding: 9px; border-top: 1px solid rgba(56, 189, 248, 0.16); background: rgba(11, 13, 18, 0.72); align-items: center; }
#chat-input { flex: 1; min-width: 0; background: var(--bg-input, #0d0f14); color: var(--text-bright, #f8fafc);
  border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 10px; padding: 7px 10px; font-size: 13px; outline: none; }
#chat-input:focus { border-color: #38bdf8; box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.18); }
#chat-form button { background: rgba(255, 255, 255, 0.05); color: var(--text-bright, #f8fafc); border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 10px; padding: 6px 10px; cursor: pointer; font-size: 14px; }
#chat-send-btn { background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%) !important; border-color: transparent !important; color: #ffffff !important; }
`;

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function b64FromBytes(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function bytesFromB64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class RoomChat {
  /**
   * @param {() => object|null} getWebrtc  retorna a instância TavernWebRTC atual (ou null)
   */
  constructor(getWebrtc) {
    this.getWebrtc = getWebrtc;
    this.sentFiles = new Map();     // fileId -> File
    this.incoming = new Map();      // fileId -> { fileId, targetPeerId, parts, got, total, ui, idleTimer }
    this.activeUploads = new Map(); // `${peerId}:${fileId}` -> token
    this.objectUrls = new Set();
    this.unread = 0;
    this.built = false;
    this.db = null;
    this.roomId = null;
    this.unsub = null;
    this.seen = new Set();
    this.attachedAt = 0;
  }

  // ---------- UI ----------
  build() {
    if (this.built) return;
    const controls = document.getElementById('btn-toggle-dice-panel');
    if (!controls) return;
    this.built = true;

    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    const btn = document.createElement('button');
    btn.className = 'control-btn';
    btn.id = 'chat-toggle-btn';
    btn.type = 'button';
    btn.setAttribute('data-tooltip', 'Chat da sala');
    btn.innerHTML = '<span style="font-size:15px;line-height:1;">💬</span><span id="chat-unread-badge" class="hidden">0</span>';
    controls.parentNode.insertBefore(btn, controls);
    btn.addEventListener('click', () => this.toggle());

    const panel = document.createElement('div');
    panel.id = 'chat-panel';
    panel.className = 'hidden';
    panel.innerHTML = `
      <div class="chat-head"><span>💬 Chat da sala</span><button type="button" id="chat-min-btn" title="Minimizar">—</button></div>
      <div id="chat-messages"><div class="chat-empty">Mensagens e arquivos só existem enquanto a sala está aberta. Arraste um arquivo ou use Ctrl+V para compartilhar.</div></div>
      <form id="chat-form" autocomplete="off">
        <button type="button" id="chat-attach-btn" title="Enviar arquivo (até 200 MB)">📎</button>
        <input id="chat-input" type="text" maxlength="1000" placeholder="Mensagem ou Ctrl+V..." />
        <button type="submit" id="chat-send-btn">➤</button>
        <input type="file" id="chat-file-input" hidden />
      </form>`;
    document.body.appendChild(panel);

    panel.querySelector('#chat-min-btn').addEventListener('click', () => this.toggle(false));
    panel.querySelector('#chat-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = panel.querySelector('#chat-input');
      this.sendText(input.value);
      input.value = '';
    });
    const fileInput = panel.querySelector('#chat-file-input');
    panel.querySelector('#chat-attach-btn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files[0]) this.offerFile(fileInput.files[0]);
      fileInput.value = '';
    });
    // Atalhos do app (PTT etc.) não devem disparar enquanto digita
    panel.addEventListener('keydown', (e) => e.stopPropagation());
    panel.addEventListener('keyup', (e) => e.stopPropagation());

    // Arrastar e soltar arquivos: no painel do chat ou em qualquer lugar da tela da chamada
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    const inCall = () => {
      const cs = document.getElementById('call-screen');
      const rtc = this.getWebrtc();
      return !!rtc && !rtc.isObserver && !rtc.isAdminMonitor && cs && !cs.classList.contains('hidden');
    };
    let dragDepth = 0;
    document.addEventListener('dragenter', (e) => {
      if (!hasFiles(e) || !inCall()) return;
      dragDepth++;
      this.toggle(true);
      panel.classList.add('chat-drop-active');
    });
    document.addEventListener('dragleave', (e) => {
      if (!hasFiles(e) || !inCall()) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) panel.classList.remove('chat-drop-active');
    });
    document.addEventListener('dragover', (e) => {
      if (!hasFiles(e) || !inCall()) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    document.addEventListener('drop', (e) => {
      if (!hasFiles(e) || !inCall()) return;
      e.preventDefault();
      dragDepth = 0;
      panel.classList.remove('chat-drop-active');
      const files = Array.from(e.dataTransfer.files || []);
      files.slice(0, 5).forEach((f) => this.offerFile(f));
    });

    // Colar imagens (prints) ou arquivos no chat com Ctrl+V
    const extractClipboardFiles = (clipboardData) => {
      if (!clipboardData) return [];
      const found = [];
      const seenKeys = new Set();
      const pushUnique = (file) => {
        if (!file) return;
        const key = `${file.name || ''}:${file.size}:${file.type || ''}:${file.lastModified || 0}`;
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
        found.push(file);
      };

      const items = Array.from(clipboardData.items || []);
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) pushUnique(f);
        }
      }
      if (found.length === 0) {
        const files = Array.from(clipboardData.files || []);
        for (const f of files) pushUnique(f);
      }

      if (found.length === 0) return [];
      // Se veio texto simples junto com apenas imagens auxiliares (ex.: cópia do Word/Excel), prioriza o texto no input
      const plainText = (clipboardData.getData && clipboardData.getData('text/plain')) || '';
      const allImages = found.every((f) => (f.type || '').startsWith('image/'));
      if (plainText.trim() && allImages) return [];

      return found.slice(0, 5).map((file, idx) => {
        const rawName = (file.name || '').trim();
        const isGeneric = !rawName || /^image\.(png|jpe?g|gif|webp|bmp)$/i.test(rawName);
        if (isGeneric && (file.type || '').startsWith('image/')) {
          const ext = (file.type.split('/')[1] || 'png').split('+')[0].replace('jpeg', 'jpg');
          const d = new Date();
          const pad = (n) => String(n).padStart(2, '0');
          const suffix = found.length > 1 ? `_${idx + 1}` : '';
          const friendly = `print_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}${suffix}.${ext}`;
          return new File([file], friendly, { type: file.type || 'image/png', lastModified: Date.now() });
        }
        return file;
      });
    };

    const handleChatPaste = (e, fromDocument) => {
      if (!inCall() || panel.classList.contains('obs-tab')) return;
      if (fromDocument) {
        if (!this.isOpen()) return;
        const active = document.activeElement;
        if (active && panel.contains(active)) return;
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return;
      }
      const files = extractClipboardFiles(e.clipboardData);
      if (files.length === 0) return;
      e.preventDefault();
      this.toggle(true);
      files.forEach((f) => this.offerFile(f));
    };

    panel.addEventListener('paste', (e) => handleChatPaste(e, false));
    document.addEventListener('paste', (e) => handleChatPaste(e, true));

    // Fecha o painel do chat ao clicar fora dele (ou pressionar ESC)
    document.addEventListener('pointerdown', (e) => {
      if (!this.isOpen()) return;
      if (e.target && e.target.closest && e.target.closest('#chat-panel, #chat-toggle-btn, #chat-lightbox')) return;
      this.toggle(false);
    }, true);

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.isOpen() && !document.getElementById('chat-lightbox')) {
        this.toggle(false);
      }
    });
  }

  get panel() { return document.getElementById('chat-panel'); }
  get list() { return document.getElementById('chat-messages'); }

  toggle(force) {
    const p = this.panel;
    if (!p) return;
    const open = typeof force === 'boolean' ? force : p.classList.contains('hidden');
    p.classList.toggle('hidden', !open);
    if (open) {
      this.unread = 0;
      this.updateBadge();
      const input = document.getElementById('chat-input');
      if (input) input.focus();
      this.scroll();
    }
  }

  isOpen() { const p = this.panel; return !!p && !p.classList.contains('hidden'); }

  updateBadge() {
    const b = document.getElementById('chat-unread-badge');
    if (!b) return;
    b.textContent = this.unread > 99 ? '99+' : String(this.unread);
    b.classList.toggle('hidden', this.unread === 0);
  }

  scroll() { const l = this.list; if (l) l.scrollTop = l.scrollHeight; }

  addEntry({ name, mine, text, system, node, quiet }) {
    const l = this.list;
    if (!l) return null;
    l.querySelector('.chat-empty')?.remove();
    const wrap = document.createElement('div');
    wrap.className = 'chat-msg' + (mine ? ' mine' : '') + (system ? ' system' : '');
    if (!system) {
      const meta = document.createElement('div');
      meta.className = 'chat-meta';
      const b = document.createElement('b');
      b.textContent = mine ? 'Você' : (name || 'Aventureiro');
      meta.appendChild(b);
      meta.appendChild(document.createTextNode(' · ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
      wrap.appendChild(meta);
    }
    if (text) {
      const t = document.createElement('div');
      t.className = 'chat-text';
      // Links http(s) viram clicáveis (abrem no navegador do sistema)
      const re = /https?:\/\/[^\s<>"']+/g;
      let last = 0, m;
      while ((m = re.exec(text)) !== null) {
        if (m.index > last) t.appendChild(document.createTextNode(text.slice(last, m.index)));
        const a = document.createElement('a');
        a.href = m[0];
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = m[0];
        t.appendChild(a);
        last = m.index + m[0].length;
      }
      if (last < text.length) t.appendChild(document.createTextNode(text.slice(last)));
      wrap.appendChild(t);
    }
    if (node) wrap.appendChild(node);
    l.appendChild(wrap);
    this.scroll();
    if (!mine && !system && !quiet && !this.isOpen()) {
      this.unread++;
      this.updateBadge();
    }
    return wrap;
  }

  // ---------- Firebase (histórico) ----------
  attach(db, roomId) {
    this.detach();
    this.db = db;
    this.roomId = roomId;
    this.attachedAt = Date.now();
    this.seen.clear();
    const chatRef = queryLast(ref(db, `rooms/${roomId}/chat`), 80);
    this.unsub = onChildAdded(chatRef, (snap) => {
      const e = snap.val();
      if (!e || this.seen.has(snap.key)) return;
      this.seen.add(snap.key);
      this.onEntry(e);
    });
  }

  detach() {
    if (typeof this.unsub === 'function') { try { this.unsub(); } catch (e) {} }
    this.unsub = null;
    this.db = null;
    this.roomId = null;
  }

  get myId() { const r = this.getWebrtc(); return r ? r.myPeerId : null; }

  pushEntry(entry) {
    if (!this.db || !this.roomId) return false;
    const key = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    set(ref(this.db, `rooms/${this.roomId}/chat/${key}`), entry).catch(() => {});
    return true;
  }

  onEntry(e) {
    const mine = e.from === this.myId;
    const quiet = (e.ts || 0) < this.attachedAt - 1000; // histórico antigo não conta como "não lida"
    if (e.kind === 'file') {
      this.showOffer(e.from, { fileId: e.fileId, name: e.fname, size: e.size, mime: e.mime, thumb: e.thumb, senderName: e.name }, mine, quiet);
    } else if (typeof e.text === 'string') {
      this.addEntry({ name: e.name, mine, text: e.text.slice(0, 1000), quiet });
    }
  }

  // ---------- Envio ----------
  sendText(raw) {
    const text = (raw || '').trim().slice(0, 1000);
    const rtc = this.getWebrtc();
    if (!text || !rtc || rtc.isObserver || rtc.isAdminMonitor) return; // observador e modo admin apenas leem o chat da mesa
    if (this.pushEntry({ kind: 'text', from: rtc.myPeerId, name: rtc.userInfo.name, text, ts: Date.now() })) return;
    // Fallback sem Firebase: DataChannel (sem histórico)
    rtc.broadcastRpgAction({ type: 'chat-msg', text });
    this.addEntry({ mine: true, text });
  }

  async makeThumb(file) {
    if (!isImageMeta(file.type, file.name)) return null;
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 240 / Math.max(bmp.width, bmp.height));
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(bmp.width * scale));
      cv.height = Math.max(1, Math.round(bmp.height * scale));
      cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
      if (bmp.close) bmp.close();
      return cv.toDataURL('image/jpeg', 0.7);
    } catch (e) {
      return null;
    }
  }

  async offerFile(file) {
    const rtc = this.getWebrtc();
    if (!rtc || rtc.isObserver || rtc.isAdminMonitor) return;
    if (file.size > MAX_FILE_BYTES) {
      this.addEntry({ system: true, text: `Arquivo "${file.name}" é maior que ${fmtSize(MAX_FILE_BYTES)} e não foi enviado.` });
      return;
    }
    const fileId = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    this.sentFiles.set(fileId, file);
    const thumb = await this.makeThumb(file);
    const ok = this.pushEntry({
      kind: 'file', from: rtc.myPeerId, name: rtc.userInfo.name, fileId,
      fname: file.name, size: file.size, mime: file.type || '', thumb: thumb || null, ts: Date.now()
    });
    if (!ok) {
      rtc.broadcastRpgAction({ type: 'chat-file-offer', fileId, name: file.name, size: file.size, mime: file.type || '', thumb: thumb || null });
      this.showOffer(rtc.myPeerId, { fileId, name: file.name, size: file.size, mime: file.type || '', thumb, senderName: rtc.userInfo.name }, true, false);
    }
  }

  openLightbox(url, name) {
    document.getElementById('chat-lightbox')?.remove();
    const lb = document.createElement('div');
    lb.id = 'chat-lightbox';
    const img = document.createElement('img');
    img.src = url;
    img.alt = name || '';
    const actions = document.createElement('div');
    actions.className = 'lb-actions';
    const dl = document.createElement('a');
    dl.href = url;
    dl.download = String(name || 'imagem').replace(/[\\/:*?"<>|]/g, '_');
    dl.textContent = 'Salvar';
    dl.addEventListener('click', (e) => e.stopPropagation());
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Fechar ✕';
    actions.append(dl, close);
    lb.append(img, actions);
    const closeIt = () => { lb.remove(); document.removeEventListener('keydown', onKey, true); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeIt(); } };
    lb.addEventListener('click', closeIt);
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(lb);
  }

  // ---------- Recebimento (chamado pelo onDataMessage do app) ----------
  handle(peerId, data) {
    if (!data || typeof data.type !== 'string' || !data.type.startsWith('chat-')) return false;
    switch (data.type) {
      case 'chat-msg':
        if (typeof data.text === 'string') {
          this.addEntry({ name: data.senderName, text: data.text.slice(0, 1000) });
        }
        break;
      case 'chat-file-offer':
        this.showOffer(peerId, data, false, false);
        break;
      case 'chat-file-request':
        this.streamFile(peerId, data.fileId);
        break;
      case 'chat-file-chunk':
        this.receiveChunk(peerId, data);
        break;
      case 'chat-file-error':
        this.failIncoming(peerId, data.fileId, data.reason || 'O remetente não tem mais o arquivo.');
        break;
    }
    return true;
  }

  resolveTargetPeerId(peerId, senderName = null) {
    const rtc = this.getWebrtc();
    if (!rtc) return null;
    if (typeof rtc.resolveActivePeerId === 'function') {
      return rtc.resolveActivePeerId(peerId, senderName);
    }
    return rtc.peers && rtc.peers.has(peerId) ? peerId : null;
  }

  isPeerStillInRoom(peerId) {
    const rtc = this.getWebrtc();
    if (!rtc || !peerId) return false;
    return !!(
      (rtc.peers && rtc.peers.has(peerId)) ||
      (rtc.roomRoster && rtc.roomRoster.has(peerId))
    );
  }

  sendTo(peerId, obj) {
    const rtc = this.getWebrtc();
    const peer = rtc && rtc.peers && rtc.peers.get(peerId);
    const dc = peer && peer.dataChannel;
    if (!dc || dc.readyState !== 'open') return null;
    try { dc.send(JSON.stringify(obj)); } catch (e) { return null; }
    return dc;
  }

  async sendControl(peerId, obj) {
    if (this.sendTo(peerId, obj)) return true;
    const rtc = this.getWebrtc();
    if (rtc && typeof rtc.sendDirectSignalAction === 'function') {
      return await rtc.sendDirectSignalAction(peerId, obj);
    }
    return false;
  }

  armIncomingTimeout(fileId) {
    const st = this.incoming.get(fileId);
    if (!st) return;
    if (st.idleTimer) clearTimeout(st.idleTimer);
    st.idleTimer = setTimeout(() => {
      const cur = this.incoming.get(fileId);
      if (!cur || cur !== st) return;
      this.failIncoming(cur.targetPeerId, fileId, 'Tempo esgotado ao baixar do remetente. Tente novamente.');
    }, TRANSFER_IDLE_TIMEOUT_MS);
  }

  showOffer(peerId, data, mine, quiet) {
    const isImage = isImageMeta(data.mime, data.name);
    const box = document.createElement('div');
    box.className = 'chat-file';
    const name = document.createElement('div');
    name.className = 'chat-file-name';
    name.textContent = (isImage ? '🖼️ ' : '📎 ') + String(data.name || 'arquivo').slice(0, 200);
    const size = document.createElement('div');
    size.className = 'chat-file-size';
    size.textContent = fmtSize(Number(data.size) || 0) + (mine ? ' · disponível enquanto você estiver na sala' : '');
    box.append(name, size);

    const ui = { box, meta: data, url: null, localUrl: null, thumb: null };
    // Miniatura (vem junto do aviso, sem precisar baixar o arquivo)
    if (isImage && typeof data.thumb === 'string' && data.thumb.startsWith('data:image/')) {
      const th = document.createElement('img');
      th.className = 'chat-thumb';
      th.src = data.thumb;
      th.alt = String(data.name || '');
      th.title = 'Clique para abrir';
      box.appendChild(th);
      ui.thumb = th;
    }
    const bar = document.createElement('div');
    bar.className = 'chat-bar';
    bar.innerHTML = '<i></i>';
    bar.style.display = 'none';
    const btn = document.createElement('button');
    btn.type = 'button';
    ui.bar = bar;
    ui.btn = btn;
    box.appendChild(bar);

    if (mine) {
      // Quem enviou abre o próprio arquivo localmente
      if (ui.thumb) {
        ui.thumb.addEventListener('click', () => {
          const f = this.sentFiles.get(data.fileId);
          if (f) {
            if (!ui.localUrl) {
              ui.localUrl = URL.createObjectURL(f);
              this.objectUrls.add(ui.localUrl);
            }
            this.openLightbox(ui.localUrl, data.name);
          } else if (data.thumb) {
            this.openLightbox(data.thumb, data.name);
          }
        });
      }
    } else {
      btn.textContent = isImage ? 'Baixar imagem' : 'Baixar';
      const start = async (openAfter) => {
        if (ui.url) { if (openAfter) this.openLightbox(ui.url, data.name); return; }
        const existing = this.incoming.get(data.fileId);
        if (existing) { ui.openAfter = ui.openAfter || openAfter; return; }

        const targetPeerId = this.resolveTargetPeerId(peerId, data.senderName);
        if (!targetPeerId) {
          this.failIncoming(peerId, data.fileId, 'Não foi possível falar com o remetente (ele saiu da sala?).');
          return;
        }

        btn.disabled = true;
        btn.textContent = 'Conectando...';
        bar.style.display = 'block';
        const fill = bar.querySelector('i');
        if (fill) fill.style.width = '0%';
        ui.openAfter = !!openAfter;

        const st = { fileId: data.fileId, targetPeerId, parts: [], got: 0, total: null, ui, idleTimer: null };
        this.incoming.set(data.fileId, st);
        this.armIncomingTimeout(data.fileId);

        const reqPayload = { type: 'chat-file-request', fileId: data.fileId };
        if (this.sendTo(targetPeerId, reqPayload)) {
          btn.textContent = 'Baixando...';
          return;
        }

        const rtc = this.getWebrtc();
        const dcPromise = (rtc && !rtc.isSfuMode && typeof rtc.ensurePeerDataChannel === 'function')
          ? rtc.ensurePeerDataChannel(targetPeerId, 4000).catch(() => null)
          : Promise.resolve(null);

        const signaled = (rtc && typeof rtc.sendDirectSignalAction === 'function')
          ? await rtc.sendDirectSignalAction(targetPeerId, reqPayload)
          : false;

        if (!this.incoming.has(data.fileId)) return;

        if (signaled) {
          btn.textContent = 'Baixando...';
          return;
        }

        const dc = await dcPromise;
        if (!this.incoming.has(data.fileId)) return;
        if (dc && this.sendTo(targetPeerId, reqPayload)) {
          btn.textContent = 'Baixando...';
          return;
        }

        this.failIncoming(targetPeerId, data.fileId, 'Não foi possível falar com o remetente.');
      };
      btn.addEventListener('click', () => start(isImage));
      if (ui.thumb) ui.thumb.addEventListener('click', () => start(true));
      box.appendChild(btn);
    }
    this.addEntry({ name: data.senderName, mine, node: box, quiet });
  }

  async streamFile(peerId, fileId) {
    const uploadKey = `${peerId}:${fileId}`;
    const token = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    this.activeUploads.set(uploadKey, token);

    const file = this.sentFiles.get(fileId);
    if (!file) {
      await this.sendControl(peerId, { type: 'chat-file-error', fileId, reason: 'O arquivo não está mais disponível.' });
      return;
    }

    const rtc = this.getWebrtc();
    let dc = (!rtc?.isSfuMode && this.sendTo) ? (() => {
      const peer = rtc && rtc.peers && rtc.peers.get(peerId);
      return peer && peer.dataChannel && peer.dataChannel.readyState === 'open' ? peer.dataChannel : null;
    })() : null;

    if (!dc && rtc && !rtc.isSfuMode && typeof rtc.ensurePeerDataChannel === 'function') {
      dc = await rtc.ensurePeerDataChannel(peerId, 3500);
    }
    if (this.activeUploads.get(uploadKey) !== token) return;

    // Caminho principal: DataChannel P2P direto (suporta até 200 MB)
    if (dc && dc.readyState === 'open') {
      const total = Math.ceil(file.size / CHUNK_BYTES) || 1;
      for (let seq = 0; seq < total; seq++) {
        if (this.activeUploads.get(uploadKey) !== token) return;
        const curRtc = this.getWebrtc();
        const peer = curRtc && curRtc.peers && curRtc.peers.get(peerId);
        const curDc = peer && peer.dataChannel;
        if (!curDc || curDc.readyState !== 'open') {
          if (this.isPeerStillInRoom(peerId)) {
            await this.sendControl(peerId, { type: 'chat-file-error', fileId, reason: 'A conexão direta oscilou durante o envio. Clique em Tentar de novo.' });
          }
          return;
        }
        if (curDc.bufferedAmount > BUFFER_HIGH) {
          await new Promise((resolve) => {
            curDc.bufferedAmountLowThreshold = BUFFER_HIGH / 2;
            const done = () => { curDc.removeEventListener('bufferedamountlow', done); resolve(); };
            curDc.addEventListener('bufferedamountlow', done);
            setTimeout(done, 2000);
          });
        }
        const buf = await file.slice(seq * CHUNK_BYTES, (seq + 1) * CHUNK_BYTES).arrayBuffer();
        if (this.activeUploads.get(uploadKey) !== token) return;
        try {
          curDc.send(JSON.stringify({ type: 'chat-file-chunk', fileId, seq, total, d: b64FromBytes(new Uint8Array(buf)) }));
        } catch (e) {
          if (this.isPeerStillInRoom(peerId)) {
            await this.sendControl(peerId, { type: 'chat-file-error', fileId, reason: 'Falha no envio pelo canal direto. Clique em Tentar de novo.' });
          }
          return;
        }
      }
      return;
    }

    // Fallback via sinalização quando o DataChannel P2P está bloqueado (NAT restrito / CGNAT)
    if (!rtc || typeof rtc.sendDirectSignalAction !== 'function') return;
    if (file.size > MAX_RELAY_BYTES) {
      await this.sendControl(peerId, {
        type: 'chat-file-error',
        fileId,
        reason: `Sem canal P2P direto para arquivo acima de ${fmtSize(MAX_RELAY_BYTES)}.`
      });
      return;
    }

    const total = Math.ceil(file.size / RELAY_CHUNK_BYTES) || 1;
    for (let base = 0; base < total; base += RELAY_CONCURRENCY) {
      if (this.activeUploads.get(uploadKey) !== token || !this.isPeerStillInRoom(peerId)) return;
      const batch = [];
      for (let i = 0; i < RELAY_CONCURRENCY && base + i < total; i++) {
        const seq = base + i;
        batch.push((async () => {
          const buf = await file.slice(seq * RELAY_CHUNK_BYTES, (seq + 1) * RELAY_CHUNK_BYTES).arrayBuffer();
          if (this.activeUploads.get(uploadKey) !== token) return false;
          return await rtc.sendDirectSignalAction(peerId, {
            type: 'chat-file-chunk',
            fileId,
            seq,
            total,
            d: b64FromBytes(new Uint8Array(buf))
          });
        })());
      }
      const results = await Promise.all(batch);
      if (results.some((ok) => ok === false)) {
        if (this.isPeerStillInRoom(peerId)) {
          await this.sendControl(peerId, { type: 'chat-file-error', fileId, reason: 'Falha ao enviar partes do arquivo. Clique em Tentar de novo.' });
        }
        return;
      }
    }
  }

  receiveChunk(peerId, data) {
    const st = this.incoming.get(data.fileId);
    if (!st) return; // ninguém pediu esse arquivo
    const seq = Number(data.seq);
    const total = Number(data.total);
    if (!Number.isInteger(seq) || seq < 0 || !Number.isInteger(total) || total <= 0 || seq >= total) return;
    this.armIncomingTimeout(data.fileId);
    st.total = total;
    if (!st.parts[seq]) {
      st.parts[seq] = bytesFromB64(data.d);
      st.got++;
    }
    const pct = Math.min(100, Math.round((st.got / st.total) * 100));
    const fill = st.ui.bar.querySelector('i');
    if (fill) fill.style.width = pct + '%';
    st.ui.btn.textContent = `Baixando... ${pct}%`;
    if (st.got >= st.total) this.finishIncoming(data.fileId, st);
  }

  finishIncoming(fileId, st) {
    if (st.idleTimer) { clearTimeout(st.idleTimer); st.idleTimer = null; }
    this.incoming.delete(fileId);
    const meta = st.ui.meta;
    const blob = new Blob(st.parts, { type: meta.mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    this.objectUrls.add(url);
    st.ui.url = url;
    st.ui.bar.style.display = 'none';
    st.ui.btn.remove();
    const isImage = isImageMeta(meta.mime, meta.name);
    if (isImage && !st.ui.thumb) {
      const img = document.createElement('img');
      img.className = 'chat-thumb';
      img.src = url;
      img.alt = String(meta.name || '');
      img.title = 'Clique para abrir';
      img.addEventListener('click', () => this.openLightbox(url, meta.name));
      st.ui.box.appendChild(img);
      st.ui.thumb = img;
    } else if (st.ui.thumb) {
      st.ui.thumb.src = url; // troca a miniatura pela imagem completa (clique já usa start(true) -> openLightbox)
    }
    const a = document.createElement('a');
    a.className = 'chat-dl';
    a.href = url;
    a.download = String(meta.name || 'arquivo').replace(/[\\/:*?"<>|]/g, '_');
    a.textContent = 'Salvar arquivo';
    st.ui.box.appendChild(a);
    if (isImage && st.ui.openAfter) this.openLightbox(url, meta.name);
    this.scroll();
  }

  failIncoming(peerId, fileId, reason) {
    const st = this.incoming.get(fileId);
    if (st?.idleTimer) { clearTimeout(st.idleTimer); st.idleTimer = null; }
    this.incoming.delete(fileId);
    if (st) {
      st.ui.bar.style.display = 'none';
      st.ui.btn.disabled = false;
      st.ui.btn.textContent = 'Tentar de novo';
    }
    this.addEntry({ system: true, text: reason });
  }

  /** Quando um participante sai, cancela downloads em andamento dele (se não houver outro peer com o mesmo nome). */
  peerLeft(peerId) {
    for (const [key] of Array.from(this.activeUploads.entries())) {
      if (key.startsWith(peerId + ':')) this.activeUploads.delete(key);
    }
    for (const [fileId, st] of Array.from(this.incoming.entries())) {
      if (st.targetPeerId === peerId) {
        const alt = this.resolveTargetPeerId(null, st.ui.meta?.senderName);
        if (!alt) {
          this.failIncoming(peerId, fileId, 'O remetente saiu da sala durante o download.');
        }
      }
    }
  }

  /** Limpa tudo ao sair da sala. */
  reset() {
    this.detach();
    this.seen.clear();
    this.sentFiles.clear();
    this.activeUploads.clear();
    for (const st of this.incoming.values()) {
      if (st?.idleTimer) clearTimeout(st.idleTimer);
    }
    this.incoming.clear();
    for (const url of this.objectUrls) {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }
    this.objectUrls.clear();
    this.unread = 0;
    this.updateBadge();
    const l = this.list;
    if (l) l.innerHTML = '<div class="chat-empty">Mensagens e arquivos só existem enquanto a sala está aberta. Arraste um arquivo ou use Ctrl+V para compartilhar.</div>';
    this.toggle(false);
  }
}
