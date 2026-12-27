/**
 * Sussurro - Electron Preload Script (CommonJS)
 * 
 * Ponte segura (ContextBridge) entre o Node.js/Electron e a aplicação Web/Renderer.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  platform: process.platform,

  // Ações de Janela
  minimize: () => ipcRenderer.send('window-minimize'),
  maximize: () => ipcRenderer.send('window-maximize'),
  close: () => ipcRenderer.send('window-close'),
  setWindowLayout: (payload) => ipcRenderer.send('set-window-layout', payload),
  setAlwaysOnTop: (enabled) => ipcRenderer.invoke('set-always-on-top', !!enabled),
  getAlwaysOnTop: () => ipcRenderer.invoke('get-always-on-top'),
  onAlwaysOnTopChanged: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('always-on-top-changed', handler);
    return () => ipcRenderer.removeListener('always-on-top-changed', handler);
  },

  // Utilitários de Sistema
  openExternal: (url) => ipcRenderer.send('open-external', url),
  getDesktopSources: () => ipcRenderer.invoke('get-desktop-sources'),
  setSelectedSourceId: (sourceId) => ipcRenderer.send('set-selected-source-id', sourceId),
  startAppAudio: (sourceId) => ipcRenderer.invoke('app-audio-start', sourceId),
  stopAppAudio: () => ipcRenderer.send('app-audio-stop'),
  onAppAudioChunk: (callback) => {
    const handler = (_event, chunk) => callback(chunk);
    ipcRenderer.on('app-audio-chunk', handler);
    return () => ipcRenderer.removeListener('app-audio-chunk', handler);
  },

  // Atalhos Globais de Sistema (Push-to-Talk e Muto mesmo com janela minimizada ou em segundo plano)
  registerGlobalHotkey: (config) => ipcRenderer.send('register-global-hotkey', config),
  unregisterGlobalHotkey: () => ipcRenderer.send('unregister-global-hotkey'),
  onGlobalHotkeyAction: (callback) => {
    const handler = (_event, action) => callback(action);
    ipcRenderer.on('global-hotkey-action', handler);
    return () => ipcRenderer.removeListener('global-hotkey-action', handler);
  },

  // Canais dedicados de Push-to-Talk (Mouse e Teclado via uIOhook)
  onPushToTalkStart: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('push-to-talk-start', handler);
    return () => ipcRenderer.removeListener('push-to-talk-start', handler);
  },
  onPushToTalkStop: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('push-to-talk-stop', handler);
    return () => ipcRenderer.removeListener('push-to-talk-stop', handler);
  },
  onPushToTalkToggle: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('push-to-talk-toggle', handler);
    return () => ipcRenderer.removeListener('push-to-talk-toggle', handler);
  },

  // Eventos globais de mouse capturados no SO (uIOhook)
  startRecordingHotkey: () => ipcRenderer.send('start-recording-hotkey'),
  stopRecordingHotkey: () => ipcRenderer.send('stop-recording-hotkey'),
  onGlobalHotkeyRecorded: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('global-hotkey-recorded', handler);
    return () => ipcRenderer.removeListener('global-hotkey-recorded', handler);
  },
  onGlobalMouseDown: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('global-mouse-down', handler);
    return () => ipcRenderer.removeListener('global-mouse-down', handler);
  },
  onGlobalMouseUp: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('global-mouse-up', handler);
    return () => ipcRenderer.removeListener('global-mouse-up', handler);
  },

  // Atualização Automática via GitHub
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  checkForUpdatesManual: () => ipcRenderer.send('check-for-updates-manual'),
  onUpdateChecking: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('app-update-checking', handler);
    return () => ipcRenderer.removeListener('app-update-checking', handler);
  },
  onUpdateAvailable: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('app-update-available', handler);
    return () => ipcRenderer.removeListener('app-update-available', handler);
  },
  onUpdateProgress: (callback) => {
    const handler = (_event, progress) => callback(progress);
    ipcRenderer.on('app-update-progress', handler);
    return () => ipcRenderer.removeListener('app-update-progress', handler);
  },
  onUpdateNotAvailable: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('app-update-not-available', handler);
    return () => ipcRenderer.removeListener('app-update-not-available', handler);
  },
  onUpdateDownloaded: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('app-update-downloaded', handler);
    return () => ipcRenderer.removeListener('app-update-downloaded', handler);
  },
  onUpdateError: (callback) => {
    const handler = (_event, err) => callback(err);
    ipcRenderer.on('app-update-error', handler);
    return () => ipcRenderer.removeListener('app-update-error', handler);
  },
  restartAndInstallUpdate: (opts) => ipcRenderer.send('restart-and-install-update', opts),
  openUpdaterLog: () => ipcRenderer.send('open-updater-log'),
  getStoreUpdaterStatus: (targetVersion) => ipcRenderer.invoke('get-store-updater-status', targetVersion),
  markStoreAutoAttempted: (targetVersion) => ipcRenderer.invoke('mark-store-auto-attempted', targetVersion),
  triggerWindowsStoreUpdate: (opts) => ipcRenderer.invoke('trigger-windows-store-update', opts),

  // Configurações de Desktop (Bandeja do Sistema e Inicialização com Windows)
  getDesktopSettings: () => ipcRenderer.invoke('get-desktop-settings'),
  setMinimizeToTray: (enabled) => ipcRenderer.send('set-minimize-to-tray', enabled),
  setOpenAtLogin: (enabled) => ipcRenderer.invoke('set-open-at-login', enabled),
  setUnreadBadge: (payload) => ipcRenderer.send('set-unread-badge', payload),
  setTrayAudioState: (payload) => ipcRenderer.send('set-tray-audio-state', payload),
  trayMenuAction: (action) => ipcRenderer.send('tray-menu-action', action),
  consumePendingInvite: () => ipcRenderer.invoke('consume-pending-invite'),
  onInviteJoin: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('app-invite-join', handler);
    return () => ipcRenderer.removeListener('app-invite-join', handler);
  },
  getCustomAssets: () => ipcRenderer.invoke('get-custom-assets'),
  startDesktopGoogleAuth: () => ipcRenderer.invoke('start-desktop-google-auth'),
  showPresenceOverlay: (payload) => ipcRenderer.send('show-presence-overlay', payload),
  clearPresenceOverlay: () => ipcRenderer.send('clear-presence-overlay'),
  syncAdminDevToolsAccess: (payload) => ipcRenderer.invoke('sync-admin-devtools-access', payload),
  toggleAdminDevTools: (payload) => ipcRenderer.invoke('toggle-admin-devtools', payload),
  onAdminDevToolsShortcutRequested: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('admin-devtools-shortcut-requested', handler);
    return () => ipcRenderer.removeListener('admin-devtools-shortcut-requested', handler);
  },
  openAdminWindow: (payload) => ipcRenderer.invoke('open-admin-window', payload),
  onAdminWindowFocus: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('admin-window-focus', handler);
    return () => ipcRenderer.removeListener('admin-window-focus', handler);
  },
  sendAdminJoinRoom: (payload) => ipcRenderer.send('admin-join-room', payload),
  onAdminJoinRoomRequest: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('admin-join-room-request', handler);
    return () => ipcRenderer.removeListener('admin-join-room-request', handler);
  }
});

