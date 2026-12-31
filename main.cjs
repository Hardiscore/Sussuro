/**
 * Sussurro - Electron Main Process (CommonJS)
 * 
 * Gerencia ciclo de vida do aplicativo de desktop, criação da janela principal,
 * permissões de hardware (microfone, webcam e câmeras virtuais como OBS),
 * comunicação IPC e Atalhos Globais de Sistema (Push to Talk e Mudo em segundo plano).
 */

const { app, BrowserWindow, ipcMain, shell, session, desktopCapturer, globalShortcut, Tray, Menu, nativeImage, powerSaveBlocker, screen, net: electronNet } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const os = require('os');
const https = require('https');
const { execFile, spawn } = require('child_process');

// Garante instância única do Sussurro RPG (evita múltiplas janelas abertas pelo .exe ou MS Store)
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

const INSTANCE_PIPE_PATH = '\\\\.\\pipe\\sussurro-rpg-single-instance';
let instancePipeServer = null;
let pendingBringToFront = false;
let pendingDeepLinkInvite = null;
let rendererInviteReady = false;

function parseInviteUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim().replace(/^["']|["']$/g, '');
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'sussurro:') {
      let roomId = parsed.searchParams.get('sala') || '';
      if (!roomId) {
        const hostPart = decodeURIComponent(parsed.hostname || '');
        const pathPart = decodeURIComponent((parsed.pathname || '').replace(/^\/+/, ''));
        if ((hostPart === 'sala' || hostPart === 'join') && pathPart) {
          roomId = pathPart.split('/')[0];
        } else if (pathPart && !hostPart) {
          roomId = pathPart.split('/')[0];
        } else if (hostPart && hostPart !== 'sala' && hostPart !== 'join') {
          roomId = hostPart;
        }
      }
      roomId = String(roomId || '').trim();
      if (!roomId) return null;
      const privParam = parsed.searchParams.get('priv');
      return { roomId, isPrivate: privParam === '1' || privParam === 'true' };
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const roomId = String(parsed.searchParams.get('sala') || '').trim();
      if (!roomId) return null;
      const privParam = parsed.searchParams.get('priv');
      return { roomId, isPrivate: privParam === '1' || privParam === 'true' };
    }
  } catch (e) {}
  return null;
}

function findRawInviteArg(argv) {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    if (typeof arg === 'string' && (/^sussurro:\/\//i.test(arg.trim()) || /[?&]sala=/i.test(arg))) {
      if (parseInviteUrl(arg)) return arg.trim();
    }
  }
  return null;
}

function findInviteInArgv(argv) {
  const raw = findRawInviteArg(argv);
  return raw ? parseInviteUrl(raw) : null;
}

pendingDeepLinkInvite = findInviteInArgv(process.argv);

function dispatchOrQueueInvite(invite) {
  if (!invite || !invite.roomId) return;
  pendingDeepLinkInvite = invite;
  if (mainWindow && !mainWindow.isDestroyed() && rendererInviteReady) {
    try {
      mainWindow.webContents.send('app-invite-join', invite);
      pendingDeepLinkInvite = null;
    } catch (e) {}
  }
}

// Estado de ciclo de vida e bandeja do sistema
let isQuitting = false;
let minimizeToTray = true; // Ativado por padrão (pode ser alternado na aba Geral das Configurações)
let tray = null;
let trayMenuWindow = null;
let trayMenuReadyPromise = null;
let trayMenuShownAt = 0;
let lastTrayRightClickAt = 0;
let trayAudioState = { muted: false, deafened: false };
let powerSaveBlockerId = null;
let presenceOverlayWindow = null;
let presenceOverlayReadyPromise = null;
let presenceOverlayHideTimer = null;
let activeDesktopAuthServer = null;
let isAdminDevToolsAllowed = false;
let adminAccessSyncSeq = 0;

const ALLOWED_FIREBASE_RTDB_HOSTS = new Set([
  'sussurro-4ef44-default-rtdb.firebaseio.com'
]);

function resolveSafeFirebaseDbUrl(rawUrl) {
  const fallback = 'https://sussurro-4ef44-default-rtdb.firebaseio.com';
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return fallback;
    const host = parsed.hostname.toLowerCase();
    if (
      ALLOWED_FIREBASE_RTDB_HOSTS.has(host) ||
      host.endsWith('.firebaseio.com') ||
      host.endsWith('.firebasedatabase.app')
    ) {
      return `${parsed.protocol}//${parsed.host}`;
    }
  } catch (e) {}
  return fallback;
}

function verifyFirebaseAdminToken(idToken, uid, dbUrl) {
  return new Promise((resolve) => {
    if (!idToken || typeof idToken !== 'string' || idToken.length > 8192) {
      return resolve({ allowed: false, revoked: true });
    }
    const safeBase = resolveSafeFirebaseDbUrl(dbUrl);
    const checkEndpoint = async (pathSuffix) => {
      const targetUrl = `${safeBase}${pathSuffix}`;
      if (electronNet && typeof electronNet.fetch === 'function') {
        const controller = new AbortController();
        const timer = setTimeout(() => {
          try { controller.abort(); } catch (e) {}
        }, 6000);
        try {
          const res = await electronNet.fetch(targetUrl, {
            method: 'GET',
            cache: 'no-store',
            signal: controller.signal
          });
          const raw = (await res.text().catch(() => '')).trim();
          return { statusCode: res.status || 0, body: raw };
        } catch (e) {
          // Fallback abaixo para https.get em caso de erro de fetch
        } finally {
          clearTimeout(timer);
        }
      }
      return new Promise((innerResolve) => {
        const req = https.get(targetUrl, { timeout: 6000 }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            innerResolve({ statusCode: res.statusCode || 0, body: raw });
          });
        });
        req.on('error', () => innerResolve({ statusCode: 0, body: '' }));
        req.on('timeout', () => {
          try { req.destroy(); } catch (e) {}
          innerResolve({ statusCode: 0, body: '' });
        });
      });
    };

    (async () => {
      if (uid && typeof uid === 'string') {
        const uidRes = await checkEndpoint(`/admins/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(idToken)}`);
        if (uidRes.statusCode === 200) {
          try {
            const val = JSON.parse(uidRes.body || 'null');
            if (val === true || (val && typeof val === 'object' && val.active !== false && val.role !== 'revoked')) {
              return resolve({ allowed: true, revoked: false });
            }
          } catch (e) {}
        }
      }
      const listRes = await checkEndpoint(`/admins.json?shallow=true&auth=${encodeURIComponent(idToken)}`);
      if (listRes.statusCode === 200) {
        return resolve({ allowed: true, revoked: false, tokenExpired: false });
      }
      const tokenExpired = listRes.statusCode === 401;
      const explicitlyDenied = listRes.statusCode === 403;
      resolve({ allowed: false, revoked: explicitlyDenied, tokenExpired });
    })().catch(() => resolve({ allowed: false, revoked: false, tokenExpired: false }));
  });
}

function enforceDevToolsPolicyOnWindow(win) {
  if (!win || win.isDestroyed()) return;
  try {
    if (!isAdminDevToolsAllowed && win.webContents && win.webContents.isDevToolsOpened()) {
      win.webContents.closeDevTools();
    }
  } catch (e) {}
}

function isAdminDevToolsToggleShortcut(input) {
  if (!input || input.type !== 'keyDown') return false;
  const key = String(input.key || '').toLowerCase();
  const code = String(input.code || '').toLowerCase();
  const ctrlOrMeta = !!(input.control || input.meta);
  const shift = !!input.shift;
  const alt = !!input.alt;

  if (key === 'f12' || code === 'f12') return true;
  if (ctrlOrMeta && shift && !alt && (key === 'i' || code === 'keyi' || key === 'j' || code === 'keyj')) return true;
  if (ctrlOrMeta && alt && !shift && (key === 'i' || code === 'keyi' || key === 'j' || code === 'keyj')) return true;
  return false;
}

function toggleWindowDevTools(win) {
  if (!win || win.isDestroyed() || !win.webContents) return false;
  try {
    if (win.webContents.isDevToolsOpened()) {
      win.webContents.closeDevTools();
    } else {
      win.webContents.openDevTools();
    }
    return true;
  } catch (e) {
    try {
      win.webContents.toggleDevTools();
      return true;
    } catch (e2) {}
  }
  return false;
}

function handleAdminDevToolsBeforeInput(win, event, input) {
  if (!win || win.isDestroyed()) return;
  const isToggleShortcut = !input?.isAutoRepeat && isAdminDevToolsToggleShortcut(input);
  if (!isAdminDevToolsAllowed) {
    if (isToggleShortcut) {
      event.preventDefault();
      try {
        win.webContents.send('admin-devtools-shortcut-requested');
      } catch (e) {}
      return;
    }
    if (isBlockedBrowserOrDevToolsShortcut(input)) {
      event.preventDefault();
    }
    return;
  }
  if (isToggleShortcut) {
    toggleWindowDevTools(win);
    event.preventDefault();
  }
}

function isBlockedBrowserOrDevToolsShortcut(input) {
  if (!input || input.type === 'keyUp') return false;
  const key = String(input.key || '').toLowerCase();
  const code = String(input.code || '').toLowerCase();
  const ctrlOrMeta = !!(input.control || input.meta);
  const shift = !!input.shift;
  const alt = !!input.alt;

  if (key === 'f12' || code === 'f12') return true;
  // Mantém Ctrl+Shift+M livre para o papel Mestre (GM)
  if (ctrlOrMeta && shift && (key === 'm' || code === 'keym')) return false;

  if (ctrlOrMeta && shift && (['i', 'j', 'c', 'k', 'e', 's', 'p', 'del'].includes(key) || ['keyi', 'keyj', 'keyc', 'keyk', 'keye', 'keys', 'keyp'].includes(code))) return true;
  if (ctrlOrMeta && alt && (['i', 'j', 'c', 'k', 'u'].includes(key) || ['keyi', 'keyj', 'keyc', 'keyk', 'keyu'].includes(code))) return true;
  if (ctrlOrMeta && !shift && !alt && ['u', 's', 'p', 'h', 'j', 'd', 'o'].includes(key)) return true;

  return false;
}


// Suporte a Atualização Automática via GitHub Releases (electron-updater)
let autoUpdater = null;
let autoUpdaterLoadError = null;
try {
  const updaterModule = require('electron-updater');
  autoUpdater = updaterModule.autoUpdater;
} catch (e) {
  autoUpdaterLoadError = e.message;
  console.warn('[AutoUpdater] electron-updater não carregado:', e.message);
}

// Registro das atualizações em arquivo (pasta do app: %APPDATA%/<app>/updater.log) para diagnóstico
function getUpdaterLogPath() {
  try { return require('path').join(require('electron').app.getPath('userData'), 'updater.log'); } catch (e) { return null; }
}
function updaterLog(level, ...args) {
  const line = `[${new Date().toISOString()}] [${level}] ` + args.map((a) => {
    if (a instanceof Error) return a.stack || a.message;
    if (typeof a === 'object') { try { return JSON.stringify(a); } catch (e) { return String(a); } }
    return String(a);
  }).join(' ') + '\n';
  try {
    const fsMod = require('fs');
    const p = getUpdaterLogPath();
    if (p) {
      // Mantém o arquivo pequeno (máx. ~512 KB)
      try { if (fsMod.statSync(p).size > 512 * 1024) fsMod.writeFileSync(p, ''); } catch (e) {}
      fsMod.appendFileSync(p, line);
    }
  } catch (e) {}
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line.trim());
}
const updaterFileLogger = {
  info: (...a) => updaterLog('info', ...a),
  warn: (...a) => updaterLog('warn', ...a),
  error: (...a) => updaterLog('error', ...a),
  debug: () => {}
};

// Otimizações para funcionamento em segundo plano (evita travamentos/Efficiency Mode ao abrir jogos ou dar Alt+Tab)
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,UseEcoQoSForBackgroundProcess');

// Garante que o áudio de outros jogadores toque sempre sem bloqueio de Autoplay
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Aceleração de Hardware por GPU respeitando a blocklist do Chromium para evitar travamentos de driver (Intel/notebooks)
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-accelerated-video-decode');
app.commandLine.appendSwitch('webrtc-max-cpu-consumption-percentage', '65');

// Suporte a atalhos globais de teclado e mouse via uiohook-napi (64-bit nativo, sem WinKeyServer.exe)
let uIOhook = null;
let UiohookKey = null;
let uIOhookStarted = false;
if (gotSingleInstanceLock) {
  try {
    const uioModule = require('uiohook-napi');
    uIOhook = uioModule.uIOhook;
    UiohookKey = uioModule.UiohookKey;
  } catch (err) {
    console.warn('[uIOhook] uiohook-napi não pôde ser carregado no ambiente atual:', err.message);
  }
}

let mainWindow = null;
let adminWindow = null;

function bringMainWindowToFront() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    pendingBringToFront = true;
    return;
  }
  pendingBringToFront = false;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  const wasAlwaysOnTop = mainWindow.isAlwaysOnTop();
  if (!wasAlwaysOnTop && !isCallAlwaysOnTop) {
    mainWindow.setAlwaysOnTop(true);
  } else if (isCallAlwaysOnTop) {
    reassertCallAlwaysOnTop({ moveTop: true });
  }
  mainWindow.moveTop();
  mainWindow.focus();
  if (!wasAlwaysOnTop && !isCallAlwaysOnTop) {
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed() && !isCallAlwaysOnTop) {
        mainWindow.setAlwaysOnTop(false);
      }
    }, 100);
  }
}

function notifyExistingPipeInstance(rawInviteArg = null) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const client = net.connect(INSTANCE_PIPE_PATH);
    const timer = setTimeout(() => {
      try { client.destroy(); } catch (e) {}
      done(false);
    }, 350);

    client.on('connect', () => {
      try {
        const msg = rawInviteArg ? `SHOW|${rawInviteArg}\n` : 'SHOW\n';
        client.write(msg);
      } catch (e) {}
      setTimeout(() => {
        try { client.end(); } catch (e) {}
        done(true);
      }, 60);
    });
    client.on('data', () => {
      try { client.end(); } catch (e) {}
      done(true);
    });
    client.on('error', () => done(false));
  });
}

function startInstancePipeServer() {
  if (process.platform !== 'win32' || instancePipeServer) return;
  try {
    instancePipeServer = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        const text = String(chunk || '').trim();
        if (text.includes('SHOW')) {
          const pipeIdx = text.indexOf('|');
          if (pipeIdx !== -1) {
            const rawUrl = text.slice(pipeIdx + 1).trim();
            const invite = parseInviteUrl(rawUrl);
            if (invite) dispatchOrQueueInvite(invite);
          }
          bringMainWindowToFront();
          try { socket.write('OK\n'); } catch (e) {}
        }
      });
      socket.on('error', () => {});
    });
    instancePipeServer.on('error', (err) => {
      console.warn('[SingleInstance] Aviso no pipe de instância única:', err.message);
    });
    instancePipeServer.listen(INSTANCE_PIPE_PATH);
  } catch (err) {
    console.warn('[SingleInstance] Falha ao iniciar pipe de instância única:', err.message);
  }
}

function createWindow(options = {}) {
  // Define o preload correto (.cjs ou .js)
  const preloadPath = fs.existsSync(path.join(__dirname, 'preload.cjs'))
    ? path.join(__dirname, 'preload.cjs')
    : path.join(__dirname, 'preload.js');

  const iconPath = fs.existsSync(path.join(__dirname, 'icon.ico'))
    ? path.join(__dirname, 'icon.ico')
    : undefined;

  const reopenInTray = consumePendingReopenInTray();
  const startHiddenInTray = !pendingDeepLinkInvite && !pendingBringToFront && (!!options.startHiddenInTray || reopenInTray);

  const primaryArea = screen.getPrimaryDisplay()?.workArea || { x: 0, y: 0, width: 1280, height: 800 };
  const initWidth = Math.max(400, Math.min(448, primaryArea.width - 24));
  const initHeight = Math.max(340, Math.min(580, primaryArea.height - 24));
  const initX = Math.round(primaryArea.x + (primaryArea.width - initWidth) / 2);
  const initY = Math.round(primaryArea.y + (primaryArea.height - initHeight) / 2);

  mainWindow = new BrowserWindow({
    title: 'Sussurro - RPG Voice & Video',
    icon: iconPath,
    x: initX,
    y: initY,
    width: initWidth,
    height: initHeight,
    minWidth: 400,
    minHeight: 340,
    maximizable: false,
    show: !startHiddenInTray,
    backgroundColor: '#0b0d12',
    frame: false, // Permite barra de título customizada
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    fullscreenable: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      enableRemoteModule: false,
      sandbox: false,
      backgroundThrottling: false // CRÍTICO: Não congela timers, áudio ou WebRTC ao minimizar/Alt+Tab
    }
  });
  try { mainWindow.setMenuBarVisibility(false); } catch (e) {}
  try { mainWindow.removeMenu(); } catch (e) {}

  // Configura permissões de microfone, câmera e tela cheia automaticamente no Electron
  session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
    if (permission === 'media' || permission === 'camera' || permission === 'microphone' || permission === 'fullscreen') {
      return true;
    }
    return false;
  });

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowedPermissions = ['media', 'camera', 'microphone', 'display-capture', 'fullscreen'];
    if (allowedPermissions.includes(permission)) {
      callback(true);
    } else {
      callback(false);
    }
  });

  // Suporte oficial do Electron (Electron 17+) para getDisplayMedia com timeout anti-travamento
  if (typeof session.defaultSession.setDisplayMediaRequestHandler === 'function') {
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        callback(result || {});
      };

      const selectedId = currentSelectedSourceId ? String(currentSelectedSourceId) : '';
      const targetTypes = selectedId.startsWith('screen:')
        ? ['screen']
        : (selectedId.startsWith('window:') ? ['window'] : ['screen', 'window']);

      const timer = setTimeout(() => {
        console.warn('[ScreenCapture] Timeout ao resolver fonte de tela no setDisplayMediaRequestHandler');
        done({});
      }, 4000);

      desktopCapturer.getSources({
        types: targetTypes,
        thumbnailSize: { width: 0, height: 0 },
        fetchWindowIcons: false
      }).then((sources) => {
        clearTimeout(timer);
        if (settled) return;
        let chosen = null;
        if (selectedId) {
          chosen = sources.find(s => s.id === selectedId);
        }
        if (!chosen) {
          chosen = sources.find(s => s.id.startsWith('screen:')) || sources[0];
        }
        if (chosen) {
          const result = { video: chosen };
          if (request.audioRequested && process.platform !== 'win32') {
            // No Windows o áudio de tela é capturado via app-audio-start (excluindo o próprio Sussurro)
            result.audio = 'loopback';
          }
          done(result);
        } else {
          done({});
        }
      }).catch((err) => {
        clearTimeout(timer);
        console.warn('[ScreenCapture] Erro em setDisplayMediaRequestHandler:', err);
        done({});
      });
    });
  }

  loadElectronRenderer(mainWindow);

  // Permite pop-up de login Google quando rodando em origem HTTP (dev); demais links abrem no navegador externo
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const currentUrl = mainWindow.webContents.getURL() || '';
    const isHttpOrigin = currentUrl.startsWith('http://') || currentUrl.startsWith('https://');
    const isFirebaseAuthPopup =
      url.startsWith('https://sussurro-rpg.web.app/__/auth/') ||
      url.startsWith('https://sussurro-4ef44.firebaseapp.com/__/auth/') ||
      url.startsWith('https://accounts.google.com/') ||
      url === 'about:blank';
    if (isHttpOrigin && isFirebaseAuthPopup) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 660,
          autoHideMenuBar: true,
          parent: mainWindow
        }
      };
    }
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Atalhos de Console/DevTools (F12, Ctrl+Shift+I, Ctrl+Shift+J, Cmd/Ctrl+Alt+I/J) liberados apenas para administradores verificados
  mainWindow.webContents.on('before-input-event', (event, input) => {
    handleAdminDevToolsBeforeInput(mainWindow, event, input);
  });

  mainWindow.webContents.on('devtools-opened', () => {
    enforceDevToolsPolicyOnWindow(mainWindow);
  });

  mainWindow.webContents.on('context-menu', (event) => {
    if (!isAdminDevToolsAllowed) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.on('did-start-loading', () => {
    rendererInviteReady = false;
  });

  mainWindow.on('resize', () => {
    if (isCallAlwaysOnTop) {
      scheduleCallAlwaysOnTopReassert({ delays: [60] });
    }
    if (isProgrammaticWindowResize || !mainWindow || mainWindow.isDestroyed()) return;
    if (desktopWindowMode === 'compact' && !mainWindow.isMaximized()) {
      const b = mainWindow.getBounds();
      userManualCompactWidth = b.width;
      userManualCompactHeight = b.height;
    } else if (desktopWindowMode === 'call' && !mainWindow.isMaximized()) {
      savedCallWindowBounds = mainWindow.getBounds();
    }
  });

  // Mantém a janela fixada mesmo ao clicar nela, usar Alt+Tab ou alternar foco sobre apps em tela cheia
  mainWindow.on('focus', () => {
    if (!isCallAlwaysOnTop) return;
    reassertCallAlwaysOnTop({ moveTop: true, forceCycle: true });
    scheduleCallAlwaysOnTopReassert({ delays: [70, 200], allowFocusCycle: true });
  });

  mainWindow.on('blur', () => {
    if (!isCallAlwaysOnTop) return;
    // Ao clicar de volta no app em fullscreen ou alternar via Alt+Tab, reimpõe z-order sem roubar foco
    reassertCallAlwaysOnTop({ moveTop: false, forceCycle: true });
    scheduleCallAlwaysOnTopReassert({ delays: [70, 200], allowFocusCycle: true });
  });

  mainWindow.on('show', () => {
    if (!isCallAlwaysOnTop) return;
    reassertCallAlwaysOnTop({ moveTop: true, forceCycle: true });
    scheduleCallAlwaysOnTopReassert({ delays: [80, 220], allowFocusCycle: true });
  });

  mainWindow.on('restore', () => {
    if (!isCallAlwaysOnTop) return;
    reassertCallAlwaysOnTop({ moveTop: true, forceCycle: true });
    scheduleCallAlwaysOnTopReassert({ delays: [80, 220], allowFocusCycle: true });
  });

  mainWindow.on('leave-full-screen', () => {
    if (!isCallAlwaysOnTop) return;
    reassertCallAlwaysOnTop({ moveTop: true, forceCycle: true });
    scheduleCallAlwaysOnTopReassert({ delays: [80, 220] });
  });

  mainWindow.on('moved', () => {
    if (!isCallAlwaysOnTop) return;
    scheduleCallAlwaysOnTopReassert({ delays: [60] });
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
      return false;
    }
    stopCallAlwaysOnTopGuard();
  });

  mainWindow.on('closed', () => {
    stopCallAlwaysOnTopGuard();
    rendererInviteReady = false;
    mainWindow = null;
    if (isQuitting || !minimizeToTray) {
      destroyTrayMenuWindow();
      if (adminWindow && !adminWindow.isDestroyed()) {
        try { adminWindow.close(); } catch (e) {}
      }
    }
  });
}

function appendQueryParamsToUrl(rawUrl, extraQuery) {
  if (!extraQuery || typeof extraQuery !== 'object') return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    for (const [k, v] of Object.entries(extraQuery)) {
      if (v !== undefined && v !== null && String(v) !== '') {
        parsed.searchParams.set(k, String(v));
      }
    }
    return parsed.toString();
  } catch (e) {
    return rawUrl;
  }
}

function loadElectronRenderer(win, extraQuery = null) {
  if (!win || win.isDestroyed()) return;
  const queryObj = {};
  if (extraQuery && typeof extraQuery === 'object') {
    for (const [k, v] of Object.entries(extraQuery)) {
      if (v !== undefined && v !== null && String(v) !== '') {
        queryObj[k] = String(v);
      }
    }
  }
  const hasQuery = Object.keys(queryObj).length > 0;
  const loadLocalIndex = () => {
    win.loadFile(path.join(__dirname, 'index.html'), hasQuery ? { query: queryObj } : undefined).catch((err) => {
      console.error('Falha ao carregar index.html local:', err);
    });
  };

  if (app.isPackaged) {
    loadLocalIndex();
    return;
  }

  const targetUrl = process.env.ELECTRON_START_URL;
  if (targetUrl) {
    win.loadURL(hasQuery ? appendQueryParamsToUrl(targetUrl, queryObj) : targetUrl).catch(loadLocalIndex);
    return;
  }

  const http = require('http');
  const req = http.get('http://localhost:3000', () => {
    const devUrl = hasQuery ? appendQueryParamsToUrl('http://localhost:3000', queryObj) : 'http://localhost:3000';
    win.loadURL(devUrl).catch(loadLocalIndex);
  });
  req.on('error', loadLocalIndex);
  req.setTimeout(400, () => {
    req.abort();
    loadLocalIndex();
  });
}

function createOrFocusAdminWindow({ initialTab = 'users' } = {}) {
  const safeTab = typeof initialTab === 'string' && initialTab.trim() ? initialTab.trim() : 'users';
  if (adminWindow && !adminWindow.isDestroyed()) {
    if (adminWindow.isMinimized()) adminWindow.restore();
    if (!adminWindow.isVisible()) adminWindow.show();
    adminWindow.moveTop();
    adminWindow.focus();
    try {
      adminWindow.webContents.send('admin-window-focus', { initialTab: safeTab });
    } catch (e) {}
    return { ok: true, reused: true };
  }

  const preloadPath = fs.existsSync(path.join(__dirname, 'preload.cjs'))
    ? path.join(__dirname, 'preload.cjs')
    : path.join(__dirname, 'preload.js');
  const iconPath = fs.existsSync(path.join(__dirname, 'icon.ico'))
    ? path.join(__dirname, 'icon.ico')
    : undefined;

  const displays = typeof screen.getAllDisplays === 'function' ? screen.getAllDisplays() : [];
  const primaryDisplay = typeof screen.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : null;
  const secondaryDisplay = displays.find((d) => primaryDisplay && d && d.id !== primaryDisplay.id) || primaryDisplay;
  const area = (secondaryDisplay && secondaryDisplay.workArea) || { x: 0, y: 0, width: 1280, height: 800 };
  const width = Math.max(720, Math.min(1140, area.width - 36));
  const height = Math.max(540, Math.min(840, area.height - 36));
  const x = Math.round(area.x + (area.width - width) / 2);
  const y = Math.round(area.y + (area.height - height) / 2);

  adminWindow = new BrowserWindow({
    title: 'Sussurro - Painel Administrativo',
    icon: iconPath,
    x,
    y,
    width,
    height,
    minWidth: 680,
    minHeight: 500,
    maximizable: true,
    show: true,
    backgroundColor: '#0b0d12',
    frame: false,
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    fullscreenable: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      enableRemoteModule: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });

  try { adminWindow.setMenuBarVisibility(false); } catch (e) {}
  try { adminWindow.removeMenu(); } catch (e) {}

  loadElectronRenderer(adminWindow, { adminWindow: '1', adminTab: safeTab });

  adminWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  adminWindow.webContents.on('before-input-event', (event, input) => {
    handleAdminDevToolsBeforeInput(adminWindow, event, input);
  });

  adminWindow.webContents.on('devtools-opened', () => {
    enforceDevToolsPolicyOnWindow(adminWindow);
  });

  adminWindow.webContents.on('context-menu', (event) => {
    if (!isAdminDevToolsAllowed) {
      event.preventDefault();
    }
  });

  adminWindow.on('closed', () => {
    adminWindow = null;
  });

  return { ok: true, reused: false };
}

const TRAY_MENU_WIDTH = 236;
const TRAY_MENU_HEIGHT = 148;

function getTrayMenuHtml() {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
  * { box-sizing: border-box; user-select: none; -webkit-user-select: none; }
  html, body {
    margin: 0; padding: 4px; width: 100%; height: 100%;
    overflow: hidden; background: transparent;
    font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
  }
  .menu {
    width: 100%; height: 100%;
    background: #1e1f22;
    border: 1px solid #3f4147;
    border-radius: 10px;
    padding: 6px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);
  }
  button.item {
    width: 100%;
    border: 0;
    background: transparent;
    color: #f2f3f5;
    font-size: 13px;
    font-weight: 500;
    text-align: left;
    padding: 8px 10px;
    border-radius: 6px;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 9px;
    outline: none;
    white-space: nowrap;
  }
  button.item:hover, button.item:focus-visible {
    background: #5865f2;
    color: #ffffff;
  }
  button.item.danger {
    color: #f38b8d;
  }
  button.item.danger:hover, button.item.danger:focus-visible {
    background: #da373c;
    color: #ffffff;
  }
  .sep {
    height: 1px;
    background: #35373c;
    margin: 2px 6px;
  }
</style>
</head>
<body oncontextmenu="return false">
  <div class="menu" role="menu">
    <button type="button" class="item" data-action="open"><span>🪟</span><span>Abrir Sussurro RPG</span></button>
    <button type="button" class="item" id="btn-tray-mute" data-action="toggle-mute"><span id="mute-ico">🔇</span><span id="mute-lbl">Silenciar Microfone</span></button>
    <div class="sep"></div>
    <button type="button" class="item danger" data-action="quit"><span>✕</span><span>Sair do Sussurro RPG</span></button>
  </div>
  <script>
    window.__setTrayAudioState = function(st) {
      var muted = !!(st && st.muted);
      var ico = document.getElementById('mute-ico');
      var lbl = document.getElementById('mute-lbl');
      if (ico) ico.textContent = muted ? '🎙️' : '🔇';
      if (lbl) lbl.textContent = muted ? 'Ativar Microfone' : 'Silenciar Microfone';
    };
    document.querySelectorAll('button[data-action]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        var act = btn.getAttribute('data-action');
        if (window.electronAPI && typeof window.electronAPI.trayMenuAction === 'function') {
          window.electronAPI.trayMenuAction(act);
        }
      });
    });
    window.addEventListener('keydown', function(e) {
      if (e.key === 'Escape' && window.electronAPI && typeof window.electronAPI.trayMenuAction === 'function') {
        window.electronAPI.trayMenuAction('close');
      }
    });
  </script>
</body>
</html>`;
}

function buildFallbackTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: 'Abrir Sussurro RPG',
      click: () => {
        bringMainWindowToFront();
      }
    },
    {
      label: trayAudioState.muted ? 'Ativar Microfone' : 'Silenciar Microfone',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('global-hotkey-action', { type: 'toggle-mute', source: 'tray' });
        }
      }
    },
    { type: 'separator' },
    {
      label: 'Sair do Sussurro RPG',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
}

function ensureTrayMenuWindow() {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    return trayMenuReadyPromise || Promise.resolve(trayMenuWindow);
  }

  const preloadPath = fs.existsSync(path.join(__dirname, 'preload.cjs'))
    ? path.join(__dirname, 'preload.cjs')
    : path.join(__dirname, 'preload.js');

  trayMenuWindow = new BrowserWindow({
    width: TRAY_MENU_WIDTH,
    height: TRAY_MENU_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    type: 'toolbar',
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      devTools: false,
      backgroundThrottling: false
    }
  });

  trayMenuWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  trayMenuWindow.webContents.on('before-input-event', (event, input) => {
    if (isBlockedBrowserOrDevToolsShortcut(input)) event.preventDefault();
  });

  trayMenuWindow.on('blur', () => {
    if (Date.now() - trayMenuShownAt > 120) {
      hideTrayMenuWindow();
    }
  });

  trayMenuWindow.on('closed', () => {
    trayMenuWindow = null;
    trayMenuReadyPromise = null;
  });

  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(getTrayMenuHtml())}`;
  trayMenuReadyPromise = new Promise((resolve) => {
    if (!trayMenuWindow || trayMenuWindow.isDestroyed()) return resolve(null);
    const finish = () => resolve(trayMenuWindow);
    trayMenuWindow.webContents.once('did-finish-load', finish);
    trayMenuWindow.loadURL(dataUrl).catch(() => finish());
  });

  return trayMenuReadyPromise;
}

function hideTrayMenuWindow() {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed() && trayMenuWindow.isVisible()) {
    trayMenuWindow.hide();
  }
}

function destroyTrayMenuWindow() {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed()) {
    try { trayMenuWindow.destroy(); } catch (e) {}
  }
  trayMenuWindow = null;
  trayMenuReadyPromise = null;
}

const PRESENCE_OVERLAY_WIDTH = 340;
const PRESENCE_OVERLAY_HEIGHT = 240;

function getPresenceOverlayHtml() {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
  * { box-sizing: border-box; user-select: none; -webkit-user-select: none; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: 'Segoe UI Variable Text', 'Segoe UI', system-ui, -apple-system, sans-serif;
  }
  #stack {
    width: 100%;
    height: 100%;
    padding: 6px;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    align-items: flex-end;
    gap: 8px;
  }
  .p-toast {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    min-width: 190px;
    max-width: 316px;
    padding: 10px 14px;
    border-radius: 12px;
    background: rgba(22, 24, 31, 0.72);
    backdrop-filter: blur(18px) saturate(160%);
    -webkit-backdrop-filter: blur(18px) saturate(160%);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.08);
    color: rgba(248, 250, 252, 0.96);
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.01em;
    opacity: 0;
    transform: translateX(26px) scale(0.97);
    transition: opacity 0.24s cubic-bezier(0.16, 1, 0.3, 1), transform 0.24s cubic-bezier(0.16, 1, 0.3, 1);
  }
  .p-toast.show {
    opacity: 1;
    transform: translateX(0) scale(1);
  }
  .p-toast.hide {
    opacity: 0;
    transform: translateX(22px) scale(0.97);
  }
  .p-toast.join {
    border-color: rgba(74, 222, 128, 0.28);
  }
  .p-toast.leave {
    border-color: rgba(248, 113, 113, 0.28);
  }
  .p-dot {
    width: 22px;
    height: 22px;
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .p-toast.join .p-dot {
    background: rgba(74, 222, 128, 0.16);
    color: #4ade80;
  }
  .p-toast.leave .p-dot {
    background: rgba(248, 113, 113, 0.16);
    color: #f87171;
  }
  .p-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    line-height: 1.3;
  }
</style>
</head>
<body>
  <div id="stack"></div>
  <script>
    window.__clearPresenceNotices = function() {
      var stack = document.getElementById('stack');
      if (stack) stack.innerHTML = '';
    };
    window.__pushPresenceNotice = function(message, type) {
      var stack = document.getElementById('stack');
      if (!stack || !message) return;
      while (stack.children.length >= 4) {
        stack.removeChild(stack.firstElementChild);
      }
      var kind = type === 'leave' ? 'leave' : 'join';
      var card = document.createElement('div');
      card.className = 'p-toast ' + kind;
      var dot = document.createElement('span');
      dot.className = 'p-dot';
      dot.innerHTML = kind === 'join'
        ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg>'
        : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>';
      var text = document.createElement('span');
      text.className = 'p-text';
      text.textContent = String(message);
      card.appendChild(dot);
      card.appendChild(text);
      stack.appendChild(card);

      requestAnimationFrame(function() {
        requestAnimationFrame(function() {
          card.classList.add('show');
        });
      });

      setTimeout(function() {
        card.classList.remove('show');
        card.classList.add('hide');
        setTimeout(function() {
          if (card.parentNode) card.parentNode.removeChild(card);
        }, 260);
      }, 3000);
    };
  </script>
</body>
</html>`;
}

function ensurePresenceOverlayWindow() {
  if (presenceOverlayWindow && !presenceOverlayWindow.isDestroyed()) {
    return presenceOverlayReadyPromise || Promise.resolve(presenceOverlayWindow);
  }

  presenceOverlayWindow = new BrowserWindow({
    width: PRESENCE_OVERLAY_WIDTH,
    height: PRESENCE_OVERLAY_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: false,
      backgroundThrottling: false
    }
  });

  presenceOverlayWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  presenceOverlayWindow.webContents.on('before-input-event', (event, input) => {
    if (isBlockedBrowserOrDevToolsShortcut(input)) event.preventDefault();
  });
  try { presenceOverlayWindow.setIgnoreMouseEvents(true); } catch (e) {}
  try { presenceOverlayWindow.setAlwaysOnTop(true, 'screen-saver'); } catch (e) {}
  try { presenceOverlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) {}

  presenceOverlayWindow.on('closed', () => {
    presenceOverlayWindow = null;
    presenceOverlayReadyPromise = null;
  });

  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(getPresenceOverlayHtml())}`;
  presenceOverlayReadyPromise = new Promise((resolve) => {
    if (!presenceOverlayWindow || presenceOverlayWindow.isDestroyed()) return resolve(null);
    const finish = () => resolve(presenceOverlayWindow);
    presenceOverlayWindow.webContents.once('did-finish-load', finish);
    presenceOverlayWindow.loadURL(dataUrl).catch(() => finish());
  });

  return presenceOverlayReadyPromise;
}

function destroyPresenceOverlayWindow() {
  if (presenceOverlayHideTimer) {
    clearTimeout(presenceOverlayHideTimer);
    presenceOverlayHideTimer = null;
  }
  if (presenceOverlayWindow && !presenceOverlayWindow.isDestroyed()) {
    try { presenceOverlayWindow.destroy(); } catch (e) {}
  }
  presenceOverlayWindow = null;
  presenceOverlayReadyPromise = null;
}

async function showPresenceOverlayNotification(message, type = 'join') {
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) return;
  try {
    const win = await ensurePresenceOverlayWindow();
    if (!win || win.isDestroyed()) return;

    const targetDisplay = (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible())
      ? screen.getDisplayMatching(mainWindow.getBounds())
      : screen.getPrimaryDisplay();
    const area = targetDisplay?.workArea || targetDisplay?.bounds || { x: 0, y: 0, width: 1280, height: 720 };

    const x = Math.round(area.x + area.width - PRESENCE_OVERLAY_WIDTH - 14);
    const y = Math.round(area.y + area.height - PRESENCE_OVERLAY_HEIGHT - 14);

    win.setBounds({
      x,
      y,
      width: PRESENCE_OVERLAY_WIDTH,
      height: PRESENCE_OVERLAY_HEIGHT
    });
    try { win.setIgnoreMouseEvents(true); } catch (e) {}
    try { win.setAlwaysOnTop(true, 'screen-saver'); } catch (e) {}
    if (!win.isVisible()) {
      win.showInactive();
    }

    await win.webContents.executeJavaScript(
      `window.__pushPresenceNotice && window.__pushPresenceNotice(${JSON.stringify(cleanMsg)}, ${JSON.stringify(type === 'leave' ? 'leave' : 'join')});`
    ).catch(() => {});

    if (presenceOverlayHideTimer) clearTimeout(presenceOverlayHideTimer);
    presenceOverlayHideTimer = setTimeout(() => {
      presenceOverlayHideTimer = null;
      if (presenceOverlayWindow && !presenceOverlayWindow.isDestroyed() && presenceOverlayWindow.isVisible()) {
        presenceOverlayWindow.hide();
      }
    }, 3550);
  } catch (err) {
    console.warn('[PresenceOverlay] Erro ao exibir notificação flutuante:', err.message);
  }
}

async function showTrayMenuAtCursor() {
  const now = Date.now();
  if (now - lastTrayRightClickAt < 150) return;
  lastTrayRightClickAt = now;

  try {
    const win = await ensureTrayMenuWindow();
    if (!win || win.isDestroyed()) {
      if (tray) tray.popUpContextMenu(buildFallbackTrayMenu());
      return;
    }

    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const bounds = display.bounds;

    let x = cursor.x - 12;
    let y = (cursor.y - TRAY_MENU_HEIGHT >= bounds.y + 4)
      ? (cursor.y - TRAY_MENU_HEIGHT - 2)
      : (cursor.y + 4);

    x = Math.max(bounds.x + 4, Math.min(x, bounds.x + bounds.width - TRAY_MENU_WIDTH - 4));
    y = Math.max(bounds.y + 4, Math.min(y, bounds.y + bounds.height - TRAY_MENU_HEIGHT - 4));

    try {
      await win.webContents.executeJavaScript(`window.__setTrayAudioState && window.__setTrayAudioState(${JSON.stringify(trayAudioState)})`);
    } catch (e) {}

    if (win.isDestroyed()) return;
    win.setBounds({
      x: Math.round(x),
      y: Math.round(y),
      width: TRAY_MENU_WIDTH,
      height: TRAY_MENU_HEIGHT
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.moveTop();
    win.focus();
    trayMenuShownAt = Date.now();
  } catch (err) {
    console.warn('[Tray] Falha ao abrir menu rápido customizado, usando fallback:', err);
    if (tray) tray.popUpContextMenu(buildFallbackTrayMenu());
  }
}

function createTray(iconPath) {
  if (tray) return;
  try {
    let trayIcon = null;
    if (iconPath && fs.existsSync(iconPath)) {
      trayIcon = nativeImage.createFromPath(iconPath);
    } else {
      trayIcon = nativeImage.createEmpty();
    }
    tray = new Tray(trayIcon);
    tray.setToolTip('Sussurro RPG');

    if (process.platform === 'win32') {
      // No Windows, tray.setContextMenu usa TrackPopupMenu nativo que frequentemente falha ou abre atrás de jogos em tela cheia.
      // Pré-carrega uma janela flutuante leve (screen-saver Z-order) aberta no 'right-click'.
      ensureTrayMenuWindow().catch(() => {});
      tray.on('right-click', () => {
        showTrayMenuAtCursor();
      });
    } else {
      tray.setContextMenu(buildFallbackTrayMenu());
    }

    tray.on('click', () => {
      hideTrayMenuWindow();
      bringMainWindowToFront();
    });

    tray.on('double-click', () => {
      hideTrayMenuWindow();
      bringMainWindowToFront();
    });
  } catch (err) {
    console.warn('[Tray] Erro ao criar ícone na bandeja:', err);
  }
}

if (gotSingleInstanceLock) {
  app.on('second-instance', (_event, commandLine) => {
    const invite = findInviteInArgv(commandLine);
    if (invite) {
      dispatchOrQueueInvite(invite);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      bringMainWindowToFront();
    } else if (app.isReady()) {
      pendingBringToFront = true;
    }
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    const invite = parseInviteUrl(url);
    if (invite) {
      dispatchOrQueueInvite(invite);
    }
    bringMainWindowToFront();
  });

  ipcMain.handle('consume-pending-invite', () => {
    rendererInviteReady = true;
    const inv = pendingDeepLinkInvite;
    pendingDeepLinkInvite = null;
    return inv;
  });

  // Inicialização da aplicação
  app.whenReady().then(async () => {
    try {
      if (process.defaultApp && process.argv.length >= 2) {
        app.setAsDefaultProtocolClient('sussurro', process.execPath, [path.resolve(process.argv[1])]);
      } else {
        app.setAsDefaultProtocolClient('sussurro');
      }
    } catch (e) {
      console.warn('[Protocol] Erro ao registrar protocolo sussurro://:', e.message);
    }

    const notifiedOther = await notifyExistingPipeInstance(findRawInviteArg(process.argv));
    if (notifiedOther) {
      isQuitting = true;
      app.quit();
      return;
    }
    startInstancePipeServer();

    // Impede que o Windows suspenda ou reduza a prioridade do app durante jogos em tela cheia
    try {
      if (powerSaveBlocker && powerSaveBlockerId === null) {
        powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      }
    } catch (e) {
      console.warn('[PowerSaveBlocker] Não foi possível iniciar:', e.message);
    }

    const launchedAtLogin = await detectAutostartLaunch();
    if (process.platform === 'win32' && !process.windowsStore && getEffectiveOpenAtLoginSync()) {
      // Garante que entradas antigas do "Iniciar com o Windows" recebam --autostart para abrir na bandeja
      syncWindowsStartupRegistry(true).catch(() => {});
    }

    const iconPath = fs.existsSync(path.join(__dirname, 'icon.ico'))
      ? path.join(__dirname, 'icon.ico')
      : undefined;

    try { Menu.setApplicationMenu(null); } catch (e) {}
    createWindow({ startHiddenInTray: launchedAtLogin });
    createTray(iconPath);
    ensurePresenceOverlayWindow().catch(() => {});
    if (pendingBringToFront) {
      bringMainWindowToFront();
    }

  if (uIOhook) {
    try {
      uIOhook.on('keydown', handleGlobalKeyDown);
      uIOhook.on('keyup', handleGlobalKeyUp);
      uIOhook.on('mousedown', handleGlobalMouseDown);
      uIOhook.on('mouseup', handleGlobalMouseUp);
      uIOhook.start();
      uIOhookStarted = true;
      console.log('[uIOhook] Hook global de teclado e mouse inicializado com sucesso.');
    } catch (err) {
      uIOhookStarted = false;
      console.warn('[uIOhook] Falha ao inicializar uIOhook:', err);
    }
  }

  // Verificação e Notificação de Atualizações via GitHub Releases
  function sendToRenderer(channel, data) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(channel, data);
    }
  }

  // Na Microsoft Store (process.windowsStore), as atualizações são gerenciadas pela própria Loja
  if (app.isPackaged && autoUpdater && !process.windowsStore) {
    try {
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = true;
      autoUpdater.disableDifferentialDownload = true; // Força download completo para evitar erro de blockmap/range no GitHub
      autoUpdater.disableWebInstaller = true;
      autoUpdater.logger = updaterFileLogger;
      updaterLog('info', `App v${app.getVersion()} iniciado; verificando atualizações.`);

      autoUpdater.setFeedURL({
        provider: 'github',
        owner: 'Hardiscore',
        repo: 'Sussuro'
      });

      autoUpdater.on('checking-for-update', () => {
        console.log('[AutoUpdater] Verificando atualizações no GitHub...');
        sendToRenderer('app-update-checking');
      });

      autoUpdater.on('update-available', (info) => {
        console.log('[AutoUpdater] Nova versão encontrada:', info.version);
        sendToRenderer('app-update-available', info);
      });

      autoUpdater.on('download-progress', (progressObj) => {
        console.log(`[AutoUpdater] Progresso do download: ${Math.round(progressObj.percent)}%`);
        sendToRenderer('app-update-progress', progressObj);
      });

      autoUpdater.on('update-not-available', (info) => {
        console.log('[AutoUpdater] O aplicativo já está na versão mais recente.');
        sendToRenderer('app-update-not-available', info);
      });

      autoUpdater.on('update-downloaded', (info) => {
        console.log('[AutoUpdater] Atualização baixada com sucesso:', info.version);
        sendToRenderer('app-update-downloaded', { ...info, inTray: isWindowInTray() });
      });

      autoUpdater.on('error', (err) => {
        updaterLog('error', 'Erro no autoUpdater:', err);
        sendToRenderer('app-update-error', { message: err.message, logPath: getUpdaterLogPath() });
      });

      try {
        const electronAutoUpdater = require('electron').autoUpdater;
        if (electronAutoUpdater && typeof electronAutoUpdater.on === 'function') {
          electronAutoUpdater.on('before-quit-for-update', () => {
            cleanupResourcesBeforeQuit(true);
          });
        }
      } catch (e) {}

      // Aguarda o HTML carregar antes de checar atualizações para não perder eventos IPC
      if (mainWindow) {
        mainWindow.webContents.once('did-finish-load', () => {
          setTimeout(() => {
            autoUpdater.checkForUpdatesAndNotify().catch((err) => {
              updaterLog('error', 'Falha em checkForUpdatesAndNotify:', err);
            });
          }, 1500);
        });
      }

      setInterval(() => {
        if (!isQuitting) {
          autoUpdater.checkForUpdatesAndNotify().catch(() => {});
        }
      }, 30 * 60 * 1000);
    } catch (updateErr) {
      console.warn('[AutoUpdater] Erro ao buscar atualizações:', updateErr);
    }
  }

    app.on('activate', () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
      } else {
        bringMainWindowToFront();
      }
    });
  });
}

function cleanupResourcesBeforeQuit(destroyAllWindows = false) {
  isQuitting = true;
  minimizeToTray = false;
  try { destroyTrayMenuWindow(); } catch (e) {}
  try { destroyPresenceOverlayWindow(); } catch (e) {}
  if (tray) {
    try { tray.destroy(); } catch (e) {}
    tray = null;
  }
  try { unregisterActiveHotkey(); } catch (e) {}
  try { globalShortcut.unregisterAll(); } catch (e) {}
  if (instancePipeServer) {
    try { instancePipeServer.close(); } catch (e) {}
    instancePipeServer = null;
  }
  if (activeDesktopAuthServer) {
    try { activeDesktopAuthServer.close(); } catch (e) {}
    activeDesktopAuthServer = null;
  }
  if (typeof stopAppAudioCapture === 'function') {
    try { stopAppAudioCapture(); } catch (e) {}
  }
  if (powerSaveBlockerId !== null) {
    try {
      if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
        powerSaveBlocker.stop(powerSaveBlockerId);
      }
    } catch (e) {}
    powerSaveBlockerId = null;
  }
  if (uIOhook && uIOhookStarted) {
    try {
      uIOhook.stop();
      uIOhookStarted = false;
      console.log('[uIOhook] Hook global de teclado e mouse encerrado com sucesso.');
    } catch (err) {
      console.warn('[uIOhook] Erro ao encerrar uIOhook:', err);
    }
  }
  if (destroyAllWindows) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.removeAllListeners('close');
        mainWindow.destroy();
      } catch (e) {}
      mainWindow = null;
    }
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win && !win.isDestroyed()) {
          win.removeAllListeners('close');
          win.destroy();
        }
      }
    } catch (e) {}
  }
}

app.on('before-quit', () => {
  cleanupResourcesBeforeQuit(false);
});

app.on('window-all-closed', () => {
  if (!minimizeToTray || isQuitting) {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  }
});

ipcMain.on('set-tray-audio-state', (_event, payload) => {
  trayAudioState = {
    muted: !!(payload && payload.muted),
    deafened: !!(payload && payload.deafened)
  };
  if (process.platform !== 'win32' && tray) {
    tray.setContextMenu(buildFallbackTrayMenu());
  }
});

ipcMain.on('tray-menu-action', (_event, action) => {
  hideTrayMenuWindow();
  if (action === 'open') {
    bringMainWindowToFront();
  } else if (action === 'toggle-mute') {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('global-hotkey-action', { type: 'toggle-mute', source: 'tray' });
    }
  } else if (action === 'quit') {
    isQuitting = true;
    app.quit();
  }
});


// Ação para obter versão atual e status do app
ipcMain.handle('get-app-version', () => {
  return {
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    isWindowsStore: !!process.windowsStore,
    platform: process.platform,
    arch: process.arch
  };
});

// Ação manual: Procurar Update
ipcMain.on('check-for-updates-manual', async () => {
  console.log('[AutoUpdater] Checagem manual solicitada pelo usuário...');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app-update-checking');
  }

  if (process.windowsStore) {
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('app-update-not-available', {
          version: app.getVersion(),
          isWindowsStore: true,
          reason: 'windows-store'
        });
      }
    }, 300);
    return;
  }

  if (autoUpdater && app.isPackaged) {
    try {
      const result = await autoUpdater.checkForUpdates();
      if (!result || !result.updateInfo) {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('app-update-not-available', { version: app.getVersion() });
        }
      }
    } catch (err) {
      updaterLog('error', 'Erro na checagem manual:', err);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('app-update-error', { message: err.message, logPath: getUpdaterLogPath() });
      }
    }
  } else {
    if (app.isPackaged) updaterLog('error', 'Atualizador indisponível:', autoUpdaterLoadError || 'desconhecido');
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('app-update-not-available', {
          version: app.getVersion(),
          isDev: !app.isPackaged,
          reason: app.isPackaged ? 'updater-missing' : 'dev',
          error: autoUpdaterLoadError
        });
      }
    }, 800);
  }
});

// Ação para reiniciar e aplicar a nova versão baixada
ipcMain.on('open-updater-log', () => {
  const p = getUpdaterLogPath();
  if (!p) return;
  try {
    if (!fs.existsSync(p)) fs.writeFileSync(p, '');
    shell.showItemInFolder(p);
  } catch (e) {}
});

ipcMain.on('restart-and-install-update', (_event, opts = {}) => {
  if (autoUpdater) {
    const reopenInTray = opts && typeof opts.reopenInTray === 'boolean' ? opts.reopenInTray : isWindowInTray();
    if (reopenInTray) {
      writeStoreUpdaterState({ reopenInTray: true, reopenInTrayAt: Date.now() });
    }
    console.log('[AutoUpdater] Encerrando recursos e executando quitAndInstall(true, true)...');
    cleanupResourcesBeforeQuit(true);
    // isSilent: true (não exibe janela feia/quadrada do Windows, atualiza silenciosamente)
    // isForceRunAfter: true (reabre o app automaticamente logo após atualizar)
    autoUpdater.quitAndInstall(true, true);
    setTimeout(() => {
      try { app.exit(0); } catch (e) {}
    }, 350);
  }
});

// ============================================================================
// ATUALIZAÇÃO AUTOMÁTICA E MANUAL PARA MICROSOFT STORE (MSIX + WINGET)
// ============================================================================
const STORE_PRODUCT_ID = '9N16VHNVZF6P';
const STORE_PACKAGE_NAME = 'Hardiscore.Sussurro';
const STORE_APP_ID = 'SussurroRPG';
const STORE_PDP_URI = `ms-windows-store://pdp/?productid=${STORE_PRODUCT_ID}`;
const STORE_AUTO_ATTEMPT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const REOPEN_IN_TRAY_TTL_MS = 15 * 60 * 1000;
let cachedWingetAvailable = null;

function isWindowInTray() {
  return !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible();
}

function getStoreUpdaterStatePath() {
  try {
    return path.join(app.getPath('userData'), 'store-updater-state.json');
  } catch (e) {
    return null;
  }
}

function readStoreUpdaterState() {
  const p = getStoreUpdaterStatePath();
  if (!p) return {};
  try {
    if (!fs.existsSync(p)) return {};
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function writeStoreUpdaterState(patch) {
  const p = getStoreUpdaterStatePath();
  if (!p) return;
  try {
    const next = { ...readStoreUpdaterState(), ...patch };
    fs.writeFileSync(p, JSON.stringify(next), 'utf8');
  } catch (e) {}
}

function consumePendingReopenInTray() {
  const st = readStoreUpdaterState();
  if (!st || !st.reopenInTray) return false;
  const age = Date.now() - Number(st.reopenInTrayAt || 0);
  writeStoreUpdaterState({ reopenInTray: false, reopenInTrayAt: 0 });
  return age >= 0 && age < REOPEN_IN_TRAY_TTL_MS;
}

function checkWingetAvailable() {
  if (process.platform !== 'win32') return Promise.resolve(false);
  if (cachedWingetAvailable !== null) return Promise.resolve(cachedWingetAvailable);
  return new Promise((resolve) => {
    execFile('winget.exe', ['--version'], { timeout: 3500, windowsHide: true }, (err, stdout) => {
      const ok = !err && Boolean(String(stdout || '').trim());
      cachedWingetAvailable = ok;
      resolve(ok);
    });
  });
}

function psSingleQuote(str) {
  return `'${String(str || '').replace(/'/g, "''")}'`;
}

function getSharedStoreUpdaterDir() {
  try {
    const homeDir = os.homedir();
    if (homeDir) {
      const dir = path.join(homeDir, '.sussurro-updater');
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    }
  } catch (e) {}
  return os.tmpdir();
}

function getWingetResultFilePath() {
  return path.join(getSharedStoreUpdaterDir(), 'winget-result.json');
}

function readExternalWingetResult() {
  try {
    const p = getWingetResultFilePath();
    if (!fs.existsSync(p)) return null;
    const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    return null;
  }
}

function clearExternalWingetResult() {
  try {
    const p = getWingetResultFilePath();
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (e) {}
}

function buildStoreUpdaterPsScript({ appPid, mode, openStoreFallback, logPath, resultPath, targetVersion }) {
  const safePid = Math.max(0, Number(appPid) || 0);
  const safeMode = mode === 'store' ? 'store' : 'winget';
  const safeFallback = openStoreFallback ? '$true' : '$false';
  const safeLogPath = psSingleQuote(logPath || path.join(getSharedStoreUpdaterDir(), 'sussurro-store-updater.log'));
  const safeResultPath = psSingleQuote(resultPath || getWingetResultFilePath());
  const safeTargetVersion = psSingleQuote(targetVersion || '');
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$appPid = ${safePid}`,
    `$pkgName = ${psSingleQuote(STORE_PACKAGE_NAME)}`,
    `$appId = ${psSingleQuote(STORE_APP_ID)}`,
    `$storeId = ${psSingleQuote(STORE_PRODUCT_ID)}`,
    `$storeUri = ${psSingleQuote(STORE_PDP_URI)}`,
    `$mode = ${psSingleQuote(safeMode)}`,
    `$openStoreFallback = ${safeFallback}`,
    `$logPath = ${safeLogPath}`,
    `$resultPath = ${safeResultPath}`,
    `$targetVer = ${safeTargetVersion}`,
    'function Write-UpdLog([string]$msg) {',
    '  try { Add-Content -Path $logPath -Value "[$(Get-Date -Format o)] [StoreHelper] $msg" } catch {}',
    '}',
    'function Write-WingetResult([string]$status, [string]$fromVer, [string]$toVer, [int]$code) {',
    '  try {',
    '    $payload = @{ status = $status; fromVersion = $fromVer; toVersion = $toVer; targetVersion = $targetVer; exitCode = $code; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress',
    '    [System.IO.File]::WriteAllText($resultPath, $payload, [System.Text.UTF8Encoding]::new($false))',
    '  } catch {}',
    '}',
    '$deadline = (Get-Date).AddSeconds(20)',
    'while ((Get-Date) -lt $deadline) {',
    '  $pMain = if ($appPid -gt 0) { Get-Process -Id $appPid -ErrorAction SilentlyContinue } else { $null }',
    "  $pSibs = Get-Process -Name 'Sussurro RPG' -ErrorAction SilentlyContinue",
    '  if (-not $pMain -and -not $pSibs) { break }',
    '  Start-Sleep -Milliseconds 300',
    '}',
    "Get-Process -Name 'Sussurro RPG' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
    'Start-Sleep -Milliseconds 800',
    '$pkgBefore = Get-AppxPackage -Name $pkgName | Select-Object -First 1',
    '$verBefore = if ($pkgBefore) { [string]$pkgBefore.Version } else { "" }',
    '$familyBefore = if ($pkgBefore) { [string]$pkgBefore.PackageFamilyName } else { "" }',
    'Write-UpdLog "Iniciado mode=$mode verBefore=$verBefore family=$familyBefore"',
    '$needStoreFallback = $false',
    "if ($mode -eq 'winget') {",
    '  $wingetExe = $null',
    '  $wingetCmd = Get-Command winget.exe -ErrorAction SilentlyContinue',
    '  if ($wingetCmd) { $wingetExe = $wingetCmd.Source }',
    '  if (-not $wingetExe) {',
    "    $aliasPath = Join-Path $env:LOCALAPPDATA 'Microsoft\\WindowsApps\\winget.exe'",
    '    if (Test-Path $aliasPath) { $wingetExe = $aliasPath }',
    '  }',
    '  if ($wingetExe) {',
    '    Write-UpdLog "Atualizando catalogo msstore do winget..."',
    "    $srcProc = Start-Process -FilePath $wingetExe -ArgumentList @('source', 'update', '--name', 'msstore', '--disable-interactivity') -WindowStyle Hidden -PassThru",
    '    if ($srcProc) { $null = $srcProc.WaitForExit(15000) }',
    '    Write-UpdLog "Executando winget upgrade --id $storeId --source msstore --include-unknown --force"',
    "    $proc = Start-Process -FilePath $wingetExe -ArgumentList @('upgrade', '--id', $storeId, '--exact', '--source', 'msstore', '--include-unknown', '--force', '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity') -WindowStyle Hidden -PassThru",
    '    if ($proc -and -not $proc.WaitForExit(120000)) { try { $proc.Kill() } catch {}; $exitCode = -2 } else { $exitCode = if ($proc) { [int]$proc.ExitCode } else { -1 } }',
    '    Write-UpdLog "winget upgrade ExitCode=$exitCode"',
    '    $pkgMid = Get-AppxPackage -Name $pkgName | Select-Object -First 1',
    '    $verMid = if ($pkgMid) { [string]$pkgMid.Version } else { "" }',
    '    if ($verMid -eq $verBefore) {',
    '      Write-UpdLog "Upgrade nao alterou versao ($verMid). Tentando winget install --force --source msstore..."',
    "      $instProc = Start-Process -FilePath $wingetExe -ArgumentList @('install', '--id', $storeId, '--exact', '--source', 'msstore', '--force', '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity') -WindowStyle Hidden -PassThru",
    '      if ($instProc -and -not $instProc.WaitForExit(120000)) { try { $instProc.Kill() } catch {}; $instCode = -2 } else { $instCode = if ($instProc) { [int]$instProc.ExitCode } else { -1 } }',
    '      Write-UpdLog "winget install --force ExitCode=$instCode"',
    '      $exitCode = $instCode',
    '      $pkgMid = Get-AppxPackage -Name $pkgName | Select-Object -First 1',
    '      $verMid = if ($pkgMid) { [string]$pkgMid.Version } else { "" }',
    '    }',
    '    if ($verMid -and ($verMid -ne $verBefore)) {',
    '      Write-UpdLog "winget atualizou com sucesso para $verMid"',
    "      Write-WingetResult 'ok' $verBefore $verMid $exitCode",
    '    } else {',
    '      Write-UpdLog "winget nao atualizou o pacote (ver=$verMid, exitCode=$exitCode). Marcando falha."',
    "      Write-WingetResult 'failed' $verBefore $verMid $exitCode",
    '      if ($openStoreFallback) { $needStoreFallback = $true }',
    '    }',
    '  } else {',
    '    Write-UpdLog "winget.exe nao encontrado"',
    "    Write-WingetResult 'failed' $verBefore $verBefore -404",
    '    if ($openStoreFallback) { $needStoreFallback = $true }',
    '  }',
    '} else {',
    '  $needStoreFallback = $true',
    '}',
    'if ($needStoreFallback) {',
    '  Write-UpdLog "Abrindo Microsoft Store e aguardando atualizacao..."',
    '  try { Get-CimInstance -Namespace "root\\cimv2\\mdm\\dmmap" -ClassName "MDM_EnterpriseModernAppManagement_AppManagement01" | Invoke-CimMethod -MethodName UpdateScanMethod | Out-Null } catch {}',
    '  Start-Process $storeUri',
    '  $pollUntil = (Get-Date).AddMinutes(4)',
    '  while ((Get-Date) -lt $pollUntil) {',
    '    Start-Sleep -Seconds 2',
    '    $pkgCur = Get-AppxPackage -Name $pkgName | Select-Object -First 1',
    '    if ($pkgCur -and ([string]$pkgCur.Version -ne $verBefore)) {',
    '      Write-UpdLog "Store concluiu atualizacao para $($pkgCur.Version)"',
    '      break',
    '    }',
    '  }',
    '}',
    '$pkgFinal = Get-AppxPackage -Name $pkgName | Select-Object -First 1',
    '$familyFinal = if ($pkgFinal) { [string]$pkgFinal.PackageFamilyName } else { $familyBefore }',
    'if ($familyFinal) {',
    '  $verFinal = if ($pkgFinal) { [string]$pkgFinal.Version } else { "" }',
    '  Write-UpdLog "Reabrindo app via AppsFolder (${familyFinal}!${appId}, version=$verFinal)"',
    '  Start-Sleep -Milliseconds 600',
    '  Start-Process -FilePath "explorer.exe" -ArgumentList "shell:AppsFolder\\${familyFinal}!${appId}"',
    '}',
    "try { schtasks.exe /Delete /TN 'SussurroStoreUpdateHelper' /F | Out-Null } catch {}",
    'try { Remove-Item -Path $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue } catch {}'
  ].join('\r\n');
}

function launchUnpackagedPowerShellScript(scriptPath) {
  return new Promise((resolve) => {
    const workDir = getSharedStoreUpdaterDir();
    const psExe = 'powershell.exe';
    const targetCmd = `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}"`;

    // 1. WMI Win32_Process.Create executa via WmiPrvSE.exe (totalmente fora do Job Object / pacote MSIX)
    const wmiCommand = [
      "$startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()",
      '$startup.ShowWindow = 0',
      `$res = ([wmiclass]'Win32_Process').Create(${psSingleQuote(targetCmd)}, ${psSingleQuote(workDir)}, $startup)`,
      'if (-not $res -or $res.ReturnValue -ne 0) { exit 1 }'
    ].join('; ');

    execFile(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', wmiCommand], {
      cwd: workDir,
      timeout: 5000,
      windowsHide: true
    }, (wmiErr) => {
      if (!wmiErr) {
        updaterLog('info', '[StoreUpdater] Helper iniciado via WMI fora do pacote MSIX.');
        return resolve({ ok: true, launcher: 'wmi' });
      }
      updaterLog('warn', '[StoreUpdater] WMI indisponivel, tentando schtasks:', wmiErr.message);

      // 2. Fallback: Agendador de Tarefas do Windows (também roda fora da identidade MSIX)
      const taskName = 'SussurroStoreUpdateHelper';
      execFile('schtasks.exe', [
        '/Create', '/F', '/TN', taskName,
        '/SC', 'ONCE', '/ST', '23:59',
        '/TR', targetCmd
      ], { cwd: workDir, timeout: 4000, windowsHide: true }, (createErr) => {
        if (!createErr) {
          execFile('schtasks.exe', ['/Run', '/TN', taskName], { cwd: workDir, timeout: 4000, windowsHide: true }, (runErr) => {
            if (!runErr) {
              updaterLog('info', '[StoreUpdater] Helper iniciado via schtasks fora do pacote MSIX.');
              return resolve({ ok: true, launcher: 'schtasks' });
            }
            fallbackSpawn();
          });
        } else {
          fallbackSpawn();
        }
      });

      function fallbackSpawn() {
        try {
          const child = spawn(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath], {
            cwd: workDir,
            detached: true,
            stdio: 'ignore',
            windowsHide: true
          });
          child.unref();
          updaterLog('info', '[StoreUpdater] Helper iniciado via spawn detached.');
          resolve({ ok: true, launcher: 'spawn' });
        } catch (spawnErr) {
          updaterLog('error', '[StoreUpdater] Falha ao iniciar helper:', spawnErr);
          resolve({ ok: false, error: spawnErr.message });
        }
      }
    });
  });
}

function resolveWingetFailureState(cleanTarget = '') {
  const currentVersion = String(app.getVersion() || '').replace(/^v/i, '').trim();
  const st = readStoreUpdaterState();
  const extResult = readExternalWingetResult();
  let stateChanged = false;
  const patch = {};

  if (st.pendingWingetAttempt && st.pendingWingetAttempt.fromVersion) {
    const attemptFrom = String(st.pendingWingetAttempt.fromVersion).replace(/^v/i, '').trim();
    const attemptTarget = String(st.pendingWingetAttempt.targetVersion || '').replace(/^v/i, '').trim();
    if (attemptFrom === currentVersion) {
      // O aplicativo reiniciou ainda na mesma versão após tentar atualizar via winget -> falhou
      patch.wingetFailed = true;
      patch.wingetFailedFromVersion = attemptFrom;
      patch.wingetFailedTargetVersion = attemptTarget || cleanTarget || '';
      patch.wingetFailedAt = Date.now();
      patch.pendingWingetAttempt = null;
      stateChanged = true;
      updaterLog('warn', `[StoreUpdater] Tentativa anterior via winget falhou (continuou na v${currentVersion}). Desabilitando winget para esta atualização.`);
    } else {
      // A versão mudou! Verifica se foi o próprio winget ou se o fallback da Store precisou assumir
      if (extResult && extResult.status === 'failed' && (!extResult.fromVersion || extResult.fromVersion === attemptFrom)) {
        patch.wingetFailed = true;
        patch.wingetFailedFromVersion = currentVersion;
        patch.wingetFailedTargetVersion = cleanTarget || attemptTarget || '';
        patch.wingetFailedAt = Date.now();
      } else {
        patch.wingetFailed = false;
        patch.wingetFailedFromVersion = '';
        patch.wingetFailedTargetVersion = '';
      }
      patch.pendingWingetAttempt = null;
      stateChanged = true;
    }
  } else if (extResult && extResult.status === 'failed') {
    const resTarget = String(extResult.targetVersion || '').replace(/^v/i, '').trim();
    const resFrom = String(extResult.fromVersion || '').replace(/^v/i, '').trim();
    if ((resFrom && resFrom === currentVersion) || (cleanTarget && resTarget && resTarget === cleanTarget)) {
      if (!st.wingetFailed || st.wingetFailedTargetVersion !== (cleanTarget || resTarget)) {
        patch.wingetFailed = true;
        patch.wingetFailedFromVersion = currentVersion;
        patch.wingetFailedTargetVersion = cleanTarget || resTarget || '';
        patch.wingetFailedAt = Date.now();
        stateChanged = true;
      }
    }
  }

  const nextSt = stateChanged ? { ...st, ...patch } : st;
  if (stateChanged) {
    writeStoreUpdaterState(patch);
  }

  const wingetFailed = Boolean(
    nextSt.wingetFailed && (
      nextSt.wingetFailedFromVersion === currentVersion ||
      (cleanTarget && nextSt.wingetFailedTargetVersion === cleanTarget)
    )
  );

  return { state: nextSt, wingetFailed };
}

ipcMain.handle('get-store-updater-status', async (_event, targetVersion) => {
  const hasWingetRaw = await checkWingetAvailable();
  const cleanTarget = String(targetVersion || '').replace(/^v/i, '').trim();
  const { state: st, wingetFailed } = resolveWingetFailureState(cleanTarget);
  const lastAt = Number(st.lastAutoAt || 0);
  const sameVersionRecently = Boolean(
    cleanTarget &&
    st.lastAutoVersion === cleanTarget &&
    (Date.now() - lastAt) < STORE_AUTO_ATTEMPT_COOLDOWN_MS
  );
  const effectiveHasWinget = hasWingetRaw && !wingetFailed;
  return {
    isWindowsStore: !!process.windowsStore,
    hasWinget: effectiveHasWinget,
    wingetFailed,
    isInTray: isWindowInTray(),
    canAutoTrigger: process.platform === 'win32' && !!process.windowsStore && effectiveHasWinget && Boolean(cleanTarget) && !sameVersionRecently
  };
});

ipcMain.handle('mark-store-auto-attempted', (_event, targetVersion) => {
  const cleanTarget = String(targetVersion || '').replace(/^v/i, '').trim();
  if (cleanTarget) {
    writeStoreUpdaterState({ lastAutoVersion: cleanTarget, lastAutoAt: Date.now() });
  }
  return true;
});

ipcMain.handle('trigger-windows-store-update', async (_event, opts = {}) => {
  if (process.platform !== 'win32') {
    return { ok: false, reason: 'platform' };
  }
  const mode = opts?.mode === 'store' ? 'store' : 'winget';
  const isAuto = !!opts?.auto;
  const targetVersion = String(opts?.targetVersion || '').replace(/^v/i, '').trim();
  const reopenInTray = typeof opts?.reopenInTray === 'boolean' ? opts.reopenInTray : isWindowInTray();
  const currentVersion = String(app.getVersion() || '').replace(/^v/i, '').trim();

  const patch = {};
  if (targetVersion) {
    patch.lastAutoVersion = targetVersion;
    patch.lastAutoAt = Date.now();
  }
  if (mode === 'winget') {
    clearExternalWingetResult();
    patch.pendingWingetAttempt = {
      fromVersion: currentVersion,
      targetVersion,
      at: Date.now()
    };
  }
  if (reopenInTray) {
    patch.reopenInTray = true;
    patch.reopenInTrayAt = Date.now();
  }
  if (Object.keys(patch).length > 0) {
    writeStoreUpdaterState(patch);
  }

  const helperDir = getSharedStoreUpdaterDir();
  const scriptPath = path.join(helperDir, 'sussurro-store-updater.ps1');
  const resultPath = getWingetResultFilePath();
  const logPath = getUpdaterLogPath() || path.join(helperDir, 'sussurro-store-updater.log');
  try {
    const psContent = buildStoreUpdaterPsScript({
      appPid: process.pid,
      mode,
      openStoreFallback: !isAuto,
      logPath,
      resultPath,
      targetVersion
    });
    fs.writeFileSync(scriptPath, psContent, 'utf8');
  } catch (err) {
    updaterLog('error', '[StoreUpdater] Erro ao gravar script PowerShell:', err);
    if (mode === 'winget') {
      writeStoreUpdaterState({
        pendingWingetAttempt: null,
        wingetFailed: true,
        wingetFailedFromVersion: currentVersion,
        wingetFailedTargetVersion: targetVersion,
        wingetFailedAt: Date.now()
      });
    }
    return { ok: false, error: err.message };
  }

  const launched = await launchUnpackagedPowerShellScript(scriptPath);
  if (!launched.ok) {
    if (mode === 'winget') {
      writeStoreUpdaterState({
        pendingWingetAttempt: null,
        wingetFailed: true,
        wingetFailedFromVersion: currentVersion,
        wingetFailedTargetVersion: targetVersion,
        wingetFailedAt: Date.now()
      });
    }
    return launched;
  }

  // Encerra completamente o Sussurro (inclusive da bandeja) para a Microsoft Store não bloquear a atualização
  isQuitting = true;
  minimizeToTray = false;
  destroyTrayMenuWindow();
  destroyPresenceOverlayWindow();
  if (tray) {
    try { tray.destroy(); } catch (e) {}
    tray = null;
  }
  if (instancePipeServer) {
    try { instancePipeServer.close(); } catch (e) {}
    instancePipeServer = null;
  }
  stopAppAudioCapture();

  setTimeout(() => {
    try { app.quit(); } catch (e) {}
    setTimeout(() => {
      try { app.exit(0); } catch (e) {}
    }, 1200);
  }, 150);

  return { ok: true, mode, launcher: launched.launcher };
});

// ==========================================
// Handlers IPC para Controle de Janela
// ==========================================
const CALL_MIN_WIDTH = 220;
const CALL_MIN_HEIGHT = 180;
let desktopWindowMode = 'compact'; // 'compact' | 'large-modal' | 'call'
let savedCallWindowBounds = null;
let savedCallWindowMaximized = false;
let compactScreenKey = '';
let userManualCompactWidth = null;
let userManualCompactHeight = null;
let isProgrammaticWindowResize = false;
let isCallAlwaysOnTop = false;
let callAlwaysOnTopTimers = [];
let callAlwaysOnTopWatchdog = null;
let lastAlwaysOnTopReassertAt = 0;

function clearCallAlwaysOnTopTimers() {
  while (callAlwaysOnTopTimers.length) {
    clearTimeout(callAlwaysOnTopTimers.pop());
  }
}

function stopCallAlwaysOnTopGuard() {
  clearCallAlwaysOnTopTimers();
  if (callAlwaysOnTopWatchdog) {
    clearInterval(callAlwaysOnTopWatchdog);
    callAlwaysOnTopWatchdog = null;
  }
}

function setTopmostScreenSaverLevel(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.setAlwaysOnTop(true, 'screen-saver', 1);
  } catch (_) {
    try {
      win.setAlwaysOnTop(true, 'screen-saver');
    } catch (__) {
      try { win.setAlwaysOnTop(true); } catch (___) {}
    }
  }
  try {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } catch (_) {}
}

function reassertCallAlwaysOnTop({ moveTop = false, forceCycle = false } = {}) {
  if (!isCallAlwaysOnTop || !mainWindow || mainWindow.isDestroyed()) return;
  if (!mainWindow.isVisible() || mainWindow.isMinimized()) return;

  const now = Date.now();
  if (forceCycle && now - lastAlwaysOnTopReassertAt >= 90) {
    lastAlwaysOnTopReassertAt = now;
    try {
      // No Windows, alternar false->true força o DWM a recolocar o HWND no topo da pilha HWND_TOPMOST
      // acima de jogos/apps em tela cheia sem roubar o foco de teclado (SWP_NOACTIVATE).
      mainWindow.setAlwaysOnTop(false);
    } catch (_) {}
  }

  setTopmostScreenSaverLevel(mainWindow);

  if (moveTop && mainWindow.isFocused()) {
    try { mainWindow.moveTop(); } catch (_) {}
  }
}

function scheduleCallAlwaysOnTopReassert({ delays = [80, 220], allowFocusCycle = false } = {}) {
  clearCallAlwaysOnTopTimers();
  if (!isCallAlwaysOnTop) return;
  for (const delay of delays) {
    const t = setTimeout(() => {
      if (!isCallAlwaysOnTop || !mainWindow || mainWindow.isDestroyed()) return;
      if (!mainWindow.isVisible() || mainWindow.isMinimized()) return;
      const shouldForce = allowFocusCycle || !mainWindow.isAlwaysOnTop();
      reassertCallAlwaysOnTop({ moveTop: mainWindow.isFocused(), forceCycle: shouldForce });
    }, delay);
    callAlwaysOnTopTimers.push(t);
  }
}

function startCallAlwaysOnTopGuard() {
  if (callAlwaysOnTopWatchdog) return;
  callAlwaysOnTopWatchdog = setInterval(() => {
    if (!isCallAlwaysOnTop || !mainWindow || mainWindow.isDestroyed()) {
      stopCallAlwaysOnTopGuard();
      return;
    }
    if (!mainWindow.isVisible() || mainWindow.isMinimized()) return;
    if (!mainWindow.isAlwaysOnTop()) {
      reassertCallAlwaysOnTop({ moveTop: mainWindow.isFocused(), forceCycle: true });
    } else {
      setTopmostScreenSaverLevel(mainWindow);
    }
  }, 900);
}

function applyCallAlwaysOnTop(enabled) {
  isCallAlwaysOnTop = !!enabled;
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (!isCallAlwaysOnTop) stopCallAlwaysOnTopGuard();
    return false;
  }
  try {
    if (isCallAlwaysOnTop) {
      setTopmostScreenSaverLevel(mainWindow);
      if (mainWindow.isFocused()) {
        try { mainWindow.moveTop(); } catch (_) {}
      }
      startCallAlwaysOnTopGuard();
      scheduleCallAlwaysOnTopReassert({ delays: [80, 220] });
    } else {
      stopCallAlwaysOnTopGuard();
      try { mainWindow.setVisibleOnAllWorkspaces(false); } catch (_) {}
      mainWindow.setAlwaysOnTop(false);
    }
  } catch (e) {
    try { mainWindow.setAlwaysOnTop(isCallAlwaysOnTop); } catch (_) {}
  }
  try {
    mainWindow.webContents.send('always-on-top-changed', { pinned: isCallAlwaysOnTop });
  } catch (e) {}
  return isCallAlwaysOnTop;
}

ipcMain.on('set-window-layout', (_event, payload = {}) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const nextMode = ['call', 'large-modal', 'compact'].includes(payload?.mode) ? payload.mode : 'compact';
  const prevMode = desktopWindowMode;

  isProgrammaticWindowResize = true;
  try {
    if (prevMode === 'call' && nextMode !== 'call') {
      savedCallWindowMaximized = mainWindow.isMaximized();
      if (savedCallWindowMaximized) {
        mainWindow.unmaximize();
      } else {
        savedCallWindowBounds = mainWindow.getBounds();
      }
      if (isCallAlwaysOnTop) {
        applyCallAlwaysOnTop(false);
      }
    } else if (nextMode === 'compact' && mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    }

    const cur = mainWindow.getBounds();
    const display = screen.getDisplayMatching(cur) || screen.getPrimaryDisplay();
    const wa = display?.workArea || { x: 0, y: 0, width: 1280, height: 800 };

    if (nextMode === 'call') {
      mainWindow.setMinimumSize(CALL_MIN_WIDTH, CALL_MIN_HEIGHT);
      mainWindow.setMaximizable(true);
      mainWindow.setResizable(true);
      if (prevMode !== 'call') {
        if (savedCallWindowBounds) {
          const w = Math.max(CALL_MIN_WIDTH, Math.min(savedCallWindowBounds.width, wa.width));
          const h = Math.max(CALL_MIN_HEIGHT, Math.min(savedCallWindowBounds.height, wa.height));
          const x = Math.max(wa.x, Math.min(savedCallWindowBounds.x, wa.x + wa.width - w));
          const y = Math.max(wa.y, Math.min(savedCallWindowBounds.y, wa.y + wa.height - h));
          mainWindow.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h) });
        } else {
          const w = Math.min(1280, Math.max(860, wa.width - 24));
          const h = Math.min(800, Math.max(580, wa.height - 24));
          const x = Math.round(wa.x + (wa.width - w) / 2);
          const y = Math.round(wa.y + (wa.height - h) / 2);
          mainWindow.setBounds({ x, y, width: w, height: h });
        }
        if (savedCallWindowMaximized && mainWindow.isVisible()) {
          mainWindow.maximize();
        }
      }
      desktopWindowMode = 'call';
      return;
    }

    if (nextMode === 'large-modal') {
      mainWindow.setMinimumSize(780, 540);
      mainWindow.setMaximizable(true);
      mainWindow.setResizable(true);
      if (prevMode !== 'large-modal') {
        const w = Math.min(Math.max(780, Math.round(payload?.width || 1120)), wa.width - 24);
        const h = Math.min(Math.max(540, Math.round(payload?.height || 740)), wa.height - 24);
        const x = Math.round(wa.x + (wa.width - w) / 2);
        const y = Math.round(wa.y + (wa.height - h) / 2);
        mainWindow.setBounds({ x, y, width: w, height: h });
      }
      desktopWindowMode = 'large-modal';
      return;
    }

    // Modo compacto (Login, Página do Usuário e Modais menores)
    const nextScreenKey = `${String(payload?.screen || 'compact')}:${payload?.friendsExpanded ? '1' : '0'}`;
    if (prevMode !== 'compact' || nextScreenKey !== compactScreenKey) {
      compactScreenKey = nextScreenKey;
      userManualCompactWidth = null;
      userManualCompactHeight = null;
    }

    const minCompactH = Math.max(320, Math.min(Math.round(Number(payload?.minHeight) || 320), wa.height - 24));
    mainWindow.setMaximizable(false);
    mainWindow.setResizable(true);
    mainWindow.setMinimumSize(400, minCompactH);

    let targetW = Math.max(400, Math.min(Math.round(Number(payload?.width) || 448), wa.width - 24));
    let targetH = Math.max(minCompactH, Math.min(Math.round(Number(payload?.height) || 420), wa.height - 24));

    if (userManualCompactWidth && Number.isFinite(userManualCompactWidth)) {
      targetW = Math.max(targetW, Math.min(Math.round(userManualCompactWidth), wa.width - 16));
    }
    if (userManualCompactHeight && Number.isFinite(userManualCompactHeight)) {
      targetH = Math.max(targetH, Math.min(Math.round(userManualCompactHeight), wa.height - 16));
    }

    let nextX;
    let nextY;
    if (prevMode !== 'compact') {
      nextX = Math.round(wa.x + (wa.width - targetW) / 2);
      nextY = Math.round(wa.y + (wa.height - targetH) / 2);
    } else {
      nextX = Math.round(cur.x + (cur.width - targetW) / 2);
      nextY = cur.y;
      if (nextX < wa.x + 8) nextX = wa.x + 8;
      if (nextX + targetW > wa.x + wa.width - 8) nextX = Math.max(wa.x + 8, wa.x + wa.width - targetW - 8);
      if (nextY + targetH > wa.y + wa.height - 8) nextY = Math.max(wa.y + 8, wa.y + wa.height - targetH - 8);
      if (nextY < wa.y + 8) nextY = wa.y + 8;
    }

    if (
      prevMode !== 'compact' ||
      Math.abs(cur.width - targetW) > 1 ||
      Math.abs(cur.height - targetH) > 1 ||
      Math.abs(cur.x - nextX) > 1 ||
      Math.abs(cur.y - nextY) > 1
    ) {
      mainWindow.setBounds({ x: Math.round(nextX), y: Math.round(nextY), width: targetW, height: targetH });
    }
    desktopWindowMode = 'compact';
  } catch (err) {
    console.warn('[WindowLayout] Aviso ao ajustar tamanho da janela:', err?.message || err);
  } finally {
    setTimeout(() => {
      isProgrammaticWindowResize = false;
    }, 60);
  }
});

ipcMain.on('window-minimize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (win && !win.isDestroyed()) win.minimize();
});

ipcMain.on('window-maximize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (win && !win.isDestroyed() && win.isMaximizable()) {
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  }
});

ipcMain.on('window-close', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (win && !win.isDestroyed()) win.close();
});

ipcMain.handle('open-admin-window', (_event, payload = {}) => {
  return createOrFocusAdminWindow({
    initialTab: payload && typeof payload.initialTab === 'string' ? payload.initialTab : 'users'
  });
});

ipcMain.on('admin-join-room', (_event, payload = {}) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    bringMainWindowToFront();
    try {
      mainWindow.webContents.send('admin-join-room-request', payload || {});
    } catch (e) {}
  }
});

ipcMain.handle('set-always-on-top', (_event, enabled) => {
  const pinned = applyCallAlwaysOnTop(!!enabled);
  return { pinned };
});

ipcMain.handle('get-always-on-top', () => {
  return { pinned: !!(isCallAlwaysOnTop && mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop()) };
});

ipcMain.handle('sync-admin-devtools-access', async (event, payload = {}) => {
  const idToken = payload && typeof payload.idToken === 'string' ? payload.idToken : '';
  const uid = payload && typeof payload.uid === 'string' ? payload.uid.trim() : '';
  const isFromAdminWindow = !!(adminWindow && !adminWindow.isDestroyed() && event.sender === adminWindow.webContents);

  if (!idToken || !uid) {
    // Janela separada do Admin em boot antes do Firebase Auth restaurar sessão nunca deve revogar acesso nem invalidar verificação em curso
    if (isFromAdminWindow) {
      return { allowed: isAdminDevToolsAllowed };
    }
    ++adminAccessSyncSeq;
    isAdminDevToolsAllowed = false;
    enforceDevToolsPolicyOnWindow(mainWindow);
    if (adminWindow && !adminWindow.isDestroyed()) {
      try { adminWindow.close(); } catch (e) {}
    }
    return { allowed: false };
  }
  const reqSeq = ++adminAccessSyncSeq;
  const verifyRes = await verifyFirebaseAdminToken(idToken, uid, payload.dbUrl);
  if (reqSeq !== adminAccessSyncSeq) {
    return { allowed: isAdminDevToolsAllowed };
  }
  isAdminDevToolsAllowed = !!verifyRes.allowed;
  enforceDevToolsPolicyOnWindow(mainWindow);
  if (adminWindow && !adminWindow.isDestroyed()) {
    enforceDevToolsPolicyOnWindow(adminWindow);
    if (!isAdminDevToolsAllowed && verifyRes.revoked && !verifyRes.tokenExpired) {
      try { adminWindow.close(); } catch (e) {}
    }
  }
  return { allowed: isAdminDevToolsAllowed, tokenExpired: !!verifyRes.tokenExpired };
});

ipcMain.handle('toggle-admin-devtools', async (event, payload = {}) => {
  const targetWin = BrowserWindow.fromWebContents(event.sender) || mainWindow;
  if (!isAdminDevToolsAllowed) {
    const idToken = payload && typeof payload.idToken === 'string' ? payload.idToken : '';
    const uid = payload && typeof payload.uid === 'string' ? payload.uid.trim() : '';
    if (!idToken || !uid) {
      return { allowed: false, toggled: false };
    }
    const reqSeq = ++adminAccessSyncSeq;
    const verifyRes = await verifyFirebaseAdminToken(idToken, uid, payload.dbUrl);
    if (reqSeq === adminAccessSyncSeq) {
      isAdminDevToolsAllowed = !!verifyRes.allowed;
      enforceDevToolsPolicyOnWindow(mainWindow);
      if (adminWindow && !adminWindow.isDestroyed()) {
        enforceDevToolsPolicyOnWindow(adminWindow);
      }
    }
  }
  if (!isAdminDevToolsAllowed) {
    return { allowed: false, toggled: false };
  }
  const toggled = toggleWindowDevTools(targetWin);
  return { allowed: true, toggled };
});

ipcMain.on('open-external', (event, url) => {
  if (!url || typeof url !== 'string') return;
  if (url.startsWith('https://') || url.startsWith('http://')) {
    shell.openExternal(url).catch(() => {});
  } else if (url.startsWith('ms-windows-store://')) {
    shell.openExternal(url).catch(() => {
      shell.openExternal('https://apps.microsoft.com/detail/9N16VHNVZF6P').catch(() => {});
    });
  }
});

// Ponte segura via loopback local (127.0.0.1) para Login Google no app Desktop empacotado (file://)
ipcMain.handle('start-desktop-google-auth', async () => {
  if (activeDesktopAuthServer) {
    try { activeDesktopAuthServer.close(); } catch (e) {}
    activeDesktopAuthServer = null;
  }

  const http = require('http');
  const crypto = require('crypto');
  const nonce = crypto.randomBytes(16).toString('hex');
  const currentUrl = (mainWindow && !mainWindow.isDestroyed()) ? (mainWindow.webContents.getURL() || '') : '';
  const baseAuthOrigin = (!app.isPackaged && currentUrl.startsWith('http://localhost:3000'))
    ? 'http://localhost:3000'
    : 'https://sussurro-rpg.web.app';
  const allowedOrigins = new Set(['https://sussurro-rpg.web.app', 'http://localhost:3000']);

  return new Promise((resolve) => {
    let settled = false;
    let timeoutId = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      if (activeDesktopAuthServer === server) activeDesktopAuthServer = null;
      try { server.close(); } catch (e) {}
      resolve(result);
    };

    const server = http.createServer((req, res) => {
      const origin = String(req.headers.origin || '');
      if (allowedOrigins.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
      }
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'POST' && req.url && req.url.startsWith('/auth-callback')) {
        let rawBody = '';
        req.on('data', (chunk) => {
          rawBody += chunk;
          if (rawBody.length > 65536) {
            try { req.destroy(); } catch (e) {}
          }
        });
        req.on('end', () => {
          try {
            const payload = JSON.parse(rawBody || '{}');
            if (!payload || payload.nonce !== nonce) {
              res.writeHead(403, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'invalid_nonce' }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            bringMainWindowToFront();
            if (payload.error) {
              finish({ ok: false, error: String(payload.error) });
            } else if (payload.idToken || payload.accessToken) {
              finish({
                ok: true,
                idToken: payload.idToken || null,
                accessToken: payload.accessToken || null
              });
            } else {
              finish({ ok: false, error: 'missing_tokens' });
            }
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false }));
          }
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    activeDesktopAuthServer = server;
    server.on('error', (err) => finish({ ok: false, error: err?.message || 'server_error' }));

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      if (!port) {
        finish({ ok: false, error: 'port_error' });
        return;
      }
      const authUrl = `${baseAuthOrigin}/?desktop_google_auth=1&port=${port}&nonce=${encodeURIComponent(nonce)}`;
      shell.openExternal(authUrl).catch((err) => {
        finish({ ok: false, error: err?.message || 'open_external_failed' });
      });
    });

    timeoutId = setTimeout(() => {
      finish({ ok: false, error: 'timeout' });
    }, 3 * 60 * 1000);
  });
});

// Suporte para capturar janelas/telas no Electron
let currentSelectedSourceId = null;

// ============================================================================
// ÁUDIO POR APLICATIVO (Windows 10 2004+): captura só o som da janela compartilhada
// Usa o módulo nativo "loopback-capture" (WASAPI process loopback). Se não estiver disponível,
// o renderer cai automaticamente para o áudio do sistema inteiro.
// ============================================================================
let appAudioCapture = null;
let appAudioStartSeq = 0;
let cachedLoopbackModule = null;

function loadLoopbackCaptureModule() {
  if (cachedLoopbackModule) return cachedLoopbackModule;
  try {
    const mod = require('loopback-capture');
    const Cap = (mod && mod.default && mod.default.LoopbackCapture) || mod?.LoopbackCapture;
    if (Cap) {
      cachedLoopbackModule = mod;
      return cachedLoopbackModule;
    }
  } catch (err) {
    console.warn('[AppAudio] require("loopback-capture") falhou, tentando carregar binário nativo direto:', err.message);
  }

  // Fallback direto ao binário nativo desempacotado caso "bindings" não resolva no app.asar
  const relPrebuild = path.join('node_modules', 'loopback-capture', 'prebuilds', `${process.platform}-${process.arch}`, 'loopback_capture_addon.node');
  const candidates = [
    path.join(__dirname, relPrebuild),
    path.join(__dirname.replace(/app\.asar([\\/]?)/i, 'app.asar.unpacked$1'), relPrebuild),
    process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', relPrebuild) : '',
    process.resourcesPath ? path.join(process.resourcesPath, relPrebuild) : ''
  ].filter(Boolean);

  for (const addonPath of candidates) {
    try {
      if (fs.existsSync(addonPath)) {
        const nativeAddon = require(addonPath);
        const Cap = (nativeAddon && nativeAddon.default && nativeAddon.default.LoopbackCapture) || nativeAddon?.LoopbackCapture;
        if (Cap) {
          cachedLoopbackModule = nativeAddon;
          return cachedLoopbackModule;
        }
      }
    } catch (directErr) {
      console.warn('[AppAudio] Falha ao carregar binário nativo em', addonPath, directErr.message);
    }
  }
  return null;
}

function getOwnElectronPids() {
  const pids = new Set([process.pid]);
  try {
    if (typeof app.getAppMetrics === 'function') {
      for (const m of app.getAppMetrics()) {
        if (m && typeof m.pid === 'number' && m.pid > 0) {
          pids.add(m.pid);
        }
      }
    }
  } catch (e) {}
  return pids;
}

function getWindowPidFromSourceId(sourceId) {
  return new Promise((resolve) => {
    const match = /^window:(\d+):/.exec(String(sourceId || ''));
    if (!match || process.platform !== 'win32') return resolve(null);
    const hwnd = match[1];
    const script = `(Get-Process | Where-Object { [int64]$_.MainWindowHandle -eq ${hwnd} } | Select-Object -First 1).Id`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 2200, windowsHide: true }, (err, stdout) => {
      const pid = parseInt(String(stdout || '').trim(), 10);
      resolve(!err && pid > 0 ? pid : null);
    });
  });
}

function stopAppAudioCapture() {
  appAudioStartSeq++;
  if (appAudioCapture) {
    try { appAudioCapture.stop(); } catch (e) {}
    appAudioCapture = null;
  }
}

ipcMain.handle('app-audio-start', async (event, sourceId) => {
  stopAppAudioCapture();
  const startSeq = appAudioStartSeq;
  if (process.platform !== 'win32') return { ok: false, reason: 'platform' };

  const loopback = loadLoopbackCaptureModule();
  if (!loopback) {
    console.warn('[AppAudio] loopback-capture indisponível no ambiente atual.');
    return { ok: false, reason: 'module' };
  }

  const Cap = (loopback.default && loopback.default.LoopbackCapture) || loopback.LoopbackCapture;
  if (typeof Cap !== 'function') {
    return { ok: false, reason: 'module' };
  }

  const target = event.sender;
  const isWindowSource = String(sourceId || '').startsWith('window:');
  const windowPid = isWindowSource ? await getWindowPidFromSourceId(sourceId) : null;

  if (startSeq !== appAudioStartSeq || (target && target.isDestroyed())) {
    return { ok: false, reason: 'cancelled' };
  }

  const ownPids = getOwnElectronPids();

  // 1. Janela específica encontrada (que não seja nenhum processo do próprio Sussurro): captura SOMENTE o áudio dela
  if (windowPid && !ownPids.has(windowPid)) {
    try {
      appAudioCapture = new Cap();
      appAudioCapture.start(windowPid, true, (chunk) => {
        if (!target.isDestroyed()) target.send('app-audio-chunk', chunk);
      });
      console.log('[AppAudio] Capturando áudio isolado do processo', windowPid);
      return { ok: true, pid: windowPid, mode: 'include-app' };
    } catch (err) {
      console.warn('[AppAudio] Falha ao capturar processo da janela, tentando excluir só o Sussurro:', err);
      if (appAudioCapture) {
        try { appAudioCapture.stop(); } catch (e) {}
        appAudioCapture = null;
      }
    }
  }

  // 2. Tela inteira ou janela sem PID isolado: captura todo o áudio do Windows EXCLUINDO a árvore de processos do Sussurro
  try {
    appAudioCapture = new Cap();
    appAudioCapture.start(process.pid, false, (chunk) => {
      if (!target.isDestroyed()) target.send('app-audio-chunk', chunk);
    });
    console.log('[AppAudio] Capturando áudio do sistema excluindo o Sussurro (PID', process.pid, ')');
    return { ok: true, pid: process.pid, mode: 'exclude-self' };
  } catch (err) {
    console.warn('[AppAudio] Falha ao iniciar captura excluindo Sussurro:', err);
    stopAppAudioCapture();
    return { ok: false, reason: 'start' };
  }
});

ipcMain.on('app-audio-stop', () => stopAppAudioCapture());
app.on('will-quit', () => stopAppAudioCapture());


ipcMain.on('set-selected-source-id', (event, sourceId) => {
  currentSelectedSourceId = sourceId;
});

ipcMain.handle('get-desktop-sources', async () => {
  const fetchWithTimeout = (opts, ms) => Promise.race([
    desktopCapturer.getSources(opts),
    new Promise((_, reject) => setTimeout(() => reject(new Error('desktopCapturer timeout')), ms))
  ]);

  try {
    let sources;
    try {
      sources = await fetchWithTimeout({
        types: ['window', 'screen'],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: true
      }, 4500);
    } catch (winEnumErr) {
      console.warn('[ScreenCapture] Enumeração completa de janelas demorou/falhou, buscando apenas telas:', winEnumErr?.message || winEnumErr);
      sources = await fetchWithTimeout({
        types: ['screen'],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: false
      }, 2500);
    }

    return sources.map(source => ({
      id: source.id,
      name: source.name,
      thumbnail: source.thumbnail.toDataURL(),
      appIcon: source.appIcon ? source.appIcon.toDataURL() : null
    }));
  } catch (err) {
    console.error('Erro ao obter fontes de captura:', err);
    return [];
  }
});

// ============================================================================
// CONFIGURAÇÕES GERAIS DE DESKTOP (Bandeja do Sistema e Inicialização com Windows)
// ============================================================================
function getEffectiveOpenAtLoginSync() {
  try {
    if (process.platform === 'win32') {
      const loginWithAutostart = app.getLoginItemSettings({ path: process.execPath, args: ['--autostart'] });
      const loginWithPath = app.getLoginItemSettings({ path: process.execPath, args: [] });
      const loginDefault = app.getLoginItemSettings();
      const activeAutostart = Boolean(loginWithAutostart.openAtLogin && loginWithAutostart.executableWillLaunchAtLogin !== false);
      const activeWithPath = Boolean(loginWithPath.openAtLogin && loginWithPath.executableWillLaunchAtLogin !== false);
      const activeDefault = Boolean(loginDefault.openAtLogin && loginDefault.executableWillLaunchAtLogin !== false);
      return activeAutostart || activeWithPath || activeDefault;
    }
    const loginItem = app.getLoginItemSettings();
    return !!loginItem.openAtLogin;
  } catch (e) {
    return false;
  }
}

async function detectAutostartLaunch() {
  if (pendingDeepLinkInvite || pendingBringToFront) return false;
  const argv = Array.isArray(process.argv) ? process.argv : [];
  if (argv.some(arg => arg === '--autostart' || arg === '--hidden' || arg === '--minimized')) {
    return true;
  }
  try {
    const withArg = app.getLoginItemSettings({ path: process.execPath, args: ['--autostart'] });
    const withEmpty = app.getLoginItemSettings({ path: process.execPath, args: [] });
    const def = app.getLoginItemSettings();
    if (withArg?.wasOpenedAtLogin || withEmpty?.wasOpenedAtLogin || def?.wasOpenedAtLogin) {
      return true;
    }
  } catch (e) {}
  if (process.platform === 'win32' && process.windowsStore && os.uptime() < 240) {
    const storeEnabled = await queryWindowsStoreStartupEnabled().catch(() => null);
    if (storeEnabled === true) return true;
  }
  return false;
}

function getWindowsLoginRegistryNames() {
  const appName = String(app.getName() || 'Sussurro RPG').trim();
  return Array.from(new Set([
    `electron.app.${appName}`,
    appName,
    'electron.app.Sussurro RPG',
    'Sussurro RPG',
    'Sussurro',
    'com.sussurro.rpg'
  ].filter(Boolean)));
}

function syncWindowsStartupRegistry(wantEnabled) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    const names = getWindowsLoginRegistryNames();
    const namesArrayLiteral = names.map(n => psSingleQuote(n)).join(', ');
    const execPathQuoted = psSingleQuote(process.execPath);
    const appNameQuoted = psSingleQuote(`electron.app.${app.getName() || 'Sussurro RPG'}`);
    const isStore = !!process.windowsStore;

    const psLines = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$enable = ${wantEnabled ? '$true' : '$false'}`,
      `$isStore = ${isStore ? '$true' : '$false'}`,
      `$execPath = ${execPathQuoted}`,
      `$primaryKey = ${appNameQuoted}`,
      `$names = @(${namesArrayLiteral})`,
      `$runPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'`,
      `$approvedRunPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run'`,
      `$approvedFolderPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder'`,
      `$startupDir = [Environment]::GetFolderPath('Startup')`,
      `$lnkName = 'Sussurro RPG.lnk'`,
      `$lnkPath = if ($startupDir) { Join-Path $startupDir $lnkName } else { $null }`,
      `function Clear-DisabledStartup($regPath, $keys) {`,
      `  if (-not (Test-Path $regPath)) { return }`,
      `  foreach ($k in $keys) {`,
      `    if (Get-ItemProperty -Path $regPath -Name $k -ErrorAction SilentlyContinue) {`,
      `      Remove-ItemProperty -Path $regPath -Name $k -ErrorAction SilentlyContinue`,
      `    }`,
      `  }`,
      `}`,
      `$matchedRunKeys = New-Object System.Collections.Generic.HashSet[string] ([System.StringComparer]::OrdinalIgnoreCase)`,
      `foreach ($n in $names) { [void]$matchedRunKeys.Add($n) }`,
      `if (Test-Path $runPath) {`,
      `  $props = Get-ItemProperty -Path $runPath`,
      `  if ($props) {`,
      `    foreach ($p in $props.PSObject.Properties) {`,
      `      if ($p.Name -like 'PS*') { continue }`,
      `      $valStr = [string]$p.Value`,
      `      if ($valStr -and ($valStr.IndexOf($execPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or $valStr -match 'Sussurro(\s*RPG)?\.exe')) {`,
      `        [void]$matchedRunKeys.Add($p.Name)`,
      `      }`,
      `    }`,
      `  }`,
      `}`,
      `if ($isStore) {`,
      `  Clear-DisabledStartup $approvedRunPath $matchedRunKeys`,
      `  Clear-DisabledStartup $runPath $matchedRunKeys`,
      `  if ($enable -and $lnkPath) {`,
      `    Clear-DisabledStartup $approvedFolderPath @($lnkName, 'Sussurro.lnk')`,
      `    $pkg = Get-AppxPackage -Name ${psSingleQuote(STORE_PACKAGE_NAME)} | Select-Object -First 1`,
      `    if ($pkg -and $pkg.PackageFamilyName) {`,
      `      $wsh = New-Object -ComObject WScript.Shell`,
      `      $sc = $wsh.CreateShortcut($lnkPath)`,
      `      $sc.TargetPath = 'explorer.exe'`,
      `      $sc.Arguments = "shell:AppsFolder\\$($pkg.PackageFamilyName)!${STORE_APP_ID}"`,
      `      $sc.WindowStyle = 7`,
      `      $sc.Description = 'Sussurro RPG'`,
      `      $sc.Save()`,
      `    }`,
      `    Write-Output ($lnkPath -and (Test-Path $lnkPath))`,
      `  } else {`,
      `    if ($lnkPath -and (Test-Path $lnkPath)) { Remove-Item -Path $lnkPath -Force -ErrorAction SilentlyContinue }`,
      `    Clear-DisabledStartup $approvedFolderPath @($lnkName, 'Sussurro.lnk')`,
      `    Write-Output $false`,
      `  }`,
      `} else {`,
      `  if ($enable) {`,
      `    if (-not (Test-Path $runPath)) { New-Item -Path $runPath -Force | Out-Null }`,
      `    # Limpa chaves antigas duplicadas/desativadas do Sussurro no StartupApproved e Run`,
      `    Clear-DisabledStartup $approvedRunPath $matchedRunKeys`,
      `    foreach ($k in @($matchedRunKeys)) {`,
      `      if ($k -ne $primaryKey -and (Get-ItemProperty -Path $runPath -Name $k -ErrorAction SilentlyContinue)) {`,
      `        Remove-ItemProperty -Path $runPath -Name $k -ErrorAction SilentlyContinue`,
      `      }`,
      `    }`,
      `    Set-ItemProperty -Path $runPath -Name $primaryKey -Value ('"' + $execPath + '" --autostart') -Type String`,
      `    $curVal = (Get-ItemProperty -Path $runPath -Name $primaryKey -ErrorAction SilentlyContinue).$primaryKey`,
      `    Write-Output ([bool]$curVal)`,
      `  } else {`,
      `    Clear-DisabledStartup $runPath $matchedRunKeys`,
      `    Clear-DisabledStartup $approvedRunPath $matchedRunKeys`,
      `    if ($lnkPath -and (Test-Path $lnkPath)) { Remove-Item -Path $lnkPath -Force -ErrorAction SilentlyContinue }`,
      `    Clear-DisabledStartup $approvedFolderPath @($lnkName, 'Sussurro.lnk')`,
      `    Write-Output $false`,
      `  }`,
      `}`
    ];

    const encoded = Buffer.from(psLines.join('\r\n'), 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { timeout: 6000, windowsHide: true }, (err, stdout) => {
      if (err) {
        console.warn('[LoginSettings] Aviso ao sincronizar registro de inicialização:', err.message);
        resolve(null);
        return;
      }
      const out = String(stdout || '').trim().toLowerCase();
      if (out === 'true') resolve(true);
      else if (out === 'false') resolve(false);
      else resolve(null);
    });
  });
}

function queryWindowsStoreStartupEnabled() {
  if (process.platform !== 'win32' || !process.windowsStore) return Promise.resolve(null);
  return new Promise((resolve) => {
    const psLines = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$startupDir = [Environment]::GetFolderPath('Startup')`,
      `$lnkName = 'Sussurro RPG.lnk'`,
      `$lnkPath = if ($startupDir) { Join-Path $startupDir $lnkName } else { $null }`,
      `if (-not $lnkPath -or -not (Test-Path $lnkPath)) { Write-Output 'false'; exit }`,
      `$approvedFolderPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder'`,
      `if (Test-Path $approvedFolderPath) {`,
      `  $val = (Get-ItemProperty -Path $approvedFolderPath -Name $lnkName -ErrorAction SilentlyContinue).$lnkName`,
      `  if ($val -is [byte[]] -and $val.Length -gt 0 -and ($val[0] -band 1) -eq 1) {`,
      `    Write-Output 'false'; exit`,
      `  }`,
      `}`,
      `Write-Output 'true'`
    ];
    const encoded = Buffer.from(psLines.join('\r\n'), 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const out = String(stdout || '').trim().toLowerCase();
      resolve(out === 'true' ? true : (out === 'false' ? false : null));
    });
  });
}

ipcMain.handle('get-desktop-settings', async () => {
  let openAtLogin = getEffectiveOpenAtLoginSync();
  if (process.platform === 'win32' && process.windowsStore) {
    const storeState = await queryWindowsStoreStartupEnabled();
    if (typeof storeState === 'boolean') openAtLogin = storeState;
  }
  return {
    minimizeToTray,
    openAtLogin
  };
});

// Aviso de mensagens não lidas do Chat Geral no ícone da barra de tarefas
ipcMain.on('set-unread-badge', (_event, payload) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const count = (payload && payload.count) || 0;
  try {
    if (count > 0 && payload.image) {
      const img = nativeImage.createFromDataURL(payload.image);
      if (process.platform === 'win32') mainWindow.setOverlayIcon(img, `${count} mensagem(ns) nova(s)`);
      if (typeof app.setBadgeCount === 'function' && process.platform !== 'win32') app.setBadgeCount(count);
      if (!mainWindow.isFocused()) mainWindow.flashFrame(true);
    } else {
      if (process.platform === 'win32') mainWindow.setOverlayIcon(null, '');
      if (typeof app.setBadgeCount === 'function' && process.platform !== 'win32') app.setBadgeCount(0);
      mainWindow.flashFrame(false);
    }
  } catch (e) {
    console.warn('[Badge] Falha ao atualizar aviso no ícone:', e);
  }
});

ipcMain.on('show-presence-overlay', (_event, payload) => {
  if (!payload || !payload.message) return;
  showPresenceOverlayNotification(payload.message, payload.type === 'leave' ? 'leave' : 'join');
});

ipcMain.on('clear-presence-overlay', () => {
  if (presenceOverlayHideTimer) {
    clearTimeout(presenceOverlayHideTimer);
    presenceOverlayHideTimer = null;
  }
  if (presenceOverlayWindow && !presenceOverlayWindow.isDestroyed()) {
    presenceOverlayWindow.webContents.executeJavaScript('window.__clearPresenceNotices && window.__clearPresenceNotices();').catch(() => {});
    if (presenceOverlayWindow.isVisible()) presenceOverlayWindow.hide();
  }
});

ipcMain.on('set-minimize-to-tray', (_event, enabled) => {
  minimizeToTray = !!enabled;
  console.log('[Desktop] Minimizar para a bandeja configurado como:', minimizeToTray);
});

async function applyOpenAtLoginSetting(enabled) {
  const want = !!enabled;
  try {
    app.setLoginItemSettings({
      openAtLogin: want,
      enabled: want,
      path: process.execPath,
      args: want ? ['--autostart'] : []
    });
    if (!want) {
      // Garante remoção também de registros sem args/path explícito criados por versões antigas
      app.setLoginItemSettings({ openAtLogin: false });
      app.setLoginItemSettings({ openAtLogin: false, path: process.execPath, args: ['--autostart'] });
    }
  } catch (e) {
    console.warn('[LoginSettings] Erro ao configurar login item:', e);
  }

  let registryConfirmed = null;
  if (process.platform === 'win32') {
    registryConfirmed = await syncWindowsStartupRegistry(want);
  }

  const effective = typeof registryConfirmed === 'boolean'
    ? registryConfirmed
    : getEffectiveOpenAtLoginSync();
  console.log('[Desktop] Iniciar com o Windows configurado como:', want, '(efetivo:', effective, ')');
  return { ok: true, openAtLogin: effective };
}

ipcMain.handle('set-open-at-login', async (_event, enabled) => {
  return applyOpenAtLoginSetting(enabled);
});

ipcMain.on('set-open-at-login', (_event, enabled) => {
  applyOpenAtLoginSetting(enabled).catch(() => {});
});

// Escaneamento de imagens em pastas locais no Electron (file:// protocol)
ipcMain.handle('get-custom-assets', () => {
  try {
    const validImgRegex = /\.(png|jpe?g|webp|svg)$/i;
    const bgDir = path.join(__dirname, 'public', 'backgrounds');
    const accDir = path.join(__dirname, 'public', 'accessories');
    const avatarDir = path.join(__dirname, 'public', 'avatars');

    let backgrounds = [];
    let accessories = [];
    let avatars = [];

    if (fs.existsSync(bgDir)) {
      backgrounds = fs.readdirSync(bgDir).filter(f => validImgRegex.test(f)).map(file => ({
        id: file.replace(/\.[^/.]+$/, "").toLowerCase().replace(/[^a-z0-9_-]/g, "_"),
        name: file.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ").replace(/\b\w/g, l => l.toUpperCase()),
        fileName: file,
        url: 'public/backgrounds/' + file
      }));
    }

    if (fs.existsSync(accDir)) {
      accessories = fs.readdirSync(accDir).filter(f => validImgRegex.test(f)).map(file => {
        const lower = file.toLowerCase();
        let anchor = "head";
        if (/oculos|tapa_olho|olho|eye|glasses/i.test(lower)) anchor = "eyes";
        else if (/mascara|barba|bigode|boca|queixo|mouth|beard|mask/i.test(lower)) anchor = "mouth";
        else if (/peito|colar|armadura|ombro|chest/i.test(lower)) anchor = "chest";
        else if (/dragao|mascote|asa|lateral|side|pet|wing/i.test(lower)) anchor = "side";
        return {
          id: file.replace(/\.[^/.]+$/, "").toLowerCase().replace(/[^a-z0-9_-]/g, "_"),
          name: file.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ").replace(/\b\w/g, l => l.toUpperCase()),
          fileName: file,
          defaultAnchor: anchor,
          url: 'public/accessories/' + file
        };
      });
    }

    if (fs.existsSync(avatarDir)) {
      avatars = fs.readdirSync(avatarDir).filter(f => validImgRegex.test(f)).map(file => ({
        id: file.replace(/\.[^/.]+$/, "").toLowerCase().replace(/[^a-z0-9_-]/g, "_"),
        name: file.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ").replace(/\b\w/g, l => l.toUpperCase()),
        fileName: file,
        url: 'public/avatars/' + file
      }));
    }

    return { success: true, backgrounds, accessories, avatars };
  } catch (err) {
    console.warn('[Assets] Erro ao escanear pastas locais no Electron:', err);
    return { success: false, backgrounds: [], accessories: [], avatars: [] };
  }
});

// ============================================================================
// ATALHOS GLOBAIS DE SISTEMA (Push-to-Talk e Mudo em Segundo Plano no PC)
// ============================================================================
let currentRegisteredHotkey = null;
let pttReleaseTimer = null;
let isPttActive = false;

function convertToAccelerator(key) {
  if (!key || typeof key !== 'string') return null;
  const clean = key.trim().toLowerCase();

  const keyMap = {
    ' ': 'Space',
    'space': 'Space',
    'enter': 'Return',
    'return': 'Return',
    'escape': 'Escape',
    'esc': 'Escape',
    'tab': 'Tab',
    'backspace': 'Backspace',
    'capslock': 'Capslock',
    'control': 'CommandOrControl',
    'ctrl': 'CommandOrControl',
    'alt': 'Alt',
    'shift': 'Shift',
    'arrowup': 'Up',
    'arrowdown': 'Down',
    'arrowleft': 'Left',
    'arrowright': 'Right',
    'up': 'Up',
    'down': 'Down',
    'left': 'Left',
    'right': 'Right',
    'home': 'Home',
    'end': 'End',
    'pageup': 'PageUp',
    'pagedown': 'PageDown',
    'insert': 'Insert',
    'delete': 'Delete',
    // Numpad mappings
    'numpad0': 'Num0', 'num0': 'Num0', 'numpad(0)': 'Num0', 'num(0)': 'Num0', 'numpadpad0': 'Num0',
    'numpad1': 'Num1', 'num1': 'Num1', 'numpad(1)': 'Num1', 'num(1)': 'Num1', 'numpadpad1': 'Num1',
    'numpad2': 'Num2', 'num2': 'Num2', 'numpad(2)': 'Num2', 'num(2)': 'Num2', 'numpadpad2': 'Num2',
    'numpad3': 'Num3', 'num3': 'Num3', 'numpad(3)': 'Num3', 'num(3)': 'Num3', 'numpadpad3': 'Num3',
    'numpad4': 'Num4', 'num4': 'Num4', 'numpad(4)': 'Num4', 'num(4)': 'Num4', 'numpadpad4': 'Num4',
    'numpad5': 'Num5', 'num5': 'Num5', 'numpad(5)': 'Num5', 'num(5)': 'Num5', 'numpadpad5': 'Num5',
    'numpad6': 'Num6', 'num6': 'Num6', 'numpad(6)': 'Num6', 'num(6)': 'Num6', 'numpadpad6': 'Num6',
    'numpad7': 'Num7', 'num7': 'Num7', 'numpad(7)': 'Num7', 'num(7)': 'Num7', 'numpadpad7': 'Num7',
    'numpad8': 'Num8', 'num8': 'Num8', 'numpad(8)': 'Num8', 'num(8)': 'Num8', 'numpadpad8': 'Num8',
    'numpad9': 'Num9', 'num9': 'Num9', 'numpad(9)': 'Num9', 'num(9)': 'Num9', 'numpadpad9': 'Num9',
    'decimal': 'Decimal', 'numpaddecimal': 'Decimal', 'numdec': 'Decimal', 'numpad.': 'Decimal', 'numpaddecimalpoint': 'Decimal',
    'add': 'Add', 'numpadadd': 'Add', 'numadd': 'Add', '+': 'Add', 'numpad+': 'Add', 'numpadplus': 'Add',
    'subtract': 'Subtract', 'numpadsubtract': 'Subtract', 'numsub': 'Subtract', '-': 'Subtract', 'numpad-': 'Subtract', 'numpadminus': 'Subtract',
    'multiply': 'Multiply', 'numpadmultiply': 'Multiply', 'nummult': 'Multiply', '*': 'Multiply', 'numpad*': 'Multiply', 'numpadmultiply': 'Multiply',
    'divide': 'Divide', 'numpaddivide': 'Divide', 'numdiv': 'Divide', '/': 'Divide', 'numpad/': 'Divide', 'numpaddivide': 'Divide',
    'numpadenter': 'Return', 'numpadreturn': 'Return'
  };

  if (keyMap[clean]) return keyMap[clean];

  // Teclas de função F1 a F24
  const fMatch = clean.match(/^f([1-9]|1[0-9]|2[0-4])$/);
  if (fMatch) {
    return clean.toUpperCase();
  }

  // Letra única (a-z)
  if (clean.length === 1 && clean >= 'a' && clean <= 'z') {
    return clean.toUpperCase();
  }

  // Dígito único (0-9)
  if (clean.length === 1 && clean >= '0' && clean <= '9') {
    return clean;
  }

  // Combinações (ex: Alt+M, Ctrl+Shift+V)
  if (clean.includes('+')) {
    const parts = clean.split('+').map(p => {
      const pClean = p.trim();
      return keyMap[pClean] || (pClean.length === 1 ? pClean.toUpperCase() : pClean);
    });
    return parts.join('+');
  }

  return clean.toUpperCase();
}

let targetMouseButton = null;
let activeRawHotkey = null;
let activeHotkeySpec = null;
let currentHotkeyMode = 'toggle';
let isRecordingHotkey = false;
let lastRawToggleTime = 0;
let isHookPttPressed = false;
let isMousePttPressed = false;
const pressedKeycodes = new Set();

function buildUiohookKeycodeMap() {
  const map = new Map();
  if (!UiohookKey) return map;

  const explicitMap = {
    Backspace: 'backspace',
    Tab: 'tab',
    Enter: 'enter',
    NumpadEnter: 'enter',
    CapsLock: 'capslock',
    Escape: 'escape',
    Space: 'space',
    PageUp: 'pageup',
    PageDown: 'pagedown',
    End: 'end',
    Home: 'home',
    ArrowLeft: 'arrowleft',
    ArrowUp: 'arrowup',
    ArrowRight: 'arrowright',
    ArrowDown: 'arrowdown',
    Insert: 'insert',
    Delete: 'delete',
    Numpad0: 'num0',
    Numpad1: 'num1',
    Numpad2: 'num2',
    Numpad3: 'num3',
    Numpad4: 'num4',
    Numpad5: 'num5',
    Numpad6: 'num6',
    Numpad7: 'num7',
    Numpad8: 'num8',
    Numpad9: 'num9',
    NumpadInsert: 'num0',
    NumpadEnd: 'num1',
    NumpadArrowDown: 'num2',
    NumpadPageDown: 'num3',
    NumpadArrowLeft: 'num4',
    NumpadArrowRight: 'num6',
    NumpadHome: 'num7',
    NumpadArrowUp: 'num8',
    NumpadPageUp: 'num9',
    NumpadDelete: 'decimal',
    NumpadMultiply: '*',
    NumpadAdd: '+',
    NumpadSubtract: '-',
    NumpadDecimal: 'decimal',
    NumpadDivide: '/',
    Semicolon: ';',
    Equal: '=',
    Comma: ',',
    Minus: '-',
    Period: '.',
    Slash: '/',
    Backquote: '`',
    BracketLeft: '[',
    Backslash: '\\',
    BracketRight: ']',
    Quote: "'",
    Ctrl: 'ctrl',
    CtrlRight: 'ctrl',
    Alt: 'alt',
    AltRight: 'alt',
    Shift: 'shift',
    ShiftRight: 'shift',
    Meta: 'meta',
    MetaRight: 'meta',
    NumLock: 'numlock',
    ScrollLock: 'scrolllock',
    PrintScreen: 'printscreen'
  };

  for (const [k, code] of Object.entries(UiohookKey)) {
    if (typeof code !== 'number') continue;
    if (explicitMap[k]) {
      map.set(code, explicitMap[k]);
    } else if (/^[A-Z]$/.test(k)) {
      map.set(code, k.toLowerCase());
    } else if (/^[0-9]$/.test(k)) {
      map.set(code, k);
    } else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(k)) {
      map.set(code, k.toLowerCase());
    }
  }

  return map;
}

const UIOHOOK_KEYCODE_TO_NAME = buildUiohookKeycodeMap();

function normalizeSingleKeyToken(token) {
  if (token === undefined || token === null) return '';
  const raw = String(token);
  if (raw === ' ') return 'space';
  const clean = raw.trim().toLowerCase();
  if (!clean) return 'space';
  if (clean === 'spacebar') return 'space';
  if (clean === 'control' || clean === 'commandorcontrol' || clean === 'ctrlleft' || clean === 'ctrlright') return 'ctrl';
  if (clean === 'altleft' || clean === 'altright') return 'alt';
  if (clean === 'shiftleft' || clean === 'shiftright') return 'shift';
  if (clean === 'metaleft' || clean === 'metaright' || clean === 'os' || clean === 'win' || clean === 'super') return 'meta';
  if (clean === 'esc') return 'escape';
  if (clean === 'return' || clean === 'numpadenter' || clean === 'numpadreturn') return 'enter';
  if (clean === 'equal' || clean === 'equals') return '=';
  if (clean === 'minus') return '-';
  if (clean === 'mouse x1' || clean === 'mouse 4' || clean === 'xbutton1' || clean === 'btn4' || clean === 'button4') return 'mouse4';
  if (clean === 'mouse x2' || clean === 'mouse 5' || clean === 'xbutton2' || clean === 'btn5' || clean === 'button5') return 'mouse5';
  if (clean === 'mouse middle' || clean === 'mouse 3' || clean === 'middle' || clean === 'btn3' || clean === 'button3') return 'mouse3';
  if (/^numpad\s*\(?\d\)?$/.test(clean) || /^num\s*\(?\d\)?$/.test(clean)) {
    const d = clean.match(/\d/);
    if (d) return `num${d[0]}`;
  }
  if (clean.startsWith('page ')) return clean.replace('page ', 'page');
  if (clean.startsWith('key') && clean.length === 4) return clean.slice(3);
  if (clean.startsWith('digit') && clean.length === 6) return clean.slice(5);
  return clean.replace(/\s+/g, '');
}

function normalizeKeyName(name) {
  if (name === undefined || name === null) return '';
  const raw = String(name);
  if (raw === ' ') return 'space';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('+') && trimmed.length > 1) {
    return trimmed.split('+').map(p => normalizeSingleKeyToken(p)).filter(Boolean).join('+');
  }
  return normalizeSingleKeyToken(trimmed);
}

function parseHotkeySpec(hotkeyStr) {
  const norm = normalizeKeyName(hotkeyStr);
  if (!norm) return null;
  if (norm === '+') {
    return { raw: '+', ctrl: false, alt: false, shift: false, meta: false, hasModifiers: false, key: '+' };
  }
  const parts = norm.split('+').filter(Boolean);
  if (parts.length === 0) return null;
  const spec = { raw: norm, ctrl: false, alt: false, shift: false, meta: false, hasModifiers: parts.length > 1, key: '' };
  for (let i = 0; i < parts.length - 1; i++) {
    const mod = parts[i];
    if (mod === 'ctrl') spec.ctrl = true;
    else if (mod === 'alt') spec.alt = true;
    else if (mod === 'shift') spec.shift = true;
    else if (mod === 'meta') spec.meta = true;
  }
  spec.key = parts[parts.length - 1];
  return spec;
}

function resolveUiohookKeyName(e) {
  if (!e || typeof e.keycode !== 'number') return '';
  return UIOHOOK_KEYCODE_TO_NAME.get(e.keycode) || `key_${e.keycode}`;
}

function matchesHotkeyOnKeyDown(e, keyName, spec) {
  if (!spec || !keyName || keyName !== spec.key) return false;
  if (!spec.hasModifiers) return true;
  return (!spec.ctrl || !!e.ctrlKey) &&
         (!spec.alt || !!e.altKey) &&
         (!spec.shift || !!e.shiftKey) &&
         (!spec.meta || !!e.metaKey);
}

function handleGlobalKeyDown(e) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (typeof e.keycode !== 'number') return;

  // Ignora repetição automática do Windows enquanto a tecla está segurada
  if (pressedKeycodes.has(e.keycode)) return;
  pressedKeycodes.add(e.keycode);

  const keyName = resolveUiohookKeyName(e);
  if (!keyName) return;

  if (keyName === 'escape' && trayMenuWindow && !trayMenuWindow.isDestroyed() && trayMenuWindow.isVisible()) {
    hideTrayMenuWindow();
  }

  if (isRecordingHotkey) {
    try {
      if (keyName === 'escape') {
        mainWindow.webContents.send('global-hotkey-recorded', { key: null });
      } else {
        mainWindow.webContents.send('global-hotkey-recorded', { key: keyName });
      }
    } catch (err) {}
    return;
  }

  if (activeHotkeySpec && matchesHotkeyOnKeyDown(e, keyName, activeHotkeySpec)) {
    try {
      if (currentHotkeyMode === 'push_to_talk') {
        if (!isHookPttPressed) {
          isHookPttPressed = true;
          mainWindow.webContents.send('push-to-talk-start', { key: activeHotkeySpec.raw });
          mainWindow.webContents.send('global-hotkey-action', { type: 'ptt-start' });
        }
      } else {
        const now = Date.now();
        if (now - lastRawToggleTime > 250) {
          lastRawToggleTime = now;
          mainWindow.webContents.send('push-to-talk-toggle', { key: activeHotkeySpec.raw });
          mainWindow.webContents.send('global-hotkey-action', { type: 'toggle-mute' });
        }
      }
    } catch (err) {
      console.warn('[GlobalHotkey] Erro ao despachar evento uIOhook keydown:', err);
    }
  }
}

function handleGlobalKeyUp(e) {
  if (typeof e.keycode === 'number') {
    pressedKeycodes.delete(e.keycode);
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (isRecordingHotkey || !activeHotkeySpec || currentHotkeyMode !== 'push_to_talk' || !isHookPttPressed) return;

  const keyName = resolveUiohookKeyName(e);
  const releasedTarget = keyName === activeHotkeySpec.key;
  const releasedModifier = activeHotkeySpec.hasModifiers && (
    (activeHotkeySpec.ctrl && keyName === 'ctrl') ||
    (activeHotkeySpec.alt && keyName === 'alt') ||
    (activeHotkeySpec.shift && keyName === 'shift') ||
    (activeHotkeySpec.meta && keyName === 'meta')
  );

  if (releasedTarget || releasedModifier) {
    isHookPttPressed = false;
    try {
      mainWindow.webContents.send('push-to-talk-stop', { key: activeHotkeySpec.raw });
      mainWindow.webContents.send('global-hotkey-action', { type: 'ptt-end' });
    } catch (err) {
      console.warn('[GlobalHotkey] Erro ao despachar evento uIOhook keyup:', err);
    }
  }
}

ipcMain.on('start-recording-hotkey', () => {
  isRecordingHotkey = true;
  pressedKeycodes.clear();
});

ipcMain.on('stop-recording-hotkey', () => {
  isRecordingHotkey = false;
  pressedKeycodes.clear();
});

function handleGlobalMouseDown(e) {
  if (trayMenuWindow && !trayMenuWindow.isDestroyed() && trayMenuWindow.isVisible() && Date.now() - trayMenuShownAt > 180) {
    try {
      const bounds = trayMenuWindow.getBounds();
      let pt = { x: e.x, y: e.y };
      if (process.platform === 'win32' && typeof screen.screenToDipPoint === 'function') {
        pt = screen.screenToDipPoint({ x: Math.round(e.x), y: Math.round(e.y) });
      }
      const inside = pt.x >= bounds.x && pt.x <= bounds.x + bounds.width &&
        pt.y >= bounds.y && pt.y <= bounds.y + bounds.height;
      if (!inside) {
        hideTrayMenuWindow();
      }
    } catch (err) {
      hideTrayMenuWindow();
    }
  }

  if (!mainWindow || mainWindow.isDestroyed()) return;

  // Se o usuário estiver ativamente gravando novo atalho no modal, repassa botões extras
  if (isRecordingHotkey) {
    // Ignora cliques esquerdo (1) e direito (2) para não atrapalhar a navegação do sistema
    if (e.button !== 1 && e.button !== 2) {
      try {
        mainWindow.webContents.send('global-mouse-down', { button: e.button });
      } catch (err) {}
    }
    return;
  }

  // Se o botão pressionado corresponder ao atalho de mouse configurado (ex: Mouse 4 ou Mouse 5)
  if (targetMouseButton !== null && e.button === targetMouseButton) {
    try {
      if (currentHotkeyMode === 'push_to_talk') {
        if (!isMousePttPressed) {
          isMousePttPressed = true;
          mainWindow.webContents.send('push-to-talk-start', { button: e.button });
          mainWindow.webContents.send('global-hotkey-action', { type: 'ptt-start', button: e.button });
        }
      } else {
        const now = Date.now();
        if (now - lastRawToggleTime > 250) {
          lastRawToggleTime = now;
          mainWindow.webContents.send('push-to-talk-toggle', { button: e.button });
          mainWindow.webContents.send('global-hotkey-action', { type: 'toggle-mute', button: e.button });
        }
      }
    } catch (err) {
      console.warn('[GlobalHotkey] Erro ao enviar evento de mouse:', err);
    }
  }
}

function handleGlobalMouseUp(e) {
  if (!mainWindow || mainWindow.isDestroyed()) return;

  if (targetMouseButton !== null && e.button === targetMouseButton && currentHotkeyMode === 'push_to_talk') {
    isMousePttPressed = false;
    try {
      mainWindow.webContents.send('push-to-talk-stop', { button: e.button });
      mainWindow.webContents.send('global-hotkey-action', { type: 'ptt-end', button: e.button });
    } catch (err) {
      console.warn('[GlobalHotkey] Erro ao enviar ptt-end de mouse:', err);
    }
  }
}

function unregisterActiveHotkey() {
  targetMouseButton = null;
  activeRawHotkey = null;
  activeHotkeySpec = null;
  isHookPttPressed = false;
  isMousePttPressed = false;
  pressedKeycodes.clear();
  if (currentRegisteredHotkey) {
    try {
      globalShortcut.unregister(currentRegisteredHotkey);
      console.log(`[GlobalHotkey] Desregistrado do SO: ${currentRegisteredHotkey}`);
    } catch (err) {
      console.warn('[GlobalHotkey] Falha ao desregistrar:', err);
    }
    currentRegisteredHotkey = null;
  }
  if (pttReleaseTimer) {
    clearTimeout(pttReleaseTimer);
    pttReleaseTimer = null;
  }
  isPttActive = false;
}

ipcMain.on('register-global-hotkey', (event, { key, mode }) => {
  unregisterActiveHotkey();
  if (!key) return;

  currentHotkeyMode = mode || 'toggle';
  activeRawHotkey = normalizeKeyName(key);

  const cleanKey = String(key).trim().toLowerCase();

  // Suporte nativo a botões extras de mouse (Mouse 4, Mouse 5, etc.) via uIOhook
  if (cleanKey.startsWith('mouse') || cleanKey.startsWith('btn') || cleanKey.startsWith('button') || cleanKey === 'middle') {
    const numMatch = cleanKey.match(/\d+/);
    if (numMatch) {
      targetMouseButton = parseInt(numMatch[0], 10);
    } else if (cleanKey.includes('middle')) {
      targetMouseButton = 3;
    }
    console.log(`[GlobalHotkey] Registrado atalho global de MOUSE via uIOhook: Botão ${targetMouseButton} (${currentHotkeyMode})`);
    return;
  }

  targetMouseButton = null;
  activeHotkeySpec = parseHotkeySpec(activeRawHotkey);

  if (uIOhookStarted && activeHotkeySpec) {
    console.log(`[GlobalHotkey] Registrado via uIOhook: "${activeHotkeySpec.raw}" (${currentHotkeyMode})`);
    return;
  }

  // Fallback com globalShortcut apenas se uIOhook não estiver ativo no ambiente
  const accelerator = convertToAccelerator(key);
  if (!accelerator) {
    console.warn(`[GlobalHotkey] Tecla inválida para acelerador: ${key}`);
    return;
  }

  const isSafeForOsGrab = /^F([1-9]|1[0-9]|2[0-4])$/i.test(accelerator) ||
    accelerator.includes('+') ||
    ['Insert', 'Home', 'End', 'PageUp', 'PageDown'].includes(accelerator);
  if (!isSafeForOsGrab) {
    console.log(`[GlobalHotkey] "${accelerator}" é tecla de digitação e uIOhook está inativo; funcionando apenas com a janela focada.`);
    return;
  }

  try {
    const success = globalShortcut.register(accelerator, () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;

      if (currentHotkeyMode === 'push_to_talk') {
        if (!isPttActive) {
          isPttActive = true;
          mainWindow.webContents.send('push-to-talk-start', { key: accelerator });
          mainWindow.webContents.send('global-hotkey-action', { type: 'ptt-start' });
        }
        if (pttReleaseTimer) clearTimeout(pttReleaseTimer);
        pttReleaseTimer = setTimeout(() => {
          isPttActive = false;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('push-to-talk-stop', { key: accelerator });
            mainWindow.webContents.send('global-hotkey-action', { type: 'ptt-end' });
          }
        }, 500);
      } else {
        mainWindow.webContents.send('push-to-talk-toggle', { key: accelerator });
        mainWindow.webContents.send('global-hotkey-action', { type: 'toggle-mute' });
      }
    });

    if (success) {
      currentRegisteredHotkey = accelerator;
      console.log(`[GlobalHotkey] Registrado globalmente via fallback: ${accelerator} (${currentHotkeyMode})`);
    } else {
      console.warn(`[GlobalHotkey] Não foi possível registrar o atalho global: ${accelerator} (já pode estar em uso pelo sistema)`);
    }
  } catch (err) {
    console.error(`[GlobalHotkey] Erro ao registrar atalho global:`, err);
  }
});

ipcMain.on('unregister-global-hotkey', () => {
  unregisterActiveHotkey();
});

app.on('will-quit', () => {
  cleanupResourcesBeforeQuit(false);
});
