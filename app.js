/**
 * TavernRTC - Script Principal da Interface (Renderer Process)
 * 
 * Orquestra eventos da interface, controle de mídia (áudio/vídeo/OBS),
 * gestão de salas, rolagens de dados de RPG e integração com Electron / WebRTC.
 */

import { RoomChat } from './chat.js';
import { ObserverChat } from './observer-chat.js';
import { TavernWebRTC, getSavedIceServers, saveIceServers, DEFAULT_ICE_SERVERS } from './webrtc.js';
import {
  getStoredFirebaseConfig,
  saveFirebaseConfig,
  resetFirebaseConfig,
  BUILTIN_FIREBASE_CONFIG,
  subscribeAuthState,
  registerAccountWithEmail,
  loginAccountWithIdentifier,
  loginAccountWithGooglePopup,
  loginAccountWithGoogleTokens,
  sendAccountPasswordReset,
  updateAccountDisplayName,
  logoutAccount,
  formatFirebaseAuthError,
  loadUserAccountDataFromRtdb,
  saveUserAccountRoomsToRtdb,
  syncUserProfileToRtdb,
  claimFixedAccountUsername,
  normalizeUsernameHandle,
  searchUsersByHandle,
  sendFriendRequest,
  acceptFriendRequest,
  declineFriendRequest,
  cancelOutgoingFriendRequest,
  removeFriendAccount,
  updateAccountPresence,
  subscribeSocialState,
  subscribeFriendsPresence,
  subscribeDmThread,
  sendDmMessage,
  clearDmAlert,
  sendRoomInviteToFriend,
  dismissRoomInvite,
  checkUserAdminStatus,
  checkUserModerationBan,
  subscribeUserModeration,
  ackUserModerationCommand,
  saveUserLogsToRtdb,
  adminFetchDashboardData,
  adminLoadMoreUsers,
  adminLoadMoreRooms,
  adminSearchUsers,
  adminSearchRooms,
  adminFetchUserLogs,
  adminClearUserLogs,
  adminSetUserAdminRole,
  adminResetUserAccount,
  adminDeleteUserAccount,
  adminDeleteRoom,
  updatePermanentRoomModerators,
  updatePermanentRoomBlockedUser,
  checkPermanentRoomBlockForUser,
  sendRoomKickToRtdb,
  subscribeRoomModeration,
  setRoomStageState,
  updateRoomStageTitle,
  setRoomAudienceMuteState,
  checkActiveKickInRoom,
  checkDuplicateAccountInRoom,
  sendRoomSessionTakeover,
  trackRtdbTraffic,
  getLocalRtdbUsageSummary,
  syncUserUsageToRtdb,
  adminFetchUsageAlerts,
  adminDismissUsageAlert,
  RTDB_SPARK_MONTHLY_LIMIT_BYTES,
  CF_SFU_MONTHLY_LIMIT_BYTES,
  RTDB_GLOBAL_HOURLY_READS_LIMIT,
  RTDB_PER_USER_HOURLY_READS_LIMIT,
  RTDB_SPARK_MAX_CONNECTIONS,
  fetchSfuGlobalConfig,
  saveSfuGlobalConfig,
  probeSfuEndpoint,
  adminFetchCloudflareGraphqlUsage,
  sanitizeCustomAvatarUrl,
  uploadUserAvatarToR2,
  deleteUserAvatarFromR2
} from './firebase-config.js';

const APP_SESSION_ID = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
  ? crypto.randomUUID()
  : `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
// Importação resiliente de efeitos de vídeo (se o módulo falhar ou faltar, não derruba o app)
let videoEffects;
try {
  const mod = await import('./video-effects.js');
  videoEffects = mod.videoEffects;
} catch (err) {
  console.warn('[VideoEffects] Falha ao carregar video-effects.js, usando fallback seguro:', err);
  videoEffects = {
    startPipeline: () => {},
    stopPipeline: () => {},
    updateConfig: () => {},
    getProcessedTrack: () => null,
    registerBackground: () => {},
    registerAccessory: () => {},
    config: { bgPreset: 'none', colorFilter: 'none', selectedAccessory: 'none' }
  };
}

if (videoEffects && typeof videoEffects === 'object') {
  videoEffects.onError = (err, phase) => {
    try {
      recordUserTelemetryLog({
        level: 'error',
        category: 'camera-fx',
        message: `Erro nos efeitos de câmera (${phase || 'runtime'}): ${err?.message || err}`,
        details: err?.stack || null,
        immediate: true
      });
    } catch (e) {}
  };
  videoEffects.onPipelineFallback = (err) => {
    try {
      recordUserTelemetryLog({
        level: 'error',
        category: 'camera-fx',
        message: `Fallback de segurança ativado na câmera (IA desativada após falha/atraso): ${err?.message || err}`,
        details: err?.stack || null,
        immediate: true
      });
      state.bgPreset = 'none';
      state.selectedAccessory = 'none';
      StorageService.set(STORAGE_KEYS.BG_PRESET, 'none');
      StorageService.set(STORAGE_KEYS.ACCESSORY, 'none');
      document.querySelectorAll('.bg-preset-card').forEach(c => {
        c.classList.toggle('active', c.getAttribute('data-bg') === 'none');
      });
      document.querySelectorAll('.acc-card').forEach(c => {
        c.classList.toggle('active', c.getAttribute('data-acc') === 'none');
      });
      updateAvatarVisuals();
      showLayoutNotification('⚠️ Filtro/fundo da câmera foi desativado automaticamente para evitar travamentos.', 5000);
    } catch (e) {}
  };
}

const STORAGE_KEYS = {
  USERNAME: 'tavern_username',
  ROLE: 'tavern_role',
  CLASS_ICON: 'tavern_class_icon',
  AUDIO_DEVICE: 'tavern_audio_device',
  VIDEO_DEVICE: 'tavern_video_device',
  MIRROR_VIDEO: 'tavern_mirror_video',
  MIC_MODE: 'tavern_mic_mode',
  MIC_HOTKEY: 'tavern_mic_hotkey',
  NOISE_SUPPRESSION_MODE: 'tavern_noise_suppression_mode',
  NOISE_GATE_THRESHOLD: 'tavern_noise_gate_threshold',
  MIC_GAIN: 'tavern_mic_gain',
  LAYOUT_MODE: 'tavern_layout_mode',
  FIXED_GRID_SLOTS: 'tavern_fixed_grid_slots',
  FIXED_GRID_LOCK: 'tavern_fixed_grid_lock',
  SOUND_FEEDBACK: 'tavern_sound_feedback',
  SAVED_ROOMS: 'tavern_saved_rooms',
  OWNED_PERMANENT_ROOMS: 'tavern_owned_permanent_rooms',
  CLIENT_OWNER_ID: 'tavern_client_owner_id',
  // Filtros, Cenários e Avatar Reativo (PNGTuber)
  CUSTOM_AVATAR: 'tavern_custom_avatar',
  AVATAR_PRESET: 'tavern_avatar_preset',
  PNGTUBER_BOUNCE: 'tavern_pngtuber_bounce',
  PNGTUBER_GLOW: 'tavern_pngtuber_glow',
  BG_PRESET: 'tavern_bg_preset',
  CUSTOM_BG: 'tavern_custom_bg',
  ACCESSORY: 'tavern_accessory',
  CUSTOM_ACCESSORY: 'tavern_custom_accessory',
  ACCESSORY_CONFIG: 'tavern_accessory_config',
  COLOR_FILTER: 'tavern_color_filter',
  RPG_GESTURE_MODE: 'tavern_rpg_gesture_mode',
  HAYFA_PC_MODE: 'tavern_hayfa_pc_mode',
  AUDIO_PRIORITY_MODE: 'tavern_audio_priority_mode',
  SAVED_PEER_VOLUMES: 'tavern_saved_peer_volumes',
  MOBILE_WAKELOCK: 'tavern_mobile_wakelock',
  MOBILE_AUDIO_ONLY: 'tavern_mobile_audio_only',
  MOBILE_VIBRATE_PRESENCE: 'tavern_mobile_vibrate_presence',
  MOBILE_VIBRATE_PTT: 'tavern_mobile_vibrate_ptt',
  MOBILE_VIBRATE_DICE: 'tavern_mobile_vibrate_dice'
};

const MAX_PERMANENT_ROOMS = 2;

// ============================================================================
// COFRE PERSISTENTE DE MÍDIAS DE RPG (INDEXEDDB SEGURO ANTI-RESET)
// ============================================================================
export const RPGAssetVault = {
  dbName: 'SussurroRPG_Vault',
  version: 1,
  _dbPromise: null,

  getDb() {
    if (!this._dbPromise) {
      this._dbPromise = new Promise((resolve) => {
        if (typeof indexedDB === 'undefined') {
          return resolve(null);
        }
        const req = indexedDB.open(this.dbName, this.version);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains('backgrounds')) {
            db.createObjectStore('backgrounds', { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains('accessories')) {
            db.createObjectStore('accessories', { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          console.warn('[RPGAssetVault] Erro ao abrir IndexedDB:', req.error);
          resolve(null);
        };
      });
    }
    return this._dbPromise;
  },

  async getAll(storeName) {
    try {
      const db = await this.getDb();
      if (!db) return [];
      return new Promise((resolve) => {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
    } catch (e) {
      return [];
    }
  },

  async save(storeName, item) {
    try {
      const db = await this.getDb();
      if (!db) return false;
      return new Promise((resolve) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        store.put(item);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (e) {
      return false;
    }
  },

  async remove(storeName, id) {
    try {
      const db = await this.getDb();
      if (!db) return false;
      return new Promise((resolve) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        store.delete(id);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (e) {
      return false;
    }
  }
};

export const customBackgroundsMap = new Map();
export const customAccessoriesMap = new Map();
export const customAvatarsMap = new Map();

// Configuração de paginação do Lobby
export const ROOMS_PER_PAGE = 2; // Exatamente no máximo 2 salas visíveis por vez no lobby
let currentRoomPage = 0;

// ============================================================================
// STORAGE SEGURO COM FALLBACK EM MEMÓRIA (Proteção contra SecurityError e Opaque Origins)
// ============================================================================
const memoryStorage = new Map();
export const safeStorage = {
  getItem(key) {
    try {
      if (typeof window !== 'undefined' && 'localStorage' in window && window.localStorage) {
        return window.localStorage.getItem(key);
      }
    } catch (e) {}
    return memoryStorage.has(key) ? memoryStorage.get(key) : null;
  },
  setItem(key, value) {
    try {
      if (typeof window !== 'undefined' && 'localStorage' in window && window.localStorage) {
        window.localStorage.setItem(key, String(value));
        return true;
      }
    } catch (e) {}
    memoryStorage.set(key, String(value));
    return true;
  },
  removeItem(key) {
    try {
      if (typeof window !== 'undefined' && 'localStorage' in window && window.localStorage) {
        window.localStorage.removeItem(key);
      }
    } catch (e) {}
    memoryStorage.delete(key);
    return true;
  }
};

/**
 * Reproduz vídeo ou áudio de forma 100% segura sem lançar exceções se play() for undefined ou rejeitado
 */
export function safePlay(mediaEl) {
  if (!mediaEl) return Promise.resolve();
  try {
    const res = mediaEl.play();
    if (res && typeof res.catch === 'function') {
      return res.catch(() => {});
    }
    return Promise.resolve(res);
  } catch (err) {
    return Promise.resolve();
  }
}

function bindVideoStreamSafely(videoEl, stream, onPlayBlocked = null) {
  if (!videoEl) return false;
  const videoTracks = stream && typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
  const primaryTrack = videoTracks.find(t => t.readyState === 'live') || videoTracks[0] || null;
  const primaryTrackId = primaryTrack ? primaryTrack.id : null;
  const streamChanged = (videoEl.srcObject !== stream || videoEl._boundVideoTrackId !== primaryTrackId);

  if (streamChanged) {
    if (videoEl.srcObject === stream && stream) {
      videoEl.srcObject = null;
    }
    videoEl.srcObject = stream || null;
    videoEl._boundVideoTrackId = primaryTrackId;
    if (videoEl._frameRecoveryTimer) {
      clearTimeout(videoEl._frameRecoveryTimer);
      videoEl._frameRecoveryTimer = null;
    }
    if (videoEl._frameRecoveryTimer2) {
      clearTimeout(videoEl._frameRecoveryTimer2);
      videoEl._frameRecoveryTimer2 = null;
    }
  }

  if (primaryTrack) {
    if (!videoEl._boundUnmuteTracks) videoEl._boundUnmuteTracks = new WeakSet();
    if (!videoEl._boundUnmuteTracks.has(primaryTrack)) {
      videoEl._boundUnmuteTracks.add(primaryTrack);
      primaryTrack.addEventListener('unmute', () => {
        if (!videoEl.isConnected || videoEl.srcObject !== stream) return;
        if (videoEl.videoWidth === 0) {
          videoEl.srcObject = null;
          videoEl.srcObject = stream;
          videoEl._boundVideoTrackId = primaryTrack.id;
        }
        videoEl.play().catch(() => {});
      });
    }
  }

  const scheduleRecoveryAttempt = (delayMs, timerField) => {
    if (!stream || !primaryTrack || videoEl[timerField]) return;
    videoEl[timerField] = setTimeout(() => {
      videoEl[timerField] = null;
      if (!videoEl.isConnected || videoEl.srcObject !== stream) return;
      if (videoEl.style.display === 'none') return;
      const trackNow = (stream.getVideoTracks?.().find(t => t.id === primaryTrack.id)) || primaryTrack;
      if (trackNow && trackNow.readyState === 'live' && videoEl.videoWidth === 0) {
        console.warn('[Video] Reanexando srcObject após vídeo sem frames');
        videoEl.srcObject = null;
        videoEl.srcObject = stream;
        videoEl._boundVideoTrackId = trackNow.id;
        videoEl.play().catch(() => {});
      }
    }, delayMs);
  };

  if (stream && primaryTrack) {
    scheduleRecoveryAttempt(1500, '_frameRecoveryTimer');
    scheduleRecoveryAttempt(3800, '_frameRecoveryTimer2');
  }

  if (stream && (streamChanged || videoEl.paused)) {
    const p = videoEl.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        if (err && err.name === 'AbortError') return;
        if (typeof onPlayBlocked === 'function') onPlayBlocked(err);
      });
    }
  }
  return streamChanged;
}

const StorageService = {
  get(key, defaultValue = null) {
    try {
      const val = safeStorage.getItem(key);
      if (val === null) return defaultValue;
      return val;
    } catch (e) {
      console.warn(`[StorageService] Failed to read key '${key}':`, e);
      return defaultValue;
    }
  },

  set(key, value) {
    try {
      safeStorage.setItem(key, String(value));
      return true;
    } catch (e) {
      console.warn(`[StorageService] Failed to save key '${key}':`, e);
      return false;
    }
  },

  getAllPreferences() {
    let accCfg = { scale: 100, x: 0, y: -35, anchor: 'head' };
    try {
      const savedCfg = this.get(STORAGE_KEYS.ACCESSORY_CONFIG, null);
      if (savedCfg) accCfg = Object.assign(accCfg, JSON.parse(savedCfg));
    } catch (e) {}

    return {
      userName: this.get(STORAGE_KEYS.USERNAME, 'Aventureiro'),
      userRole: this.get(STORAGE_KEYS.ROLE, 'jogador'),
      classIcon: this.get(STORAGE_KEYS.CLASS_ICON, '⚔️'),
      audioDeviceId: this.get(STORAGE_KEYS.AUDIO_DEVICE, null),
      videoDeviceId: this.get(STORAGE_KEYS.VIDEO_DEVICE, null),
      mirrorVideo: this.get(STORAGE_KEYS.MIRROR_VIDEO, 'true') !== 'false',
      micMode: this.get(STORAGE_KEYS.MIC_MODE, 'toggle'),
      micHotkey: this.get(STORAGE_KEYS.MIC_HOTKEY, '='),
      noiseSuppressionMode: normalizeNoiseSuppressionMode(this.get(STORAGE_KEYS.NOISE_SUPPRESSION_MODE, 'native')),
      noiseGateThreshold: parseInt(this.get(STORAGE_KEYS.NOISE_GATE_THRESHOLD, '14'), 10) || 14,
      micGain: Math.max(50, Math.min(300, parseInt(this.get(STORAGE_KEYS.MIC_GAIN, '160'), 10) || 160)),
      layoutMode: this.get(STORAGE_KEYS.LAYOUT_MODE, 'movel'),
      fixedGridSlots: Math.max(1, Math.min(15, parseInt(this.get(STORAGE_KEYS.FIXED_GRID_SLOTS, '5'), 10) || 5)),
      fixedGridLock: this.get(STORAGE_KEYS.FIXED_GRID_LOCK, 'false') === 'true',
      soundFeedback: this.get(STORAGE_KEYS.SOUND_FEEDBACK, 'true') !== 'false',
      // Preferências de Filtros e Avatar
      customAvatar: this.get(STORAGE_KEYS.CUSTOM_AVATAR, null),
      avatarPreset: this.get(STORAGE_KEYS.AVATAR_PRESET, null),
      pngtuberBounce: this.get(STORAGE_KEYS.PNGTUBER_BOUNCE, 'true') !== 'false',
      pngtuberGlow: this.get(STORAGE_KEYS.PNGTUBER_GLOW, 'true') !== 'false',
      bgPreset: this.get(STORAGE_KEYS.BG_PRESET, 'none'),
      customBg: this.get(STORAGE_KEYS.CUSTOM_BG, null),
      selectedAccessory: this.get(STORAGE_KEYS.ACCESSORY, 'none'),
      customAccessory: this.get(STORAGE_KEYS.CUSTOM_ACCESSORY, null),
      accessoryConfig: accCfg,
      colorFilter: this.get(STORAGE_KEYS.COLOR_FILTER, 'none'),
      rpgGestureMode: this.get(STORAGE_KEYS.RPG_GESTURE_MODE, 'true') !== 'false',
      hayfaPcMode: this.get(STORAGE_KEYS.HAYFA_PC_MODE, 'false') === 'true',
      audioPriorityMode: this.get(STORAGE_KEYS.AUDIO_PRIORITY_MODE, 'true') !== 'false',
      mobileWakeLockEnabled: this.get(STORAGE_KEYS.MOBILE_WAKELOCK, 'true') !== 'false',
      mobileAudioOnlyMode: this.get(STORAGE_KEYS.MOBILE_AUDIO_ONLY, 'false') === 'true',
      mobileVibratePresence: this.get(STORAGE_KEYS.MOBILE_VIBRATE_PRESENCE, 'true') !== 'false',
      mobileVibratePtt: this.get(STORAGE_KEYS.MOBILE_VIBRATE_PTT, 'true') !== 'false',
      mobileVibrateDice: this.get(STORAGE_KEYS.MOBILE_VIBRATE_DICE, 'true') !== 'false'
    };
  },

  savePreference(key, value) {
    return this.set(key, value);
  },

  saveAudioDevice(deviceId) {
    return this.set(STORAGE_KEYS.AUDIO_DEVICE, deviceId || '');
  },

  saveVideoDevice(deviceId) {
    return this.set(STORAGE_KEYS.VIDEO_DEVICE, deviceId || '');
  },

  saveNoiseGateThreshold(threshold) {
    return this.set(STORAGE_KEYS.NOISE_GATE_THRESHOLD, threshold);
  },

  saveMicGain(gain) {
    return this.set(STORAGE_KEYS.MIC_GAIN, gain);
  },

  saveLayoutMode(layout) {
    return this.set(STORAGE_KEYS.LAYOUT_MODE, layout);
  },

  saveClassIcon(icon) {
    return this.set(STORAGE_KEYS.CLASS_ICON, icon);
  },

  saveUsername(name) {
    return this.set(STORAGE_KEYS.USERNAME, name);
  },

  saveRole(role) {
    return this.set(STORAGE_KEYS.ROLE, role);
  },

  saveMicMode(mode) {
    return this.set(STORAGE_KEYS.MIC_MODE, mode);
  },

  saveMicHotkey(hotkey) {
    return this.set(STORAGE_KEYS.MIC_HOTKEY, hotkey);
  },

  saveNoiseSuppressionMode(mode) {
    return this.set(STORAGE_KEYS.NOISE_SUPPRESSION_MODE, normalizeNoiseSuppressionMode(mode));
  },

  saveSoundFeedback(enabled) {
    return this.set(STORAGE_KEYS.SOUND_FEEDBACK, enabled);
  },

  saveFixedGridSlots(slots) {
    return this.set(STORAGE_KEYS.FIXED_GRID_SLOTS, slots);
  },

  saveFixedGridLock(enabled) {
    return this.set(STORAGE_KEYS.FIXED_GRID_LOCK, enabled);
  },

  _activeUid: null,
  _activeUser: null,

  hasActiveAccount() {
    return !!(this._activeUid && this._activeUser);
  },

  setActiveAccount(user) {
    this._activeUid = (user && user.uid) ? String(user.uid) : null;
    this._activeUser = (user && user.uid) ? user : null;
    // Remove chaves antigas sem UID para que visitantes locais nunca herdem salas antigas
    safeStorage.removeItem(STORAGE_KEYS.SAVED_ROOMS);
    safeStorage.removeItem(STORAGE_KEYS.OWNED_PERMANENT_ROOMS);
  },

  getScopedKey(baseKey) {
    return this._activeUid ? `${baseKey}_${this._activeUid}` : baseKey;
  },

  getClientOwnerId() {
    if (this._activeUid) return this._activeUid;
    let existing = this.get(STORAGE_KEYS.CLIENT_OWNER_ID, '');
    if (existing && typeof existing === 'string') return existing;
    const generated = `usr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
    this.set(STORAGE_KEYS.CLIENT_OWNER_ID, generated);
    return generated;
  },

  syncRoomsToRemoteAccount() {
    if (!this._activeUser || !this._activeUid) return;
    saveUserAccountRoomsToRtdb(this._activeUser, {
      savedRooms: this.getSavedRooms(),
      ownedPermanentRooms: this.getOwnedPermanentRooms()
    }).catch(() => {});
  },

  _normalizeRoomEntry(r) {
    if (!r) return null;
    const id = typeof r === 'string' ? r.trim() : String(r.id || '').trim();
    if (!id) return null;
    const fallbackName = id.replace(/[-_]/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
    if (typeof r === 'string') {
      return {
        id,
        name: fallbackName,
        isPrivate: false,
        isPermanent: false,
        ownerClientId: null,
        createdAt: Date.now(),
        lastJoinedAt: Date.now()
      };
    }
    return {
      id,
      name: (r.name && String(r.name).trim()) || fallbackName,
      isPrivate: !!r.isPrivate,
      isPermanent: !!r.isPermanent,
      ownerClientId: r.ownerClientId || null,
      createdAt: r.createdAt || Date.now(),
      lastJoinedAt: r.lastJoinedAt || r.createdAt || Date.now()
    };
  },

  applyRemoteAccountRooms(remoteData) {
    if (!this._activeUid) return;
    try {
      const remoteSavedRaw = (remoteData && Array.isArray(remoteData.savedRooms)) ? remoteData.savedRooms : [];
      const remoteOwnedRaw = (remoteData && Array.isArray(remoteData.ownedPermanentRooms)) ? remoteData.ownedPermanentRooms : [];

      const savedById = new Map();
      let strippedTempRooms = false;
      for (const r of remoteSavedRaw) {
        const norm = this._normalizeRoomEntry(r);
        if (!norm) continue;
        if (norm.isPermanent === true) {
          savedById.set(norm.id, norm);
        } else {
          strippedTempRooms = true;
        }
      }
      const nextSaved = [...savedById.values()].slice(0, 25);
      safeStorage.setItem(this.getScopedKey(STORAGE_KEYS.SAVED_ROOMS), JSON.stringify(nextSaved));

      const ownedById = new Map();
      for (const r of remoteOwnedRaw) {
        if (r && typeof r.id === 'string' && r.id.trim()) {
          const id = r.id.trim();
          ownedById.set(id, {
            id,
            name: (r.name && String(r.name).trim()) || id,
            isPrivate: !!r.isPrivate,
            ownerClientId: r.ownerClientId || this._activeUid,
            createdAt: r.createdAt || Date.now()
          });
        }
      }
      const nextOwned = [...ownedById.values()].slice(0, MAX_PERMANENT_ROOMS);
      safeStorage.setItem(this.getScopedKey(STORAGE_KEYS.OWNED_PERMANENT_ROOMS), JSON.stringify(nextOwned));

      if (strippedTempRooms && this._activeUser) {
        this.syncRoomsToRemoteAccount();
      }
    } catch (e) {}
  },

  getSavedRooms() {
    if (!this._activeUid) return [];
    try {
      const data = safeStorage.getItem(this.getScopedKey(STORAGE_KEYS.SAVED_ROOMS));
      if (data) {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed)) {
          return parsed
            .map(r => this._normalizeRoomEntry(r))
            .filter(r => r && r.isPermanent === true);
        }
      }
    } catch (e) {}
    return [];
  },

  saveRoom(roomIdOrObj, extra = {}) {
    if (!this._activeUid) return;
    const roomId = typeof roomIdOrObj === 'string' ? roomIdOrObj.trim() : String(roomIdOrObj?.id || '').trim();
    if (!roomId) return;
    try {
      let rooms = this.getSavedRooms();
      const prevIndex = rooms.findIndex(r => r.id === roomId);
      const prev = prevIndex >= 0 ? rooms[prevIndex] : {};
      const opts = typeof roomIdOrObj === 'object' && roomIdOrObj !== null ? { ...roomIdOrObj, ...extra } : extra;
      const isPerm = typeof opts.isPermanent === 'boolean' ? opts.isPermanent : !!prev.isPermanent;

      // Salas temporárias nunca ficam gravadas no histórico do usuário
      if (!isPerm) {
        if (prevIndex >= 0) {
          this.deleteRoom(roomId, { skipRemoteSync: !!opts.skipRemoteSync });
        }
        return;
      }

      const now = Date.now();
      const fallbackName = roomId.replace(/[-_]/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
      const nextEntry = {
        id: roomId,
        name: (opts.name && String(opts.name).trim()) || prev.name || fallbackName,
        isPrivate: typeof opts.isPrivate === 'boolean' ? opts.isPrivate : !!prev.isPrivate,
        isPermanent: true,
        ownerClientId: opts.ownerClientId || prev.ownerClientId || null,
        createdAt: prev.createdAt || opts.createdAt || now,
        lastJoinedAt: now
      };

      const metaUnchanged = prevIndex >= 0
        && prev.name === nextEntry.name
        && !!prev.isPrivate === nextEntry.isPrivate
        && !!prev.isPermanent === nextEntry.isPermanent
        && (prev.ownerClientId || null) === (nextEntry.ownerClientId || null);
      const recentlySynced = metaUnchanged && (now - (prev.lastJoinedAt || 0) < 10 * 60 * 1000);

      rooms = rooms.filter(r => r.id !== roomId);
      rooms.unshift(nextEntry);
      if (rooms.length > 25) rooms = rooms.slice(0, 25);
      safeStorage.setItem(this.getScopedKey(STORAGE_KEYS.SAVED_ROOMS), JSON.stringify(rooms));
      if (!opts.skipRemoteSync && !recentlySynced) this.syncRoomsToRemoteAccount();
    } catch (e) {}
  },

  deleteRoom(roomId, opts = {}) {
    if (!this._activeUid) return [];
    try {
      let rooms = this.getSavedRooms();
      const next = rooms.filter(r => r.id !== roomId);
      safeStorage.setItem(this.getScopedKey(STORAGE_KEYS.SAVED_ROOMS), JSON.stringify(next));
      if (!opts.skipRemoteSync && next.length !== rooms.length) this.syncRoomsToRemoteAccount();
      return next;
    } catch (e) {
      return [];
    }
  },

  getOwnedPermanentRooms() {
    if (!this._activeUid) return [];
    try {
      const data = safeStorage.getItem(this.getScopedKey(STORAGE_KEYS.OWNED_PERMANENT_ROOMS));
      if (data) {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed)) {
          return parsed.filter(r => r && typeof r.id === 'string');
        }
      }
    } catch (e) {}
    return [];
  },

  addOwnedPermanentRoom(roomObj, opts = {}) {
    if (!this._activeUid) return [];
    if (!roomObj || !roomObj.id) return this.getOwnedPermanentRooms();
    try {
      let owned = this.getOwnedPermanentRooms().filter(r => r.id !== roomObj.id);
      owned.unshift({
        id: roomObj.id,
        name: roomObj.name || roomObj.id,
        isPrivate: !!roomObj.isPrivate,
        ownerClientId: roomObj.ownerClientId || this.getClientOwnerId(),
        createdAt: roomObj.createdAt || Date.now()
      });
      if (owned.length > MAX_PERMANENT_ROOMS) owned = owned.slice(0, MAX_PERMANENT_ROOMS);
      safeStorage.setItem(this.getScopedKey(STORAGE_KEYS.OWNED_PERMANENT_ROOMS), JSON.stringify(owned));
      if (!opts.skipRemoteSync) this.syncRoomsToRemoteAccount();
      return owned;
    } catch (e) {
      return [];
    }
  },

  removeOwnedPermanentRoom(roomId, opts = {}) {
    if (!this._activeUid) return [];
    try {
      const prev = this.getOwnedPermanentRooms();
      const owned = prev.filter(r => r.id !== roomId);
      safeStorage.setItem(this.getScopedKey(STORAGE_KEYS.OWNED_PERMANENT_ROOMS), JSON.stringify(owned));
      if (!opts.skipRemoteSync && owned.length !== prev.length) this.syncRoomsToRemoteAccount();
      return owned;
    } catch (e) {
      return [];
    }
  }
};

// Limite máximo de participantes suportados na malha P2P (mesh)
const MAX_PARTICIPANTS = 15;

// Versão Oficial do Sussurro RPG
export const APP_VERSION = '2.1.5';

// Identidade na Microsoft Store (usada para abrir a página/atualização direto na Loja)
const STORE_PRODUCT_ID = '9N16VHNVZF6P';
const STORE_PDP_URI = `ms-windows-store://pdp/?productid=${STORE_PRODUCT_ID}`;
const STORE_DOWNLOADS_URI = 'ms-windows-store://downloadsandupdates';
const STORE_WEB_URL = `https://apps.microsoft.com/detail/${STORE_PRODUCT_ID}`;

function openMicrosoftStore(uri = STORE_PDP_URI) {
  if (window.electronAPI && typeof window.electronAPI.openExternal === 'function') {
    window.electronAPI.openExternal(uri);
  } else {
    window.open(STORE_WEB_URL, '_blank', 'noopener');
  }
}

async function fetchLatestGithubReleaseInfo() {
  const ghRes = await fetch('https://api.github.com/repos/Hardiscore/Sussuro/releases/latest', {
    headers: { 'Accept': 'application/vnd.github.v3+json' },
    cache: 'no-store'
  });
  if (!ghRes.ok) return null;
  const release = await ghRes.json();
  const latestTag = (release.tag_name || release.name || '').replace(/^v/, '').trim();
  const releaseDate = release.published_at ? new Date(release.published_at).toLocaleDateString('pt-BR') : 'Hoje';
  return { release, latestTag, releaseDate };
}

async function triggerWindowsStoreUpdateFlow(mode = 'winget', targetVersion = '', auto = false, reopenInTray = undefined) {
  if (window.electronAPI && typeof window.electronAPI.triggerWindowsStoreUpdate === 'function') {
    const payload = { mode, targetVersion, auto };
    if (typeof reopenInTray === 'boolean') payload.reopenInTray = reopenInTray;
    const res = await window.electronAPI.triggerWindowsStoreUpdate(payload);
    if (res && res.ok) return true;
  }
  openMicrosoftStore(STORE_PDP_URI);
  return false;
}

async function checkWindowsStoreUpdateOnStartup(installedVersion, options = {}) {
  const silentBackgroundOnly = !!(options && options.silentBackgroundOnly);
  try {
    const ghInfo = await fetchLatestGithubReleaseInfo();
    if (!ghInfo || !ghInfo.latestTag) return;
    const baseVersion = installedVersion || APP_VERSION;
    if (compareVersions(ghInfo.latestTag, baseVersion) > 0) {
      let hasWinget = false;
      let wingetFailed = false;
      let canAutoTrigger = false;
      let isInTray = false;
      if (window.electronAPI && typeof window.electronAPI.getStoreUpdaterStatus === 'function') {
        try {
          const st = await window.electronAPI.getStoreUpdaterStatus(ghInfo.latestTag);
          hasWinget = !!st?.hasWinget;
          wingetFailed = !!st?.wingetFailed;
          isInTray = !!st?.isInTray;
          canAutoTrigger = !!st?.canAutoTrigger && !state.isInCall;
        } catch (e) {}
      }

      // Minimizado na bandeja e fora de chamada: atualiza silenciosamente sem exibir aviso e reabre na bandeja
      if (isInTray && !state.isInCall && canAutoTrigger && hasWinget && !wingetFailed) {
        await triggerWindowsStoreUpdateFlow('winget', ghInfo.latestTag, true, true);
        return;
      }

      if (silentBackgroundOnly || isInTray) return;

      showAppUpdateReadyModal(ghInfo.latestTag, {
        isStore: true,
        hasWinget,
        wingetFailed,
        autoTrigger: canAutoTrigger
      });
    }
  } catch (err) {
    console.warn('[StoreUpdate] Erro ao verificar versão na inicialização:', err);
  }
}

const savedPrefs = StorageService.getAllPreferences();

// Estado global da aplicação
const state = {
  appVersion: APP_VERSION,
  webrtc: null,
  userName: savedPrefs.userName,
  userRole: savedPrefs.userRole,
  isMestreRoleUnlocked: false,
  userClassIcon: savedPrefs.classIcon,
  selectedAudioDeviceId: savedPrefs.audioDeviceId,
  selectedVideoDeviceId: savedPrefs.videoDeviceId,
  mirrorLocalVideo: savedPrefs.mirrorVideo,
  isAudioMuted: false,
  isDeafened: false,
  wasMicMutedBeforeDeafen: false,
  isVideoOff: false,
  isInCall: false,
  isWindowPinned: false,
  // Modo observador: assiste/ouve sem aparecer no grid nem falar com os jogadores
  isObserver: false,
  // Modo admin isolado: monitora sala oculto, sem falar com jogadores nem observadores
  isAdminMonitor: false,
  isPrivateRoom: false,
  currentRoomIsPrivate: false,
  currentRoomId: null,
  // Atalhos de voz e microfone
  micActivationMode: savedPrefs.micMode,
  micHotkey: savedPrefs.micHotkey.toLowerCase(),
  isPttActive: false,
  isRecordingHotkey: false,
  // Supressão de Ruído & Noise Gate & Ganho
  noiseSuppressionMode: savedPrefs.noiseSuppressionMode,
  noiseGateThreshold: savedPrefs.noiseGateThreshold,
  micGain: savedPrefs.micGain,
  // Layouts de tela
  currentLayout: savedPrefs.layoutMode,
  fixedGridSlots: savedPrefs.fixedGridSlots,
  // Trava por nome do Grid Fixo: fixedLockSlots[posição] = nome gravado naquela vaga
  fixedGridLock: savedPrefs.fixedGridLock,
  fixedLockSlots: [],
  fixedLockRoom: null,
  activeSpeakerId: 'local',
  hideCamerasOff: false,
  // Volumes individuais de participantes remotos (0 a 200)
  peerVolumes: {},
  // Sons de feedback para microfone e PTT
  soundFeedbackEnabled: savedPrefs.soundFeedback,
  // Mutar áudio de transmissão de tela localmente (apenas para este espectador)
  localStreamMutes: {},
  // Fontes de tela/janela para transmissão
  screenShareSources: { screens: [], windows: [] },
  selectedScreenSource: null,
  selectedScreenTab: 'screen',
  // Rolagem de Dados de RPG & Controles de Mestre
  gmDiceSoundMuted: false,
  diceBlockedForAll: false,
  // Filtros, Cenários de RPG & Avatar Reativo (PNGTuber)
  customAvatar: savedPrefs.customAvatar,
  avatarPreset: savedPrefs.avatarPreset,
  pngtuberBounce: savedPrefs.pngtuberBounce,
  pngtuberGlow: savedPrefs.pngtuberGlow,
  bgPreset: savedPrefs.bgPreset,
  customBg: savedPrefs.customBg,
  selectedAccessory: savedPrefs.selectedAccessory,
  customAccessory: savedPrefs.customAccessory,
  accessoryConfig: savedPrefs.accessoryConfig,
  colorFilter: savedPrefs.colorFilter,
  rpgGestureMode: savedPrefs.rpgGestureMode,
  // Modo econômico "Vivobook" (chave antiga mantida para preservar preferência salva)
  hayfaPcMode: savedPrefs.hayfaPcMode,
  audioPriorityMode: savedPrefs.audioPriorityMode,
  // Preferências exclusivas do celular (Android / iOS PWA)
  mobileWakeLockEnabled: savedPrefs.mobileWakeLockEnabled,
  mobileAudioOnlyMode: savedPrefs.mobileAudioOnlyMode,
  mobileVibratePresence: savedPrefs.mobileVibratePresence,
  mobileVibratePtt: savedPrefs.mobileVibratePtt,
  mobileVibrateDice: savedPrefs.mobileVibrateDice,
  // Estado da conta autenticada e Sistema Social (Amigos / @usuário fixo)
  authUser: null,
  authReady: false,
  isGuestSession: false,
  accountUsername: null,
  accountHandle: null,
  usernameLocked: false,
  friends: [],
  friendUidSet: new Set(),
  friendsPresence: {},
  incomingRequests: [],
  outgoingRequests: {},
  dmAlerts: {},
  incomingCallInvites: [],
  activeDmFriendUid: null,
  friendsPanelOpen: false,
  inCallHomeOpen: false,
  activeFriendRooms: [],
  // Administração, Telemetria e Moderação de Salas
  isAdmin: false,
  adminSource: null,
  currentRoomMeta: null,
  currentRoomModerators: {},
  currentRoomBlockedUsers: {},
  currentRoomStage: null,
  audienceMuteMeta: null,
  isCurrentRoomOwner: false,
  isCurrentRoomModerator: false
};

// ============================================================================
// EFEITOS SONOROS DE MICROFONE & PUSH TO TALK (Web Audio API Synthesizer)
// ============================================================================
let audioFeedbackCtx = null;
let audioFeedbackSuspendTimer = null;

function scheduleAudioFeedbackSuspend() {
  if (audioFeedbackSuspendTimer) {
    clearTimeout(audioFeedbackSuspendTimer);
    audioFeedbackSuspendTimer = null;
  }
  if (!audioFeedbackCtx || audioFeedbackCtx.state === 'closed') return;
  audioFeedbackSuspendTimer = setTimeout(() => {
    audioFeedbackSuspendTimer = null;
    if (audioFeedbackCtx && audioFeedbackCtx.state === 'running') {
      audioFeedbackCtx.suspend().catch(() => {});
    }
  }, 4000);
}

function releaseAudioFeedbackContext() {
  if (audioFeedbackSuspendTimer) {
    clearTimeout(audioFeedbackSuspendTimer);
    audioFeedbackSuspendTimer = null;
  }
  if (audioFeedbackCtx) {
    try { audioFeedbackCtx.close().catch(() => {}); } catch (e) {}
    audioFeedbackCtx = null;
  }
}

function getAudioFeedbackContext() {
  if (!audioFeedbackCtx || audioFeedbackCtx.state === 'closed') {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      audioFeedbackCtx = new AudioCtx();
    }
  }
  if (audioFeedbackCtx && audioFeedbackCtx.state === 'suspended') {
    audioFeedbackCtx.resume().catch(() => {});
  }
  scheduleAudioFeedbackSuspend();
  return audioFeedbackCtx;
}

/**
 * Reproduz sons sutis e modernos de feedback acústico (Discord-style)
 * @param {'mute' | 'unmute' | 'ptt-start' | 'ptt-end'} type 
 */
function playMicFeedbackSound(type) {
  if (!state.soundFeedbackEnabled || state.isDeafened) return;

  try {
    const ctx = getAudioFeedbackContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const masterGain = ctx.createGain();
    masterGain.connect(ctx.destination);

    if (type === 'mute') {
      // Tom duplo descendente suave (540Hz -> 380Hz)
      masterGain.gain.setValueAtTime(0.24, now);
      masterGain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(540, now);
      osc.frequency.setValueAtTime(540, now + 0.06);
      osc.frequency.setValueAtTime(380, now + 0.07);
      osc.connect(masterGain);

      osc.start(now);
      osc.stop(now + 0.18);
    } else if (type === 'unmute') {
      // Tom duplo ascendente alegre (380Hz -> 580Hz)
      masterGain.gain.setValueAtTime(0.24, now);
      masterGain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(380, now);
      osc.frequency.setValueAtTime(380, now + 0.06);
      osc.frequency.setValueAtTime(580, now + 0.07);
      osc.connect(masterGain);

      osc.start(now);
      osc.stop(now + 0.18);
    } else if (type === 'ptt-start') {
      // Beep curto e nítido de ativação do Push to Talk (780Hz, 38 milissegundos)
      masterGain.gain.setValueAtTime(0.2, now);
      masterGain.gain.exponentialRampToValueAtTime(0.001, now + 0.04);

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(780, now);
      osc.connect(masterGain);

      osc.start(now);
      osc.stop(now + 0.04);
    } else if (type === 'ptt-end') {
      // Beep sutil de liberação do Push to Talk (520Hz, 28 milissegundos)
      masterGain.gain.setValueAtTime(0.15, now);
      masterGain.gain.exponentialRampToValueAtTime(0.001, now + 0.03);

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(520, now);
      osc.connect(masterGain);

      osc.start(now);
      osc.stop(now + 0.03);
    }
  } catch (err) {
    // Falha silenciosa se áudio não permitido pelo navegador
  }
}

// ============================================================================
// EFEITOS SONOROS DE DADOS DE RPG (Web Audio API Synthesizer)
// ============================================================================
function playDiceSound(isCritical = false) {
  if (state.isDeafened) return;
  try {
    const ctx = getAudioFeedbackContext();
    if (!ctx) return;

    // Simula o chocalho de dados rolando na mesa com ruído modulado
    const bufferSize = ctx.sampleRate * 0.25;
    const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.05));
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(isCritical ? 1200 : 800, ctx.currentTime);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.3, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.25);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    noise.start();

    // Se for um acerto crítico (20 natural), toca um acorde de triunfo
    if (isCritical) {
      setTimeout(() => {
        const osc = ctx.createOscillator();
        const oscGain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(523.25, ctx.currentTime); // C5
        osc.frequency.exponentialRampToValueAtTime(659.25, ctx.currentTime + 0.15); // E5
        oscGain.gain.setValueAtTime(0.2, ctx.currentTime);
        oscGain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.4);
        osc.connect(oscGain);
        oscGain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.4);
      }, 120);
    }
  } catch (err) {
    // Web Audio silencioso se bloqueado
  }
}

// ============================================================================
// EFEITOS SONOROS DE PRESENÇA (Entrada e Saída da Conversa)
// ============================================================================
function playPresenceSound(type = 'join') {
  if (!state.soundFeedbackEnabled || state.isDeafened) return;
  try {
    const ctx = getAudioFeedbackContext();
    if (!ctx) return;
    const now = ctx.currentTime;

    if (type === 'join') {
      // Notificação de entrada: acorde ascendente harmônico e agradável (estilo Discord)
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(440, now); // A4
      osc.frequency.setValueAtTime(554.37, now + 0.1); // C#5
      osc.frequency.setValueAtTime(659.25, now + 0.2); // E5

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.18, now + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.42);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now);
      osc.stop(now + 0.43);
    } else {
      // Notificação de saída: tom descendente suave
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(659.25, now); // E5
      osc.frequency.setValueAtTime(554.37, now + 0.1); // C#5
      osc.frequency.setValueAtTime(440, now + 0.2); // A4

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.16, now + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.42);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now);
      osc.stop(now + 0.43);
    }
  } catch (err) {
    // Ignora se áudio estiver desabilitado pelo navegador
  }
}

function showPresenceToast(message, type = 'join') {
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) return;
  const kind = type === 'leave' ? 'leave' : 'join';

  // No Desktop (Windows), usa janela flutuante semitransparente no canto (funciona até minimizado/na bandeja ou em jogos)
  if (window.electronAPI && typeof window.electronAPI.showPresenceOverlay === 'function') {
    window.electronAPI.showPresenceOverlay({ message: cleanMsg, type: kind });
    return;
  }

  // Fallback para Web/PWA no canto inferior direito
  const container = document.getElementById('presence-toast');
  if (!container) return;
  container.classList.remove('hidden');

  while (container.children.length >= 4) {
    container.firstElementChild?.remove();
  }

  const item = document.createElement('div');
  item.className = `presence-toast-item ${kind}`;
  const dot = document.createElement('span');
  dot.className = 'presence-toast-dot';
  dot.innerHTML = kind === 'join'
    ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg>'
    : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>';
  const text = document.createElement('span');
  text.className = 'presence-toast-text';
  text.textContent = cleanMsg;

  item.append(dot, text);
  container.appendChild(item);

  requestAnimationFrame(() => {
    requestAnimationFrame(() => item.classList.add('show'));
  });

  setTimeout(() => {
    item.classList.remove('show');
    item.classList.add('hide');
    setTimeout(() => {
      item.remove();
      if (container.children.length === 0) {
        container.classList.add('hidden');
      }
    }, 260);
  }, 3000);
}

function showNoAudioWarning(msg) {
  const banner = document.getElementById('no-audio-warning-banner');
  const text = document.getElementById('no-audio-warning-text');
  if (banner && text) {
    if (msg) text.textContent = msg;
    banner.classList.remove('hidden');
  }
}


// ============================================================================
// GERADOR DE NOMES DE SALA DE RPG
// ============================================================================
const RPG_PREFIXES = ['taverna', 'masmorra', 'torre', 'gruta', 'floresta', 'castelo', 'abismo', 'pantano'];
const RPG_SUFFIXES = ['do-dragao', 'do-grifo', 'arcana', 'esquecida', 'do-lobo', 'sombria', 'do-bardo', 'estelar'];

function generateRpgRoomName() {
  const p = RPG_PREFIXES[Math.floor(Math.random() * RPG_PREFIXES.length)];
  const s = RPG_SUFFIXES[Math.floor(Math.random() * RPG_SUFFIXES.length)];
  const num = Math.floor(100 + Math.random() * 900);
  return `${p}-${s}-${num}`;
}

// ============================================================================
// INICIALIZAÇÃO DA INTERFACE (Isolamento de Falhas e Resiliência Total)
// ============================================================================
const roomChat = new RoomChat(() => state.webrtc);
const observerChat = new ObserverChat(() => state.webrtc);
// Sussurro: seletor "Sussurrar para" no painel dos observadores
observerChat.getPlayers = () => state.webrtc
  ? [...state.webrtc.peers.values()]
      .filter(p => !p.peerInfo?.observer && !p.peerInfo?.adminMonitor)
      .map(p => ({ peerId: p.peerId, name: p.peerInfo?.name || 'Aventureiro' }))
  : [];
observerChat.getActiveWhisper = () => state.webrtc ? [...state.webrtc.whisperTargets] : [];
observerChat.onWhisperChange = (ids) => {
  if (!state.webrtc) return;
  const wanted = ids || [];
  const active = state.webrtc.setWhisperTargets(wanted);
  observerChat.refreshWhisperOptions();
  if (wanted.length === 0) return;
  const names = active
    .map(id => observerChat.getPlayers().find(p => p.peerId === id)?.name)
    .filter(Boolean);
  if (active.length < wanted.length) {
    showLayoutNotification('🎙 Não foi possível sussurrar para um dos jogadores. Tente de novo.');
  } else {
    showLayoutNotification(`🎙 Você está sussurrando só para: ${names.join(', ')}.`);
  }
};

// Configurações de desktop (Iniciar com o Windows / Minimizar para a bandeja) + pergunta única de inicialização
const KEY_AUTOSTART_ASKED = 'tavern_autostart_asked';
const KEY_MINIMIZE_TRAY = 'tavern_minimize_to_tray';

async function setupDesktopSettings() {
  const api = window.electronAPI;
  if (!api || typeof api.getDesktopSettings !== 'function') return;
  const toggleLogin = document.getElementById('toggle-open-at-login');
  const toggleTray = document.getElementById('toggle-minimize-to-tray');

  let settings = { openAtLogin: false, minimizeToTray: true };
  try { settings = await api.getDesktopSettings(); } catch (e) {}

  // Minimizar para a bandeja: preferência salva localmente e reenviada a cada abertura
  const savedTray = StorageService.get(KEY_MINIMIZE_TRAY, null);
  const trayOn = savedTray === null ? settings.minimizeToTray !== false : savedTray === 'true';
  if (typeof api.setMinimizeToTray === 'function') api.setMinimizeToTray(trayOn);
  if (toggleTray) {
    toggleTray.checked = trayOn;
    toggleTray.addEventListener('change', () => {
      StorageService.set(KEY_MINIMIZE_TRAY, toggleTray.checked ? 'true' : 'false');
      api.setMinimizeToTray(toggleTray.checked);
    });
  }

  if (toggleLogin) {
    toggleLogin.checked = !!settings.openAtLogin;
    toggleLogin.addEventListener('change', async () => {
      const desired = !!toggleLogin.checked;
      StorageService.set(KEY_AUTOSTART_ASKED, 'true');
      toggleLogin.disabled = true;
      try {
        const res = await api.setOpenAtLogin(desired);
        if (res && typeof res.openAtLogin === 'boolean') {
          toggleLogin.checked = res.openAtLogin;
        }
        if (desired && res && res.openAtLogin === false) {
          showLayoutNotification('⚠️ Não foi possível ativar a inicialização automática com o Windows.');
        }
      } catch (e) {
        toggleLogin.checked = !desired;
      } finally {
        toggleLogin.disabled = false;
      }
    });
  }

  // Pergunta UMA vez se a pessoa quer iniciar o Sussurro com o Windows
  if (api.platform === 'win32' && !settings.openAtLogin && StorageService.get(KEY_AUTOSTART_ASKED, null) !== 'true') {
    setTimeout(() => showAutostartPrompt(api, toggleLogin), 1500);
  }
}

function showAutostartPrompt(api, toggleLogin) {
  if (document.getElementById('autostart-prompt')) return;
  const overlay = document.createElement('div');
  overlay.id = 'autostart-prompt';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:3000;display:flex;align-items:center;justify-content:center;padding:16px;';
  overlay.innerHTML = `
    <div style="background:linear-gradient(155deg, #16181d 0%, #111216 100%);border:1px solid rgba(56,189,248,0.34);border-radius:18px;max-width:390px;width:100%;padding:22px;box-shadow:0 24px 60px rgba(0,0,0,0.8), 0 0 36px rgba(56,189,248,0.14);">
      <div style="font-size:16px;font-weight:800;color:#ffffff;margin-bottom:8px;">Iniciar o Sussurro com o Windows?</div>
      <div style="font-size:13px;color:var(--text-muted,#94a3b8);line-height:1.5;margin-bottom:18px;">Assim o app já fica aberto quando você liga o computador, pronto para entrar nas chamadas.</div>
      <div style="display:flex;gap:8px;justify-content:flex-end;">
        <button type="button" class="btn btn-secondary" id="autostart-no">Agora não</button>
        <button type="button" class="btn btn-primary" id="autostart-yes">Sim, iniciar</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => { StorageService.set(KEY_AUTOSTART_ASKED, 'true'); overlay.remove(); };
  bindBackdropClose(overlay, close);
  overlay.querySelector('#autostart-yes').onclick = async () => {
    const res = await api.setOpenAtLogin(true).catch(() => null);
    const active = res && typeof res.openAtLogin === 'boolean' ? res.openAtLogin : true;
    if (toggleLogin) toggleLogin.checked = active;
    close();
    showLayoutNotification(
      active
        ? '✅ O Sussurro vai iniciar junto com o Windows. Dá para mudar em Configurações > Geral.'
        : '⚠️ Não foi possível ativar a inicialização automática com o Windows.'
    );
  };
  overlay.querySelector('#autostart-no').onclick = () => {
    close();
    showLayoutNotification('Tudo bem! Se mudar de ideia, ative em Configurações > Geral > Iniciar com o Windows.');
  };
}

function setupHayfaPcMode() {
  const toggle = document.getElementById('toggle-hayfa-pc-mode');
  const apply = (on) => {
    state.hayfaPcMode = !!on;
    document.body.classList.toggle('hayfa-mode', !!on);
    try { videoEffects.updateConfig({ hayfaPcMode: !!on }); } catch (e) {}
    if (on) {
      try { spotlightEffects?.stop?.(); } catch (e) {}
    }
    try { applyFiltersAndAvatarVisuals(); } catch (e) {}
    if (state.webrtc && typeof state.webrtc.setHayfaPcMode === 'function') {
      state.webrtc.setHayfaPcMode(!!on);
    }
  };
  apply(state.hayfaPcMode);
  if (toggle) {
    toggle.checked = !!state.hayfaPcMode;
    toggle.addEventListener('change', () => {
      StorageService.set(STORAGE_KEYS.HAYFA_PC_MODE, toggle.checked ? 'true' : 'false');
      apply(toggle.checked);
    });
  }

  const audioPrioToggle = document.getElementById('toggle-audio-priority-mode');
  if (audioPrioToggle) {
    audioPrioToggle.checked = !!state.audioPriorityMode;
    audioPrioToggle.addEventListener('change', () => {
      const enabled = !!audioPrioToggle.checked;
      state.audioPriorityMode = enabled;
      StorageService.set(STORAGE_KEYS.AUDIO_PRIORITY_MODE, enabled ? 'true' : 'false');
      if (state.webrtc && typeof state.webrtc.setAudioPriorityMode === 'function') {
        state.webrtc.setAudioPriorityMode(enabled);
      }
    });
  }
}

function triggerMobileHaptic(kind, options = {}) {
  try {
    const info = getSettingsPlatformInfo();
    if (!info.isMobile) return;
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;

    if (kind === 'presence') {
      if (!state.mobileVibratePresence) return;
      navigator.vibrate(options.event === 'leave' ? [14, 30, 14] : 22);
      return;
    }
    if (kind === 'ptt') {
      if (!state.mobileVibratePtt) return;
      navigator.vibrate(18);
      return;
    }
    if (kind === 'dice') {
      if (!state.mobileVibrateDice) return;
      navigator.vibrate(options.critical ? [20, 32, 22, 32, 38] : [16, 26, 20]);
    }
  } catch (e) {}
}

function applyMobileAudioOnlyMode(enabled, options = {}) {
  const next = !!enabled;
  const changed = (state.mobileAudioOnlyMode !== next);
  state.mobileAudioOnlyMode = next;
  StorageService.set(STORAGE_KEYS.MOBILE_AUDIO_ONLY, next ? 'true' : 'false');

  const toggle = document.getElementById('toggle-mobile-audio-only');
  if (toggle) toggle.checked = next;

  if (state.webrtc) {
    if (typeof state.webrtc.setAudioOnlyDataSaver === 'function') {
      state.webrtc.setAudioOnlyDataSaver(next);
    }
    if (state.webrtc.peers) {
      for (const [peerId, peerObj] of state.webrtc.peers.entries()) {
        if (!peerObj || peerObj.peerInfo?.observer) continue;
        if (next) {
          removeScreenTile(peerId);
        } else if (peerObj.remoteScreenStream) {
          const hasLiveScreen = peerObj.remoteScreenStream.getTracks?.().some(t => t.readyState === 'live');
          if (hasLiveScreen) {
            addOrUpdateScreenTile(peerId, peerObj.peerInfo || peerTileCache.get(peerId) || {}, peerObj.remoteScreenStream);
          }
        }
        if (peerObj.remoteStream) {
          addOrUpdatePeerTile(peerId, peerObj.peerInfo || peerTileCache.get(peerId) || {}, peerObj.remoteStream);
        }
        updatePeerScreenReopenUI(peerId);
      }
      updateParticipantCount();
    }
  }

  if (options.notify && changed) {
    showLayoutNotification(
      next
        ? '📶 Modo Economia de Dados ativado (Somente Áudio): câmeras e telas remotas pausadas.'
        : '🎥 Modo Somente Áudio desativado: câmeras e transmissões de tela restauradas.'
    );
  }
}

async function initApp() {
  const initModules = [
    { name: 'setupElectronTitlebar', fn: setupElectronTitlebar },
    { name: 'setupPwaAndOfflineSupport', fn: setupPwaAndOfflineSupport },
    { name: 'setupMobileDataNetworkMonitor', fn: setupMobileDataNetworkMonitor },
    { name: 'setupLobbyInputs', fn: setupLobbyInputs },
    { name: 'setupSettingsModal', fn: setupSettingsModal },
    { name: 'setupHayfaPcMode', fn: setupHayfaPcMode },
    { name: 'roomChat', fn: () => roomChat.build() },
    { name: 'observerChat', fn: () => observerChat.build() },
    { name: 'setupDesktopSettings', fn: () => { setupDesktopSettings(); } },
    { name: 'setupScreenShareModal', fn: setupScreenShareModal },
    { name: 'setupDiceRoller', fn: setupDiceRoller },
    { name: 'setupCallControls', fn: setupCallControls },
    { name: 'setupMobilePushToTalk', fn: setupMobilePushToTalk },
    { name: 'setupLayoutSelector', fn: setupLayoutSelector },
    { name: 'setupKeyboardShortcuts', fn: setupKeyboardShortcuts },
    { name: 'setupTileContextMenu', fn: setupTileContextMenu },
    { name: 'setupGlobalDismissHandlers', fn: setupGlobalDismissHandlers },
    { name: 'setupBrowserConsoleLockdown', fn: setupBrowserConsoleLockdown },
    { name: 'setupDuplicateSessionCallModal', fn: setupDuplicateSessionCallModal },
    { name: 'setupTelemetryErrorCapture', fn: setupTelemetryErrorCapture },
    { name: 'setupAdminPanelUI', fn: setupAdminPanelUI },
    { name: 'applyGridLayout', fn: () => applyGridLayout(state.currentLayout) },
    { name: 'applyFiltersAndAvatarVisuals', fn: applyFiltersAndAvatarVisuals }
  ];

  if (!isAdminStandaloneWindow()) {
    syncAdminDevToolsAccessWithDesktop(null).catch(() => {});
  }

  for (const mod of initModules) {
    try {
      mod.fn();
    } catch (err) {
      console.error(`[Init] Falha tratada no módulo ${mod.name}:`, err);
    }
  }

  const lobbyEl = document.getElementById('lobby-screen');
  if (lobbyEl) lobbyEl.scrollTop = 0;

  try {
    await enumerateDevices();
  } catch (e) {
    console.warn('[Init] Erro ao enumerar dispositivos:', e);
  }

  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', async () => {
      console.log('[Media] Dispositivos de áudio/vídeo alterados no sistema.');
      await enumerateDevices().catch(() => {});
    });
  }

  if (initDesktopGoogleAuthBridge()) {
    window.__APP_INITIALIZED__ = true;
    return;
  }

  setupAuthLifecycle();

  watchMicPermissionRecovery();
  if (!isAdminStandaloneWindow()) {
    await setupIncomingInviteHandling().catch((err) => {
      console.warn('[Invite] Erro ao verificar convite pendente:', err);
    });
  }

  window.__APP_INITIALIZED__ = true;
  const btnJoin = document.getElementById('btn-join-room');
  if (btnJoin) btnJoin.dataset.ready = 'true';
}

// ============================================================================
// INTEGRAÇÃO COM ELECTRON (Window Controls)
// ============================================================================
function setupElectronTitlebar() {
  const isElectron = !!(window.electronAPI && window.electronAPI.isElectron);
  const titlebar = document.getElementById('custom-titlebar');
  const windowControls = document.getElementById('window-controls');

  if (isElectron) {
    document.documentElement.classList.add('is-electron');
    if (titlebar) titlebar.classList.remove('hidden');
    const btnMin = document.getElementById('btn-window-minimize');
    const btnMax = document.getElementById('btn-window-maximize');
    const btnClose = document.getElementById('btn-window-close');
    if (btnMin) btnMin.onclick = () => window.electronAPI && window.electronAPI.minimize && window.electronAPI.minimize();
    if (btnMax) btnMax.onclick = () => window.electronAPI && window.electronAPI.maximize && window.electronAPI.maximize();
    if (btnClose) btnClose.onclick = () => window.electronAPI && window.electronAPI.close && window.electronAPI.close();

    // Notificações de Atualização Automática via GitHub Releases
    if (typeof window.electronAPI.onUpdateAvailable === 'function') {
      window.electronAPI.onUpdateAvailable((info) => {
        showLayoutNotification(`📦 Nova versão v${info?.version || ''} detectada no GitHub! Baixando atualização em segundo plano...`);
      });
    }

    if (typeof window.electronAPI.onUpdateProgress === 'function') {
      let lastProgressToast = 0;
      window.electronAPI.onUpdateProgress((progress) => {
        const now = Date.now();
        // Atualiza a cada 3 segundos ou quando atingir 100% para não inundar a tela
        if (now - lastProgressToast > 3000 || progress.percent >= 99) {
          lastProgressToast = now;
          const mbDownloaded = (progress.transferred / 1048576).toFixed(1);
          const mbTotal = (progress.total / 1048576).toFixed(1);
          showLayoutNotification(`⬇️ Baixando atualização: ${Math.round(progress.percent)}% (${mbDownloaded}MB / ${mbTotal}MB)...`);
        }
      });
    }

    if (typeof window.electronAPI.onUpdateDownloaded === 'function') {
      window.electronAPI.onUpdateDownloaded((info) => {
        if (info && info.inTray && !state.isInCall && typeof window.electronAPI.restartAndInstallUpdate === 'function') {
          window.electronAPI.restartAndInstallUpdate({ reopenInTray: true });
          return;
        }
        // Exibe a janela modal bonita com cantos redondos no estilo do app
        showAppUpdateReadyModal(info?.version);
      });
    }

    if (typeof window.electronAPI.onUpdateError === 'function') {
      window.electronAPI.onUpdateError((err) => {
        console.warn('[AutoUpdater UI] Erro:', err);
      });
    }

    if (!isAdminStandaloneWindow() && typeof window.electronAPI.getAppVersion === 'function') {
      window.electronAPI.getAppVersion().then((info) => {
        if (info && info.isWindowsStore) {
          const installedVer = info.version || APP_VERSION;
          setTimeout(() => {
            checkWindowsStoreUpdateOnStartup(installedVer);
          }, 2000);
          setInterval(() => {
            if (!state.isInCall) {
              checkWindowsStoreUpdateOnStartup(installedVer, { silentBackgroundOnly: true });
            }
          }, 20 * 60 * 1000);
        }
      }).catch(() => {});
    }

    if (typeof window.electronAPI.onAlwaysOnTopChanged === 'function') {
      window.electronAPI.onAlwaysOnTopChanged((data) => {
        state.isWindowPinned = !!(data && data.pinned);
        updatePinWindowButtonUI();
      });
    }

    if (!isAdminStandaloneWindow() && typeof window.electronAPI.onAdminJoinRoomRequest === 'function') {
      window.electronAPI.onAdminJoinRoomRequest((payload) => {
        if (payload && payload.roomId) {
          enterAdminRoomMode(payload.roomId, {
            adminMonitor: !!payload.adminMonitor,
            meta: payload.meta || {}
          });
        }
      });
    }

    if (isAdminStandaloneWindow() && typeof window.electronAPI.onAdminWindowFocus === 'function') {
      window.electronAPI.onAdminWindowFocus((payload) => {
        if (state.authUser && state.isAdmin) {
          openAdminPanelModal(payload?.initialTab || null);
        }
      });
    }

    if (!isAdminStandaloneWindow() && typeof window.electronAPI.setWindowLayout === 'function') {
      let layoutRafId = null;
      let lastLayoutSignature = '';
      let lastMeasuredLobbyHeight = 560;

      const measureElementOuterHeight = (el) => {
        if (!el) return 0;
        const style = getComputedStyle(el);
        if (style.display === 'none') return 0;
        const mt = parseFloat(style.marginTop) || 0;
        const mb = parseFloat(style.marginBottom) || 0;
        return el.offsetHeight + mt + mb;
      };

      const computeIntrinsicLobbyHeight = () => {
        const card = document.querySelector('#lobby-screen .lobby-card');
        if (!card) return 560;
        const cardStyle = getComputedStyle(card);
        let h = (parseFloat(cardStyle.paddingTop) || 0) + (parseFloat(cardStyle.paddingBottom) || 0);
        for (const child of card.children) {
          if (child.classList.contains('lobby-card-glow') || child.classList.contains('hidden')) continue;
          h += measureElementOuterHeight(child);
        }
        return h;
      };

      const computeIntrinsicUserHomeHeight = () => {
        const card = document.querySelector('#user-home-screen .user-home-card');
        if (!card) return Math.max(560, lastMeasuredLobbyHeight || 560);
        const header = card.querySelector('.user-home-header');
        const nameEditor = card.querySelector('.user-home-name-editor');
        const body = card.querySelector('.user-home-body');
        const bottomBar = card.querySelector('.user-home-bottom-bar');

        let h = header ? header.offsetHeight : 0;
        if (nameEditor && !nameEditor.classList.contains('hidden')) {
          h += nameEditor.offsetHeight;
        }
        if (body) {
          const bodyStyle = getComputedStyle(body);
          const bodyPaddingY = (parseFloat(bodyStyle.paddingTop) || 0) + (parseFloat(bodyStyle.paddingBottom) || 0);
          const gap = parseFloat(bodyStyle.rowGap || bodyStyle.gap) || 10;
          let visibleSections = 0;
          let sectionsHeight = 0;
          for (const sec of body.children) {
            if (sec.classList.contains('hidden')) continue;
            const secStyle = getComputedStyle(sec);
            if (secStyle.display === 'none') continue;
            sectionsHeight += sec.offsetHeight;
            visibleSections++;
          }
          h += bodyPaddingY + sectionsHeight + (visibleSections > 1 ? gap * (visibleSections - 1) : 0);
        }
        h += bottomBar ? bottomBar.offsetHeight : 0;
        return Math.max(h, lastMeasuredLobbyHeight || 560);
      };

      const syncDesktopWindowLayout = () => {
        layoutRafId = null;
        const root = document.documentElement;
        const callScreen = document.getElementById('call-screen');
        const inCall = !!state.isInCall || (callScreen && !callScreen.classList.contains('hidden'));
        const settingsOpen = !document.getElementById('settings-modal')?.classList.contains('hidden');
        const adminOpen = !document.getElementById('admin-panel-modal')?.classList.contains('hidden');

        root.classList.toggle('in-call-mode', inCall);

        if (inCall) {
          root.classList.remove('desktop-compact-mode', 'desktop-friends-expanded');
          const sig = 'call';
          if (sig !== lastLayoutSignature) {
            lastLayoutSignature = sig;
            window.electronAPI.setWindowLayout({ mode: 'call' });
          }
          return;
        }

        if (settingsOpen || adminOpen) {
          root.classList.remove('desktop-compact-mode', 'desktop-friends-expanded');
          const sig = 'large-modal:1120x740';
          if (sig !== lastLayoutSignature) {
            lastLayoutSignature = sig;
            window.electronAPI.setWindowLayout({ mode: 'large-modal', width: 1120, height: 740 });
          }
          return;
        }

        root.classList.add('desktop-compact-mode');

        const lobbyScreen = document.getElementById('lobby-screen');
        const userHomeScreen = document.getElementById('user-home-screen');
        const isUserHomeVisible = !!(userHomeScreen && !userHomeScreen.classList.contains('hidden'));
        if (!isUserHomeVisible && lobbyScreen && !lobbyScreen.classList.contains('hidden')) {
          const measuredLobby = computeIntrinsicLobbyHeight();
          if (measuredLobby >= 460) {
            lastMeasuredLobbyHeight = Math.round(measuredLobby);
          }
        }
        const friendsExpanded = !!(isUserHomeVisible && state.friendsPanelOpen && StorageService.hasActiveAccount());
        root.classList.toggle('desktop-friends-expanded', friendsExpanded);

        const titlebarHeight = titlebar ? titlebar.offsetHeight || 32 : 32;
        const chromeFrameY = titlebarHeight + 2;

        let targetWidth = friendsExpanded ? 838 : 448;
        const minUserHomeCardHeight = Math.max(540, lastMeasuredLobbyHeight || 560);
        const cardIntrinsicHeight = isUserHomeVisible
          ? computeIntrinsicUserHomeHeight()
          : computeIntrinsicLobbyHeight();

        const minWindowHeight = isUserHomeVisible
          ? Math.max(420, Math.min(720, Math.ceil(minUserHomeCardHeight + chromeFrameY + (friendsExpanded ? 16 : 0))))
          : 340;

        let targetHeight = cardIntrinsicHeight + chromeFrameY + (friendsExpanded ? 16 : 0);
        if (friendsExpanded) {
          targetHeight = Math.max(targetHeight, 580);
        }
        targetHeight = Math.max(targetHeight, minWindowHeight);

        const visibleModals = [...document.querySelectorAll('.modal-backdrop:not(.hidden), .modal:not(.hidden)')]
          .filter((m) => m.id !== 'settings-modal' && m.id !== 'admin-panel-modal');
        if (visibleModals.length > 0) {
          const topModal = visibleModals[visibleModals.length - 1];
          const modalCard = topModal.querySelector('.update-ready-card, .screenshare-window, .global-error-card') || topModal.firstElementChild;
          if (modalCard) {
            const modalHeight = modalCard.scrollHeight + chromeFrameY + 24;
            targetHeight = Math.max(targetHeight, modalHeight);
          }
          if (topModal.id === 'screenshare-modal') {
            targetWidth = Math.max(targetWidth, 680);
          }
        }

        const clampedWidth = Math.max(412, Math.min(920, Math.ceil(targetWidth)));
        const clampedHeight = Math.max(minWindowHeight, Math.min(780, Math.ceil(targetHeight)));
        const compactScreenName = isUserHomeVisible ? 'user-home' : 'lobby';
        const sig = `compact:${compactScreenName}:${clampedWidth}x${clampedHeight}:min${minWindowHeight}:${friendsExpanded ? 1 : 0}`;
        if (sig !== lastLayoutSignature) {
          lastLayoutSignature = sig;
          window.electronAPI.setWindowLayout({
            mode: 'compact',
            screen: compactScreenName,
            friendsExpanded,
            width: clampedWidth,
            height: clampedHeight,
            minHeight: minWindowHeight
          });
        }
      };

      const scheduleDesktopLayoutSync = () => {
        if (layoutRafId !== null) return;
        layoutRafId = requestAnimationFrame(syncDesktopWindowLayout);
      };

      window.__syncDesktopWindowLayout = scheduleDesktopLayoutSync;

      const observer = new MutationObserver(() => scheduleDesktopLayoutSync());
      const observeTargets = [
        document.getElementById('lobby-screen'),
        document.getElementById('user-home-screen'),
        document.getElementById('call-screen'),
        document.getElementById('lobby-account-section'),
        document.getElementById('desktop-google-auth-panel'),
        document.getElementById('user-home-name-editor'),
        document.querySelector('#user-home-screen .user-home-body'),
        ...document.querySelectorAll('.modal-backdrop, .modal')
      ].filter(Boolean);

      observeTargets.forEach((target) => {
        const isContainer = target.classList?.contains('user-home-body') || target.id === 'lobby-account-section';
        observer.observe(target, {
          attributes: true,
          attributeFilter: ['class'],
          childList: isContainer,
          subtree: isContainer
        });
      });

      if (typeof ResizeObserver === 'function') {
        const resizeObs = new ResizeObserver(() => scheduleDesktopLayoutSync());
        document.querySelectorAll('.modal-backdrop .update-ready-card, #lobby-screen .lobby-card > *, #user-home-screen .user-home-body > *')
          .forEach((el) => resizeObs.observe(el));
      }

      document.documentElement.classList.add('desktop-compact-mode');
      scheduleDesktopLayoutSync();
    }
  } else {
    // No Navegador Web, Android ou PWA instalado, oculta completamente a barra de janela do topo
    document.documentElement.classList.remove('is-electron');
    if (titlebar) titlebar.classList.add('hidden');
    if (windowControls) windowControls.style.display = 'none';
  }
}

// ============================================================================
// CONTROLE DO LOBBY (LOGIN), PÁGINA DO USUÁRIO E MODAL + DE SALAS
// ============================================================================
let createRoomModalMode = 'temporary'; // 'temporary' | 'permanent' (editar o código NUNCA promove temporária para permanente)
let firebaseRoomsById = new Map();
let pendingDeletePermRoom = null;

function getFirebaseDbUrl() {
  const cfg = getStoredFirebaseConfig();
  return (cfg?.databaseURL || BUILTIN_FIREBASE_CONFIG.databaseURL || 'https://sussurro-4ef44-default-rtdb.firebaseio.com').replace(/\/$/, '');
}

function normalizeRoomSlug(rawInput) {
  const cleaned = String(rawInput || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  return cleaned;
}

function sanitizeTempRoomId(rawInput) {
  return String(rawInput || '')
    .trim()
    .replace(/[.#$\[\]/]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .slice(0, 48);
}

function setLobbyAuthNotice(message = '', type = 'info') {
  const notice = document.getElementById('lobby-auth-notice');
  if (!notice) return;
  notice.classList.remove('is-error', 'is-success', 'hidden');
  if (!message) {
    notice.textContent = '';
    notice.classList.add('hidden');
    return;
  }
  if (type === 'error') notice.classList.add('is-error');
  else if (type === 'success') notice.classList.add('is-success');
  notice.textContent = message;
}

function initDesktopGoogleAuthBridge() {
  try {
    const params = new URLSearchParams(window.location.search || '');
    if (params.get('desktop_google_auth') !== '1') return false;

    document.documentElement.classList.add('desktop-google-auth-only');

    const port = parseInt(params.get('port') || '0', 10);
    const nonce = String(params.get('nonce') || '').trim();
    const accountSection = document.getElementById('lobby-account-section');
    const desktopPanel = document.getElementById('desktop-google-auth-panel');
    const statusEl = document.getElementById('desktop-google-auth-status');
    const goBtn = document.getElementById('btn-desktop-google-auth-go');

    document.getElementById('btn-open-settings')?.classList.add('hidden');

    if (accountSection) accountSection.classList.add('hidden');
    if (desktopPanel) desktopPanel.classList.remove('hidden');
    showLoginScreen();

    if (!Number.isInteger(port) || port < 1024 || port > 65535 || nonce.length < 8) {
      if (statusEl) statusEl.textContent = 'Link de autenticação inválido. Feche esta aba e tente novamente pelo app no seu computador.';
      if (goBtn) goBtn.disabled = true;
      return true;
    }

    if (goBtn) {
      goBtn.addEventListener('click', async () => {
        goBtn.disabled = true;
        if (statusEl) statusEl.textContent = 'Abrindo janela do Google...';
        try {
          const { idToken, accessToken } = await loginAccountWithGooglePopup();
          if (statusEl) statusEl.textContent = 'Enviando autorização para o Sussurro Desktop...';
          const res = await fetch(`http://127.0.0.1:${port}/auth-callback`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nonce, idToken, accessToken })
          });
          if (!res.ok) throw new Error('Falha ao confirmar retorno no aplicativo.');
          if (statusEl) statusEl.textContent = '✅ Conta Google conectada! Você já pode fechar esta aba e voltar para o Sussurro RPG.';
          goBtn.classList.add('hidden');
        } catch (err) {
          goBtn.disabled = false;
          if (statusEl) statusEl.textContent = formatFirebaseAuthError(err);
        }
      });
    }
    return true;
  } catch (e) {
    return false;
  }
}

let lastAccountRoomsSyncAt = 0;
let isSyncingAccountRooms = false;

async function refreshAccountRoomsFromRtdb({ force = false } = {}) {
  const user = state.authUser;
  if (!user || !user.uid || !StorageService.hasActiveAccount()) return;
  if (isSyncingAccountRooms) return;
  if (!force && lastAccountRoomsSyncAt > 0 && (Date.now() - lastAccountRoomsSyncAt < 30000)) return;

  isSyncingAccountRooms = true;
  try {
    const remoteRes = await loadUserAccountDataFromRtdb(user).catch(() => ({ ok: false, data: null }));
    if (remoteRes && remoteRes.ok) {
      lastAccountRoomsSyncAt = Date.now();
      StorageService.applyRemoteAccountRooms(remoteRes.data);
      renderUserSavedRooms();
      updateCreateRoomModalModeUI();
    }
  } finally {
    isSyncingAccountRooms = false;
  }
}

let socialUnsub = null;
let friendsPresenceUnsub = null;
let activeDmUnsub = null;
let subscribedSocialUid = null;
let subscribedPresenceKey = '';
let seenInviteIds = new Set();
let seenRequestUids = new Set();
let seenDmAlertSignatures = new Map();
let pendingGoogleLoginFlow = false;

function getMySocialProfile() {
  return {
    accountUsername: state.accountUsername || state.accountHandle || state.userName || 'Aventureiro',
    accountHandle: state.accountHandle || normalizeUsernameHandle(state.accountUsername || ''),
    nickname: state.userName || state.accountUsername || 'Aventureiro'
  };
}

function cleanupSocialSubscriptions() {
  if (typeof socialUnsub === 'function') {
    try { socialUnsub(); } catch (e) {}
  }
  socialUnsub = null;
  if (typeof friendsPresenceUnsub === 'function') {
    try { friendsPresenceUnsub(); } catch (e) {}
  }
  friendsPresenceUnsub = null;
  if (typeof activeDmUnsub === 'function') {
    try { activeDmUnsub(); } catch (e) {}
  }
  activeDmUnsub = null;
  subscribedSocialUid = null;
  subscribedPresenceKey = '';
  seenInviteIds.clear();
  seenRequestUids.clear();
  seenDmAlertSignatures.clear();

  state.friends = [];
  state.friendUidSet = new Set();
  state.friendsPresence = {};
  state.incomingRequests = [];
  state.outgoingRequests = {};
  state.dmAlerts = {};
  state.incomingCallInvites = [];
  state.activeDmFriendUid = null;
  state.activeFriendRooms = [];
  updateFriendsUnreadBadge();
  renderFriendsPanel();
  renderFriendRooms();
}

function syncMyPresenceToRtdb() {
  if (!state.authUser || !state.authUser.uid || !StorageService.hasActiveAccount()) return;
  const hiddenAdminCall = !!state.isAdminMonitor;
  updateAccountPresence(state.authUser, {
    online: true,
    inCall: !!state.isInCall && !hiddenAdminCall,
    isPrivate: hiddenAdminCall ? false : !!state.currentRoomIsPrivate,
    roomId: (!hiddenAdminCall && state.currentRoomId) ? state.currentRoomId : null,
    roomName: (!hiddenAdminCall && state.currentRoomId) ? state.currentRoomId : null
  }).catch(() => {});
}

async function initSocialSubscriptionsForUser(user) {
  if (!user || !user.uid) return;
  if (subscribedSocialUid === user.uid && socialUnsub) return;

  cleanupSocialSubscriptions();
  subscribedSocialUid = user.uid;

  let initialInvitesLoaded = false;
  let initialRequestsLoaded = false;
  let initialAlertsLoaded = false;

  socialUnsub = await subscribeSocialState(user, getMySocialProfile(), {
    onFriendsChanged: async (list) => {
      state.friends = Array.isArray(list) ? list : [];
      state.friendUidSet = new Set(state.friends.map(f => f.uid).filter(Boolean));
      const nextKey = [...state.friendUidSet].sort().join(',');
      if (nextKey !== subscribedPresenceKey) {
        subscribedPresenceKey = nextKey;
        if (typeof friendsPresenceUnsub === 'function') {
          try { friendsPresenceUnsub(); } catch (e) {}
        }
        friendsPresenceUnsub = await subscribeFriendsPresence([...state.friendUidSet], (presMap) => {
          state.friendsPresence = presMap || {};
          renderFriendsPanel();
          updateDmHeaderStatus();
          renderInviteModalFriends();
          renderFriendRooms();
        });
      }
      renderFriendsPanel();
      renderInviteModalFriends();
      renderFriendRooms();
    },
    onOutgoingChanged: (outgoingObj) => {
      state.outgoingRequests = (outgoingObj && typeof outgoingObj === 'object') ? outgoingObj : {};
      renderFriendSearchResults();
    },
    onIncomingRequestsChanged: (list) => {
      const nextList = Array.isArray(list) ? list : [];
      if (initialRequestsLoaded) {
        for (const req of nextList) {
          if (req?.fromUid && !seenRequestUids.has(req.fromUid)) {
            showLayoutNotification(`👋 ${req.fromNickname || req.fromUsername || 'Alguém'} enviou um pedido de amizade!`);
          }
        }
      }
      seenRequestUids = new Set(nextList.map(r => r.fromUid).filter(Boolean));
      initialRequestsLoaded = true;
      state.incomingRequests = nextList;
      updateFriendsUnreadBadge();
      renderFriendsPanel();
      renderFriendSearchResults();
    },
    onDmAlertsChanged: (alertsObj) => {
      const nextAlerts = (alertsObj && typeof alertsObj === 'object') ? alertsObj : {};
      if (state.activeDmFriendUid && nextAlerts[state.activeDmFriendUid] && state.friendsPanelOpen) {
        clearDmAlert(user, state.activeDmFriendUid).catch(() => {});
        delete nextAlerts[state.activeDmFriendUid];
      }
      if (initialAlertsLoaded) {
        for (const [fromUid, alertInfo] of Object.entries(nextAlerts)) {
          const sig = alertInfo?.msgId || String(alertInfo?.updatedAt || '');
          if (sig && seenDmAlertSignatures.get(fromUid) !== sig && fromUid !== state.activeDmFriendUid) {
            showLayoutNotification(`💬 ${alertInfo.fromNickname || alertInfo.fromUsername || 'Amigo'}: ${alertInfo.preview || 'Nova mensagem privada'}`);
          }
        }
      }
      seenDmAlertSignatures = new Map(
        Object.entries(nextAlerts).map(([uid, info]) => [uid, info?.msgId || String(info?.updatedAt || '')])
      );
      initialAlertsLoaded = true;
      state.dmAlerts = nextAlerts;
      updateFriendsUnreadBadge();
      renderFriendsPanel();
    },
    onInvitesChanged: (invites) => {
      const nextInvites = Array.isArray(invites) ? invites : [];
      if (initialInvitesLoaded) {
        const fresh = nextInvites.find(inv => inv?.id && !seenInviteIds.has(inv.id) && (Date.now() - (inv.createdAt || 0) < 120000));
        if (fresh) {
          showLayoutNotification(`🔔 ${fresh.fromNickname || fresh.fromUsername || 'Amigo'} convidou você para ${fresh.isPrivate ? 'uma chamada privada' : `a sala ${fresh.roomName || fresh.roomId}`}!`);
          if (!state.isInCall) {
            showIncomingFriendCallInviteModal(fresh);
          }
        }
      }
      seenInviteIds = new Set(nextInvites.map(i => i.id).filter(Boolean));
      initialInvitesLoaded = true;
      state.incomingCallInvites = nextInvites;
      updateFriendsUnreadBadge();
      renderFriendsPanel();
    }
  });

  syncMyPresenceToRtdb();
}

function openChooseUsernameModal(user) {
  const modal = document.getElementById('choose-username-modal');
  const input = document.getElementById('input-choose-username');
  const errorEl = document.getElementById('choose-username-error');
  if (!modal || !input) return;

  if (errorEl) {
    errorEl.textContent = '';
    errorEl.classList.add('hidden');
  }
  const suggested = normalizeUsernameHandle(user?.displayName || (user?.email ? user.email.split('@')[0] : '') || '');
  input.value = suggested.length >= 3 ? suggested.slice(0, 20) : '';
  modal.classList.remove('hidden');
  setTimeout(() => {
    input.focus();
    input.select();
  }, 50);
}

function closeChooseUsernameModal() {
  document.getElementById('choose-username-modal')?.classList.add('hidden');
}

function setupAuthLifecycle() {
  let hadSignedInUser = false;
  subscribeAuthState(async (user) => {
    state.authReady = true;
    state.authUser = user || null;

    if (user && user.uid) {
      // Verifica antes de tudo se a conta foi excluída ou banida pela administração
      const banCheck = await checkUserModerationBan(user).catch(() => ({ blocked: false, info: null }));
      if (banCheck?.blocked) {
        state.isAdmin = false;
        state.adminSource = null;
        syncAdminDevToolsAccessWithDesktop(null).catch(() => {});
        cleanupUserModerationSubscription();
        cleanupSocialSubscriptions();
        StorageService.setActiveAccount(null);
        if (state.isInCall) leaveCall({ toLobby: true });
        await logoutAccount().catch(() => {});
        const reasonMsg = banCheck.info?.reason || 'Esta conta foi removida ou suspensa pela administração.';
        setLobbyAuthNotice(reasonMsg, 'error');
        showLoginScreen();
        showLayoutNotification(`🚫 ${reasonMsg}`, 7000);
        return;
      }

      hadSignedInUser = true;
      state.isGuestSession = false;
      StorageService.setActiveAccount(user);

      const fallbackName = (user.displayName || (user.email ? user.email.split('@')[0] : '') || 'Aventureiro').trim().slice(0, 24);
      state.userName = fallbackName || 'Aventureiro';
      state.accountUsername = null;
      state.accountHandle = null;
      state.usernameLocked = false;

      const prevUid = state.authUser?.uid;
      const prevWasAdmin = !!state.isAdmin;
      const prevAdminSource = state.adminSource || null;
      const [remoteRes, adminRes] = await Promise.all([
        loadUserAccountDataFromRtdb(user).catch(() => ({ ok: false, data: null })),
        checkUserAdminStatus(user).catch(() => ({ isAdmin: false, source: null, indeterminate: true }))
      ]);
      if (adminRes?.indeterminate && prevWasAdmin && prevUid === user.uid) {
        state.isAdmin = true;
        state.adminSource = prevAdminSource;
      } else {
        state.isAdmin = !!adminRes?.isAdmin;
        state.adminSource = adminRes?.source || null;
      }
      if (!adminRes?.indeterminate || !state.isAdmin) {
        syncAdminDevToolsAccessWithDesktop(state.isAdmin ? user : null).catch(() => {});
      }

      const remoteData = remoteRes?.ok ? remoteRes.data : null;
      if (remoteRes && remoteRes.ok) {
        lastAccountRoomsSyncAt = Date.now();
        StorageService.applyRemoteAccountRooms(remoteData);
      }

      const profile = (remoteData && typeof remoteData.profile === 'object') ? remoteData.profile : null;
      const providerId = profile?.provider || user.providerData?.[0]?.providerId || 'password';

      if (profile && profile.usernameLocked && profile.accountHandle) {
        state.accountUsername = String(profile.accountUsername || profile.accountHandle).trim();
        state.accountHandle = String(profile.accountHandle).trim().toLowerCase();
        state.usernameLocked = true;
      } else if (providerId !== 'google.com' && (profile?.usernameLower || profile?.username)) {
        // Migração automática para contas antigas de E-mail/Senha que já tinham @usuário
        const legacyRaw = profile.username || profile.usernameLower;
        try {
          const claimed = await claimFixedAccountUsername(user, legacyRaw, {
            nickname: profile.nickname || user.displayName || legacyRaw
          });
          state.accountUsername = claimed.username;
          state.accountHandle = claimed.handle;
          state.usernameLocked = true;
        } catch (e) {
          state.usernameLocked = false;
        }
      }

      const remoteNickname = profile?.nickname ? String(profile.nickname).trim().slice(0, 24) : '';
      const legacyName = profile?.username ? String(profile.username).trim().slice(0, 24) : '';
      state.userName = remoteNickname || fallbackName || legacyName || state.accountUsername || 'Aventureiro';
      StorageService.saveUsername(state.userName);

      if (!profile || !profile.uid) {
        syncUserProfileToRtdb(user, { provider: providerId, nickname: state.userName }).catch(() => {});
      }

      const remoteAvatarUrl = sanitizeCustomAvatarUrl(profile?.avatarUrl || '');
      if (remoteAvatarUrl) {
        if (state.customAvatar !== remoteAvatarUrl) {
          state.customAvatar = remoteAvatarUrl;
          StorageService.set(STORAGE_KEYS.CUSTOM_AVATAR, remoteAvatarUrl);
          if (state.webrtc) {
            state.webrtc.userInfo.customAvatar = remoteAvatarUrl;
            state.webrtc.broadcastAvatarViaDataChannel?.();
          }
        }
      } else if (profile && profile.uid && isRemoteHttpUrl(state.customAvatar)) {
        state.customAvatar = null;
        state.avatarPreset = null;
        try { safeStorage.removeItem(STORAGE_KEYS.CUSTOM_AVATAR); } catch (e) {}
        try { safeStorage.removeItem(STORAGE_KEYS.AVATAR_PRESET); } catch (e) {}
        if (state.webrtc) {
          state.webrtc.userInfo.customAvatar = null;
          state.webrtc.broadcastAvatarViaDataChannel?.();
        }
      } else if (typeof state.customAvatar === 'string' && state.customAvatar.startsWith('data:image/')) {
        const legacyDataUrl = state.customAvatar;
        (async () => {
          try {
            const rawRes = await fetch(legacyDataUrl);
            let uploadBlob = await rawRes.blob();
            if (!(uploadBlob.type === 'image/gif' && uploadBlob.size <= 220 * 1024) && uploadBlob.size > 160 * 1024) {
              const compressed = await compressAvatarToBudget(uploadBlob);
              uploadBlob = compressed.blob;
            }
            const up = await uploadUserAvatarToR2(user, uploadBlob);
            if (up?.uploaded && up.url && state.authUser?.uid === user.uid && state.customAvatar === legacyDataUrl) {
              state.customAvatar = up.url;
              StorageService.set(STORAGE_KEYS.CUSTOM_AVATAR, up.url);
              if (state.webrtc) {
                state.webrtc.userInfo.customAvatar = up.url;
                state.webrtc.broadcastAvatarViaDataChannel?.();
              }
              applyFiltersAndAvatarVisuals();
            }
          } catch (e) {}
        })();
      }

      initUserModerationSubscription(user).catch(() => {});
      promotePendingCameraCrashBreadcrumb();
      flushUserLogsToRtdb().catch(() => {});
      syncCurrentUserUsage({ force: false }).catch(() => {});
      startPeriodicUsageSync();
      if (state.isAdmin) {
        checkAdminUsageAlertsOnLogin(user).catch(() => {});
      } else {
        adminUiState.hasUsageAlert = false;
      }

      syncUserHomeProfileHeader();
      updateAvatarVisuals();
      renderUserSavedRooms();
      updateCreateRoomModalModeUI();

      if (isAdminStandaloneWindow()) {
        syncAdminStandaloneView();
        pendingGoogleLoginFlow = false;
        return;
      }

      if (!state.usernameLocked) {
        pendingGoogleLoginFlow = false;
        openChooseUsernameModal(user);
        return;
      }

      closeChooseUsernameModal();
      initSocialSubscriptionsForUser(user).catch(() => {});

      if (!state.isInCall) {
        showUserHomeScreen();
      }
      pendingGoogleLoginFlow = false;
    } else {
      pendingGoogleLoginFlow = false;
      lastAccountRoomsSyncAt = 0;
      stopPeriodicUsageSync();
      adminUiState.hasUsageAlert = false;
      state.isAdmin = false;
      state.adminSource = null;
      if (!isAdminStandaloneWindow()) {
        syncAdminDevToolsAccessWithDesktop(null).catch(() => {});
      }
      state.accountUsername = null;
      state.accountHandle = null;
      state.usernameLocked = false;
      closeChooseUsernameModal();
      if (!isAdminStandaloneWindow()) {
        closeAdminPanelModal();
      }
      setFriendsPanelOpen(false);
      cleanupUserModerationSubscription();
      cleanupSocialSubscriptions();
      StorageService.setActiveAccount(null);
      if (isAdminStandaloneWindow()) {
        syncAdminStandaloneView();
        return;
      }
      if (hadSignedInUser && !state.isGuestSession && !state.isInCall) {
        hadSignedInUser = false;
        showLoginScreen();
      }
      syncUserHomeProfileHeader();
      renderUserSavedRooms();
      updateCreateRoomModalModeUI();
    }
  }).catch((err) => {
    state.authReady = true;
    console.warn('[Auth] Falha ao iniciar observador de autenticação:', err);
  });
}

function showLoginScreen() {
  if (!state.isInCall) stopLobbyPreview();
  setFriendsPanelOpen(false);
  document.getElementById('call-screen')?.classList.add('hidden');
  document.getElementById('user-home-screen')?.classList.add('hidden');
  const lobbyScreen = document.getElementById('lobby-screen');
  if (lobbyScreen) {
    lobbyScreen.classList.remove('hidden');
    lobbyScreen.scrollTop = 0;
  }
  window.__syncDesktopWindowLayout?.();
}

function syncUserHomeProfileAvatar() {
  const avatarEl = document.getElementById('user-home-avatar-badge');
  const avatarLetterEl = document.getElementById('user-home-avatar-letter');
  const avatarImgEl = document.getElementById('user-home-avatar-img');
  const displayName = (state.userName || 'Aventureiro').trim() || 'Aventureiro';

  if (avatarLetterEl) {
    avatarLetterEl.textContent = displayName[0].toUpperCase();
  } else if (avatarEl && !avatarImgEl) {
    avatarEl.textContent = displayName[0].toUpperCase();
  }
  document.querySelectorAll('#avatar-presets-grid .avatar-preset-thumb.is-letter').forEach((el) => {
    el.textContent = displayName[0].toUpperCase();
  });

  if (avatarEl && avatarImgEl) {
    const customImg = state.customAvatar;
    if (customImg) {
      avatarEl.classList.add('has-custom-img');
      applyAvatarImgWithRetry(avatarImgEl, customImg, {
        onTempFallback: () => {
          avatarEl.classList.remove('has-custom-img');
        },
        onRestored: () => {
          avatarEl.classList.add('has-custom-img');
        }
      });
    } else {
      avatarEl.classList.remove('has-custom-img');
      applyAvatarImgWithRetry(avatarImgEl, '');
    }
  }
}

function syncUserHomeProfileHeader() {
  const nameEl = document.getElementById('user-home-display-name');
  const roleLabelEl = document.getElementById('user-home-role-label');
  const handleBadgeEl = document.getElementById('user-home-handle-badge');
  const accountBadgeEl = document.getElementById('user-home-account-badge');
  const friendsHandleEl = document.getElementById('friends-panel-my-handle');
  const addFriendHandleEl = document.getElementById('add-friend-my-handle');
  const btnFriends = document.getElementById('btn-user-home-friends');
  const btnAdmin = document.getElementById('btn-user-home-admin');
  const btnBackToLogin = document.getElementById('btn-back-to-login');
  const nameInput = document.getElementById('input-user-name');
  const btnOpenCreate = document.getElementById('btn-open-create-room-modal');
  const btnOpenCreateLabel = document.getElementById('btn-open-create-room-label');
  const hasAccount = StorageService.hasActiveAccount();

  const displayName = (state.userName || 'Aventureiro').trim() || 'Aventureiro';
  if (nameEl) nameEl.textContent = displayName;
  syncUserHomeProfileAvatar();
  if (nameInput && document.activeElement !== nameInput) nameInput.value = displayName;

  if (roleLabelEl) {
    const isMestre = state.userRole === 'mestre' && state.isMestreRoleUnlocked;
    roleLabelEl.textContent = isMestre ? '👑 Mestre (GM)' : 'Jogador';
    roleLabelEl.classList.toggle('is-mestre', isMestre);
    roleLabelEl.style.cursor = state.isMestreRoleUnlocked ? 'pointer' : 'default';
    roleLabelEl.title = state.isMestreRoleUnlocked ? 'Clique para alternar Jogador / Mestre' : '';
  }

  const formattedHandle = (state.accountUsername || state.accountHandle) ? `@${state.accountUsername || state.accountHandle}` : '';
  if (handleBadgeEl) {
    handleBadgeEl.textContent = formattedHandle;
    handleBadgeEl.classList.toggle('hidden', !hasAccount || !formattedHandle);
  }
  if (friendsHandleEl) {
    friendsHandleEl.textContent = formattedHandle || 'Conta conectada';
  }
  if (addFriendHandleEl) {
    addFriendHandleEl.textContent = formattedHandle || '@sem_usuario';
  }

  if (accountBadgeEl) {
    if (state.authUser && state.authUser.email) {
      accountBadgeEl.textContent = formattedHandle ? '' : `• ${state.authUser.email}`;
      accountBadgeEl.classList.toggle('hidden', !!formattedHandle);
      accountBadgeEl.title = `Conectado como ${state.authUser.email}`;
    } else if (state.authUser) {
      accountBadgeEl.textContent = '• Conta conectada';
      accountBadgeEl.classList.remove('hidden');
      accountBadgeEl.title = 'Conta Sussurro conectada';
    } else {
      accountBadgeEl.textContent = '• Visitante local';
      accountBadgeEl.classList.remove('hidden');
      accountBadgeEl.title = 'Sessão local sem conta conectada (sem salas salvas)';
    }
  }

  if (btnFriends) {
    btnFriends.classList.toggle('hidden', !hasAccount);
  }
  if (btnAdmin) {
    btnAdmin.classList.toggle('hidden', !(hasAccount && state.isAdmin));
    btnAdmin.classList.toggle('has-alert', !!(hasAccount && state.isAdmin && adminUiState.hasUsageAlert));
  }
  syncAdminCallButtons();
  if (btnOpenCreateLabel) {
    btnOpenCreateLabel.textContent = hasAccount ? 'Criar ou Entrar em Sala' : 'Entrar em Sala por Código';
  }
  if (btnOpenCreate) {
    const actionTitle = hasAccount ? 'Criar ou entrar em uma sala' : 'Entrar em uma sala por código';
    btnOpenCreate.title = actionTitle;
    btnOpenCreate.setAttribute('aria-label', actionTitle);
  }

  if (btnBackToLogin) {
    const label = state.authUser ? 'Sair da Conta' : 'Voltar para Login / Conta';
    btnBackToLogin.title = label;
    btnBackToLogin.setAttribute('aria-label', label);
  }
}

function showUserHomeScreen() {
  if (!state.isInCall) {
    stopLobbyPreview();
    state.inCallHomeOpen = false;
    document.documentElement.classList.remove('in-call-home-open');
    document.getElementById('call-screen')?.classList.add('hidden');
    document.getElementById('call-screen')?.classList.remove('is-minimized-for-home');
  }
  document.getElementById('lobby-screen')?.classList.add('hidden');
  const userHome = document.getElementById('user-home-screen');
  if (userHome) {
    if (!state.isInCall) {
      userHome.classList.remove('in-call-home-overlay', 'in-call-home-minimized');
    }
    userHome.classList.remove('hidden');
    userHome.scrollTop = 0;
  }
  syncUserHomeProfileHeader();
  syncInCallActiveBanner();
  renderUserSavedRooms();
  renderFriendRooms();
  if (StorageService.hasActiveAccount()) {
    refreshAccountRoomsFromRtdb();
    syncMyPresenceToRtdb();
  }
  fetchActiveRoomsFromFirebase();
  window.__syncDesktopWindowLayout?.();
}

function updatePrivateRoomBtnUI() {
  const btnTogglePrivate = document.getElementById('btn-toggle-private-room');
  const iconPrivateOpen = document.getElementById('icon-private-open');
  const iconPrivateClosed = document.getElementById('icon-private-closed');
  if (!btnTogglePrivate) return;
  const isPriv = !!state.isPrivateRoom;
  const label = isPriv ? 'Sala privada' : 'Sala aberta';
  btnTogglePrivate.classList.toggle('active', isPriv);
  btnTogglePrivate.setAttribute('aria-pressed', isPriv ? 'true' : 'false');
  btnTogglePrivate.setAttribute('data-tooltip', label);
  btnTogglePrivate.setAttribute('aria-label', label);
  if (iconPrivateOpen) iconPrivateOpen.classList.toggle('hidden', isPriv);
  if (iconPrivateClosed) iconPrivateClosed.classList.toggle('hidden', !isPriv);
}

function updateCreateRoomModalModeUI() {
  const modalTitle = document.getElementById('create-room-modal-title');
  const modalSub = document.getElementById('create-room-modal-sub');
  const btnTemp = document.getElementById('btn-create-mode-temp');
  const btnPerm = document.getElementById('btn-create-mode-perm');
  const permQuotaSub = document.getElementById('create-mode-perm-quota');
  const inputLabel = document.getElementById('create-room-input-label');
  const roomInput = document.getElementById('input-room-id');
  const modeHint = document.getElementById('create-room-mode-hint');
  const limitAlert = document.getElementById('create-room-limit-alert');
  const guestAlert = document.getElementById('create-room-guest-alert');
  const btnJoin = document.getElementById('btn-join-room');
  const btnJoinLabel = document.getElementById('btn-join-room-label');
  const btnCreateOnly = document.getElementById('btn-create-perm-only');
  const btnObserver = document.getElementById('btn-join-observer');

  const hasAccount = StorageService.hasActiveAccount();
  const ownedCount = StorageService.getOwnedPermanentRooms().length;
  const atLimit = hasAccount && ownedCount >= MAX_PERMANENT_ROOMS;
  const isPerm = createRoomModalMode === 'permanent';

  if (modalTitle) {
    modalTitle.textContent = hasAccount ? 'Criar ou Entrar em Sala' : 'Entrar em Sala por Código';
  }
  if (modalSub) {
    modalSub.textContent = hasAccount
      ? 'Escolha entre sala temporária ou permanente.'
      : 'Visitantes podem entrar por código (sala temporária) ou pelas Salas Públicas.';
  }

  if (btnTemp) {
    btnTemp.classList.toggle('active', !isPerm);
    btnTemp.setAttribute('aria-selected', !isPerm ? 'true' : 'false');
  }
  if (btnPerm) {
    btnPerm.classList.toggle('active', isPerm);
    btnPerm.setAttribute('aria-selected', isPerm ? 'true' : 'false');
  }
  if (permQuotaSub) {
    permQuotaSub.textContent = hasAccount ? `${ownedCount}/${MAX_PERMANENT_ROOMS} criadas` : 'Conta necessária';
  }
  if (inputLabel) {
    inputLabel.textContent = isPerm ? 'Nome ou Código da Sala Permanente' : 'Código ou ID da Sala Temporária';
  }
  if (roomInput) {
    roomInput.placeholder = isPerm ? 'Ex: Mesa de Sexta ou taverna-lurya' : 'Ex: taverna-do-dragao-482';
  }
  if (modeHint) {
    modeHint.textContent = isPerm
      ? 'Fica sempre salva na sua conta mesmo vazia, até você apagar. Limite de 2 por conta.'
      : (hasAccount
        ? 'Alterar o código acima mantém a sala como temporária.'
        : 'Digite o código da sala ou use um código aleatório (não fica salvo como visitante).');
  }

  const guestPermBlocked = isPerm && !hasAccount;
  const permBlocked = guestPermBlocked || (isPerm && atLimit);
  if (guestAlert) guestAlert.classList.toggle('hidden', !guestPermBlocked);
  if (limitAlert) limitAlert.classList.toggle('hidden', !(isPerm && atLimit));
  if (btnCreateOnly) {
    btnCreateOnly.classList.toggle('hidden', !isPerm || !hasAccount);
    btnCreateOnly.disabled = permBlocked;
  }
  if (btnJoinLabel) {
    btnJoinLabel.textContent = isPerm ? 'Criar Permanente e Entrar' : 'Entrar na Sala';
  }
  if (btnJoin) btnJoin.disabled = permBlocked;
  if (btnObserver) btnObserver.disabled = permBlocked;
}

function openCreateRoomModal(options = {}) {
  const modal = document.getElementById('create-room-modal');
  const roomInput = document.getElementById('input-room-id');
  if (!modal) return;

  createRoomModalMode = options.mode === 'permanent' ? 'permanent' : 'temporary';
  state.isPrivateRoom = !!options.isPrivate;
  updatePrivateRoomBtnUI();

  if (roomInput) {
    roomInput.value = options.roomId || generateRpgRoomName();
  }

  updateCreateRoomModalModeUI();
  modal.classList.remove('hidden');
  if (roomInput) {
    setTimeout(() => {
      roomInput.focus();
      roomInput.select();
    }, 40);
  }
}

function closeCreateRoomModal() {
  document.getElementById('create-room-modal')?.classList.add('hidden');
}

async function createPermanentRoomInFirebase(roomId, displayName, isPrivate) {
  if (!StorageService.hasActiveAccount()) {
    throw new Error('ACCOUNT_REQUIRED');
  }
  const dbUrl = getFirebaseDbUrl();
  const ownerClientId = StorageService.getClientOwnerId();
  const owned = StorageService.getOwnedPermanentRooms();

  if (owned.length >= MAX_PERMANENT_ROOMS && !owned.some(r => r.id === roomId)) {
    throw new Error('LIMIT_REACHED');
  }

  // Verifica se já existe uma sala permanente com este ID pertencente a outro usuário
  const checkRes = await fetch(`${dbUrl}/rooms/${encodeURIComponent(roomId)}/meta.json`, { cache: 'no-store' });
  if (checkRes.ok) {
    const existingMeta = await checkRes.json().catch(() => null);
    const myUid = state.authUser?.uid || null;
    const isSameOwner = (existingMeta?.ownerUid && myUid && existingMeta.ownerUid === myUid)
      || (existingMeta?.ownerClientId && existingMeta.ownerClientId === ownerClientId);
    if (existingMeta && existingMeta.isPermanent === true && (existingMeta.ownerClientId || existingMeta.ownerUid) && !isSameOwner) {
      throw new Error('ALREADY_OWNED_BY_OTHER');
    }
  }

  const now = Date.now();
  const metaPayload = {
    isPermanent: true,
    isPrivate: !!isPrivate,
    name: displayName || roomId,
    ownerClientId,
    ownerUid: state.authUser?.uid || null,
    ownerHandle: state.accountHandle || null,
    ownerUsername: state.accountUsername || null,
    ownerName: state.userName || 'Aventureiro',
    moderators: {},
    createdAt: now,
    updatedAt: now
  };

  const idToken = state.authUser && typeof state.authUser.getIdToken === 'function'
    ? await state.authUser.getIdToken().catch(() => null)
    : null;
  const authSuffix = idToken ? `?auth=${encodeURIComponent(idToken)}` : '';

  const putRes = await fetch(`${dbUrl}/rooms/${encodeURIComponent(roomId)}/meta.json${authSuffix}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(metaPayload)
  });

  if (!putRes.ok) {
    throw new Error(`HTTP_${putRes.status}`);
  }

  StorageService.addOwnedPermanentRoom({
    id: roomId,
    name: metaPayload.name,
    isPrivate: !!isPrivate,
    ownerClientId,
    createdAt: now
  }, { skipRemoteSync: true });
  StorageService.saveRoom(roomId, {
    name: metaPayload.name,
    isPrivate: !!isPrivate,
    isPermanent: true,
    ownerClientId,
    createdAt: now
  });

  return metaPayload;
}

async function deletePermanentRoomInFirebase(roomId) {
  if (!roomId) return false;
  const dbUrl = getFirebaseDbUrl();
  const idToken = state.authUser && typeof state.authUser.getIdToken === 'function'
    ? await state.authUser.getIdToken().catch(() => null)
    : null;
  const authSuffix = idToken ? `?auth=${encodeURIComponent(idToken)}` : '';
  const delRes = await fetch(`${dbUrl}/rooms/${encodeURIComponent(roomId)}.json${authSuffix}`, {
    method: 'DELETE'
  });
  if (!delRes.ok) {
    throw new Error(`HTTP_${delRes.status}`);
  }
  StorageService.removeOwnedPermanentRoom(roomId, { skipRemoteSync: true });
  StorageService.deleteRoom(roomId);
  firebaseRoomsById.delete(roomId);
  roomMetaCache.delete(roomId);
  emptyTempRoomCache.delete(roomId);
  renderUnifiedRoomsList();
  fetchActiveRoomsFromFirebase({ force: true });
  return true;
}

function openConfirmDeleteRoomModal(room) {
  if (!room || !room.id) return;
  pendingDeletePermRoom = room;
  const modal = document.getElementById('confirm-delete-room-modal');
  const nameEl = document.getElementById('confirm-delete-room-name');
  if (nameEl) nameEl.textContent = room.name || room.id;
  modal?.classList.remove('hidden');
}

function closeConfirmDeleteRoomModal() {
  pendingDeletePermRoom = null;
  document.getElementById('confirm-delete-room-modal')?.classList.add('hidden');
}

function setupLobbyInputs() {
  const nameInput = document.getElementById('input-user-name');
  const tabLogin = document.getElementById('btn-auth-tab-login');
  const tabRegister = document.getElementById('btn-auth-tab-register');
  const panelLogin = document.getElementById('auth-panel-login');
  const panelRegister = document.getElementById('auth-panel-register');

  const authUsernameInput = document.getElementById('input-auth-username');
  const authPasswordInput = document.getElementById('input-auth-password');
  const regUsernameInput = document.getElementById('input-auth-register-username');
  const regEmailInput = document.getElementById('input-auth-register-email');
  const regPasswordInput = document.getElementById('input-auth-register-password');

  const btnAuthLogin = document.getElementById('btn-auth-login');
  const btnAuthRegister = document.getElementById('btn-auth-register');
  const btnAuthForgot = document.getElementById('btn-auth-forgot');
  const btnAuthGoogle = document.getElementById('btn-auth-google');
  const btnEnterUserPage = document.getElementById('btn-enter-user-page');

  const roomInput = document.getElementById('input-room-id');
  const btnGenerate = document.getElementById('btn-generate-room');
  const btnJoin = document.getElementById('btn-join-room');
  const btnJoinObserver = document.getElementById('btn-join-observer');
  const btnCreatePermOnly = document.getElementById('btn-create-perm-only');
  const roleJogador = document.getElementById('role-jogador');
  const roleMestre = document.getElementById('role-mestre');

  const switchAuthMode = (mode) => {
    const isReg = mode === 'register';
    tabLogin?.classList.toggle('active', !isReg);
    tabRegister?.classList.toggle('active', isReg);
    tabLogin?.setAttribute('aria-selected', !isReg ? 'true' : 'false');
    tabRegister?.setAttribute('aria-selected', isReg ? 'true' : 'false');
    panelLogin?.classList.toggle('hidden', isReg);
    panelRegister?.classList.toggle('hidden', !isReg);
    setLobbyAuthNotice('');
    if (isReg) {
      regUsernameInput?.focus();
    } else {
      authUsernameInput?.focus();
    }
  };

  if (tabLogin) tabLogin.addEventListener('click', () => switchAuthMode('login'));
  if (tabRegister) tabRegister.addEventListener('click', () => switchAuthMode('register'));

  document.querySelectorAll('.btn-toggle-pass').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-target');
      const input = targetId ? document.getElementById(targetId) : null;
      if (!input) return;
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      btn.classList.toggle('active', reveal);
    });
  });

  const setAuthBusy = (busy, labelBtn = null, busyText = '') => {
    [btnAuthLogin, btnAuthRegister, btnAuthGoogle, btnEnterUserPage].forEach((b) => {
      if (b) b.disabled = busy;
    });
    if (labelBtn) {
      const span = labelBtn.querySelector('span');
      if (busy) {
        if (!labelBtn.dataset.origLabel && span) labelBtn.dataset.origLabel = span.textContent;
        if (span && busyText) span.textContent = busyText;
      } else if (labelBtn.dataset.origLabel && span) {
        span.textContent = labelBtn.dataset.origLabel;
      }
    }
  };

  if (panelLogin) {
    panelLogin.addEventListener('submit', async (e) => {
      e.preventDefault();
      setLobbyAuthNotice('');
      setAuthBusy(true, btnAuthLogin, 'Entrando...');
      try {
        await loginAccountWithIdentifier({
          identifier: authUsernameInput ? authUsernameInput.value : '',
          password: authPasswordInput ? authPasswordInput.value : ''
        });
        if (authPasswordInput) authPasswordInput.value = '';
        showUserHomeScreen();
      } catch (err) {
        setLobbyAuthNotice(formatFirebaseAuthError(err), 'error');
      } finally {
        setAuthBusy(false, btnAuthLogin);
      }
    });
  }

  if (panelRegister) {
    panelRegister.addEventListener('submit', async (e) => {
      e.preventDefault();
      setLobbyAuthNotice('');
      setAuthBusy(true, btnAuthRegister, 'Criando conta...');
      try {
        const res = await registerAccountWithEmail({
          username: regUsernameInput ? regUsernameInput.value : '',
          email: regEmailInput ? regEmailInput.value : '',
          password: regPasswordInput ? regPasswordInput.value : ''
        });
        if (res) {
          state.accountUsername = res.username || state.accountUsername;
          state.accountHandle = res.handle || state.accountHandle;
          state.usernameLocked = true;
          state.userName = res.username || state.userName;
          StorageService.saveUsername(state.userName);
          syncUserHomeProfileHeader();
          updateAvatarVisuals();
        }
        showLayoutNotification(`🎉 Conta criada com sucesso! Bem-vindo(a), ${state.userName}.`);
      } catch (err) {
        setLobbyAuthNotice(formatFirebaseAuthError(err), 'error');
      } finally {
        setAuthBusy(false, btnAuthRegister);
      }
    });
  }

  if (btnAuthForgot) {
    btnAuthForgot.addEventListener('click', async () => {
      setLobbyAuthNotice('');
      const identifier = authUsernameInput ? authUsernameInput.value.trim() : '';
      try {
        const res = await sendAccountPasswordReset(identifier);
        setLobbyAuthNotice(`📧 Enviamos um e-mail de redefinição de senha para ${res.email}. Confira sua caixa de entrada ou spam.`, 'success');
      } catch (err) {
        setLobbyAuthNotice(formatFirebaseAuthError(err), 'error');
      }
    });
  }

  if (btnAuthGoogle) {
    btnAuthGoogle.addEventListener('click', async () => {
      setLobbyAuthNotice('');
      const isElectronFile = window.location.protocol === 'file:' && window.electronAPI && typeof window.electronAPI.startDesktopGoogleAuth === 'function';
      setAuthBusy(true, btnAuthGoogle, isElectronFile ? 'Aguardando navegador...' : 'Conectando...');
      pendingGoogleLoginFlow = true;
      try {
        if (isElectronFile) {
          setLobbyAuthNotice('Abrimos seu navegador para entrar com Google. Conclua por lá para voltar ao app.', 'info');
          const bridgeRes = await window.electronAPI.startDesktopGoogleAuth();
          if (!bridgeRes || !bridgeRes.ok) {
            if (bridgeRes?.error === 'timeout') {
              throw new Error('Tempo esgotado aguardando o login no navegador. Tente novamente.');
            }
            throw new Error('Não foi possível concluir o login Google pelo navegador. Você também pode entrar com Usuário, E-mail e Senha.');
          }
          await loginAccountWithGoogleTokens({
            idToken: bridgeRes.idToken,
            accessToken: bridgeRes.accessToken
          });
        } else {
          await loginAccountWithGooglePopup();
        }
        setLobbyAuthNotice('');
      } catch (err) {
        pendingGoogleLoginFlow = false;
        setLobbyAuthNotice(formatFirebaseAuthError(err), 'error');
      } finally {
        setAuthBusy(false, btnAuthGoogle);
      }
    });
  }

  if (btnEnterUserPage) {
    btnEnterUserPage.addEventListener('click', () => {
      setLobbyAuthNotice('');
      state.isGuestSession = true;
      lastAccountRoomsSyncAt = 0;
      state.accountUsername = null;
      state.accountHandle = null;
      state.usernameLocked = false;
      setFriendsPanelOpen(false);
      cleanupSocialSubscriptions();
      StorageService.setActiveAccount(null);
      const rawUser = authUsernameInput ? authUsernameInput.value.trim() : '';
      if (rawUser) {
        const cleanName = rawUser.includes('@') && !rawUser.startsWith('@')
          ? rawUser.split('@')[0]
          : rawUser.replace(/^@+/, '');
        const finalName = (cleanName || rawUser).slice(0, 24).trim();
        if (finalName) {
          state.userName = finalName;
          StorageService.saveUsername(state.userName);
          updateAvatarVisuals();
        }
      }
      showUserHomeScreen();
    });
  }

  // Controles da Página do Usuário
  const btnUserAvatar = document.getElementById('user-home-avatar-badge');
  if (btnUserAvatar) {
    btnUserAvatar.addEventListener('click', () => openSettingsModal('tab-filters', { focusSection: 'avatar' }));
  }

  const btnUserSettings = document.getElementById('btn-user-home-settings');
  if (btnUserSettings) {
    btnUserSettings.addEventListener('click', () => openSettingsModal('tab-devices'));
  }

  async function performAccountLogout() {
    if (state.isInCall) {
      leaveCall({ toLobby: false });
    }
    state.inCallHomeOpen = false;
    state.isGuestSession = false;
    lastAccountRoomsSyncAt = 0;
    setFriendsPanelOpen(false);
    if (state.authUser) {
      try {
        await updateAccountPresence(state.authUser, { online: false, inCall: false }).catch(() => {});
        cleanupSocialSubscriptions();
        await logoutAccount();
        setLobbyAuthNotice('Você saiu da sua conta.', 'info');
      } catch (err) {}
    } else {
      cleanupSocialSubscriptions();
    }
    StorageService.setActiveAccount(null);
    showLoginScreen();
  }

  function openConfirmLogoutModal() {
    const modal = document.getElementById('confirm-logout-modal');
    const descEl = document.getElementById('confirm-logout-desc');
    if (!modal) {
      performAccountLogout();
      return;
    }
    if (descEl) {
      const handle = state.accountUsername || state.accountHandle;
      const accountLabel = handle
        ? `@${handle}`
        : (state.authUser?.email || '');
      if (accountLabel) {
        descEl.innerHTML = `Tem certeza que deseja sair da conta <strong>${escapeHtml(accountLabel)}</strong>? Você precisará fazer login novamente para acessar suas salas salvas e amigos.`;
      } else {
        descEl.textContent = 'Tem certeza que deseja sair da sua conta? Você precisará fazer login novamente para acessar suas salas salvas e amigos.';
      }
    }
    modal.classList.remove('hidden');
  }

  function closeConfirmLogoutModal() {
    document.getElementById('confirm-logout-modal')?.classList.add('hidden');
  }

  const logoutModal = document.getElementById('confirm-logout-modal');
  const btnConfirmLogout = document.getElementById('btn-confirm-logout');
  const btnCancelLogout = document.getElementById('btn-cancel-logout');
  if (logoutModal) bindBackdropClose(logoutModal, closeConfirmLogoutModal);
  if (btnCancelLogout) btnCancelLogout.addEventListener('click', closeConfirmLogoutModal);
  if (btnConfirmLogout) {
    btnConfirmLogout.addEventListener('click', async () => {
      closeConfirmLogoutModal();
      await performAccountLogout();
    });
  }

  const btnBackToLogin = document.getElementById('btn-back-to-login');
  if (btnBackToLogin) {
    btnBackToLogin.addEventListener('click', async () => {
      if (state.authUser) {
        openConfirmLogoutModal();
        return;
      }
      await performAccountLogout();
    });
  }

  const btnEditName = document.getElementById('btn-edit-user-name');
  const nameEditor = document.getElementById('user-home-name-editor');
  const btnSaveUserName = document.getElementById('btn-save-user-name');
  if (nameInput) {
    nameInput.value = state.userName;
    nameInput.addEventListener('input', (e) => {
      state.userName = e.target.value.trim() || 'Aventureiro';
      StorageService.saveUsername(state.userName);
      syncUserHomeProfileHeader();
      updateAvatarVisuals();
    });
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (state.authUser) {
          updateAccountDisplayName(state.userName).catch(() => {});
        }
        nameEditor?.classList.add('hidden');
      }
    });
  }
  if (btnEditName && nameEditor) {
    btnEditName.addEventListener('click', () => {
      const opening = nameEditor.classList.toggle('hidden') === false;
      if (opening && nameInput) {
        nameInput.value = state.userName;
        nameInput.focus();
        nameInput.select();
      }
    });
  }
  if (btnSaveUserName && nameEditor) {
    btnSaveUserName.addEventListener('click', () => {
      if (nameInput) {
        state.userName = nameInput.value.trim() || 'Aventureiro';
        StorageService.saveUsername(state.userName);
        if (state.authUser) {
          updateAccountDisplayName(state.userName).catch(() => {});
        }
        syncUserHomeProfileHeader();
        updateAvatarVisuals();
      }
      nameEditor.classList.add('hidden');
    });
  }

  // Botão + na parte inferior da Página do Usuário
  const btnOpenCreateModal = document.getElementById('btn-open-create-room-modal');
  if (btnOpenCreateModal) {
    btnOpenCreateModal.addEventListener('click', () => openCreateRoomModal({ mode: 'temporary' }));
  }

  // Controles do Modal de Criar / Entrar em Sala (+)
  const createModal = document.getElementById('create-room-modal');
  const btnCloseCreate = document.getElementById('btn-close-create-room-modal');
  const btnCancelCreate = document.getElementById('btn-cancel-create-room');
  if (createModal) bindBackdropClose(createModal, closeCreateRoomModal);
  if (btnCloseCreate) btnCloseCreate.addEventListener('click', closeCreateRoomModal);
  if (btnCancelCreate) btnCancelCreate.addEventListener('click', closeCreateRoomModal);

  const btnModeTemp = document.getElementById('btn-create-mode-temp');
  const btnModePerm = document.getElementById('btn-create-mode-perm');
  if (btnModeTemp) {
    btnModeTemp.addEventListener('click', () => {
      createRoomModalMode = 'temporary';
      if (roomInput && !roomInput.value.trim()) {
        roomInput.value = generateRpgRoomName();
      }
      updateCreateRoomModalModeUI();
    });
  }
  if (btnModePerm) {
    btnModePerm.addEventListener('click', () => {
      createRoomModalMode = 'permanent';
      updateCreateRoomModalModeUI();
      roomInput?.focus();
    });
  }

  if (roomInput) {
    roomInput.value = generateRpgRoomName();
  }

  if (btnGenerate && roomInput) {
    btnGenerate.addEventListener('click', () => {
      roomInput.value = generateRpgRoomName();
      roomInput.focus();
    });
  }

  const btnTogglePrivate = document.getElementById('btn-toggle-private-room');
  if (btnTogglePrivate) {
    updatePrivateRoomBtnUI();
    btnTogglePrivate.addEventListener('click', () => {
      state.isPrivateRoom = !state.isPrivateRoom;
      updatePrivateRoomBtnUI();
    });
  }

  if (roleJogador && roleMestre) {
    roleJogador.addEventListener('click', () => {
      state.userRole = 'jogador';
      roleJogador.classList.add('active');
      roleMestre.classList.remove('active');
      StorageService.saveRole('jogador');
      syncUserHomeProfileHeader();
      updateAvatarVisuals();
    });

    roleMestre.addEventListener('click', () => {
      state.userRole = 'mestre';
      roleMestre.classList.add('active');
      roleJogador.classList.remove('active');
      StorageService.saveRole('mestre');
      syncUserHomeProfileHeader();
      updateAvatarVisuals();
    });
  }

  // Atalho exclusivo para Mestres: Ctrl + Shift + M no PC ou 5 toques rápidos no título/nome no celular
  const toggleMestreUnlock = () => {
    state.isMestreRoleUnlocked = !state.isMestreRoleUnlocked;
    if (state.isMestreRoleUnlocked) {
      roleMestre?.classList.remove('hidden');
      roleMestre?.click();
      showLayoutNotification('👑 Modo Mestre (GM) desbloqueado com sucesso!');
    } else {
      roleMestre?.classList.add('hidden');
      roleJogador?.click();
      showLayoutNotification('Papel de Mestre ocultado.');
    }
    syncUserHomeProfileHeader();
  };

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'M' || e.key === 'm' || e.code === 'KeyM')) {
      e.preventDefault();
      toggleMestreUnlock();
    }
  });

  [document.getElementById('lobby-title-heading'), document.getElementById('user-home-display-name')].forEach(el => {
    if (!el) return;
    let tapCount = 0;
    let tapTimer = null;
    el.addEventListener('click', () => {
      tapCount++;
      if (tapTimer) clearTimeout(tapTimer);
      if (tapCount >= 5) {
        tapCount = 0;
        toggleMestreUnlock();
      } else {
        tapTimer = setTimeout(() => { tapCount = 0; }, 1200);
      }
    });
  });

  const roleLabelEl = document.getElementById('user-home-role-label');
  if (roleLabelEl) {
    roleLabelEl.addEventListener('click', () => {
      if (!state.isMestreRoleUnlocked) return;
      if (state.userRole === 'mestre') {
        roleJogador?.click();
      } else {
        roleMestre?.click();
      }
    });
  }

  if (state.userRole === 'mestre' && state.isMestreRoleUnlocked) {
    roleMestre?.classList.remove('hidden');
    roleMestre?.click();
  } else {
    state.userRole = 'jogador';
    roleJogador?.click();
  }

  // Handler unificado de criação/entrada do Modal (+)
  const submitCreateOrJoin = async ({ observer = false, createOnly = false } = {}) => {
    const rawVal = roomInput ? roomInput.value.trim() : '';
    if (!rawVal) {
      showLayoutNotification('⚠️ Por favor, informe um nome ou código para a sala.');
      roomInput?.focus();
      return;
    }

    const isPerm = createRoomModalMode === 'permanent';
    if (!isPerm) {
      // Sala Temporária: mesmo que o usuário altere o código, continua sendo temporária!
      const tempRoomId = sanitizeTempRoomId(rawVal);
      if (!tempRoomId) {
        showLayoutNotification('⚠️ Código de sala inválido.');
        roomInput?.focus();
        return;
      }
      closeCreateRoomModal();
      startCall(tempRoomId, {
        observer,
        isPrivate: !!state.isPrivateRoom,
        isPermanent: false
      });
      return;
    }

    // Sala Permanente (somente para contas conectadas; máximo 2 por conta)
    if (!StorageService.hasActiveAccount()) {
      showLayoutNotification('⚠️ Entre com uma conta para criar salas permanentes e salvar sua lista.');
      updateCreateRoomModalModeUI();
      return;
    }

    const permRoomId = normalizeRoomSlug(rawVal);
    if (!permRoomId || permRoomId.length < 2) {
      showLayoutNotification('⚠️ Escolha um nome ou código válido (letras ou números) para a sala permanente.');
      roomInput?.focus();
      return;
    }

    try {
      const meta = await createPermanentRoomInFirebase(permRoomId, rawVal, !!state.isPrivateRoom);
      roomMetaCache.delete(permRoomId);
      emptyTempRoomCache.delete(permRoomId);
      renderUnifiedRoomsList();
      fetchActiveRoomsFromFirebase({ force: true });
      closeCreateRoomModal();

      if (createOnly) {
        showLayoutNotification(`🏰 Sala permanente "${meta.name}" criada e salva!`);
        return;
      }

      startCall(permRoomId, {
        observer,
        isPrivate: !!meta.isPrivate,
        isPermanent: true,
        ownerClientId: meta.ownerClientId,
        roomName: meta.name
      });
    } catch (err) {
      if (err?.message === 'ACCOUNT_REQUIRED') {
        showLayoutNotification('⚠️ Entre com uma conta para criar salas permanentes.');
      } else if (err?.message === 'LIMIT_REACHED') {
        showLayoutNotification('⚠️ Limite de 2 salas permanentes atingido. Apague uma para criar outra.');
      } else if (err?.message === 'ALREADY_OWNED_BY_OTHER') {
        showLayoutNotification('⚠️ Já existe uma sala permanente com este código. Escolha outro nome/código!');
      } else {
        showLayoutNotification('❌ Não foi possível criar a sala permanente no momento. Tente novamente.');
      }
      updateCreateRoomModalModeUI();
    }
  };

  if (btnJoin) {
    btnJoin.addEventListener('click', () => submitCreateOrJoin({ observer: false, createOnly: false }));
  }
  if (btnJoinObserver) {
    btnJoinObserver.addEventListener('click', () => submitCreateOrJoin({ observer: true, createOnly: false }));
  }
  if (btnCreatePermOnly) {
    btnCreatePermOnly.addEventListener('click', () => submitCreateOrJoin({ observer: false, createOnly: true }));
  }

  if (roomInput) {
    roomInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitCreateOrJoin({ observer: false, createOnly: false });
      }
    });
  }

  // Modal de confirmação para apagar sala permanente
  const delModal = document.getElementById('confirm-delete-room-modal');
  const btnConfirmDel = document.getElementById('btn-confirm-delete-room');
  const btnCancelDel = document.getElementById('btn-cancel-delete-room');
  if (delModal) bindBackdropClose(delModal, closeConfirmDeleteRoomModal);
  if (btnCancelDel) btnCancelDel.addEventListener('click', closeConfirmDeleteRoomModal);
  if (btnConfirmDel) {
    btnConfirmDel.addEventListener('click', async () => {
      const target = pendingDeletePermRoom;
      closeConfirmDeleteRoomModal();
      if (!target) return;
      try {
        await deletePermanentRoomInFirebase(target.id);
        updateCreateRoomModalModeUI();
        showLayoutNotification(`🗑️ Sala permanente "${target.name || target.id}" apagada.`);
      } catch (e) {
        showLayoutNotification('❌ Não foi possível apagar a sala permanente. Tente novamente.');
      }
    });
  }

  setupRoomSectionCollapses();
  setupFriendsSystemUI();
  setupLobbyRoomsList();
  renderUnifiedRoomsList();
}

// ============================================================================
// GESTÃO DE SALAS ATIVAS E PERMANENTES NO FIREBASE
// ============================================================================
let activeFirebaseRooms = [];
let isLoadingRooms = false;
let activeRoomsPollTimer = null;
let lastRoomsFetchError = null;
let lastRoomsFetchAt = 0;
let lastUserRoomsActivityAt = 0;

const ROOMS_IDLE_PAUSE_MS = 3 * 60 * 1000;
const ROOM_META_CACHE_TTL_MS = 15 * 60 * 1000;
const EMPTY_TEMP_ROOM_SKIP_TTL_MS = 10 * 60 * 1000;
const roomMetaCache = new Map();
const emptyTempRoomCache = new Map();

function markUserRoomsActivity() {
  lastUserRoomsActivityAt = Date.now();
}

function isUserHomeVisibleAndActive() {
  const userHome = document.getElementById('user-home-screen');
  const visibleOnScreen = !!(userHome && !userHome.classList.contains('hidden'));
  const notMinimized = typeof document !== 'undefined' ? document.visibilityState === 'visible' : true;
  const hasFocus = typeof document !== 'undefined' && typeof document.hasFocus === 'function'
    ? document.hasFocus()
    : true;
  const recentlyActive = lastUserRoomsActivityAt > 0
    && (Date.now() - lastUserRoomsActivityAt) < ROOMS_IDLE_PAUSE_MS;
  return !state.isInCall && visibleOnScreen && notMinimized && hasFocus && recentlyActive;
}

function getActiveFriendRoomIdsSet() {
  const ids = new Set();
  if (!StorageService.hasActiveAccount()) return ids;
  for (const friend of (state.friends || [])) {
    const pres = state.friendsPresence?.[friend.uid];
    if (pres && pres.online && pres.inCall && !pres.inPrivateRoom && pres.roomId) {
      ids.add(pres.roomId);
    }
  }
  return ids;
}

async function fetchActiveRoomsFromFirebase({ force = false } = {}) {
  if (isLoadingRooms) return;
  const now = Date.now();
  if (!force && lastRoomsFetchAt > 0 && (now - lastRoomsFetchAt < 15000)) return;
  isLoadingRooms = true;
  lastRoomsFetchAt = now;
  lastRoomsFetchError = null;
  if (force) {
    emptyTempRoomCache.clear();
  }
  renderLobbyRoomsLoading();

  const refreshIcon = document.getElementById('icon-room-refresh');
  if (refreshIcon) refreshIcon.classList.add('spin-animation');

  const dbUrl = getFirebaseDbUrl();
  let foundRooms = [];
  const inspectedRooms = new Map();
  let fullRootScanOk = false;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    const res = await fetch(`${dbUrl}/rooms.json?shallow=true`, {
      signal: controller.signal,
      cache: 'no-store'
    });
    clearTimeout(timeoutId);

    if (!res.ok) {
      lastRoomsFetchError = `HTTP ${res.status}`;
    } else {
      fullRootScanOk = true;
      const rootDateHdr = res.headers.get('date');
      const rootServerNow = rootDateHdr ? Date.parse(rootDateHdr) : NaN;
      const rootRawText = await res.text().catch(() => '');
      trackRtdbTraffic({ path: 'rooms', downloadBytes: rootRawText.length, reads: 1, category: 'rooms' });
      let roomKeysObj = null;
      try { roomKeysObj = rootRawText ? JSON.parse(rootRawText) : null; } catch (e) {}
      if (roomKeysObj && typeof roomKeysObj === 'object') {
        const roomIds = Object.keys(roomKeysObj);
        const roomIdSet = new Set(roomIds);
        for (const cachedId of roomMetaCache.keys()) {
          if (!roomIdSet.has(cachedId)) roomMetaCache.delete(cachedId);
        }
        for (const cachedId of emptyTempRoomCache.keys()) {
          if (!roomIdSet.has(cachedId)) emptyTempRoomCache.delete(cachedId);
        }

        const friendRoomIds = getActiveFriendRoomIdsSet();
        const savedRoomIds = StorageService.hasActiveAccount()
          ? new Set(StorageService.getSavedRooms().map(r => r.id))
          : new Set();
        const ownedRoomIds = StorageService.hasActiveAccount()
          ? new Set(StorageService.getOwnedPermanentRooms().map(r => r.id))
          : new Set();

        const peerPromises = roomIds.map(async (roomId) => {
          try {
            const cachedEmpty = emptyTempRoomCache.get(roomId);
            const hasFriendHere = friendRoomIds.has(roomId);
            const isSavedHere = savedRoomIds.has(roomId) || ownedRoomIds.has(roomId);
            if (
              !force &&
              cachedEmpty &&
              !hasFriendHere &&
              !isSavedHere &&
              (now - cachedEmpty.emptyAt) < EMPTY_TEMP_ROOM_SKIP_TTL_MS
            ) {
              return null;
            }

            const cachedMetaEntry = roomMetaCache.get(roomId);
            const hasFreshMeta = !force && cachedMetaEntry && (now - cachedMetaEntry.fetchedAt) < ROOM_META_CACHE_TTL_MS;

            const peerCtrl = new AbortController();
            const pTimeout = setTimeout(() => peerCtrl.abort(), 6000);
            const [pRes, mRes] = await Promise.all([
              fetch(`${dbUrl}/rooms/${encodeURIComponent(roomId)}/peers.json`, {
                signal: peerCtrl.signal,
                cache: 'no-store'
              }),
              hasFreshMeta
                ? Promise.resolve(null)
                : fetch(`${dbUrl}/rooms/${encodeURIComponent(roomId)}/meta.json`, {
                    signal: peerCtrl.signal,
                    cache: 'no-store'
                  }).catch(() => null)
            ]);
            clearTimeout(pTimeout);

            let metaData = hasFreshMeta ? cachedMetaEntry.metaData : null;
            const metaFetchOk = hasFreshMeta || !!(mRes && mRes.ok);
            const peersFetchOk = !!(pRes && pRes.ok);
            if (!hasFreshMeta && mRes && mRes.ok) {
              const mRaw = await mRes.text().catch(() => '');
              trackRtdbTraffic({ path: `rooms/${roomId}/meta`, downloadBytes: mRaw.length, reads: 1, category: 'rooms' });
              try { metaData = mRaw ? JSON.parse(mRaw) : null; } catch (e) {}
              roomMetaCache.set(roomId, { metaData, fetchedAt: Date.now() });
            }
            const metaPermanent = !!(metaData && metaData.isPermanent === true);
            const metaPrivate = !!(metaData && metaData.isPrivate === true);

            let playerIds = [];
            let observerCount = 0;
            let peerList = [];
            let versions = [];
            let anyPrivatePeer = false;
            let hasLiveAdminMonitor = false;
            let hadOnlyStalePeers = false;

            if (pRes && pRes.ok) {
              const pDateHdr = pRes.headers.get('date');
              const serverNow = pDateHdr ? Date.parse(pDateHdr) : rootServerNow;
              const pRaw = await pRes.text().catch(() => '');
              trackRtdbTraffic({ path: `rooms/${roomId}/peers`, downloadBytes: pRaw.length, reads: 1, category: 'peers' });
              let peersData = null;
              try { peersData = pRaw ? JSON.parse(pRaw) : null; } catch (e) {}
              if (peersData && typeof peersData === 'object') {
                const rawKeys = Object.keys(peersData);
                const checkNow = Date.now();
                const peerIds = rawKeys.filter(pid => {
                  const p = peersData[pid];
                  if (!p) return false;
                  if (typeof p.hb === 'number' && typeof p.serverUpdatedAt === 'number' && Number.isFinite(serverNow)) {
                    if (serverNow - p.serverUpdatedAt > 120000) return false;
                  } else if (typeof p.hb === 'number' && p.updatedAt) {
                    if (checkNow - p.updatedAt > 900000) return false;
                  }
                  return true;
                });
                hadOnlyStalePeers = rawKeys.length > 0 && peerIds.length === 0;
                hasLiveAdminMonitor = peerIds.some(pid => !!peersData[pid]?.adminMonitor);
                anyPrivatePeer = peerIds.some(pid => !peersData[pid]?.adminMonitor && peersData[pid]?.roomPrivate === true);
                observerCount = peerIds.filter(pid => peersData[pid]?.observer && !peersData[pid]?.adminMonitor).length;
                playerIds = peerIds.filter(pid => !peersData[pid]?.observer && !peersData[pid]?.adminMonitor);
                versions = [...new Set(playerIds.map(pid => peersData[pid]?.appVersion).filter(Boolean))];
                peerList = playerIds.map(pid => {
                  const p = peersData[pid];
                  return {
                    id: pid,
                    name: p?.name || 'Aventureiro',
                    role: p?.role || 'jogador',
                    accountUid: p?.accountUid || null,
                    accountHandle: p?.accountHandle || null,
                    appVersion: p?.appVersion || null,
                    joinedAt: p?.joinedAt || checkNow
                  };
                });
              }
            }

            if (metaFetchOk && peersFetchOk && !metaPermanent && !ownedRoomIds.has(roomId) && peerList.length === 0 && observerCount === 0 && !hasLiveAdminMonitor) {
              const nowTs = Date.now();
              const prevEmpty = emptyTempRoomCache.get(roomId);
              const emptyAt = prevEmpty?.emptyAt || nowTs;
              emptyTempRoomCache.set(roomId, { emptyAt });
              const metaTs = Math.max(Number(metaData?.updatedAt || 0), Number(metaData?.createdAt || 0));
              const isAgedEmpty = (metaTs > 0 && (nowTs - metaTs > 15000)) || (nowTs - emptyAt > 10000) || hadOnlyStalePeers;
              if (isAgedEmpty) {
                fetch(`${dbUrl}/rooms/${encodeURIComponent(roomId)}.json`, { method: 'DELETE' }).catch(() => {});
                emptyTempRoomCache.delete(roomId);
                roomMetaCache.delete(roomId);
              }
            } else {
              emptyTempRoomCache.delete(roomId);
            }

            const isPrivateRoom = metaPrivate || anyPrivatePeer;
            const formattedName = (metaData?.name && String(metaData.name).trim())
              || roomId.replace(/[-_]/g, ' ').replace(/\b\w/g, l => l.toUpperCase());

            const roomSummary = {
              id: roomId,
              name: formattedName,
              peerCount: peerList.length,
              observerCount,
              versions,
              peers: peerList,
              isPrivate: isPrivateRoom,
              isPermanent: metaPermanent,
              ownerClientId: metaData?.ownerClientId || null,
              ownerUid: metaData?.ownerUid || null,
              latestActivity: Math.max(...peerList.map(p => p.joinedAt || 0), metaData?.updatedAt || metaData?.createdAt || 0)
            };

            inspectedRooms.set(roomId, roomSummary);

            // Salas privadas nunca aparecem na lista pública
            if (isPrivateRoom) return null;

            // Salas públicas aparecem se tiverem pessoas online OU se forem salas permanentes públicas
            if (peerList.length > 0 || metaPermanent) {
              return roomSummary;
            }
          } catch (e) {}
          return null;
        });

        const settled = await Promise.allSettled(peerPromises);
        foundRooms = settled
          .filter(s => s.status === 'fulfilled' && s.value !== null)
          .map(s => s.value);

        // Ordena: salas com pessoas online primeiro, depois permanentes por atividade recente
        foundRooms.sort((a, b) => (b.peerCount - a.peerCount) || (Number(b.isPermanent) - Number(a.isPermanent)) || (b.latestActivity - a.latestActivity));
      }

      // Descobre e valida salas permanentes apenas quando o usuário estiver conectado em uma conta
      if (StorageService.hasActiveAccount()) {
        const myOwnerId = StorageService.getClientOwnerId();
        const myUid = state.authUser?.uid || null;
        for (const [rid, liveInfo] of inspectedRooms.entries()) {
          const isMine = (liveInfo.ownerUid && myUid && liveInfo.ownerUid === myUid)
            || (liveInfo.ownerClientId && liveInfo.ownerClientId === myOwnerId);
          if (liveInfo.isPermanent && isMine) {
            StorageService.addOwnedPermanentRoom({
              id: rid,
              name: liveInfo.name,
              isPrivate: liveInfo.isPrivate,
              ownerClientId: liveInfo.ownerClientId,
              ownerUid: liveInfo.ownerUid || null
            }, { skipRemoteSync: true });
            StorageService.saveRoom(rid, {
              name: liveInfo.name,
              isPrivate: liveInfo.isPrivate,
              isPermanent: true,
              ownerClientId: liveInfo.ownerClientId,
              ownerUid: liveInfo.ownerUid || null,
              skipRemoteSync: true
            });
          }
        }

        // Sincroniza salas permanentes salvas/próprias e restaura automaticamente salas próprias
        // caso um cliente antigo tenha apagado ou sobrescrito o meta ao sair da chamada
        const savedPermRooms = StorageService.getSavedRooms().filter(r => r.isPermanent);
        const ownedPermRooms = StorageService.getOwnedPermanentRooms();
        const ownedPermMap = new Map(ownedPermRooms.map(r => [r.id, r]));
        const savedPermMap = new Map(savedPermRooms.map(r => [r.id, r]));
        const permIdsToVerify = [...new Set([...savedPermRooms.map(r => r.id), ...ownedPermRooms.map(r => r.id)])];

        let remoteOwnedCheckLoaded = false;
        let remoteOwnedIdSet = null;
        const verifyStillOwnedRemotely = async (targetRoomId) => {
          if (!state.authUser) return true;
          if (!remoteOwnedCheckLoaded) {
            remoteOwnedCheckLoaded = true;
            const accRes = await loadUserAccountDataFromRtdb(state.authUser).catch(() => ({ ok: false, data: null }));
            if (accRes && accRes.ok) {
              const list = Array.isArray(accRes.data?.ownedPermanentRooms) ? accRes.data.ownedPermanentRooms : [];
              remoteOwnedIdSet = new Set(list.map(r => r && r.id).filter(Boolean));
            }
          }
          if (!remoteOwnedIdSet) return true; // Em dúvida de rede, nunca apaga sala própria
          return remoteOwnedIdSet.has(targetRoomId);
        };

        const restoreOwnedPermanentRoomMeta = async (pid) => {
          const ownedEntry = ownedPermMap.get(pid) || savedPermMap.get(pid);
          if (!ownedEntry) return false;
          const nowTs = Date.now();
          const restoredMeta = {
            name: (ownedEntry.name && String(ownedEntry.name).trim()) || pid.replace(/[-_]/g, ' ').replace(/\b\w/g, l => l.toUpperCase()),
            isPermanent: true,
            isPrivate: !!ownedEntry.isPrivate,
            ownerClientId: ownedEntry.ownerClientId || StorageService.getClientOwnerId(),
            ownerUid: state.authUser?.uid || null,
            ownerHandle: state.accountHandle || null,
            ownerUsername: state.accountUsername || null,
            ownerName: state.userName || 'Aventureiro',
            createdAt: ownedEntry.createdAt || nowTs,
            updatedAt: nowTs
          };
          try {
            const idToken = state.authUser && typeof state.authUser.getIdToken === 'function'
              ? await state.authUser.getIdToken().catch(() => null)
              : null;
            const authSuffix = idToken ? `?auth=${encodeURIComponent(idToken)}` : '';
            const resPatch = await fetch(`${dbUrl}/rooms/${encodeURIComponent(pid)}/meta.json${authSuffix}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(restoredMeta)
            });
            if (resPatch.ok) {
              roomMetaCache.set(pid, { metaData: restoredMeta, fetchedAt: Date.now() });
              if (!restoredMeta.isPrivate) {
                const summary = {
                  id: pid,
                  name: restoredMeta.name,
                  peerCount: 0,
                  observerCount: 0,
                  versions: [],
                  peers: [],
                  isPrivate: false,
                  isPermanent: true,
                  ownerClientId: restoredMeta.ownerClientId,
                  ownerUid: restoredMeta.ownerUid,
                  latestActivity: nowTs
                };
                inspectedRooms.set(pid, summary);
                if (!foundRooms.some(r => r && r.id === pid)) {
                  foundRooms.push(summary);
                }
              }
              return true;
            }
          } catch (e) {}
          return false;
        };

        let removedAnyPerm = false;
        for (const pid of permIdsToVerify) {
          const liveInfo = inspectedRooms.get(pid);
          if (liveInfo) {
            if (liveInfo.isPermanent) {
              StorageService.saveRoom(pid, {
                name: liveInfo.name,
                isPrivate: liveInfo.isPrivate,
                isPermanent: true,
                ownerClientId: liveInfo.ownerClientId,
                skipRemoteSync: true
              });
            } else if (ownedPermMap.has(pid) && await verifyStillOwnedRemotely(pid)) {
              await restoreOwnedPermanentRoomMeta(pid);
            } else {
              StorageService.removeOwnedPermanentRoom(pid, { skipRemoteSync: true });
              StorageService.deleteRoom(pid, { skipRemoteSync: true });
              removedAnyPerm = true;
            }
          } else if (fullRootScanOk) {
            const existsInRoot = !!(roomKeysObj && Object.prototype.hasOwnProperty.call(roomKeysObj, pid));
            if (!existsInRoot) {
              if (ownedPermMap.has(pid) && await verifyStillOwnedRemotely(pid)) {
                await restoreOwnedPermanentRoomMeta(pid);
              } else {
                StorageService.removeOwnedPermanentRoom(pid, { skipRemoteSync: true });
                StorageService.deleteRoom(pid, { skipRemoteSync: true });
                removedAnyPerm = true;
              }
            } else {
              const cachedMeta = roomMetaCache.get(pid)?.metaData;
              if (cachedMeta !== undefined) {
                if (!cachedMeta || cachedMeta.isPermanent !== true) {
                  if (ownedPermMap.has(pid) && await verifyStillOwnedRemotely(pid)) {
                    await restoreOwnedPermanentRoomMeta(pid);
                  } else {
                    StorageService.removeOwnedPermanentRoom(pid, { skipRemoteSync: true });
                    StorageService.deleteRoom(pid, { skipRemoteSync: true });
                    removedAnyPerm = true;
                  }
                }
              } else {
                try {
                  const verifyRes = await fetch(`${dbUrl}/rooms/${encodeURIComponent(pid)}/meta.json`, { cache: 'no-store' });
                  if (verifyRes.ok) {
                    const verifyRaw = await verifyRes.text().catch(() => '');
                    trackRtdbTraffic({ path: `rooms/${pid}/meta`, downloadBytes: verifyRaw.length, reads: 1, category: 'rooms' });
                    let verifyMeta = null;
                    try { verifyMeta = verifyRaw ? JSON.parse(verifyRaw) : null; } catch (e) {}
                    roomMetaCache.set(pid, { metaData: verifyMeta, fetchedAt: Date.now() });
                    if (!verifyMeta || verifyMeta.isPermanent !== true) {
                      if (ownedPermMap.has(pid) && await verifyStillOwnedRemotely(pid)) {
                        await restoreOwnedPermanentRoomMeta(pid);
                      } else {
                        StorageService.removeOwnedPermanentRoom(pid, { skipRemoteSync: true });
                        StorageService.deleteRoom(pid, { skipRemoteSync: true });
                        removedAnyPerm = true;
                      }
                    }
                  }
                } catch (e) {}
              }
            }
          }
        }
        if (removedAnyPerm) {
          StorageService.syncRoomsToRemoteAccount();
        }
      }
    }
  } catch (err) {
    lastRoomsFetchError = err?.message || 'network';
    console.warn('[Firebase] Não foi possível consultar salas ativas (timeout ou rede):', err);
  } finally {
    isLoadingRooms = false;
    activeFirebaseRooms = foundRooms;
    if (inspectedRooms.size > 0 || fullRootScanOk) {
      for (const [k, v] of inspectedRooms.entries()) {
        firebaseRoomsById.set(k, v);
      }
      if (fullRootScanOk && activeFirebaseRooms.length === 0 && inspectedRooms.size === 0) {
        firebaseRoomsById.clear();
      }
    }
    if (refreshIcon) refreshIcon.classList.remove('spin-animation');

    // Calcula salas públicas/abertas em que amigos estão (nunca inclui salas privadas)
    const friendRoomsList = [];
    if (StorageService.hasActiveAccount() && state.friendUidSet.size > 0) {
      for (const room of foundRooms) {
        if (!room || room.isPrivate) continue;
        const matchedFriendNames = [];
        for (const peer of (room.peers || [])) {
          if (peer.accountUid && state.friendUidSet.has(peer.accountUid)) {
            const fObj = state.friends.find(f => f.uid === peer.accountUid);
            matchedFriendNames.push(peer.name || fObj?.nickname || fObj?.username || 'Amigo');
          }
        }
        for (const friend of state.friends) {
          const pres = state.friendsPresence[friend.uid];
          if (pres && pres.online && pres.inCall && !pres.inPrivateRoom && pres.roomId === room.id) {
            const label = friend.nickname || friend.username || 'Amigo';
            if (!matchedFriendNames.includes(label)) matchedFriendNames.push(label);
          }
        }
        if (matchedFriendNames.length > 0) {
          friendRoomsList.push({ ...room, friendNames: matchedFriendNames });
        }
      }
    }
    state.activeFriendRooms = friendRoomsList;

    renderUnifiedRoomsList();
  }
}

function renderUnifiedRoomsList() {
  const container = document.getElementById('unified-rooms-list');
  if (!container) return;

  const hasAccount = StorageService.hasActiveAccount();
  const myOwnerId = StorageService.getClientOwnerId();
  const myUid = state.authUser?.uid || null;
  const savedRooms = hasAccount ? StorageService.getSavedRooms() : [];
  const friendRooms = hasAccount ? getComputedFriendRooms() : [];

  const unifiedMap = new Map();

  // 1. Salas públicas ativas e permanentes públicas
  for (const room of (activeFirebaseRooms || [])) {
    if (!room || !room.id || room.isPrivate) continue;
    unifiedMap.set(room.id, {
      id: room.id,
      name: room.name || room.id,
      isPermanent: !!room.isPermanent,
      isPrivate: false,
      isSaved: false,
      peerCount: room.peerCount || 0,
      observerCount: room.observerCount || 0,
      peers: room.peers || [],
      versions: room.versions || [],
      friendNames: [],
      ownerClientId: room.ownerClientId || null,
      ownerUid: room.ownerUid || null,
      latestActivity: room.latestActivity || 0
    });
  }

  // 2. Salas permanentes salvas do usuário (inclui privadas permanentes que a pessoa entrou)
  for (const saved of savedRooms) {
    if (!saved || !saved.id) continue;
    const live = firebaseRoomsById.get(saved.id);
    const existing = unifiedMap.get(saved.id);
    const isPerm = live ? !!live.isPermanent : !!saved.isPermanent;
    if (!isPerm) continue;
    const isPriv = live ? !!live.isPrivate : !!saved.isPrivate;
    const ownerClientId = (live && live.ownerClientId) || saved.ownerClientId || existing?.ownerClientId || null;
    const ownerUid = (live && live.ownerUid) || saved.ownerUid || existing?.ownerUid || null;
    const displayName = (live && live.name) || saved.name || existing?.name || saved.id;
    const peerCount = live ? (live.peerCount || 0) : (existing?.peerCount || 0);
    const observerCount = live ? (live.observerCount || 0) : (existing?.observerCount || 0);
    const peers = live ? (live.peers || []) : (existing?.peers || []);
    const versions = live ? (live.versions || []) : (existing?.versions || []);
    const latestActivity = Math.max(
      existing?.latestActivity || 0,
      live?.latestActivity || 0,
      saved.lastJoinedAt || 0,
      saved.createdAt || 0
    );

    unifiedMap.set(saved.id, {
      id: saved.id,
      name: displayName,
      isPermanent: true,
      isPrivate: isPriv,
      isSaved: true,
      peerCount,
      observerCount,
      peers,
      versions,
      friendNames: existing?.friendNames || [],
      ownerClientId,
      ownerUid,
      latestActivity
    });
  }

  // 3. Marca/mescla salas públicas em que amigos estão online (nunca privadas)
  for (const fRoom of friendRooms) {
    if (!fRoom || !fRoom.id || fRoom.isPrivate) continue;
    const existing = unifiedMap.get(fRoom.id);
    const friendNames = Array.isArray(fRoom.friendNames) ? fRoom.friendNames : [];
    if (existing) {
      if (!existing.isPrivate) {
        const mergedFriends = [...new Set([...(existing.friendNames || []), ...friendNames])];
        existing.friendNames = mergedFriends;
        if ((fRoom.peerCount || 0) > existing.peerCount) {
          existing.peerCount = fRoom.peerCount;
        }
      }
    } else {
      unifiedMap.set(fRoom.id, {
        id: fRoom.id,
        name: fRoom.name || fRoom.id,
        isPermanent: !!fRoom.isPermanent,
        isPrivate: false,
        isSaved: false,
        peerCount: fRoom.peerCount || 1,
        observerCount: fRoom.observerCount || 0,
        peers: fRoom.peers || [],
        versions: fRoom.versions || [],
        friendNames,
        ownerClientId: null,
        ownerUid: null,
        latestActivity: Date.now()
      });
    }
  }

  const rooms = [...unifiedMap.values()].filter(r => r.isPermanent || (r.peerCount || 0) > 0 || (r.observerCount || 0) > 0);
  rooms.sort((a, b) => {
    const aHasFriends = a.friendNames.length > 0 ? 1 : 0;
    const bHasFriends = b.friendNames.length > 0 ? 1 : 0;
    if (aHasFriends !== bHasFriends) return bHasFriends - aHasFriends;
    if ((a.peerCount || 0) !== (b.peerCount || 0)) return (b.peerCount || 0) - (a.peerCount || 0);
    if (Number(b.isPermanent) !== Number(a.isPermanent)) return Number(b.isPermanent) - Number(a.isPermanent);
    if (Number(b.isSaved) !== Number(a.isSaved)) return Number(b.isSaved) - Number(a.isSaved);
    return (b.latestActivity || 0) - (a.latestActivity || 0);
  });

  if (rooms.length === 0) {
    if (lastRoomsFetchError) {
      container.innerHTML = `
        <div class="lobby-rooms-empty">
          <span style="font-size: 16px; margin-bottom: 2px;">⚠️</span>
          <span style="font-weight: 500; color: #faa61a;">Não foi possível carregar as salas.</span>
          <span style="font-size: 10.5px; color: var(--text-muted); margin-top: 2px;">Verifique sua conexão e toque em atualizar acima.</span>
        </div>
      `;
      return;
    }
    container.innerHTML = `
      <div class="lobby-rooms-empty">
        <span style="font-size: 16px; margin-bottom: 2px;">🛡️</span>
        <span style="font-weight: 600;">Nenhuma sala disponível no momento.</span>
        <span style="font-size: 10.5px; color: var(--text-muted); margin-top: 2px;">Toque no botão + abaixo para criar ou entrar em uma sala!</span>
      </div>
    `;
    return;
  }

  container.innerHTML = rooms.map((room) => {
    const isPerm = !!room.isPermanent;
    const isPriv = !!room.isPrivate;
    const isOwner = hasAccount && isPerm && ((room.ownerUid && myUid && room.ownerUid === myUid) || (room.ownerClientId && room.ownerClientId === myOwnerId));
    const onlineCount = room.peerCount || 0;
    const statusText = onlineCount > 0
      ? ((onlineCount === 1 ? '1 online' : `${onlineCount} online`) + (room.observerCount ? ` · 👁 ${room.observerCount}` : ''))
      : (isPerm ? 'Vazia' : 'Offline');
    const friendsLabel = room.friendNames.length > 0 ? room.friendNames.join(', ') : '';
    const memberNames = !friendsLabel && (room.peers || []).length > 0
      ? room.peers.map(p => p.name).slice(0, 3).join(', ')
      : '';
    const roomVersions = Array.isArray(room.versions) ? room.versions : [];
    const versionMismatch = roomVersions.length > 0 && !roomVersions.includes(APP_VERSION);

    return `
      <div class="user-room-card" data-room-id="${escapeHtml(room.id)}" data-room-private="${isPriv ? '1' : '0'}" data-room-permanent="${isPerm ? '1' : '0'}" data-room-name="${escapeHtml(room.name)}">
        <div class="user-room-info">
          <div class="user-room-title-row">
            <span aria-hidden="true">${isPriv ? '🔒' : (isPerm ? '🏰' : '🎲')}</span>
            <span class="user-room-title-text" title="${escapeHtml(room.name)}">${escapeHtml(room.name)}</span>
            ${versionMismatch ? `<span class="user-room-version-tag" title="Versão v${escapeHtml(roomVersions[0])}">v${escapeHtml(roomVersions[0])}</span>` : ''}
            ${room.isSaved ? `
              <button type="button" class="btn-leave-saved-room" title="Sair da sala (remover da minha lista)" aria-label="Sair da sala ${escapeHtml(room.name)}">
                <span>Sair</span>
              </button>
            ` : ''}
          </div>
          <div class="user-room-meta">
            <span class="user-room-type-tag ${isPerm ? '' : 'is-temp'}">${isPerm ? 'Permanente' : 'Temporária'}</span>
            ${isPriv ? '<span>•</span><span class="user-room-private-tag">Privada</span>' : ''}
            <span>•</span>
            <span class="${onlineCount > 0 ? 'user-room-status-live' : 'user-room-status-idle'}">${statusText}</span>
            ${friendsLabel ? `<span>•</span><span class="user-room-friends-tag" title="${escapeHtml(friendsLabel)}">Amigos: ${escapeHtml(friendsLabel)}</span>` : ''}
            ${memberNames ? `<span>•</span><span class="user-room-peers-preview" title="${escapeHtml(memberNames)}">${escapeHtml(memberNames)}</span>` : ''}
            <span>•</span>
            <code>${escapeHtml(room.id)}</code>
          </div>
        </div>
        <div class="user-room-actions">
          ${isOwner ? `
            <button type="button" class="btn-delete-perm-room" title="Apagar sala permanente para todos" aria-label="Apagar sala permanente">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            </button>
          ` : ''}
          <button type="button" class="btn-join-saved-room btn-observe-saved-room" title="Entrar como observador (só assistir e ouvir)" aria-label="Observar sala">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
          </button>
          <button type="button" class="btn-join-saved-room btn-enter-saved-room" title="Entrar nesta sala">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>
            <span>Entrar</span>
          </button>
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.user-room-card').forEach(card => {
    const roomId = card.getAttribute('data-room-id');
    const roomName = card.getAttribute('data-room-name') || roomId;
    const isPrivate = card.getAttribute('data-room-private') === '1';
    const isPermanent = card.getAttribute('data-room-permanent') === '1';

    const btnLeaveSaved = card.querySelector('.btn-leave-saved-room');
    const btnDeletePerm = card.querySelector('.btn-delete-perm-room');
    const btnObserve = card.querySelector('.btn-observe-saved-room');
    const btnEnter = card.querySelector('.btn-enter-saved-room');

    if (btnLeaveSaved) {
      btnLeaveSaved.onclick = (e) => {
        e.stopPropagation();
        StorageService.deleteRoom(roomId);
        renderUnifiedRoomsList();
        showLayoutNotification(`Sala "${roomName}" removida da sua lista.`);
      };
    }

    if (btnDeletePerm) {
      btnDeletePerm.onclick = (e) => {
        e.stopPropagation();
        openConfirmDeleteRoomModal({ id: roomId, name: roomName });
      };
    }

    if (btnObserve) {
      btnObserve.onclick = (e) => {
        e.stopPropagation();
        startCall(roomId, { observer: true, isPrivate, isPermanent, roomName });
      };
    }

    if (btnEnter) {
      btnEnter.onclick = (e) => {
        e.stopPropagation();
        startCall(roomId, { isPrivate, isPermanent, roomName });
      };
    }
  });
}

function renderUserSavedRooms() {
  renderUnifiedRoomsList();
}

function renderLobbyRoomsLoading() {
  const container = document.getElementById('unified-rooms-list');
  if (!container) return;
  if (container.querySelector('.user-room-card')) return;
  container.innerHTML = `
    <div class="lobby-rooms-empty">
      <svg class="spin-animation" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--accent-blurple)" stroke-width="2.5">
        <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
      </svg>
      <span style="margin-top: 6px; font-weight: 500;">Carregando salas...</span>
    </div>
  `;
}

function setupLobbyRoomsList() {
  const btnRefresh = document.getElementById('btn-room-refresh');

  if (btnRefresh) {
    btnRefresh.onclick = () => {
      markUserRoomsActivity();
      if (StorageService.hasActiveAccount()) {
        refreshAccountRoomsFromRtdb({ force: true });
      }
      fetchActiveRoomsFromFirebase({ force: true });
    };
  }

  if (typeof window !== 'undefined' && !window.__sussurroRoomsActivityBound) {
    window.__sussurroRoomsActivityBound = true;
    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((evt) => {
      window.addEventListener(evt, markUserRoomsActivity, { passive: true, capture: true });
    });
    window.addEventListener('focus', () => {
      markUserRoomsActivity();
      if (isUserHomeVisibleAndActive() && (Date.now() - lastRoomsFetchAt > 60000)) {
        fetchActiveRoomsFromFirebase();
      }
    });
  }

  // Só consulta ao vivo quando a tela do usuário já estiver visível, em foco e com atividade recente
  if (isUserHomeVisibleAndActive()) {
    fetchActiveRoomsFromFirebase();
  }

  // Atualiza ao retornar da bandeja/minimização se já tiver passado 60s
  if (typeof document !== 'undefined' && !window.__sussurroRoomsVisBound) {
    window.__sussurroRoomsVisBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        markUserRoomsActivity();
        if (isUserHomeVisibleAndActive() && (Date.now() - lastRoomsFetchAt > 60000)) {
          fetchActiveRoomsFromFirebase();
        }
      }
    });
  }

  // Polling econômico a cada 180s somente com janela focada e usuário ativo (0 leituras com app ocioso)
  if (activeRoomsPollTimer) clearInterval(activeRoomsPollTimer);
  activeRoomsPollTimer = setInterval(() => {
    if (!isUserHomeVisibleAndActive()) return;
    const localUsage = getLocalRtdbUsageSummary();
    if ((localUsage?.todayDownloadBytes || 0) >= 50 * 1024 * 1024) return;
    fetchActiveRoomsFromFirebase();
  }, 180000);
}

function renderLobbyRooms() {
  renderUnifiedRoomsList();
}

// ============================================================================
// SALAS COM AMIGOS, PAINEL DE AMIGOS, DM E CONVITES PRIVADOS
// ============================================================================
function setupRoomSectionCollapses() {
  // Lista unificada não possui seções recolhíveis separadas
}

function getComputedFriendRooms() {
  const map = new Map();
  for (const room of (state.activeFriendRooms || [])) {
    if (room && !room.isPrivate) map.set(room.id, room);
  }
  if (StorageService.hasActiveAccount() && state.friendUidSet.size > 0) {
    for (const friend of state.friends) {
      const pres = state.friendsPresence[friend.uid];
      if (!pres || !pres.online || !pres.inCall || pres.inPrivateRoom || !pres.roomId) continue;
      const live = firebaseRoomsById.get(pres.roomId);
      if (live && live.isPrivate) continue;
      const existing = map.get(pres.roomId);
      const friendLabel = friend.nickname || friend.username || 'Amigo';
      if (existing) {
        if (!existing.friendNames.includes(friendLabel)) {
          existing.friendNames.push(friendLabel);
        }
      } else {
        map.set(pres.roomId, {
          id: pres.roomId,
          name: (live && live.name) || pres.roomName || pres.roomId,
          peerCount: (live && live.peerCount) || 1,
          observerCount: (live && live.observerCount) || 0,
          isPermanent: !!(live && live.isPermanent),
          isPrivate: false,
          friendNames: [friendLabel]
        });
      }
    }
  }
  return [...map.values()];
}

function renderFriendRooms() {
  renderUnifiedRoomsList();
}

function setFriendsPanelOpen(open) {
  if (open && !StorageService.hasActiveAccount()) {
    showLayoutNotification('⚠️ Entre com uma conta para abrir a lista de amigos.');
    return;
  }
  const next = !!open;
  state.friendsPanelOpen = next;
  const wrapper = document.getElementById('user-home-wrapper');
  const panel = document.getElementById('friends-side-panel');
  const backdrop = document.getElementById('friends-mobile-backdrop');
  const btn = document.getElementById('btn-user-home-friends');
  if (wrapper) wrapper.classList.toggle('friends-open', next);
  if (panel) panel.classList.toggle('hidden', !next);
  if (backdrop) backdrop.classList.toggle('hidden', !next);
  if (btn) {
    btn.classList.toggle('active', next);
    btn.setAttribute('aria-expanded', next ? 'true' : 'false');
  }
  if (!next) {
    closeFriendDm();
  }
  window.__syncDesktopWindowLayout?.();
}

function getTotalFriendsUnreadCount() {
  return (state.incomingRequests?.length || 0)
    + Object.keys(state.dmAlerts || {}).length
    + (state.incomingCallInvites?.length || 0);
}

function updateFriendsUnreadBadge() {
  const total = getTotalFriendsUnreadCount();
  const label = total > 99 ? '99+' : String(total);
  ['friends-unread-badge', 'call-home-unread-badge', 'mobile-home-unread-badge'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = label;
    el.classList.toggle('hidden', total <= 0);
  });
  if (typeof syncMobileChatBadge === 'function') {
    syncMobileChatBadge();
  }
}

function getFriendPresenceUi(friend) {
  const pres = state.friendsPresence?.[friend.uid];
  const stale = pres?.updatedAt && (Date.now() - pres.updatedAt > 4 * 60 * 60 * 1000);
  if (!pres || !pres.online || stale) {
    return { dotClass: '', label: 'Offline', canJoinRoom: false };
  }
  if (pres.inCall && pres.inPrivateRoom) {
    return { dotClass: 'is-private', label: '🔒 Em chamada privada', canJoinRoom: false };
  }
  if (pres.inCall && pres.roomId) {
    return {
      dotClass: 'is-in-call',
      label: `🎲 Em sala: ${pres.roomName || pres.roomId}`,
      canJoinRoom: true,
      roomId: pres.roomId,
      roomName: pres.roomName || pres.roomId
    };
  }
  return { dotClass: 'is-online', label: 'Online', canJoinRoom: false };
}

function renderFriendsPanel() {
  const invitesSec = document.getElementById('friends-invites-section');
  const invitesList = document.getElementById('friends-invites-list');
  const reqSec = document.getElementById('friends-requests-section');
  const reqList = document.getElementById('friends-requests-list');
  const listEl = document.getElementById('friends-list-container');
  const onlineCountEl = document.getElementById('friends-online-count');

  // 1. Convites de chamada recebidos
  if (invitesSec && invitesList) {
    const invites = state.incomingCallInvites || [];
    invitesSec.classList.toggle('hidden', invites.length === 0);
    invitesList.innerHTML = invites.map((inv) => `
      <div class="friend-row-card is-invite" data-invite-id="${escapeHtml(inv.id)}">
        <div class="friend-row-main">
          <div class="friend-row-text">
            <div class="friend-row-name">${escapeHtml(inv.fromNickname || inv.fromUsername || 'Amigo')}</div>
            <div class="friend-row-sub">${inv.isPrivate ? '🔒 Chamada privada' : `🎲 ${escapeHtml(inv.roomName || inv.roomId)}`}</div>
          </div>
        </div>
        <div class="friend-row-actions">
          <button type="button" class="btn-friend-action is-primary btn-accept-call-invite" title="Entrar na chamada">Entrar</button>
          <button type="button" class="btn-friend-action is-danger btn-dismiss-call-invite" title="Dispensar">✕</button>
        </div>
      </div>
    `).join('');

    invitesList.querySelectorAll('.friend-row-card').forEach((row) => {
      const invId = row.getAttribute('data-invite-id');
      const inv = invites.find(i => i.id === invId);
      if (!inv) return;
      row.querySelector('.btn-accept-call-invite')?.addEventListener('click', async () => {
        await dismissRoomInvite(state.authUser, inv.id).catch(() => {});
        setFriendsPanelOpen(false);
        startCall(inv.roomId, { isPrivate: !!inv.isPrivate, roomName: inv.roomName || inv.roomId });
      });
      row.querySelector('.btn-dismiss-call-invite')?.addEventListener('click', () => {
        dismissRoomInvite(state.authUser, inv.id).catch(() => {});
      });
    });
  }

  // 2. Solicitações de amizade recebidas
  if (reqSec && reqList) {
    const reqs = state.incomingRequests || [];
    reqSec.classList.toggle('hidden', reqs.length === 0);
    reqList.innerHTML = reqs.map((req) => `
      <div class="friend-row-card" data-from-uid="${escapeHtml(req.fromUid)}">
        <div class="friend-row-main">
          <div class="friend-row-text">
            <div class="friend-row-name">${escapeHtml(req.fromNickname || req.fromUsername || 'Aventureiro')}</div>
            <div class="friend-row-handle">@${escapeHtml(req.fromUsername || req.fromHandle || '')}</div>
          </div>
        </div>
        <div class="friend-row-actions">
          <button type="button" class="btn-friend-action is-primary btn-accept-friend" title="Aceitar">✓</button>
          <button type="button" class="btn-friend-action is-danger btn-decline-friend" title="Recusar">✕</button>
        </div>
      </div>
    `).join('');

    reqList.querySelectorAll('.friend-row-card').forEach((row) => {
      const fromUid = row.getAttribute('data-from-uid');
      const req = reqs.find(r => r.fromUid === fromUid);
      if (!req) return;
      row.querySelector('.btn-accept-friend')?.addEventListener('click', async () => {
        await acceptFriendRequest(state.authUser, getMySocialProfile(), req).catch(() => {});
        showLayoutNotification(`🤝 ${req.fromNickname || req.fromUsername} agora está na sua lista de amigos!`);
      });
      row.querySelector('.btn-decline-friend')?.addEventListener('click', () => {
        declineFriendRequest(state.authUser, fromUid).catch(() => {});
      });
    });
  }

  // 3. Lista de amigos
  if (!listEl) return;
  const friends = [...(state.friends || [])];
  friends.sort((a, b) => {
    const pa = getFriendPresenceUi(a);
    const pb = getFriendPresenceUi(b);
    const rankA = pa.dotClass ? (pa.canJoinRoom ? 3 : 2) : 1;
    const rankB = pb.dotClass ? (pb.canJoinRoom ? 3 : 2) : 1;
    if (rankB !== rankA) return rankB - rankA;
    return (a.nickname || a.username || '').localeCompare(b.nickname || b.username || '');
  });

  const onlineTotal = friends.filter(f => !!getFriendPresenceUi(f).dotClass).length;
  if (onlineCountEl) onlineCountEl.textContent = `${onlineTotal}/${friends.length}`;

  if (friends.length === 0) {
    listEl.innerHTML = `
      <div class="lobby-rooms-empty">
        <span style="font-weight: 600;">Nenhum amigo adicionado ainda.</span>
        <span style="font-size: 10.5px; color: var(--text-muted); margin-top: 2px;">Clique no bonequinho com + acima para buscar por @usuário.</span>
      </div>
    `;
    return;
  }

  listEl.innerHTML = friends.map((friend) => {
    const pres = getFriendPresenceUi(friend);
    const hasUnreadDm = !!(state.dmAlerts && state.dmAlerts[friend.uid]);
    const displayName = friend.nickname || friend.username || 'Amigo';
    const handle = friend.username || friend.handle || '';
    return `
      <div class="friend-row-card" data-friend-uid="${escapeHtml(friend.uid)}">
        <div class="friend-row-main">
          <span class="friend-status-dot ${pres.dotClass}" title="${escapeHtml(pres.label)}"></span>
          <div class="friend-row-text">
            <div class="friend-row-name">
              <span style="overflow:hidden;text-overflow:ellipsis;">${escapeHtml(displayName)}</span>
              ${hasUnreadDm ? '<span class="friend-dm-alert-dot" title="Mensagem não lida"></span>' : ''}
            </div>
            <div class="friend-row-sub">${handle ? `@${escapeHtml(handle)} · ` : ''}${escapeHtml(pres.label)}</div>
          </div>
        </div>
        <div class="friend-row-actions">
          ${pres.canJoinRoom ? `<button type="button" class="btn-friend-action is-primary btn-friend-join-room" title="Entrar na sala com ${escapeHtml(displayName)}">Entrar</button>` : ''}
          <button type="button" class="btn-friend-action btn-friend-dm" title="Mensagem privada">💬</button>
          <button type="button" class="btn-friend-action btn-friend-invite" title="Convidar para chamada privada">🔒</button>
          <button type="button" class="btn-friend-action is-danger btn-friend-remove" title="Remover amigo">✕</button>
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.friend-row-card').forEach((row) => {
    const fUid = row.getAttribute('data-friend-uid');
    const friend = friends.find(f => f.uid === fUid);
    if (!friend) return;
    const pres = getFriendPresenceUi(friend);

    row.querySelector('.btn-friend-join-room')?.addEventListener('click', () => {
      if (pres.canJoinRoom && pres.roomId) {
        setFriendsPanelOpen(false);
        startCall(pres.roomId, { isPrivate: false, roomName: pres.roomName || pres.roomId });
      }
    });
    row.querySelector('.btn-friend-dm')?.addEventListener('click', () => openFriendDm(friend));
    row.querySelector('.btn-friend-invite')?.addEventListener('click', () => inviteFriendToCall(friend));
    row.querySelector('.btn-friend-remove')?.addEventListener('click', async () => {
      await removeFriendAccount(state.authUser, friend.uid).catch(() => {});
      showLayoutNotification(`${friend.nickname || friend.username} foi removido da sua lista de amigos.`);
    });
  });
}

function updateDmHeaderStatus() {
  if (!state.activeDmFriendUid) return;
  const friend = state.friends.find(f => f.uid === state.activeDmFriendUid);
  if (!friend) return;
  const pres = getFriendPresenceUi(friend);
  const subEl = document.getElementById('dm-friend-status');
  if (subEl) {
    const handle = friend.username || friend.handle || '';
    subEl.textContent = `${handle ? `@${handle} · ` : ''}${pres.label}`;
  }
}

async function openFriendDm(friend) {
  if (!state.authUser || !friend || !friend.uid) return;
  if (!state.friendsPanelOpen) setFriendsPanelOpen(true);

  state.activeDmFriendUid = friend.uid;
  document.getElementById('friends-list-view')?.classList.add('hidden');
  document.getElementById('friend-dm-view')?.classList.remove('hidden');

  const nameEl = document.getElementById('dm-friend-name');
  if (nameEl) nameEl.textContent = friend.nickname || friend.username || 'Amigo';
  updateDmHeaderStatus();

  if (state.dmAlerts && state.dmAlerts[friend.uid]) {
    clearDmAlert(state.authUser, friend.uid).catch(() => {});
  }

  if (typeof activeDmUnsub === 'function') {
    try { activeDmUnsub(); } catch (e) {}
  }

  const msgBox = document.getElementById('friend-dm-messages');
  if (msgBox) msgBox.innerHTML = '<div class="lobby-rooms-empty">Carregando conversa...</div>';

  activeDmUnsub = await subscribeDmThread(state.authUser.uid, friend.uid, (messages) => {
    renderDmMessages(messages);
  });
  document.getElementById('input-dm-message')?.focus();
}

function closeFriendDm() {
  state.activeDmFriendUid = null;
  if (typeof activeDmUnsub === 'function') {
    try { activeDmUnsub(); } catch (e) {}
    activeDmUnsub = null;
  }
  document.getElementById('friend-dm-view')?.classList.add('hidden');
  document.getElementById('friends-list-view')?.classList.remove('hidden');
}

function renderDmMessages(messages) {
  const msgBox = document.getElementById('friend-dm-messages');
  if (!msgBox) return;
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 0) {
    msgBox.innerHTML = '<div class="lobby-rooms-empty">Nenhuma mensagem ainda. Diga olá ou convide para uma chamada!</div>';
    return;
  }

  const myUid = state.authUser?.uid;
  msgBox.innerHTML = list.map((m) => {
    const isMine = m.fromUid === myUid;
    const isInvite = m.type === 'room-invite' && m.roomId;
    const timeStr = m.createdAt
      ? new Date(m.createdAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
      : '';
    return `
      <div class="dm-bubble ${isMine ? 'is-mine' : ''} ${isInvite ? 'is-invite' : ''}">
        <div>${escapeHtml(m.text || '')}</div>
        ${isInvite ? `
          <button type="button" class="dm-invite-join-btn" data-dm-room-id="${escapeHtml(m.roomId)}" data-dm-room-name="${escapeHtml(m.roomName || m.roomId)}" data-dm-private="${m.isPrivate ? '1' : '0'}">
            ${m.isPrivate ? '🔒 Entrar na Chamada Privada' : `🎲 Entrar em ${escapeHtml(m.roomName || m.roomId)}`}
          </button>
        ` : ''}
        <span class="dm-bubble-time">${escapeHtml(timeStr)}</span>
      </div>
    `;
  }).join('');

  msgBox.querySelectorAll('.dm-invite-join-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const roomId = btn.getAttribute('data-dm-room-id');
      const roomName = btn.getAttribute('data-dm-room-name') || roomId;
      const isPrivate = btn.getAttribute('data-dm-private') === '1';
      if (!roomId) return;
      setFriendsPanelOpen(false);
      startCall(roomId, { isPrivate, roomName });
    });
  });

  msgBox.scrollTop = msgBox.scrollHeight;
}

async function inviteFriendToCall(friend) {
  if (!state.authUser || !friend || !friend.uid) return;
  const displayName = friend.nickname || friend.username || 'Amigo';

  if (state.isInCall && state.currentRoomId) {
    const ok = await sendRoomInviteToFriend(state.authUser, getMySocialProfile(), friend.uid, {
      roomId: state.currentRoomId,
      roomName: state.currentRoomId,
      isPrivate: !!state.currentRoomIsPrivate
    }).catch(() => false);
    if (ok) {
      showLayoutNotification(`📨 Convite enviado para ${displayName}!`);
    } else {
      showLayoutNotification('❌ Não foi possível enviar o convite.');
    }
    return;
  }

  // Inicia uma nova chamada privada e convida o amigo automaticamente
  const privRoomId = `privada-${generateRpgRoomName()}`;
  await sendRoomInviteToFriend(state.authUser, getMySocialProfile(), friend.uid, {
    roomId: privRoomId,
    roomName: 'Chamada Privada',
    isPrivate: true
  }).catch(() => {});
  setFriendsPanelOpen(false);
  showLayoutNotification(`🔒 Convite de chamada privada enviado para ${displayName}!`);
  startCall(privRoomId, {
    isPrivate: true,
    isPermanent: false,
    roomName: 'Chamada Privada'
  });
}

function showIncomingFriendCallInviteModal(inv) {
  if (!inv || !inv.roomId) return;
  showIncomingInviteModal({
    id: inv.id,
    roomId: inv.roomId,
    roomName: inv.roomName || inv.roomId,
    isPrivate: !!inv.isPrivate,
    fromLabel: inv.fromNickname || inv.fromUsername || 'Amigo'
  }, 'friend');
}

let lastFriendSearchResults = [];
function setAddFriendFeedback(msg = '', isError = false) {
  const el = document.getElementById('add-friend-feedback');
  if (!el) return;
  el.classList.toggle('hidden', !msg);
  el.classList.toggle('is-error', !!isError);
  el.textContent = msg;
}

function openAddFriendModal() {
  const modal = document.getElementById('add-friend-modal');
  const myHandleEl = document.getElementById('add-friend-my-handle');
  const searchInput = document.getElementById('input-friend-search');
  if (!modal) return;
  const formatted = (state.accountUsername || state.accountHandle) ? `@${state.accountUsername || state.accountHandle}` : '@---';
  if (myHandleEl) myHandleEl.textContent = formatted;
  setAddFriendFeedback('');
  lastFriendSearchResults = [];
  renderFriendSearchResults();
  modal.classList.remove('hidden');
  setTimeout(() => searchInput?.focus(), 40);
}

function closeAddFriendModal() {
  document.getElementById('add-friend-modal')?.classList.add('hidden');
}

function renderFriendSearchResults() {
  const box = document.getElementById('friend-search-results');
  if (!box) return;
  const results = lastFriendSearchResults || [];
  if (results.length === 0) {
    box.innerHTML = '<div class="lobby-rooms-empty">Digite um @usuário para pesquisar.</div>';
    return;
  }

  box.innerHTML = results.map((u) => {
    const isFriend = state.friendUidSet.has(u.uid);
    const isOutgoing = !!(state.outgoingRequests && state.outgoingRequests[u.uid]);
    const incomingReq = (state.incomingRequests || []).find(r => r.fromUid === u.uid);
    let actionHtml = `<button type="button" class="btn-friend-action is-primary btn-send-friend-req" data-uid="${escapeHtml(u.uid)}">Adicionar</button>`;
    if (isFriend) {
      actionHtml = '<span class="friend-row-handle">✓ Amigo</span>';
    } else if (incomingReq) {
      actionHtml = `<button type="button" class="btn-friend-action is-primary btn-accept-search-req" data-uid="${escapeHtml(u.uid)}">Aceitar</button>`;
    } else if (isOutgoing) {
      actionHtml = `<button type="button" class="btn-friend-action btn-cancel-search-req" data-uid="${escapeHtml(u.uid)}">Solicitado</button>`;
    }

    return `
      <div class="friend-row-card">
        <div class="friend-row-main">
          <div class="friend-row-text">
            <div class="friend-row-name">${escapeHtml(u.nickname || u.username || u.handle)}</div>
            <div class="friend-row-handle">@${escapeHtml(u.username || u.handle)}</div>
          </div>
        </div>
        <div class="friend-row-actions">${actionHtml}</div>
      </div>
    `;
  }).join('');

  box.querySelectorAll('.btn-send-friend-req').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const uid = btn.getAttribute('data-uid');
      const target = results.find(r => r.uid === uid);
      if (!target) return;
      btn.disabled = true;
      try {
        await sendFriendRequest(state.authUser, getMySocialProfile(), target);
        setAddFriendFeedback(`✅ Solicitação enviada para @${target.username || target.handle}!`);
        renderFriendSearchResults();
      } catch (err) {
        setAddFriendFeedback(err?.message || 'Erro ao enviar solicitação.', true);
        btn.disabled = false;
      }
    });
  });

  box.querySelectorAll('.btn-accept-search-req').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const uid = btn.getAttribute('data-uid');
      const req = (state.incomingRequests || []).find(r => r.fromUid === uid);
      if (!req) return;
      await acceptFriendRequest(state.authUser, getMySocialProfile(), req).catch(() => {});
      setAddFriendFeedback(`🤝 Vocês agora são amigos!`);
      renderFriendSearchResults();
    });
  });

  box.querySelectorAll('.btn-cancel-search-req').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const uid = btn.getAttribute('data-uid');
      if (!uid) return;
      await cancelOutgoingFriendRequest(state.authUser, uid).catch(() => {});
      renderFriendSearchResults();
    });
  });
}

function renderInviteModalFriends() {
  const sec = document.getElementById('invite-modal-friends-section');
  const listEl = document.getElementById('invite-modal-friends-list');
  if (!sec || !listEl) return;

  const hasFriends = StorageService.hasActiveAccount() && state.friends.length > 0;
  sec.classList.toggle('hidden', !hasFriends);
  if (!hasFriends) {
    listEl.innerHTML = '';
    return;
  }

  const blockedMap = (state.currentRoomMeta?.isPermanent === true && state.currentRoomBlockedUsers && typeof state.currentRoomBlockedUsers === 'object')
    ? state.currentRoomBlockedUsers
    : {};

  listEl.innerHTML = state.friends.map((friend) => {
    const pres = getFriendPresenceUi(friend);
    const displayName = friend.nickname || friend.username || 'Amigo';
    const handle = friend.username || friend.handle || '';
    const isBlockedInRoom = !!blockedMap[friend.uid];
    return `
      <div class="friend-row-card" style="padding: 6px 9px;">
        <div class="friend-row-main">
          <span class="friend-status-dot ${pres.dotClass}"></span>
          <div class="friend-row-text">
            <div class="friend-row-name">${escapeHtml(displayName)}</div>
            <div class="friend-row-sub">${handle ? `@${escapeHtml(handle)} · ` : ''}${escapeHtml(pres.label)}</div>
          </div>
        </div>
        ${isBlockedInRoom
          ? '<span class="friend-row-handle" style="color:#fca5a5;">Bloqueado</span>'
          : `<button type="button" class="btn-friend-action is-primary btn-modal-invite-friend" data-uid="${escapeHtml(friend.uid)}">Convidar</button>`}
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.btn-modal-invite-friend').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const uid = btn.getAttribute('data-uid');
      const friend = state.friends.find(f => f.uid === uid);
      if (!friend) return;
      btn.disabled = true;
      btn.textContent = 'Enviado!';
      await inviteFriendToCall(friend);
    });
  });
}

function setupFriendsSystemUI() {
  document.getElementById('btn-user-home-friends')?.addEventListener('click', () => {
    setFriendsPanelOpen(!state.friendsPanelOpen);
  });
  document.getElementById('btn-close-friends-panel')?.addEventListener('click', () => {
    setFriendsPanelOpen(false);
  });
  document.getElementById('friends-mobile-backdrop')?.addEventListener('click', () => {
    setFriendsPanelOpen(false);
  });
  document.getElementById('btn-open-add-friend-modal')?.addEventListener('click', () => {
    openAddFriendModal();
  });

  const addModal = document.getElementById('add-friend-modal');
  if (addModal) bindBackdropClose(addModal, closeAddFriendModal);
  document.getElementById('btn-close-add-friend-modal')?.addEventListener('click', closeAddFriendModal);

  document.getElementById('btn-copy-my-handle')?.addEventListener('click', async () => {
    const handleText = (state.accountUsername || state.accountHandle) ? `@${state.accountUsername || state.accountHandle}` : '';
    if (!handleText) return;
    await copyTextSafely(handleText);
    showLayoutNotification(`📋 Usuário ${handleText} copiado!`);
  });

  const searchForm = document.getElementById('form-search-friend');
  const searchInput = document.getElementById('input-friend-search');
  if (searchForm) {
    searchForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.authUser) return;
      const q = searchInput ? searchInput.value.trim() : '';
      if (!q || q.replace(/^@+/, '').length < 2) {
        setAddFriendFeedback('Digite pelo menos 2 caracteres do @usuário.', true);
        return;
      }
      setAddFriendFeedback('Pesquisando...');
      const results = await searchUsersByHandle(state.authUser, q);
      lastFriendSearchResults = results;
      if (results.length === 0) {
        setAddFriendFeedback('Nenhum usuário encontrado com esse @usuário.', true);
      } else {
        setAddFriendFeedback('');
      }
      renderFriendSearchResults();
    });
  }

  document.getElementById('btn-dm-back')?.addEventListener('click', () => closeFriendDm());
  document.getElementById('btn-dm-invite-private')?.addEventListener('click', () => {
    const friend = state.friends.find(f => f.uid === state.activeDmFriendUid);
    if (friend) inviteFriendToCall(friend);
  });

  const dmForm = document.getElementById('friend-dm-form');
  const dmInput = document.getElementById('input-dm-message');
  if (dmForm) {
    dmForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.authUser || !state.activeDmFriendUid || !dmInput) return;
      const text = dmInput.value.trim();
      if (!text) return;
      dmInput.value = '';
      await sendDmMessage(state.authUser, getMySocialProfile(), state.activeDmFriendUid, { text }).catch(() => {});
    });
  }

  // Modal obrigatório de escolha de @usuário fixo após login Google
  const chooseForm = document.getElementById('form-choose-username');
  const chooseInput = document.getElementById('input-choose-username');
  const chooseError = document.getElementById('choose-username-error');
  const btnConfirmChoose = document.getElementById('btn-confirm-choose-username');
  const btnCancelChoose = document.getElementById('btn-cancel-choose-username');

  if (chooseForm) {
    chooseForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.authUser || !chooseInput) return;
      if (chooseError) {
        chooseError.textContent = '';
        chooseError.classList.add('hidden');
      }
      if (btnConfirmChoose) {
        btnConfirmChoose.disabled = true;
        btnConfirmChoose.textContent = 'Salvando...';
      }
      try {
        const res = await claimFixedAccountUsername(state.authUser, chooseInput.value, {
          nickname: state.userName || state.authUser.displayName
        });
        state.accountUsername = res.username;
        state.accountHandle = res.handle;
        state.usernameLocked = true;
        if (!state.userName || state.userName === 'Aventureiro') {
          state.userName = res.nickname || res.username;
          StorageService.saveUsername(state.userName);
        }
        closeChooseUsernameModal();
        syncUserHomeProfileHeader();
        updateAvatarVisuals();
        initSocialSubscriptionsForUser(state.authUser).catch(() => {});
        if (!state.isInCall) showUserHomeScreen();
        showLayoutNotification(`✅ Usuário fixo @${res.username} definido! Você pode mudar seu apelido nas salas quando quiser.`);
      } catch (err) {
        if (chooseError) {
          chooseError.textContent = formatFirebaseAuthError(err);
          chooseError.classList.remove('hidden');
        }
      } finally {
        if (btnConfirmChoose) {
          btnConfirmChoose.disabled = false;
          btnConfirmChoose.textContent = 'Confirmar @usuário';
        }
      }
    });
  }

  if (btnCancelChoose) {
    btnCancelChoose.addEventListener('click', async () => {
      closeChooseUsernameModal();
      await logoutAccount().catch(() => {});
      showLoginScreen();
    });
  }
}

function formatTimeAgo(timestamp) {
  if (!timestamp) return 'Recente';
  const diffMs = Date.now() - timestamp;
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return 'Agora';
  if (diffMin < 60) return `Há ${diffMin} min`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `Há ${diffHours}h`;
  const diffDays = Math.floor(diffHours / 24);
  return `Há ${diffDays}d`;
}

// ============================================================================
// PRÉVIA DE MÍDIA NO LOBBY
// ============================================================================
let lobbyStream = null;
let lobbyAudioCtx = null;
let lobbyAudioSource = null;
let lobbyHighpassFilter = null;
let lobbyAudioGain = null;
let lobbyAudioAnalyser = null;
let lobbyAudioInterval = null;

function normalizeNoiseSuppressionMode(mode) {
  if (mode === 'noisegate' || mode === 'none' || mode === 'native') return mode;
  return 'native';
}

function getLobbyEffectiveHighpassFreq() {
  if (state.noiseSuppressionMode === 'none') return 10;
  if (state.noiseSuppressionMode === 'noisegate') return 75;
  return 65;
}

function isStandalonePwaEnv() {
  try {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  } catch (e) {
    return false;
  }
}

async function getMicPermissionState() {
  try {
    if (!navigator.permissions || typeof navigator.permissions.query !== 'function') return 'unknown';
    const status = await navigator.permissions.query({ name: 'microphone' });
    return status?.state || 'unknown';
  } catch (e) {
    return 'unknown';
  }
}

function isMobileTouchOrPwa() {
  try {
    const ua = navigator.userAgent || '';
    const isMobileUa = /Android|iPhone|iPad|iPod|Mobile|SamsungBrowser/i.test(ua);
    return isMobileUa || isStandalonePwaEnv();
  } catch (e) {
    return false;
  }
}

function getMicBlockedHelpHtml() {
  const standalone = isStandalonePwaEnv();
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/i.test(ua);
  const isAndroid = /Android/i.test(ua);
  const isSamsungBrowser = /SamsungBrowser/i.test(ua);
  const siteHost = escapeHtml(window.location.host || 'Sussurro');

  if (isIOS) {
    return 'O acesso ao microfone está bloqueado. No iPhone/iPad: abra <strong>Ajustes</strong> → <strong>Safari</strong> (ou <strong>Sussurro</strong>) → <strong>Microfone</strong> → <strong>Permitir</strong>, e toque no botão abaixo.';
  }
  if (isAndroid && isSamsungBrowser) {
    return `No <strong>Samsung Internet</strong>, verifique dois lugares: 1) toque no <strong>cadeado 🔒</strong> na URL (ou <strong>Menu ≡ → Configurações → Sites e downloads → Permissões do site → Microfone</strong>) e libere <strong>${siteHost}</strong>; 2) em <strong>Configurações do Android → Aplicativos → Samsung Internet → Permissões → Microfone</strong>, marque <strong>Permitir durante o uso</strong>.`;
  }
  if (standalone && isAndroid) {
    return `No Android, o microfone do app instalado fica nas configurações do <strong>navegador</strong> (não em "Info do app" do Sussurro). Abra o <strong>Chrome</strong> → <strong>⋮</strong> → <strong>Configurações</strong> → <strong>Configurações do site</strong> → <strong>Microfone</strong> → libere <strong>${siteHost}</strong> (e confirme se o próprio navegador tem permissão de <strong>Microfone</strong> nas Configurações do Android).`;
  }
  if (standalone) {
    return `O microfone foi bloqueado para este site (<strong>${siteHost}</strong>). Abra as <strong>Configurações do site</strong> no navegador onde o app foi instalado, libere o <strong>Microfone</strong> e volte para cá.`;
  }
  if (isAndroid) {
    return `O navegador bloqueou o microfone. Toque no ícone de <strong>ajustes / cadeado 🔒</strong> ao lado da URL → <strong>Permissões</strong> → <strong>Microfone → Permitir</strong> (ou verifique em <strong>Configurações do Android → Aplicativos → seu navegador → Permissões → Microfone</strong>).`;
  }
  return 'O navegador bloqueou o microfone. Toque no ícone de <strong>ajustes / cadeado 🔒</strong> ao lado da URL → <strong>Permissões</strong> → mude <strong>Microfone</strong> para <strong>Permitir</strong> e toque abaixo.';
}

let micPermRecoveryBound = false;
function watchMicPermissionRecovery() {
  if (micPermRecoveryBound) return;
  micPermRecoveryBound = true;

  const tryRecoverMicIfGranted = async () => {
    const permState = await getMicPermissionState();
    if (permState !== 'granted') return;

    if (state.isInCall && state.webrtc && !state.webrtc.hasAudioDevice) {
      await grantCallMicrophoneAccess(false);
    } else if (!state.isInCall) {
      const settingsModal = document.getElementById('settings-modal');
      const isDevicesTabOpen = !!(
        settingsModal &&
        !settingsModal.classList.contains('hidden') &&
        document.getElementById('tab-devices')?.classList.contains('active')
      );
      if (!isDevicesTabOpen) return;
      const hasLiveAudio = !!(lobbyStream && lobbyStream.getAudioTracks().some(t => t.readyState === 'live'));
      const overlay = document.getElementById('lobby-permission-prompt');
      if (!hasLiveAudio || (overlay && !overlay.classList.contains('hidden'))) {
        await initLobbyPreview(false);
        await enumerateDevices().catch(() => {});
      }
    }
  };

  try {
    if (navigator.permissions && typeof navigator.permissions.query === 'function') {
      navigator.permissions.query({ name: 'microphone' }).then((status) => {
        if (!status) return;
        status.onchange = () => {
          if (status.state === 'granted') {
            tryRecoverMicIfGranted();
          }
        };
      }).catch(() => {});
    }
  } catch (e) {}

  window.addEventListener('focus', () => {
    tryRecoverMicIfGranted();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      tryRecoverMicIfGranted();
    }
  });
}

async function initLobbyPreview(fromUserGesture = false) {
  const videoEl = document.getElementById('lobby-preview-video');
  const avatarEl = document.getElementById('lobby-preview-avatar');
  const fillEl = document.getElementById('lobby-audio-meter-fill');
  const previewBox = document.getElementById('lobby-preview-box');
  const permOverlay = document.getElementById('lobby-permission-prompt');
  const permTitle = document.getElementById('lobby-permission-title');
  const permDesc = document.getElementById('lobby-permission-desc');
  const btnRequestPerm = document.getElementById('btn-request-permissions');
  const badgeAudioText = document.getElementById('badge-lobby-audio-text');
  const badgeVideoText = document.getElementById('badge-lobby-video-text');

  if (btnRequestPerm && !btnRequestPerm.dataset.bound) {
    btnRequestPerm.dataset.bound = 'true';
    btnRequestPerm.onclick = async (e) => {
      e.stopPropagation();
      await initLobbyPreview(true);
      await enumerateDevices().catch(() => {});
    };
  }

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    if (permOverlay) {
      permOverlay.classList.remove('hidden');
      if (permTitle) permTitle.textContent = 'Mídia Indisponível';
      if (permDesc) permDesc.textContent = 'Para usar microfone e câmera no celular, acesse via conexão segura (HTTPS).';
    }
    return;
  }

  // No celular/PWA, não dispara pedido de microfone sozinho ao abrir a página antes do usuário clicar:
  // evita recusas acidentais que fazem Chrome/Samsung Internet bloquearem o site permanentemente,
  // e garante que o primeiro pedido sempre aconteça dentro de um gesto real do usuário.
  if (!fromUserGesture && isMobileTouchOrPwa()) {
    const initialPermState = await getMicPermissionState();
    if (initialPermState !== 'granted') {
      if (permOverlay) {
        permOverlay.classList.remove('hidden');
        if (initialPermState === 'denied') {
          if (permTitle) permTitle.textContent = 'Microfone Bloqueado nas Permissões';
          if (permDesc) permDesc.innerHTML = getMicBlockedHelpHtml();
          if (btnRequestPerm) {
            const span = btnRequestPerm.querySelector('span');
            if (span) span.textContent = '🔄 Já liberei — Tentar novamente';
          }
        } else {
          if (permTitle) permTitle.textContent = 'Permitir Microfone';
          if (permDesc) permDesc.textContent = 'Toque no botão abaixo para o navegador solicitar acesso ao seu microfone.';
          if (btnRequestPerm) {
            const span = btnRequestPerm.querySelector('span');
            if (span) span.textContent = '🔓 Liberar Microfone';
          }
        }
      }
      if (videoEl) videoEl.style.display = 'none';
      if (avatarEl) avatarEl.style.display = 'none';
      if (badgeAudioText) badgeAudioText.textContent = initialPermState === 'denied' ? 'Mic Bloqueado' : 'Aguardando Mic';
      if (badgeVideoText) badgeVideoText.textContent = 'Câmera Off';
      return;
    }
  }

  // Encerra stream anterior da prévia se houver
  if (lobbyStream) {
    lobbyStream.getTracks().forEach(t => t.stop());
    lobbyStream = null;
  }

  let acquiredAudio = false;
  let acquiredVideo = false;
  let lastMicErr = null;
  const combinedStream = new MediaStream();

  // CRÍTICO: No clique do usuário (especialmente PWA/iOS/Android), NÃO fazer await em enumerateDevices()
  // antes de getUserMedia() para não perder o token de gesto do usuário.
  try {
    let resolvedAudioId = state.selectedAudioDeviceId;
    const isDefaultAlias = !resolvedAudioId || resolvedAudioId === 'default' || resolvedAudioId === 'communications';
    if (!fromUserGesture && !isDefaultAlias && typeof navigator.mediaDevices.enumerateDevices === 'function') {
      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        const audioInputs = devs.filter(d => d.kind === 'audioinput' && d.deviceId);
        if (!audioInputs.some(d => d.deviceId === resolvedAudioId)) {
          resolvedAudioId = null;
        }
      } catch (e) {}
    }

    const isNativeNs = state.noiseSuppressionMode === 'native';
    const isGate = state.noiseSuppressionMode === 'noisegate';
    const useEcho = state.noiseSuppressionMode !== 'none';
    const useBrowserAgc = isGate;
    const useBrowserNs = isNativeNs;
    const useSimpleMobileRequest = fromUserGesture && isMobileTouchOrPwa() && isDefaultAlias;
    const audioConstraints = useSimpleMobileRequest
      ? true
      : (resolvedAudioId && resolvedAudioId !== 'default' && resolvedAudioId !== 'communications')
        ? { deviceId: { ideal: resolvedAudioId }, echoCancellation: useEcho, noiseSuppression: useBrowserNs, autoGainControl: useBrowserAgc }
        : { echoCancellation: useEcho, noiseSuppression: useBrowserNs, autoGainControl: useBrowserAgc };

    const bothStream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints,
      video: false
    });

    bothStream.getAudioTracks().forEach(t => {
      combinedStream.addTrack(t);
      acquiredAudio = true;
    });
  } catch (bothErr) {
    lastMicErr = bothErr;
    // Fallback simples: tenta apenas audio: true sem nenhuma constraint extra
    try {
      const audioOnly = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      audioOnly.getAudioTracks().forEach(t => {
        combinedStream.addTrack(t);
        acquiredAudio = true;
      });
    } catch (audioErr) {
      lastMicErr = audioErr;
      console.warn('[Lobby] Microfone ainda não liberado:', audioErr);
    }
  }

  if (!acquiredAudio && !acquiredVideo) {
    const permState = await getMicPermissionState();
    const isBlocked = permState === 'denied' || (fromUserGesture && (lastMicErr?.name === 'NotAllowedError' || lastMicErr?.name === 'PermissionDeniedError'));

    if (permOverlay) {
      permOverlay.classList.remove('hidden');
      if (isBlocked) {
        if (permTitle) permTitle.textContent = 'Microfone Bloqueado nas Permissões';
        if (permDesc) permDesc.innerHTML = getMicBlockedHelpHtml();
        if (btnRequestPerm) {
          const span = btnRequestPerm.querySelector('span');
          if (span) span.textContent = '🔄 Já liberei — Tentar novamente';
        }
        if (fromUserGesture) {
          showLayoutNotification('⚠️ Permissão bloqueada pelo navegador ou Android. Siga as instruções na tela para liberar.', 5000);
        }
      } else {
        if (permTitle) permTitle.textContent = 'Permitir Microfone';
        if (permDesc) permDesc.textContent = 'Toque no botão abaixo para o navegador solicitar acesso ao seu microfone.';
        if (btnRequestPerm) {
          const span = btnRequestPerm.querySelector('span');
          if (span) span.textContent = '🔓 Liberar Microfone';
        }
        if (fromUserGesture) {
          showLayoutNotification('⚠️ Não foi possível acessar o microfone. Verifique se ele não está em uso ou bloqueado.');
        }
      }
    }
    if (badgeAudioText) badgeAudioText.textContent = 'Mic Sem Permissão';
    if (badgeVideoText) badgeVideoText.textContent = 'Câmera Off';
    return;
  }

  // Se conseguiu o microfone, oculta o overlay de bloqueio e restaura rótulo padrão
  if (permOverlay) permOverlay.classList.add('hidden');
  if (btnRequestPerm) {
    const span = btnRequestPerm.querySelector('span');
    if (span) span.textContent = '🔓 Liberar Microfone';
  }
  lobbyStream = combinedStream;

  if (badgeAudioText) badgeAudioText.textContent = acquiredAudio ? 'Mic Ativo' : 'Sem Mic';
  if (badgeVideoText) badgeVideoText.textContent = acquiredVideo ? 'Vídeo Ativo' : 'Sem Câmera';

  if (videoEl) {
    if (acquiredVideo) {
      videoEl.style.display = 'block';
      if (avatarEl) avatarEl.style.display = 'none';
      videoEl.srcObject = lobbyStream;
      videoEl.play().catch(() => {});

      const lobbyCanvas = document.getElementById('lobby-preview-canvas');
      const lobbyAcc = document.getElementById('lobby-preview-accessory');
      const lobbyAtmo = document.getElementById('lobby-atmosphere-overlay');
      videoEffects.startPipeline('lobby', videoEl, lobbyCanvas, lobbyAcc, lobbyAtmo);
    } else {
      videoEl.style.display = 'none';
      if (avatarEl) avatarEl.style.display = 'flex';
      videoEffects.stopPipeline('lobby');
    }
  }

  // Medidor de áudio do Lobby (e aba Configurações enquanto fora da chamada)
  if (acquiredAudio) {
    try {
      if (lobbyAudioInterval) {
        clearInterval(lobbyAudioInterval);
        lobbyAudioInterval = null;
      }
      if (lobbyAudioCtx) {
        lobbyAudioCtx.close().catch(() => {});
        lobbyAudioCtx = null;
      }
      lobbyAudioSource = null;
      lobbyHighpassFilter = null;
      lobbyAudioGain = null;

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        try {
          lobbyAudioCtx = new AudioCtx({ sampleRate: 48000, latencyHint: 'balanced' });
        } catch (rateErr) {
          lobbyAudioCtx = new AudioCtx();
        }
        if (lobbyAudioCtx.state === 'suspended') {
          lobbyAudioCtx.resume().catch(() => {});
        }
        lobbyAudioSource = lobbyAudioCtx.createMediaStreamSource(lobbyStream);
        lobbyHighpassFilter = lobbyAudioCtx.createBiquadFilter();
        lobbyHighpassFilter.type = 'highpass';
        lobbyHighpassFilter.frequency.setValueAtTime(getLobbyEffectiveHighpassFreq(), lobbyAudioCtx.currentTime);

        lobbyAudioGain = lobbyAudioCtx.createGain();
        lobbyAudioGain.gain.setValueAtTime((state.micGain || 160) / 100, lobbyAudioCtx.currentTime);
        lobbyAudioAnalyser = lobbyAudioCtx.createAnalyser();
        lobbyAudioAnalyser.fftSize = 256;

        lobbyAudioSource.connect(lobbyHighpassFilter);
        lobbyHighpassFilter.connect(lobbyAudioGain);
        lobbyAudioGain.connect(lobbyAudioAnalyser);
        const lobbySilentPull = lobbyAudioCtx.createGain();
        lobbySilentPull.gain.setValueAtTime(0, lobbyAudioCtx.currentTime);
        lobbyAudioAnalyser.connect(lobbySilentPull);
        lobbySilentPull.connect(lobbyAudioCtx.destination);

        const buffer = new Uint8Array(lobbyAudioAnalyser.frequencyBinCount);
        const settingsFillEl = document.getElementById('settings-audio-meter-fill');

        lobbyAudioInterval = setInterval(() => {
          lobbyAudioAnalyser.getByteFrequencyData(buffer);
          let sum = 0;
          for (let i = 0; i < buffer.length; i++) sum += buffer[i];
          const avg = sum / buffer.length;
          const pct = Math.min(100, Math.round((avg / 55) * 100));
          if (fillEl) fillEl.style.width = pct + '%';
          if (settingsFillEl && !state.isInCall) settingsFillEl.style.width = pct + '%';

          if (!state.isInCall) {
            let isPassing = true;
            if (state.noiseSuppressionMode === 'noisegate') {
              isPassing = avg >= (4 + state.noiseGateThreshold * 0.6);
            }
            updateNoiseGateIndicator(isPassing, Math.round(avg), state.noiseGateThreshold);
          }

          if (previewBox) {
            const pImg = document.getElementById('lobby-preview-custom-img');
            const pAcc = document.getElementById('lobby-preview-accessory');
            const pAv = document.getElementById('lobby-preview-avatar');

            if (avg > 15) {
              previewBox.classList.add('speaking');
              if (state.pngtuberBounce) {
                pImg?.classList.add('bounce-active');
                pAcc?.classList.add('bounce-active');
              }
              if (state.pngtuberGlow) {
                pAv?.classList.add('glow-active');
              }
            } else {
              previewBox.classList.remove('speaking');
              pImg?.classList.remove('bounce-active');
              pAcc?.classList.remove('bounce-active');
              pAv?.classList.remove('glow-active');
            }
          }
        }, 80);
      }
    } catch (audioCtxErr) {
      console.warn('[Lobby] Aviso no medidor de áudio:', audioCtxErr);
    }
  }

  applyFiltersAndAvatarVisuals();
}

function stopLobbyPreview() {
  videoEffects.stopPipeline('lobby');
  if (lobbyStream) {
    try { lobbyStream.getTracks().forEach(t => t.stop()); } catch (e) {}
    lobbyStream = null;
  }
  const lobbyVideo = document.getElementById('lobby-preview-video');
  if (lobbyVideo) {
    try { lobbyVideo.pause(); } catch (e) {}
    lobbyVideo.srcObject = null;
  }
  if (lobbyAudioInterval) {
    clearInterval(lobbyAudioInterval);
    lobbyAudioInterval = null;
  }
  if (lobbyAudioCtx) {
    try { lobbyAudioCtx.close().catch(() => {}); } catch (e) {}
    lobbyAudioCtx = null;
  }
  lobbyAudioSource = null;
  lobbyHighpassFilter = null;
  lobbyAudioGain = null;
  lobbyAudioAnalyser = null;

  const fillEl = document.getElementById('lobby-audio-meter-fill');
  const settingsFillEl = document.getElementById('settings-audio-meter-fill');
  if (fillEl) fillEl.style.width = '0%';
  if (settingsFillEl && !state.isInCall) settingsFillEl.style.width = '0%';
}

// ============================================================================
// ENUMERAÇÃO DE DISPOSITIVOS (Microfones e Câmeras / OBS)
// ============================================================================
let cachedAudioInputs = [];
let cachedVideoInputs = [];

function isSettingsDevicesPreviewVisible() {
  const modal = document.getElementById('settings-modal');
  return !!(modal && !modal.classList.contains('hidden') && document.getElementById('tab-devices')?.classList.contains('active'));
}

async function switchSelectedAudioDevice(deviceId) {
  state.selectedAudioDeviceId = deviceId;
  StorageService.saveAudioDevice(deviceId);
  const selectLobbyMic = document.getElementById('select-lobby-mic');
  const selectSettingsMic = document.getElementById('settings-select-mic');
  if (selectLobbyMic) selectLobbyMic.value = deviceId;
  if (selectSettingsMic) selectSettingsMic.value = deviceId;
  if (state.isInCall && state.webrtc) {
    await state.webrtc.switchAudioDevice(deviceId);
  } else if (lobbyStream || isSettingsDevicesPreviewVisible()) {
    await initLobbyPreview();
  }
}

async function switchSelectedVideoDevice(deviceId) {
  state.selectedVideoDeviceId = deviceId;
  StorageService.saveVideoDevice(deviceId);
  const selectLobbyCam = document.getElementById('select-lobby-cam');
  const selectSettingsCam = document.getElementById('settings-select-cam');
  if (selectLobbyCam) selectLobbyCam.value = deviceId;
  if (selectSettingsCam) selectSettingsCam.value = deviceId;
  try {
    if (state.isInCall && state.webrtc) {
      await state.webrtc.switchVideoDevice(deviceId);
    } else if (lobbyStream || isSettingsDevicesPreviewVisible()) {
      await initLobbyPreview();
    }
    if (typeof window.__isSettingsCamPreviewActive === 'function' && window.__isSettingsCamPreviewActive()) {
      window.__stopSettingsCamPreview?.();
      await window.__startSettingsCamPreview?.();
    }
  } catch (err) {
    console.error('[Video] Erro ao alternar dispositivo de câmera:', err);
    recordUserTelemetryLog({
      level: 'error',
      category: 'camera',
      message: `Erro ao trocar câmera: ${err?.message || err}`,
      details: err?.stack || null,
      immediate: true
    });
    showLayoutNotification('⚠️ Não foi possível alternar para a câmera selecionada.', 4500);
  }
}

async function enumerateDevices() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const selectLobbyMic = document.getElementById('select-lobby-mic');
    const selectLobbyCam = document.getElementById('select-lobby-cam');
    const selectSettingsMic = document.getElementById('settings-select-mic');
    const selectSettingsCam = document.getElementById('settings-select-cam');

    if (selectLobbyMic) selectLobbyMic.innerHTML = '';
    if (selectLobbyCam) selectLobbyCam.innerHTML = '';
    if (selectSettingsMic) selectSettingsMic.innerHTML = '';
    if (selectSettingsCam) selectSettingsCam.innerHTML = '';

    cachedAudioInputs = [];
    cachedVideoInputs = [];
    let audioCount = 0;
    let videoCount = 0;

    devices.forEach(dev => {
      if (dev.kind === 'audioinput') {
        audioCount++;
        const label = dev.label || `Microfone ${audioCount}`;
        cachedAudioInputs.push({ deviceId: dev.deviceId, label });
        const opt1 = new Option(label, dev.deviceId);
        const opt2 = new Option(label, dev.deviceId);
        if (dev.deviceId === state.selectedAudioDeviceId) {
          opt1.selected = true;
          opt2.selected = true;
        }
        selectLobbyMic?.add(opt1);
        selectSettingsMic?.add(opt2);
      } else if (dev.kind === 'videoinput') {
        videoCount++;
        let label = dev.label || `Câmera ${videoCount}`;
        // Destaca OBS Virtual Camera ou ManyCam no nome
        if (label.toLowerCase().includes('obs') || label.toLowerCase().includes('virtual')) {
          label = `🎥 ${label} (Câmera Virtual)`;
        }
        cachedVideoInputs.push({ deviceId: dev.deviceId, label });
        const opt1 = new Option(label, dev.deviceId);
        const opt2 = new Option(label, dev.deviceId);
        if (dev.deviceId === state.selectedVideoDeviceId) {
          opt1.selected = true;
          opt2.selected = true;
        }
        selectLobbyCam?.add(opt1);
        selectSettingsCam?.add(opt2);
      }
    });

    if (selectLobbyMic) selectLobbyMic.onchange = (e) => switchSelectedAudioDevice(e.target.value);
    if (selectSettingsMic) selectSettingsMic.onchange = (e) => switchSelectedAudioDevice(e.target.value);

    if (selectLobbyCam) selectLobbyCam.onchange = (e) => switchSelectedVideoDevice(e.target.value);
    if (selectSettingsCam) selectSettingsCam.onchange = (e) => switchSelectedVideoDevice(e.target.value);

  } catch (err) {
    console.error('[Media] Erro ao enumerar dispositivos:', err);
  }
}

const QUICK_MIC_MODES = [
  { id: 'native', label: 'supressor', title: 'supressor (Nativo do Chromium)' },
  { id: 'noisegate', label: 'noisegate', title: 'noisegate (Portão de Ruído)' },
  { id: 'none', label: 'mic aberto', title: 'mic aberto (Sem supressão)' }
];

function renderQuickMicSuppressionGroup(container, mode) {
  if (!container) return;
  container.innerHTML = '';

  if (mode !== 'noisegate') {
    container.style.display = 'none';
    return;
  }

  container.style.display = '';

  const supHeader = document.createElement('div');
  supHeader.className = 'quick-mic-slider-header';
  const supLabel = document.createElement('span');
  supLabel.textContent = '🛡️ Noise Gate';

  const supVal = document.createElement('span');
  supVal.id = 'quick-noise-gate-val';
  supVal.className = 'quick-mic-slider-val';
  supVal.textContent = String(state.noiseGateThreshold);
  supHeader.appendChild(supLabel);
  supHeader.appendChild(supVal);

  const supSlider = document.createElement('input');
  supSlider.type = 'range';
  supSlider.id = 'quick-slider-noise-gate';
  supSlider.className = 'tile-volume-slider';
  supSlider.min = '2';
  supSlider.max = '40';
  supSlider.step = '1';
  supSlider.value = String(state.noiseGateThreshold);
  supSlider.oninput = (e) => {
    e.stopPropagation();
    setNoiseGateThreshold(e.target.value);
  };

  const supHints = document.createElement('div');
  supHints.className = 'quick-mic-slider-hints';
  supHints.innerHTML = '<span>2 (Sensível)</span><span>14 (Padrão)</span><span>40 (Forte)</span>';

  container.appendChild(supHeader);
  container.appendChild(supSlider);
  container.appendChild(supHints);
}

function updateQuickMicTripleSwitchState(menu, mode) {
  const switchRow = menu.querySelector('.quick-mic-mode-row');
  if (!switchRow) return;
  const activeMeta = QUICK_MIC_MODES.find(m => m.id === mode) || QUICK_MIC_MODES[0];
  switchRow.dataset.mode = activeMeta.id;

  const badge = switchRow.querySelector('.quick-mic-mode-active-label');
  if (badge) {
    badge.textContent = activeMeta.label;
    badge.dataset.mode = activeMeta.id;
    badge.title = `Ativo: ${activeMeta.title} (clique para alternar)`;
  }

  const triSwitch = switchRow.querySelector('.quick-mic-tri-switch');
  if (triSwitch) {
    triSwitch.dataset.mode = activeMeta.id;
    triSwitch.querySelectorAll('.quick-mic-tri-stop').forEach((stopBtn) => {
      const isCurrent = stopBtn.dataset.mode === activeMeta.id;
      stopBtn.classList.toggle('active', isCurrent);
      stopBtn.setAttribute('aria-checked', isCurrent ? 'true' : 'false');
    });
  }
}

function renderQuickMicMenuContent(menu) {
  if (!menu) return;
  const mode = normalizeNoiseSuppressionMode(state.noiseSuppressionMode);

  // Se o menu já estiver montado, atualiza em-loco para animar o switch triplo suavemente
  const existingSwitch = menu.querySelector('.quick-mic-mode-row');
  const existingSupGroup = menu.querySelector('#quick-mic-suppression-group');
  if (existingSwitch && existingSupGroup) {
    updateQuickMicTripleSwitchState(menu, mode);
    renderQuickMicSuppressionGroup(existingSupGroup, mode);
    return;
  }

  menu.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'quick-device-header';
  header.textContent = 'Ajuste Rápido de Áudio';
  menu.appendChild(header);

  const slidersWrap = document.createElement('div');
  slidersWrap.className = 'quick-mic-sliders';

  // 1. Switch Triplo de Modo (supressor / noisegate / mic aberto — exibe somente a função ativa)
  const modeRow = document.createElement('div');
  modeRow.className = 'quick-mic-mode-row';
  modeRow.dataset.mode = mode;

  const modeActiveBtn = document.createElement('button');
  modeActiveBtn.type = 'button';
  modeActiveBtn.className = 'quick-mic-mode-active-label';
  modeActiveBtn.onclick = (e) => {
    e.stopPropagation();
    const cur = normalizeNoiseSuppressionMode(state.noiseSuppressionMode);
    const curIdx = QUICK_MIC_MODES.findIndex(m => m.id === cur);
    const next = QUICK_MIC_MODES[(curIdx + 1) % QUICK_MIC_MODES.length];
    setNoiseSuppressionMode(next.id);
  };

  const triSwitch = document.createElement('div');
  triSwitch.className = 'quick-mic-tri-switch';
  triSwitch.setAttribute('role', 'radiogroup');
  triSwitch.setAttribute('aria-label', 'Modo de captação do microfone');

  const triThumb = document.createElement('span');
  triThumb.className = 'quick-mic-tri-thumb';
  triThumb.setAttribute('aria-hidden', 'true');
  triSwitch.appendChild(triThumb);

  QUICK_MIC_MODES.forEach((opt) => {
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'quick-mic-tri-stop';
    stopBtn.dataset.mode = opt.id;
    stopBtn.title = opt.title;
    stopBtn.setAttribute('role', 'radio');
    stopBtn.setAttribute('aria-label', opt.title);
    stopBtn.onclick = (e) => {
      e.stopPropagation();
      if (normalizeNoiseSuppressionMode(state.noiseSuppressionMode) !== opt.id) {
        setNoiseSuppressionMode(opt.id);
      } else {
        const curIdx = QUICK_MIC_MODES.findIndex(m => m.id === opt.id);
        const next = QUICK_MIC_MODES[(curIdx + 1) % QUICK_MIC_MODES.length];
        setNoiseSuppressionMode(next.id);
      }
    };
    triSwitch.appendChild(stopBtn);
  });

  modeRow.appendChild(modeActiveBtn);
  modeRow.appendChild(triSwitch);
  slidersWrap.appendChild(modeRow);

  // 2. Barra de Volume do Microfone (Ganho 50% a 300%)
  const volGroup = document.createElement('div');
  volGroup.className = 'quick-mic-slider-group';

  const volHeader = document.createElement('div');
  volHeader.className = 'quick-mic-slider-header';
  const volLabel = document.createElement('span');
  volLabel.textContent = '🎙️ Volume do Mic';
  const volVal = document.createElement('span');
  volVal.id = 'quick-mic-gain-val';
  volVal.className = 'quick-mic-slider-val';
  volVal.textContent = `${state.micGain}%`;
  volHeader.appendChild(volLabel);
  volHeader.appendChild(volVal);

  const volSlider = document.createElement('input');
  volSlider.type = 'range';
  volSlider.id = 'quick-slider-mic-gain';
  volSlider.className = 'tile-volume-slider';
  volSlider.min = '50';
  volSlider.max = '300';
  volSlider.step = '10';
  volSlider.value = String(state.micGain);
  volSlider.oninput = (e) => {
    e.stopPropagation();
    setMicGain(e.target.value);
  };

  const volHints = document.createElement('div');
  volHints.className = 'quick-mic-slider-hints';
  volHints.innerHTML = '<span>50%</span><span>160% (Padrão)</span><span>300%</span>';

  volGroup.appendChild(volHeader);
  volGroup.appendChild(volSlider);
  volGroup.appendChild(volHints);
  slidersWrap.appendChild(volGroup);

  // 3. Barra do Supressor / Noise Gate
  const supGroup = document.createElement('div');
  supGroup.id = 'quick-mic-suppression-group';
  supGroup.className = 'quick-mic-slider-group';
  renderQuickMicSuppressionGroup(supGroup, mode);

  slidersWrap.appendChild(supGroup);
  menu.appendChild(slidersWrap);

  updateQuickMicTripleSwitchState(menu, mode);
}

async function toggleQuickDeviceMenu(kind) {
  const isMic = (kind === 'mic');
  const menu = document.getElementById(isMic ? 'quick-mic-menu' : 'quick-cam-menu');
  const otherMenu = document.getElementById(isMic ? 'quick-cam-menu' : 'quick-mic-menu');
  if (!menu) return;

  if (otherMenu) otherMenu.classList.add('hidden');
  document.getElementById('layout-dropdown-menu')?.classList.add('hidden');
  document.getElementById('tile-context-menu')?.classList.add('hidden');

  const isCurrentlyOpen = !menu.classList.contains('hidden');
  if (isCurrentlyOpen) {
    menu.classList.add('hidden');
    return;
  }

  if (isMic) {
    renderQuickMicMenuContent(menu);
  } else {
    let list = cachedVideoInputs;
    if (!list.length) {
      await enumerateDevices();
      list = cachedVideoInputs;
    }

    const activeId = state.selectedVideoDeviceId || document.getElementById('settings-select-cam')?.value || '';

    menu.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'quick-device-header';
    header.textContent = 'Câmera / OBS';
    menu.appendChild(header);

    const listWrap = document.createElement('div');
    listWrap.className = 'quick-device-list';

    if (list.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'quick-device-empty';
      emptyEl.textContent = 'Nenhuma câmera encontrada';
      listWrap.appendChild(emptyEl);
    } else {
      list.forEach((dev, idx) => {
        const isActive = activeId ? (dev.deviceId === activeId) : (idx === 0);
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `quick-device-item${isActive ? ' active' : ''}`;
        item.title = dev.label;

        const check = document.createElement('span');
        check.className = 'quick-device-check';
        check.textContent = isActive ? '✓' : '';

        const labelSpan = document.createElement('span');
        labelSpan.className = 'quick-device-label';
        labelSpan.textContent = dev.label;

        item.appendChild(check);
        item.appendChild(labelSpan);
        item.onclick = async (e) => {
          e.stopPropagation();
          menu.classList.add('hidden');
          await switchSelectedVideoDevice(dev.deviceId);
          showLayoutNotification(`📷 Câmera: ${dev.label}`);
        };
        listWrap.appendChild(item);
      });
    }

    menu.appendChild(listWrap);

    const divider = document.createElement('div');
    divider.className = 'quick-device-divider';
    menu.appendChild(divider);

    const settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.className = 'quick-device-footer-btn';
    settingsBtn.textContent = '⚙️ Configurações de Vídeo...';
    settingsBtn.onclick = (e) => {
      e.stopPropagation();
      menu.classList.add('hidden');
      openSettingsModal('tab-devices');
    };
    menu.appendChild(settingsBtn);

    const filtersBtn = document.createElement('button');
    filtersBtn.type = 'button';
    filtersBtn.className = 'quick-device-footer-btn';
    filtersBtn.textContent = '🎭 Filtros & Avatar...';
    filtersBtn.onclick = (e) => {
      e.stopPropagation();
      menu.classList.add('hidden');
      openSettingsModal('tab-filters');
    };
    menu.appendChild(filtersBtn);
  }

  // Abre e garante que não saia da largura da janela
  menu.style.left = '0';
  menu.style.right = 'auto';
  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth - 8) {
    menu.style.left = 'auto';
    menu.style.right = '0';
    const adjustedRect = menu.getBoundingClientRect();
    if (adjustedRect.left < 8) {
      menu.style.right = `${Math.round(adjustedRect.left - 8)}px`;
    }
  }
}

// ============================================================================
// INÍCIO E GERENCIAMENTO DA CHAMADA
// ============================================================================
function updateCallPrivateBadge(isPrivate) {
  const badge = document.getElementById('call-private-badge');
  if (badge) {
    badge.classList.toggle('hidden', !isPrivate);
  }
}

let startCallCheckSeq = 0;

async function startCall(roomId, options = {}) {
  const wantAdminMonitor = !!options.adminMonitor;
  if (wantAdminMonitor && (!state.isAdmin || !state.authUser)) {
    showLayoutNotification('❌ Acesso restrito a contas registradas como Administrador.', 5000);
    return;
  }

  const checkSeq = ++startCallCheckSeq;
  const normalizedRoomId = normalizeRoomIdForSignaling(roomId);
  if (!normalizedRoomId) return;

  if (
    state.isInCall &&
    state.currentRoomId &&
    normalizeRoomIdForSignaling(state.currentRoomId) === normalizedRoomId &&
    !!state.isObserver === !!options.observer &&
    !!state.isAdminMonitor === wantAdminMonitor
  ) {
    setInCallHomeOpen(false);
    showLayoutNotification('✅ Você já está nesta sala.');
    return;
  }

  // Bloqueia entrada definitiva em sala permanente ou expulsão temporária (dono permanente e admin têm proteção)
  const myClientOwnerId = StorageService.getClientOwnerId();
  const [kickStatus, permanentBlockStatus] = await Promise.all([
    checkActiveKickInRoom(normalizedRoomId, {
      accountUid: state.authUser?.uid || null,
      clientOwnerId: myClientOwnerId,
      isOwner: false,
      isAdmin: !!state.isAdmin
    }).catch(() => ({ blocked: false })),
    checkPermanentRoomBlockForUser(normalizedRoomId, {
      accountUid: state.authUser?.uid || null,
      clientOwnerId: myClientOwnerId,
      isAdmin: !!state.isAdmin
    }).catch(() => ({ blocked: false, meta: null }))
  ]);
  if (checkSeq !== startCallCheckSeq) return;

  if (permanentBlockStatus?.blocked) {
    StorageService.deleteRoom(normalizedRoomId);
    if (normalizedRoomId !== roomId) StorageService.deleteRoom(roomId);
    showLayoutNotification('🚫 Você foi bloqueado pelo dono desta sala permanente e não pode entrar (nem por convite ou amigo).', 7000);
    return;
  }

  if (kickStatus?.blocked) {
    let amPermanentOwner = isPermanentRoomOwner(permanentBlockStatus?.meta);
    if (!amPermanentOwner && !permanentBlockStatus?.meta) {
      try {
        const metaRes = await fetch(`${getFirebaseDbUrl()}/rooms/${encodeURIComponent(normalizedRoomId)}/meta.json`, { cache: 'no-store' });
        if (metaRes.ok) {
          const metaVal = await metaRes.json().catch(() => null);
          amPermanentOwner = isPermanentRoomOwner(metaVal);
        }
      } catch (e) {}
    }
    if (checkSeq !== startCallCheckSeq) return;
    if (!amPermanentOwner || kickStatus.kick?.kickedByRole === 'admin') {
      if (!amPermanentOwner) {
        showLayoutNotification('🚫 Você foi expulso desta sala recentemente. Aguarde alguns instantes antes de tentar entrar novamente.', 6000);
        return;
      }
    }
  }

  // Detecta se a mesma conta já está ativa na mesma chamada em outro dispositivo/aba
  if (state.authUser?.uid && !options.forceTakeover) {
    const dupCheck = await checkDuplicateAccountInRoom(normalizedRoomId, {
      accountUid: state.authUser.uid,
      sessionId: APP_SESSION_ID
    }).catch(() => ({ hasDuplicate: false, peers: [] }));
    if (checkSeq !== startCallCheckSeq) return;
    if (dupCheck?.hasDuplicate && Array.isArray(dupCheck.peers) && dupCheck.peers.length > 0) {
      openDuplicateSessionCallModal({
        rawRoomId: roomId,
        normalizedRoomId,
        options,
        duplicatePeers: dupCheck.peers
      });
      return;
    }
  }

  if (state.isInCall) {
    leaveCall({ toLobby: false });
  }

  cleanupRoomModerationSubscription();
  callJoinedTimestamp = Date.now();
  seenKickIds.clear();
  seenCallTakeoverKeys.clear();
  state.currentRoomMeta = null;
  state.currentRoomModerators = {};
  state.currentRoomBlockedUsers = {};
  state.currentRoomStage = null;
  state.audienceMuteMeta = null;
  state.isCurrentRoomOwner = false;
  state.isCurrentRoomModerator = false;
  syncAudienceMuteUi();

  state.isAdminMonitor = wantAdminMonitor;
  state.isObserver = wantAdminMonitor ? false : !!options.observer;
  if (state.isAdminMonitor) {
    state.isAudioMuted = true;
    state.isVideoOff = true;
  }
  state.currentRoomIsPrivate = !!options.isPrivate;
  state.currentRoomId = roomId;
  applyObserverModeUi();
  updateCallPrivateBadge(state.currentRoomIsPrivate);

  // Salva apenas salas PERMANENTES no histórico do usuário (salas temporárias nunca ficam gravadas)
  const liveInfo = firebaseRoomsById.get(roomId);
  const resolvedIsPermanent = typeof options.isPermanent === 'boolean'
    ? options.isPermanent
    : !!(permanentBlockStatus?.meta?.isPermanent || (liveInfo && liveInfo.isPermanent));
  const resolvedName = options.roomName || permanentBlockStatus?.meta?.name || (liveInfo && liveInfo.name) || undefined;
  const resolvedOwner = options.ownerClientId || permanentBlockStatus?.meta?.ownerClientId || (liveInfo && liveInfo.ownerClientId) || undefined;

  if (!state.isAdminMonitor && resolvedIsPermanent) {
    StorageService.saveRoom(roomId, {
      name: resolvedName,
      isPrivate: !!state.currentRoomIsPrivate,
      isPermanent: true,
      ownerClientId: resolvedOwner
    });
  }

  // Posições travadas por nome valem só para a mesma sala
  if (state.fixedLockRoom !== roomId) {
    state.fixedLockRoom = roomId;
    state.fixedLockSlots = [];
  }

  // Encerra pipeline e stream prévia do lobby para liberar o hardware e modelos
  stopLobbyPreview();

  // Transiciona telas
  state.inCallHomeOpen = false;
  setFriendsPanelOpen(false);
  document.getElementById('lobby-screen')?.classList.add('hidden');
  document.getElementById('user-home-screen')?.classList.add('hidden');
  document.getElementById('user-home-screen')?.classList.remove('in-call-home-overlay', 'in-call-home-minimized');
  document.documentElement.classList.remove('in-call-home-open');
  const callScreenEl = document.getElementById('call-screen');
  if (callScreenEl) {
    callScreenEl.classList.remove('hidden', 'is-minimized-for-home');
  }
  document.getElementById('call-room-title').textContent = roomId;
  state.isInCall = true;
  syncInCallActiveBanner();
  window.__syncDesktopWindowLayout?.();
  syncMyPresenceToRtdb();

  // Inicia MediaSession + Keep-Alive de áudio IMEDIATAMENTE dentro do clique do usuário
  // (antes de qualquer await) para o Android/Samsung liberar reprodução em segundo plano
  startBackgroundAudioKeepAlive(roomId);

  // No celular/PWA, desbloqueia contexto de áudio no gesto de entrada; no Desktop, cria só sob demanda (>100% vol)
  if (isMobileTouchOrPwa()) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        const dummyCtx = new AudioCtx();
        const closeDummy = () => dummyCtx.close().catch(() => {});
        if (dummyCtx.state === 'suspended') {
          dummyCtx.resume().catch(() => {}).finally(closeDummy);
        } else {
          closeDummy();
        }
      }
    } catch (e) {}
  }

  // Por padrão, ao entrar na chamada NÃO liga a câmera automaticamente
  state.isVideoOff = true;
  updateCamUI();

  // Instancia controlador WebRTC Mesh
  if (isMobileTouchOrPwa()) {
    getRemotePlaybackContext(true);
  }
  state.webrtc = new TavernWebRTC({
    name: state.userName,
    role: state.userRole,
    classIcon: state.userClassIcon || '⚔️',
    customAvatar: state.customAvatar || null,
    accountUid: state.authUser?.uid || null,
    accountHandle: state.accountHandle || null,
    accountUsername: state.accountUsername || null,
    clientOwnerId: myClientOwnerId,
    sessionId: APP_SESSION_ID,
    isAdmin: !!state.isAdmin,
    audioDeviceId: state.selectedAudioDeviceId,
    videoDeviceId: state.selectedVideoDeviceId,
    noiseSuppressionMode: state.noiseSuppressionMode,
    noiseGateThreshold: state.noiseGateThreshold,
    micGain: state.micGain,
    hayfaPcMode: !!state.hayfaPcMode,
    audioOnlyDataSaver: !!state.mobileAudioOnlyMode,
    audioPriorityMode: state.audioPriorityMode !== false,
    observer: state.isObserver,
    adminMonitor: !!state.isAdminMonitor,
    isPrivate: !!state.currentRoomIsPrivate,
    isPermanent: resolvedIsPermanent,

    onNetworkAudioPriorityChange: ({ active, reason }) => {
      if (state.webrtc?.peers) {
        for (const [pid, pObj] of state.webrtc.peers.entries()) {
          if (!pObj || pObj.peerInfo?.observer || pObj.peerInfo?.adminMonitor) continue;
          if (pObj.remoteStream) {
            addOrUpdatePeerTile(pid, pObj.peerInfo || peerTileCache.get(pid) || {}, pObj.remoteStream);
          }
        }
      }
      if (active) {
        const why = reason === 'pc-lento'
          ? 'PC sobrecarregado detectado'
          : 'Internet lenta detectada';
        showLayoutNotification(`🎙️ ${why}: priorizando o áudio para evitar cortes (vídeos pausados temporariamente).`);
      } else if (reason === 'recovered') {
        showLayoutNotification('🎥 Conexão estabilizada: vídeos dos participantes restaurados.');
      }
    },

    onTelemetryLog: (entry) => {
      recordUserTelemetryLog({
        ...entry,
        roomId: entry?.roomId || state.currentRoomId || roomId,
        immediate: entry?.level === 'disconnect' || entry?.level === 'error' || entry?.category === 'camera'
      });
    },

    onCameraError: (err, stage) => {
      const code = err?.code || err?.name || '';
      let msg = '⚠️ Não foi possível ligar a câmera.';
      if (stage === 'publish') {
        msg = '⚠️ Câmera aberta localmente, mas falhou ao enviar para a sala. Se continuar sem imagem, tente desligar e ligar a câmera.';
      } else if (code === 'MEDIA_TIMEOUT' || code === 'MediaTimeoutError') {
        msg = '⚠️ A câmera demorou muito para responder (driver/webcam ocupada). Verifique se outro programa está usando a câmera.';
      } else if (code === 'NotAllowedError' || code === 'PermissionDeniedError') {
        msg = '⚠️ Permissão da câmera negada pelo navegador/Windows.';
      } else if (code === 'NotReadableError' || code === 'TrackStartError') {
        msg = '⚠️ A câmera está ocupada por outro aplicativo (Discord, OBS, navegador) ou bloqueada.';
      } else if (code === 'NotFoundError' || code === 'DevicesNotFoundError') {
        msg = '⚠️ Nenhuma câmera conectada foi encontrada.';
      }
      showLayoutNotification(msg, 5500);
    },

    onNoAudioWarning: (warningMsg) => {
      state.isAudioMuted = true;
      updateMicUI();
      updateAvatarVisuals();
      showNoAudioWarning(warningMsg);
    },

    onRoomPrivacyChanged: (isPrivate) => {
      state.currentRoomIsPrivate = !!isPrivate;
      updateCallPrivateBadge(state.currentRoomIsPrivate);
      syncMyPresenceToRtdb();
    },

    onRoomMetaLoaded: (metaVal) => {
      if (!metaVal || typeof metaVal !== 'object') return;
      const isOwnedPermByMe = !!(StorageService.hasActiveAccount() && StorageService.getOwnedPermanentRooms().some(r => r.id === roomId));
      const patchedMeta = (isOwnedPermByMe && metaVal.isPermanent !== true)
        ? { ...metaVal, isPermanent: true, ownerUid: metaVal.ownerUid || state.authUser?.uid || null }
        : metaVal;
      handleRoomMetaSnapshot(roomId, patchedMeta);
      if (!state.isAdminMonitor) {
        if (patchedMeta.isPermanent === true) {
          StorageService.saveRoom(roomId, {
            name: patchedMeta.name || undefined,
            isPrivate: typeof patchedMeta.isPrivate === 'boolean' ? patchedMeta.isPrivate : !!state.currentRoomIsPrivate,
            isPermanent: true,
            ownerClientId: patchedMeta.ownerClientId || undefined
          });
          if (isOwnedPermByMe && metaVal.isPermanent !== true && state.webrtc) {
            state.webrtc.isPermanent = true;
            state.authUser?.getIdToken?.().then((idToken) => {
              return fetch(`${getFirebaseDbUrl()}/rooms/${encodeURIComponent(roomId)}/meta.json?auth=${encodeURIComponent(idToken)}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  isPermanent: true,
                  ownerUid: state.authUser?.uid || null,
                  ownerClientId: StorageService.getClientOwnerId()
                })
              });
            }).catch(() => {});
          }
        } else {
          StorageService.deleteRoom(roomId);
        }
      }
    },

    onLocalStreamReady: (stream, rawStream) => {
      const localVideo = document.getElementById('local-video');
      // CRÍTICO: localVideo deve SEMPRE reproduzir a faixa da webcam física (rawStream),
      // e NUNCA a faixa capturada do canvas com efeitos, para evitar loop infinito de zoom/espelho!
      const streamToPlay = rawStream || (state.webrtc ? state.webrtc.getRawVideoStream() : stream);
      if (localVideo && streamToPlay) {
        bindVideoStreamSafely(localVideo, streamToPlay);
      }
      updateAvatarVisuals();
    },

    onNoiseGateState: (isPassingVoice, currentAvg, threshold) => {
      updateNoiseGateIndicator(isPassingVoice, currentAvg, threshold);
      const settingsFillEl = document.getElementById('settings-audio-meter-fill');
      if (settingsFillEl && state.isInCall) {
        settingsFillEl.style.width = `${Math.min(100, Math.round((Number(currentAvg) || 0) * 3))}%`;
      }
    },

    onPeerStreamAdded: (peerId, peerInfo, remoteStream) => {
      if (peerInfo?.adminMonitor || state.webrtc?.peers.get(peerId)?.peerInfo?.adminMonitor) return;
      addOrUpdatePeerTile(peerId, peerInfo, remoteStream);
      updateParticipantCount();
    },

    onLocalScreenStreamReady: (stream) => {
      screenViewers.clear();
      locallyClosedScreens.delete('local');
      addOrUpdateScreenTile('local', { name: state.userName + ' (Você)' }, stream, { forceReopen: true });
    },

    onScreenShareEnded: () => {
      screenViewers.clear();
      locallyClosedScreens.delete('local');
      removeScreenTile('local');
    },

    onRemoteScreenStreamAdded: (peerId, peerInfo, stream) => {
      if (state.mobileAudioOnlyMode) {
        updatePeerScreenReopenUI(peerId);
        updateParticipantCount();
        return;
      }
      addOrUpdateScreenTile(peerId, peerInfo, stream);
      updatePeerScreenReopenUI(peerId);
      updateParticipantCount();
    },

    onRemoteScreenStreamEnded: (peerId) => {
      locallyClosedScreens.delete(peerId);
      removeScreenTile(peerId);
      updatePeerScreenReopenUI(peerId);
      updateParticipantCount();
    },

    onFirebaseRoomReady: (db, roomId) => {
      roomChat.attach(db, roomId);
      if (state.isObserver && !state.isAdminMonitor) observerChat.attach(db, roomId);
      initRoomModerationSubscription(roomId).catch(() => {});
      syncRoomStageLayout({ celebrate: false });
    },

    onObserverVoiceAdded: (peerId, peerInfo, stream) => {
      if (state.isAdminMonitor) return;
      attachObserverAudio(peerId, stream);
    },

    onObserversChanged: (observers) => {
      updateObserverPresence(observers);
    },

    onObserverCapacityExceeded: () => {
      leaveCall();
      showLayoutNotification('👁 A mesa lotou (15 pessoas): sua vaga de observador foi liberada para um jogador.');
    },

    onWhisperState: (peerId, peerInfo, active, stream) => {
      if (state.isAdminMonitor) return;
      // Jogador: o observador começou ou parou de sussurrar para mim
      if (active && stream) {
        attachWhisperAudio(peerId, stream);
        showLayoutNotification(`🎙 ${peerInfo?.name || 'Um observador'} está sussurrando só para você.`);
      } else {
        detachWhisperAudio(peerId);
      }
    },

    onWhisperTargetChanged: () => {
      observerChat.refreshWhisperOptions();
    },

    onPeerMediaStalled: (peerId, peerInfo, stream, step) => {
      // Passo 1 do reparo: o áudio parou de chegar, então reanexa o elemento de áudio do tile
      reattachPeerAudio(peerId, stream);
      console.warn(`[Audio] Reanexando áudio de ${peerInfo?.name || peerId} (passo ${step}).`);
    },

    onPeerStreamRemoved: (peerId, peerInfo) => {
      // Observador ou Admin Monitor saindo: sem som, sem aviso e sem tile para remover
      if (peerInfo && (peerInfo.observer || peerInfo.adminMonitor)) {
        detachObserverAudio(peerId);
        detachWhisperAudio(peerId);
        return;
      }
      try { roomChat.peerLeft(peerId); } catch (e) {}
      if (screenViewers.delete(peerId)) updateScreenViewerBadge();
      const wasStagedPeer = !!(state.currentRoomStage && state.currentRoomStage.peerId === peerId);
      removePeerTile(peerId);
      removeScreenTile(peerId);
      if (wasStagedPeer) {
        state.currentRoomStage = null;
        syncRoomStageLayout({ celebrate: false });
        if (state.currentRoomId && canControlRoomStage()) {
          setRoomStageState(state.currentRoomId, null).catch(() => {});
        }
      }
      updateParticipantCount();
    },

    onPeerInfoUpdated: (peerId, peerInfo) => {
      if (peerInfo?.observer || peerInfo?.adminMonitor || state.webrtc?.peers.get(peerId)?.peerInfo?.observer || state.webrtc?.peers.get(peerId)?.peerInfo?.adminMonitor) return;
      updatePeerMetadata(peerId, peerInfo);
    },

    onLocalNetworkAlert: (netAlert) => {
      updatePeerNetworkAlertUI('local', netAlert);
    },

    appVersion: APP_VERSION,

    onVersionMismatch: (data) => {
      // Se o problema é OUTRO participante com versão diferente (ou versão mais antiga que a minha),
      // nunca derruba quem está na sala. Só abre o modal bloqueante se houver versão estritamente mais nova exigida.
      const reqVer = data?.requiredVersion || data?.peerVersion || '';
      const isStrictlyNewerRequired = !!(reqVer && reqVer !== 'Outra Versão' && reqVer !== 'antiga (sem verificação)' && compareVersions(reqVer, APP_VERSION) > 0);
      if ((data && data.peerId && !data.allIncompatible) || !isStrictlyNewerRequired) {
        if (data?.peerId) {
          showLayoutNotification(`⚠️ ${data.peerName || 'Participante'} está com a versão v${data.peerVersion} (a sua é v${data.yourVersion}) e não será conectado.`, 6000);
        }
        return;
      }
      showVersionMismatchModal(data.yourVersion || APP_VERSION, reqVer || 'Outra Versão');
      leaveCall();
    },

    onDiceBlockedStateChange: (blocked, gmName) => {
      state.diceBlockedForAll = blocked;
      updateDiceButtonsBlockedState();
      displayDiceToast(blocked ? `🎲 ${escapeHtml(gmName || 'O Mestre')} desabilitou a rolagem de dados para todos.` : `🎲 ${escapeHtml(gmName || 'O Mestre')} liberou a rolagem de dados!`);
    },

    onSpeakingState: (targetId, isSpeaking, volume) => {
      if (state.isObserver) {
        observerChat.setSpeaking(targetId === 'local' ? state.webrtc?.myPeerId : targetId, isSpeaking);
      }
      if (targetId === 'local') {
        const localTile = document.getElementById('tile-local');
        if (localTile) {
          if (isSpeaking) {
            localTile.classList.add('speaking');
          } else {
            localTile.classList.remove('speaking');
          }
        }
        triggerSpeechVisuals(isSpeaking);
      } else {
        const peerTile = document.getElementById(`tile-${targetId}`);
        if (peerTile) {
          if (isSpeaking) {
            peerTile.classList.add('speaking');
          } else {
            peerTile.classList.remove('speaking');
          }
        }
      }

      // No modo Grid Destaque, quem fala ganha o espaço maior (até 50% da tela)
      if (isSpeaking && state.currentLayout === 'destaque') {
        setFeaturedSpeaker(targetId);
      }
    },

    onDataMessage: (peerId, data) => {
      if (!data) return;
      if (roomChat.handle(peerId, data)) return;
      if (data && data.type === 'screen-view-state') {
        if (data.watching) {
          const peerName = (state.webrtc && state.webrtc.peers.get(peerId)?.peerInfo?.name) || data.name || 'Aventureiro';
          screenViewers.set(peerId, peerName);
        } else {
          screenViewers.delete(peerId);
        }
        updateScreenViewerBadge();
        return;
      }
      if (data.type === 'rpg-dice-roll') {
        showDiceRollNotification(data);
      }
      if (data.type === 'gm-toggle-dice-rolling') {
        state.diceBlockedForAll = !!data.blocked;
        updateDiceButtonsBlockedState();
        displayDiceToast(data.blocked ? `🎲 ${escapeHtml(data.gmName || 'O Mestre')} desabilitou a rolagem de dados para todos.` : `🎲 ${escapeHtml(data.gmName || 'O Mestre')} liberou a rolagem de dados!`);
      }
      // Comandos do Mestre não valem para observadores nem admin em monitoramento
      if ((state.isObserver || state.isAdminMonitor) && (data.type === 'gm-mute-player' || data.type === 'gm-unmute-player')) return;
      if (data.type === 'gm-mute-player') {
        if (data.targetId === 'all' || (state.webrtc && data.targetId === state.webrtc.myPeerId)) {
          handleGmMuteReceived(data.gmName || 'Mestre');
        }
      }
      if (data.type === 'gm-unmute-player') {
        if (data.targetId === 'all' || (state.webrtc && data.targetId === state.webrtc.myPeerId)) {
          handleGmUnmuteReceived(data.gmName || 'Mestre');
        }
      }
      if (data.type === 'room-kick') {
        handleIncomingRoomKick(data);
      }
      if (data.type === 'stage-reaction' && data.emoji) {
        spawnStageReaction(data.emoji);
      }
    },

    onStatusChange: (status) => {
      const iceDot = document.getElementById('call-ice-dot');
      const iceText = document.getElementById('call-ice-status');
      const sfuBadge = status.sfu ? ' • Cloudflare SFU' : '';
      if (status.mode === 'server') {
        iceText.textContent = `Servidor Conectado${sfuBadge}`;
        iceDot.className = 'indicator-dot';
      } else if (status.mode === 'firebase') {
        iceText.textContent = `Firebase Conectado${sfuBadge}`;
        iceDot.className = 'indicator-dot';
      } else {
        iceText.textContent = 'Modo Local Mesh';
        iceDot.className = 'indicator-dot warning';
        recordUserTelemetryLog({
          level: 'disconnect',
          category: 'firebase-room',
          message: 'Sem conexão com o Firebase ao entrar na sala (Modo Local Mesh)',
          roomId,
          immediate: true
        });
        showLayoutNotification('⚠️ Sem conexão com o Firebase: você entrou em modo local isolado e não verá outros jogadores.', 8000);
      }
    }
  });

  // Notificação e atualização de UI quando o compartilhamento de tela é interrompido
  state.webrtc.onScreenShareEnded = () => {
    const btnShareScreen = document.getElementById('btn-share-screen');
    if (btnShareScreen) {
      btnShareScreen.classList.remove('active-danger');
      btnShareScreen.setAttribute('data-tooltip', 'Compartilhar Tela');
    }
    removeScreenTile('local');
    showLayoutNotification('Transmissão de tela finalizada.');
  };

  try {
    await state.webrtc.joinRoom(roomId, {
      name: state.userName,
      role: state.userRole,
      accountUid: state.authUser?.uid || null,
      accountHandle: state.accountHandle || null,
      accountUsername: state.accountUsername || null,
      clientOwnerId: myClientOwnerId,
      sessionId: APP_SESSION_ID,
      isAdmin: !!state.isAdmin,
      adminMonitor: !!state.isAdminMonitor,
      audioMuted: state.isAdminMonitor ? true : state.isAudioMuted,
      videoOff: state.isAdminMonitor ? true : state.isVideoOff,
      appVersion: APP_VERSION
    });

    if (state.isAdminMonitor) {
      updateObserverPresence([]);
      observerChat.selectTab('room');
      showLayoutNotification('🛡️ Modo Admin ativo: entrada sigilosa (sem áudio/câmera e isolado de jogadores e observadores).', 6000);
    } else if (state.isObserver) {
      updateObserverPresence([]);
      observerChat.selectTab('obs'); // observador abre o chat já na aba dele
      showLayoutNotification('👁 Você está observando: os jogadores não te veem nem te ouvem.');
    }

    // Ativa proteção de primeiro plano (Wake Lock) e segundo plano (Media Session + Audio Keep-Alive)
    acquireWakeLock();
    startBackgroundAudioKeepAlive(roomId);
    updateMobilePttVisibility();

    // Se entrou como Mestre (GM), exibe o botão de silenciar todos na barra superior e no menu mobile
    const btnGmMuteAll = document.getElementById('btn-gm-mute-all');
    if (btnGmMuteAll) {
      if (state.userRole === 'mestre' && !state.isAdminMonitor && !state.isObserver) {
        btnGmMuteAll.classList.remove('hidden');
        btnGmMuteAll.onclick = () => gmMuteAllPlayers();
      } else {
        btnGmMuteAll.classList.add('hidden');
      }
    }
    syncMobileMenuState();
  } catch (err) {
    console.error('[WebRTC] Erro ao entrar na sala:', err);
    recordUserTelemetryLog({
      level: 'error',
      category: 'call-join',
      message: `Erro ao entrar na sala ${roomId}: ${err?.message || err}`,
      details: err?.stack || null,
      roomId,
      immediate: true
    });
    if (err.message && err.message.startsWith('VERSION_MISMATCH')) {
      const parts = err.message.split(':');
      showVersionMismatchModal(parts[1] || APP_VERSION, parts[2] || 'Outra Versão');
    } else {
      showLayoutNotification('❌ Erro ao conectar na sala: ' + err.message, 5000);
    }
    leaveCall();
  }
}

function leaveCall(options = {}) {
  const toLobby = options.toLobby !== false;
  if (toLobby) clearTimeout(modeSwitchTimer); // cancela uma troca de modo pendente
  try { roomChat.reset(); } catch (e) {}
  try { observerChat.reset(); } catch (e) {}
  document.querySelectorAll('.observer-voice-audio').forEach(a => { a.srcObject = null; a.remove(); });
  state.isObserver = false;
  state.isAdminMonitor = false;
  applyObserverModeUi();
  updateObserverPresence([]);
  videoEffects.stopPipeline('local');
  const localVideo = document.getElementById('local-video');
  if (localVideo) {
    localVideo.srcObject = null;
  }

  state.isInCall = false;
  state.inCallHomeOpen = false;
  document.documentElement.classList.remove('in-call-home-open');
  document.getElementById('call-screen')?.classList.remove('is-minimized-for-home');
  document.getElementById('user-home-screen')?.classList.remove('in-call-home-overlay', 'in-call-home-minimized');
  syncInCallActiveBanner();
  if (state.isWindowPinned || activeCallPipWindow) {
    setCallWindowPinned(false, { silent: true }).catch(() => {});
  }
  if (window.electronAPI && typeof window.electronAPI.clearPresenceOverlay === 'function') {
    window.electronAPI.clearPresenceOverlay();
  }
  const presenceContainer = document.getElementById('presence-toast');
  if (presenceContainer) {
    presenceContainer.innerHTML = '';
    presenceContainer.classList.add('hidden');
  }

  if (state.webrtc) {
    try {
      state.webrtc.leaveRoom();
    } catch (err) {
      console.warn('[Call] Aviso ao encerrar WebRTC:', err);
    }
    state.webrtc = null;
  }
  updatePeerNetworkAlertUI('local', null);
  syncCurrentUserUsage({ force: true }).catch(() => {});
  cleanupAllRemoteAudioGains();
  if (remotePlaybackCtx) {
    try { remotePlaybackCtx.close().catch(() => {}); } catch (e) {}
    remotePlaybackCtx = null;
  }
  releaseAudioFeedbackContext();
  locallyClosedScreens.clear();
  updatePeerScreenReopenUI('local');

  releaseWakeLock();
  stopBackgroundAudioKeepAlive();
  updateMobilePttVisibility();

  const btnGmMuteAll = document.getElementById('btn-gm-mute-all');
  if (btnGmMuteAll) {
    btnGmMuteAll.classList.add('hidden');
  }

  const btnShareScreen = document.getElementById('btn-share-screen');
  if (btnShareScreen) {
    btnShareScreen.classList.remove('active-danger');
    btnShareScreen.setAttribute('data-tooltip', 'Compartilhar Tela');
  }

  const tileLocal = document.getElementById('tile-local');
  if (tileLocal) {
    tileLocal.classList.remove('is-screen-sharing', 'screen-share', 'is-room-staged', 'stage-mode-spotlight', 'stage-mode-stage', 'is-hidden-by-focus');
    tileLocal.querySelectorAll('.room-stage-badge, .spotlight-fx-layer').forEach(el => el.remove());
  }

  state.localStreamMutes = {};
  document.getElementById('quick-mic-menu')?.classList.add('hidden');
  document.getElementById('quick-cam-menu')?.classList.add('hidden');
  document.getElementById('tile-context-menu')?.classList.add('hidden');
  document.getElementById('mobile-call-menu')?.classList.add('hidden');
  document.getElementById('btn-mobile-menu')?.setAttribute('aria-expanded', 'false');
  syncMobileMenuState();

  // Limpa tiles remotos, efeitos de destaque e palco de transmissões
  spotlightEffects.stop();
  clearTimeout(staleStageCleanupTimer);
  staleStageCleanupTimer = null;
  focusedScreenTileId = null;
  screenParticipantsCollapsed = false;
  state.hideCamerasOff = false;
  const grid = document.getElementById('video-grid');
  if (tileLocal && grid && tileLocal.parentElement !== grid) {
    grid.prepend(tileLocal);
  }
  tileLocal?.classList.remove('camera-off-hidden');
  document.getElementById('cam-filter-restore-btn')?.remove();
  document.getElementById('cam-filter-empty-state')?.remove();
  const tiles = grid.querySelectorAll('.video-tile:not(#tile-local)');
  tiles.forEach(t => t.remove());
  document.getElementById('screen-share-stage')?.remove();
  clearScreenDockStyles(grid);
  grid.classList.remove('has-screen-share', 'has-room-stage', 'participants-collapsed');
  grid.setAttribute('data-count', '1');

  // Troca de modo (observador <-> participante): reconecta sem passar pelo lobby
  if (!toLobby) return;

  if (state.isDeafened) {
    setDeafen(false, { silent: true });
  }
  state.peerVolumes = {};
  manuallyAdjustedPeerVolumes.clear();
  preLocalMuteVolumes.clear();

  cleanupRoomModerationSubscription();
  state.currentRoomMeta = null;
  state.currentRoomModerators = {};
  state.currentRoomBlockedUsers = {};
  state.currentRoomStage = null;
  state.audienceMuteMeta = null;
  state.isCurrentRoomOwner = false;
  state.isCurrentRoomModerator = false;
  syncAudienceMuteUi();
  updateMicUI();

  // Volta para a Página do Usuário
  state.currentRoomIsPrivate = false;
  state.currentRoomId = null;
  syncMyPresenceToRtdb();
  updateCallPrivateBadge(false);
  document.getElementById('room-invite-modal')?.classList.add('hidden');
  document.getElementById('no-audio-warning-banner')?.classList.add('hidden');
  showUserHomeScreen();
  window.__syncDesktopWindowLayout?.();
}

// ============================================================================
// MODO OBSERVADOR
// ============================================================================
function applyObserverModeUi() {
  const isPureObserver = !!state.isObserver && !state.isAdminMonitor;
  const isAdminMon = !!state.isAdminMonitor;
  document.documentElement.classList.toggle('observer-mode', isPureObserver);
  document.documentElement.classList.toggle('admin-monitor-mode', isAdminMon);
  document.getElementById('tile-local')?.classList.toggle('observer-hidden', isPureObserver || isAdminMon);
  document.getElementById('call-admin-monitor-badge')?.classList.toggle('hidden', !isAdminMon);
  syncAdminCallButtons();
  updateWhisperButton();
  syncMobileMenuState();
}

// Sussurro: botão "🎙 Sussurrar" na barra de controles (só para observador) + lista de jogadores
function setupWhisperButton() {
  if (document.getElementById('btn-whisper')) return;
  const anchor = document.getElementById('chat-toggle-btn') || document.getElementById('btn-observer-join-main');
  if (!anchor) return;

  const style = document.createElement('style');
  style.textContent = `
    #whisper-popover { position: fixed; z-index: 9999; min-width: 220px; max-width: 280px; background: linear-gradient(155deg, #16181d 0%, #101217 100%);
      border: 1px solid rgba(56, 189, 248, 0.34); border-radius: 14px; padding: 11px 13px;
      box-shadow: 0 16px 36px rgba(0,0,0,.72), 0 0 24px rgba(56, 189, 248, 0.14); color: var(--text-normal, #cbd5e1); font-size: 13px; }
    #whisper-popover.hidden { display: none; }
    #whisper-popover label { display: flex; align-items: center; gap: 6px; padding: 4px 0; cursor: pointer; }
    #whisper-popover .whisper-pop-title { font-weight: 700; margin-bottom: 6px; color: #f8fafc; }
    #whisper-popover .whisper-pop-hint { font-size: 11px; color: var(--text-muted, #94a3b8); margin-top: 6px; }
    #btn-whisper.active { background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%); color: #fff; }
  `;
  document.head.appendChild(style);

  const btn = document.createElement('button');
  btn.id = 'btn-whisper';
  btn.type = 'button';
  btn.className = 'control-btn hidden';
  btn.setAttribute('data-tooltip', 'Sussurrar: só os jogadores marcados ouvem você');
  btn.setAttribute('aria-label', 'Sussurrar');
  btn.textContent = '🎙';
  anchor.after(btn);

  const pop = document.createElement('div');
  pop.id = 'whisper-popover';
  pop.className = 'hidden';
  pop.innerHTML = `
    <div class="whisper-pop-title">🎙 Sussurrar só para:</div>
    <div id="whisper-pop-list"></div>
    <div class="whisper-pop-hint">Só os marcados ouvem você. Desmarque todos para parar.</div>`;
  document.body.appendChild(pop);

  let whisperPopTimer = null;
  const stopWhisperTimer = () => {
    if (whisperPopTimer) {
      clearInterval(whisperPopTimer);
      whisperPopTimer = null;
    }
  };
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = pop.classList.toggle('hidden') === false;
    if (isOpen) {
      // A barra fica no topo: a lista abre para baixo do botão, dentro da tela
      const r = btn.getBoundingClientRect();
      pop.style.top = (r.bottom + 8) + 'px';
      pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 300)) + 'px';
      pop.style.bottom = 'auto';
      renderWhisperPopover(true);
      stopWhisperTimer();
      whisperPopTimer = setInterval(() => {
        if (pop.classList.contains('hidden') || !state.isInCall) {
          stopWhisperTimer();
          return;
        }
        renderWhisperPopover(false);
      }, 1500);
    } else {
      stopWhisperTimer();
    }
  });
}

let whisperPopKey = null;
function renderWhisperPopover(force) {
  const list = document.getElementById('whisper-pop-list');
  if (!list) return;
  const players = observerChat.getPlayers();
  const active = new Set(observerChat.getActiveWhisper());
  const key = players.map(p => `${p.peerId}:${p.name}`).join('|') + '#' + [...active].sort().join(',');
  if (!force && key === whisperPopKey) return;
  whisperPopKey = key;

  list.innerHTML = '';
  if (players.length === 0) {
    list.innerHTML = '<div class="whisper-pop-hint">Ninguém na mesa ainda.</div>';
  }
  players.forEach(p => {
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = p.peerId;
    cb.checked = active.has(p.peerId);
    cb.addEventListener('change', () => {
      const ids = [...list.querySelectorAll('input[type="checkbox"]:checked')].map(i => i.value);
      observerChat.onWhisperChange(ids);
      renderWhisperPopover(true);
      updateWhisperButtonState();
    });
    label.appendChild(cb);
    label.appendChild(document.createTextNode(' ' + p.name));
    list.appendChild(label);
  });
  updateWhisperButtonState();
}

function updateWhisperButtonState() {
  const btn = document.getElementById('btn-whisper');
  if (btn) btn.classList.toggle('active', observerChat.getActiveWhisper().length > 0);
}

function updateWhisperButton() {
  setupWhisperButton();
  const canWhisper = !!state.isObserver && !state.isAdminMonitor;
  const btn = document.getElementById('btn-whisper');
  const pop = document.getElementById('whisper-popover');
  if (btn) btn.classList.toggle('hidden', !canWhisper);
  if (pop && !canWhisper) pop.classList.add('hidden');
  updateWhisperButtonState();
}

/**
 * Atualiza o aviso "👁 N" no topo da chamada e, para observadores, a lista do chat dos observadores.
 */
function updateObserverPresence(observers) {
  const visibleObservers = Array.isArray(observers) ? observers.filter(o => !o?.adminMonitor) : [];
  const badge = document.getElementById('call-observer-count');
  const isPureObserver = !!state.isObserver && !state.isAdminMonitor;
  const total = visibleObservers.length + (isPureObserver ? 1 : 0);
  if (badge) {
    badge.textContent = isPureObserver ? `👁 Observando · ${total}` : `👁 ${total}`;
    badge.classList.toggle('hidden', total === 0 || !state.isInCall);
  }
  if (isPureObserver && state.webrtc) {
    observerChat.setPeople([{ peerId: state.webrtc.myPeerId, name: `${state.userName} (Você)` }, ...visibleObservers]);
  }
}

// Voz entre observadores: só áudio, sem tile no grid
function attachObserverAudio(peerId, stream) {
  let audio = document.getElementById(`observer-audio-${peerId}`);
  if (!audio) {
    audio = document.createElement('audio');
    audio.id = `observer-audio-${peerId}`;
    audio.className = 'observer-voice-audio';
    audio.autoplay = true;
    audio.setAttribute('playsinline', '');
    document.body.appendChild(audio);
  }
  audio.muted = !!state.isDeafened;
  if (audio.srcObject !== stream) audio.srcObject = stream;
  audio.play().catch(() => {});
}

// Amplificação real de áudio remoto (0% a 200%) via Web Audio GainNode + limitador suave
let remotePlaybackCtx = null;
const remoteAudioGainMap = new Map(); // key ('peer-<id>' | 'screen-<id>') -> { source, gainNode, compressor, stream, trackId }

function getRemotePlaybackContext(createIfMissing = false) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!remotePlaybackCtx && createIfMissing) {
    try {
      remotePlaybackCtx = new AudioCtx();
      remotePlaybackCtx.onstatechange = () => {
        if (remotePlaybackCtx && (remotePlaybackCtx.state === 'suspended' || remotePlaybackCtx.state === 'interrupted') && state.isInCall) {
          remotePlaybackCtx.resume().catch(() => {});
        }
      };
    } catch (e) {
      return null;
    }
  }
  if (remotePlaybackCtx && (remotePlaybackCtx.state === 'suspended' || remotePlaybackCtx.state === 'interrupted')) {
    remotePlaybackCtx.resume().catch(() => {});
  }
  return remotePlaybackCtx;
}

function cleanupRemoteAudioGain(key) {
  const entry = remoteAudioGainMap.get(key);
  if (!entry) return;
  try { entry.source?.disconnect(); } catch (e) {}
  try { entry.gainNode?.disconnect(); } catch (e) {}
  try { entry.compressor?.disconnect(); } catch (e) {}
  remoteAudioGainMap.delete(key);
}

function cleanupAllRemoteAudioGains() {
  for (const key of Array.from(remoteAudioGainMap.keys())) {
    cleanupRemoteAudioGain(key);
  }
}

function applyRemoteAudioGain(key, stream, mediaElements, volumePercent, isMuted) {
  const els = (Array.isArray(mediaElements) ? mediaElements : [mediaElements]).filter(Boolean);
  const safePercent = Math.max(0, Math.min(200, Number(volumePercent) || 0));
  const effectiveMuted = !!isMuted || !!state.isDeafened;
  const clampedVol = effectiveMuted ? 0 : Math.min(1.0, safePercent / 100);
  const audioTracks = stream && typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
  const primaryTrack = audioTracks[0] || null;
  const primaryTrackId = primaryTrack ? primaryTrack.id : null;

  // Sem stream de áudio, mutado/ensurdecido ou <= 100%: usa elemento <audio> nativo diretamente (zero sobrecarga)
  if (!primaryTrack || effectiveMuted || safePercent <= 100) {
    cleanupRemoteAudioGain(key);
    els.forEach((el) => {
      // Se passou [video, audio] para tela, mantém video mutado quando há <audio> dedicado
      const forceElMuted = (els.length > 1 && el.tagName === 'VIDEO' && els.some(other => other.tagName === 'AUDIO'));
      el.muted = forceElMuted ? true : effectiveMuted;
      el.volume = forceElMuted ? 0 : clampedVol;
    });
    return false;
  }

  // Volume > 100%: usa GainNode + Compressor Web Audio para amplificar de verdade até 200% sem estourar
  const ctx = getRemotePlaybackContext(true);
  if (!ctx) {
    els.forEach(el => {
      el.muted = effectiveMuted;
      el.volume = clampedVol;
    });
    return false;
  }

  let entry = remoteAudioGainMap.get(key);
  if (entry && (entry.stream !== stream || entry.trackId !== primaryTrackId)) {
    cleanupRemoteAudioGain(key);
    entry = null;
  }

  if (!entry) {
    try {
      const source = ctx.createMediaStreamSource(stream);
      const gainNode = ctx.createGain();
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.setValueAtTime(-8, ctx.currentTime);
      compressor.knee.setValueAtTime(10, ctx.currentTime);
      compressor.ratio.setValueAtTime(6, ctx.currentTime);
      compressor.attack.setValueAtTime(0.003, ctx.currentTime);
      compressor.release.setValueAtTime(0.15, ctx.currentTime);

      source.connect(gainNode);
      gainNode.connect(compressor);
      compressor.connect(ctx.destination);

      entry = { source, gainNode, compressor, stream, trackId: primaryTrackId };
      remoteAudioGainMap.set(key, entry);
    } catch (err) {
      console.warn(`[Audio] Não foi possível criar ganho Web Audio para ${key}:`, err);
      els.forEach(el => {
        el.muted = isMuted;
        el.volume = clampedVol;
      });
      return false;
    }
  }

  const targetGain = safePercent / 100;
  if (entry.lastTargetGain !== targetGain) {
    entry.lastTargetGain = targetGain;
    try {
      entry.gainNode.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.015);
    } catch (e) {
      entry.gainNode.gain.value = targetGain;
    }
  }

  if (ctx.state === 'running') {
    // Muta o elemento DOM mantendo-o em play() para o Chromium continuar decodificando WebRTC sem áudio duplicado
    els.forEach(el => {
      el.muted = true;
      el.volume = 1.0;
    });
    return true;
  } else {
    // Enquanto AudioContext aguarda gesto do usuário, toca no volume máximo nativo (100%) e retoma no primeiro clique
    els.forEach((el, idx) => {
      const forceElMuted = (els.length > 1 && el.tagName === 'VIDEO' && els.some(other => other.tagName === 'AUDIO'));
      el.muted = forceElMuted ? true : false;
      el.volume = forceElMuted ? 0 : 1.0;
    });
    const resumeAndSwitch = () => {
      ctx.resume().then(() => {
        const currentVol = key.startsWith('screen-')
          ? state.peerVolumes[`${key.slice(7)}-screen`]
          : state.peerVolumes[key.slice(5)];
        if (currentVol !== undefined && currentVol > 100) {
          applyRemoteAudioGain(key, stream, els, currentVol, isMuted);
        }
      }).catch(() => {});
    };
    window.addEventListener('click', resumeAndSwitch, { once: true });
    window.addEventListener('keydown', resumeAndSwitch, { once: true });
    return false;
  }
}

/**
 * Refaz o elemento <audio> de um participante com o stream atual (sem recriar o tile).
 * Usado quando o áudio parou de chegar: às vezes o elemento fica preso no stream antigo.
 */
function reattachPeerAudio(peerId, stream) {
  const tile = document.getElementById(`tile-${peerId}`);
  const audio = tile && tile.querySelector('audio');
  const peerConnData = state.webrtc?.peers?.get(peerId);
  const audioStream = peerConnData?.remoteAudioStream || stream;
  if (!audio || !audioStream) return;
  cleanupRemoteAudioGain(`peer-${peerId}`);
  const audioTracks = audioStream.getAudioTracks ? audioStream.getAudioTracks() : [];
  const primaryAudioTrack = audioTracks.find(t => t.readyState === 'live') || audioTracks[0] || null;
  const trackId = primaryAudioTrack ? primaryAudioTrack.id : null;
  // Força rebind mesmo quando a instância de MediaStream é a mesma (Chromium ignora srcObject = srcObject)
  if (audio.srcObject) {
    try { audio.srcObject = null; } catch (e) {}
  }
  audio.srcObject = audioStream;
  audio._boundAudioTrackId = trackId;

  const vol = state.peerVolumes[peerId] !== undefined ? state.peerVolumes[peerId] : 100;
  const isMuted = (vol === 0);
  applyRemoteAudioGain(`peer-${peerId}`, audioStream, [audio], vol, isMuted);
  if (audio.paused || trackId) {
    const p = audio.play();
    if (p !== undefined) {
      p.catch((err) => {
        if (err && err.name === 'AbortError') {
          setTimeout(() => {
            if (audio.isConnected && audio.srcObject === audioStream && audio.paused && !state.isDeafened) {
              audio.play().catch(() => {});
            }
          }, 180);
          return;
        }
        const unlock = () => {
          audio.play().catch(() => {});
          window.removeEventListener('click', unlock);
          window.removeEventListener('keydown', unlock);
        };
        window.addEventListener('click', unlock, { once: true });
        window.addEventListener('keydown', unlock, { once: true });
      });
    }
  }
}

// Sussurro: voz de um observador só para este jogador (sem tile no grid)
function attachWhisperAudio(peerId, stream) {
  let audio = document.getElementById(`whisper-audio-${peerId}`);
  if (!audio) {
    audio = document.createElement('audio');
    audio.id = `whisper-audio-${peerId}`;
    audio.className = 'observer-voice-audio';
    audio.autoplay = true;
    audio.setAttribute('playsinline', '');
    document.body.appendChild(audio);
  }
  audio.muted = !!state.isDeafened;
  if (audio.srcObject !== stream) audio.srcObject = stream;
  audio.play().catch(() => {});
}

function detachWhisperAudio(peerId) {
  const audio = document.getElementById(`whisper-audio-${peerId}`);
  if (audio) {
    audio.srcObject = null;
    audio.remove();
  }
}

function detachObserverAudio(peerId) {
  const audio = document.getElementById(`observer-audio-${peerId}`);
  if (audio) {
    audio.srcObject = null;
    audio.remove();
  }
}

/**
 * Troca entre observador e participante na mesma sala (reconecta em alguns segundos).
 */
let modeSwitchTimer = null;
function switchCallMode(toObserver) {
  const roomId = state.currentRoomId;
  if (!roomId || !state.isInCall) return;
  const isPrivate = !!state.currentRoomIsPrivate;
  leaveCall({ toLobby: false });
  showLayoutNotification(toObserver ? '👁 Entrando como observador...' : '🎲 Entrando na chamada...');
  // Espera a saída terminar no Firebase (se estava sozinho, a sala vazia é apagada) antes de reentrar
  clearTimeout(modeSwitchTimer);
  modeSwitchTimer = setTimeout(() => startCall(roomId, { observer: toObserver, isPrivate }), 1500);
}

// ============================================================================
// GESTÃO DINÂMICA DO VIDEO GRID (Tiles de Participantes)
// ============================================================================
// ============================================================================
// PERSISTÊNCIA DE VOLUME POR PARTICIPANTE (Lembrar volumes entre sessões)
// ============================================================================
const manuallyAdjustedPeerVolumes = new Set();
const preLocalMuteVolumes = new Map();

function normalizePeerVolumeKey(name, isScreen = false) {
  const clean = String(name || '').trim().toLowerCase();
  if (!clean) return null;
  return isScreen ? `${clean}::screen` : clean;
}

function getSavedPeerVolumesMap() {
  try {
    const raw = safeStorage.getItem(STORAGE_KEYS.SAVED_PEER_VOLUMES);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch (e) {
    return {};
  }
}

function getSavedPeerVolume(name, isScreen = false) {
  const key = normalizePeerVolumeKey(name, isScreen);
  if (!key) return null;
  const map = getSavedPeerVolumesMap();
  if (map[key] === undefined) return null;
  const num = Number(map[key]);
  return Number.isFinite(num) ? Math.max(0, Math.min(200, Math.round(num))) : null;
}

function saveSavedPeerVolume(name, val, isScreen = false) {
  const key = normalizePeerVolumeKey(name, isScreen);
  if (!key) return;
  const safeVal = Math.max(0, Math.min(200, Math.round(Number(val) || 0)));
  const map = getSavedPeerVolumesMap();
  if (safeVal === 100) {
    delete map[key];
  } else {
    map[key] = safeVal;
  }
  const keys = Object.keys(map);
  if (keys.length > 200) {
    keys.slice(0, keys.length - 200).forEach(k => delete map[k]);
  }
  safeStorage.setItem(STORAGE_KEYS.SAVED_PEER_VOLUMES, JSON.stringify(map));
}

function getPeerDisplayNameById(peerId) {
  const fromCache = peerTileCache.get(peerId)?.name;
  if (fromCache) return fromCache;
  const fromWebrtc = state.webrtc?.peers?.get(peerId)?.peerInfo?.name;
  if (fromWebrtc) return fromWebrtc;
  const nameEl = document.getElementById(`name-${peerId}`);
  if (nameEl?.textContent) return nameEl.textContent.trim();
  const screenTile = document.getElementById(`tile-${peerId}-screen`);
  const screenTitle = screenTile?.querySelector('.participant-name')?.textContent;
  if (screenTitle) return screenTitle.replace(/^🖥️\s*/, '').replace(/\s*\(Tela\)$/, '').trim();
  return '';
}

function addOrUpdatePeerTile(peerId, peerInfo, stream) {
  const grid = document.getElementById('video-grid');
  let tile = document.getElementById(`tile-${peerId}`);

  // Volume inicial salvo por nome do participante ou padrão 100%
  if (state.peerVolumes[peerId] === undefined) {
    const remembered = getSavedPeerVolume(peerInfo?.name, false);
    state.peerVolumes[peerId] = (remembered !== null) ? remembered : 100;
  }
  const currentVol = state.peerVolumes[peerId];

  if (!tile) {
    // Toca som de entrada, vibração tátil opcional e exibe janela flutuante de presença
    playPresenceSound('join');
    triggerMobileHaptic('presence', { event: 'join' });
    showPresenceToast(`${peerInfo.name || 'Um aventureiro'} entrou`, 'join');

    tile = document.createElement('div');
    tile.className = 'video-tile';
    tile.id = `tile-${peerId}`;

    tile.innerHTML = `
      <video autoplay playsinline muted></video>
      <audio autoplay playsinline id="audio-${peerId}"></audio>
      <div class="avatar-fallback ${peerInfo.role === 'mestre' ? 'mestre' : ''} ${peerInfo.customAvatar ? 'has-custom-img' : ''}" id="avatar-${peerId}" style="display: none;">
        <img class="avatar-pngtuber-img" id="avatar-img-${peerId}" alt="Avatar" style="display: ${peerInfo.customAvatar ? 'block' : 'none'};" />
        <div id="avatar-icon-wrap-${peerId}" style="display: ${peerInfo.customAvatar ? 'none' : 'flex'}; flex-direction: column; align-items: center; justify-content: center;">
          <span class="avatar-class-icon" style="font-size: 32px; margin-bottom: 6px;">${peerInfo.classIcon || '⚔️'}</span>
          <span class="avatar-name" style="font-size: 13px; font-weight: 600; color: var(--text-bright); text-align: center; max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(peerInfo.name || 'Aventureiro')}</span>
        </div>
      </div>
      <div class="tile-overlay">
        <div class="tile-participant-info">
          <span class="participant-name" id="name-${peerId}">${escapeHtml(peerInfo.name || 'Aventureiro')}</span>
          <span class="tile-net-alert hidden" id="net-alert-${peerId}" title="" aria-label="Alerta de conexão">!</span>
          <span class="badge-role ${peerInfo.role === 'mestre' ? 'mestre' : 'jogador'}">${peerInfo.role === 'mestre' ? 'Mestre' : 'Jogador'}</span>
          <span class="tile-mod-badge hidden" id="badge-mod-${peerId}"></span>
          <span class="tile-live-badge ${peerInfo.isScreenSharing ? '' : 'hidden'}" id="badge-live-${peerId}">AO VIVO</span>
        </div>
        <div class="tile-status-icons">
          <!-- Botão para reabrir transmissão caso o espectador tenha fechado localmente -->
          <button class="tile-stream-reopen-btn hidden" id="btn-stream-reopen-${peerId}" title="Abrir transmissão de tela" type="button">👁️ Ver Tela</button>

          <!-- Controle de Volume Individual -->
          <div class="tile-volume-wrapper" id="vol-wrap-${peerId}">
            <button class="tile-volume-btn ${currentVol === 0 ? 'is-muted' : ''}" id="btn-vol-${peerId}" title="Ajuste de volume de ${escapeHtml(peerInfo.name || 'Aventureiro')}" type="button">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
            </button>
            <div class="tile-volume-popover hidden" id="popover-vol-${peerId}">
              <div class="tile-volume-popover-header">
                <span>Volume</span>
                <span class="tile-volume-percent" id="vol-val-${peerId}">${currentVol}%</span>
              </div>
              <input type="range" class="tile-volume-slider" id="slider-vol-${peerId}" min="0" max="200" value="${currentVol}" step="5" />
              
              <!-- Ação no popover para mutar transmissão localmente -->
              <div class="tile-volume-popover-stream-action ${peerInfo.isScreenSharing ? '' : 'hidden'}" id="popover-stream-action-${peerId}">
                <button class="btn btn-secondary" id="btn-popover-stream-mute-${peerId}" style="width: 100%; font-size: 11px; padding: 4px 6px;" type="button">
                  ${state.localStreamMutes[peerId] ? '🔊 Desmutar Transmissão' : '🔇 Mutar Transmissão para Mim'}
                </button>
              </div>

              ${state.userRole === 'mestre' ? `
                <div class="tile-volume-popover-gm-action">
                  <button class="btn btn-secondary" id="btn-popover-gm-mute-${peerId}" style="width: 100%; font-size: 11px; padding: 4px 6px; color: var(--accent-gold); border-color: rgba(240, 178, 50, 0.4);" type="button">
                    👑 ${peerInfo.audioMuted ? 'Permitir Voz' : 'Silenciar Jogador'}
                  </button>
                </div>
              ` : ''}
            </div>
          </div>

          <!-- Botão do Mestre para Mutar Jogador -->
          ${state.userRole === 'mestre' ? `
            <button class="tile-gm-mute-btn ${peerInfo.audioMuted ? 'is-muted' : ''}" id="btn-gm-mute-${peerId}" title="Silenciar microfone deste jogador (Comando do Mestre)" type="button">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="1" y1="1" x2="23" y2="23"/>
                <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"/>
                <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"/>
                <line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/>
              </svg>
              <span id="txt-gm-mute-${peerId}">${peerInfo.audioMuted ? 'Silenciado' : 'Silenciar'}</span>
            </button>
          ` : ''}

          <span class="tile-icon-badge ${peerInfo.audioMuted ? 'muted' : ''}" id="icon-audio-${peerId}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>
          </span>
          <span class="tile-icon-badge ${peerInfo.videoOff ? 'muted' : ''}" id="icon-video-${peerId}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>
          </span>
        </div>
      </div>
    `;

    grid.appendChild(tile);
    const initialAvatarImg = document.getElementById(`avatar-img-${peerId}`);
    const initialAvatarBox = document.getElementById(`avatar-${peerId}`);
    const initialIconWrap = document.getElementById(`avatar-icon-wrap-${peerId}`);
    if (initialAvatarImg) {
      applyAvatarImgWithRetry(initialAvatarImg, peerInfo.customAvatar || '', {
        onTempFallback: () => {
          initialAvatarBox?.classList.remove('has-custom-img');
          if (initialIconWrap) initialIconWrap.style.display = 'flex';
        },
        onRestored: () => {
          initialAvatarBox?.classList.add('has-custom-img');
          if (initialIconWrap) initialIconWrap.style.display = 'none';
        }
      });
    }
    updatePeerModerationBadge(peerId, peerInfo);
    updatePeerNetworkAlertUI(peerId, peerInfo.netAlert || null);

    // Clique duplo para tela cheia
    tile.ondblclick = (e) => {
      if (e.target && e.target.closest('button, input, .tile-volume-popover, .tile-volume-wrapper')) return;
      e.stopPropagation();
      toggleTileFullscreen(tile);
    };

    // Eventos do botão de volume
    const btnVol = tile.querySelector(`#btn-vol-${peerId}`);
    const popoverVol = tile.querySelector(`#popover-vol-${peerId}`);
    const sliderVol = tile.querySelector(`#slider-vol-${peerId}`);

    if (btnVol && popoverVol && sliderVol) {
      btnVol.onclick = (e) => {
        e.stopPropagation();
        // Fecha outros popovers se abertos
        document.querySelectorAll('.tile-volume-popover').forEach(p => {
          if (p !== popoverVol) p.classList.add('hidden');
        });
        popoverVol.classList.toggle('hidden');
      };

      sliderVol.onclick = (e) => e.stopPropagation();
      sliderVol.oninput = (e) => {
        const val = parseInt(e.target.value, 10);
        setPeerVolume(peerId, val);
      };
    }

    // Eventos para reabrir transmissão fechada localmente e mutar áudio da transmissão pelo popover
    const btnStreamReopen = tile.querySelector(`#btn-stream-reopen-${peerId}`);
    if (btnStreamReopen) {
      btnStreamReopen.onclick = (e) => {
        e.stopPropagation();
        reopenScreenTile(peerId);
      };
    }
    const badgeLive = tile.querySelector(`#badge-live-${peerId}`);
    if (badgeLive) {
      badgeLive.onclick = (e) => {
        if (!document.getElementById(`tile-${peerId}-screen`)) {
          e.stopPropagation();
          reopenScreenTile(peerId);
        }
      };
    }

    const btnPopoverStreamMute = tile.querySelector(`#btn-popover-stream-mute-${peerId}`);
    if (btnPopoverStreamMute) {
      btnPopoverStreamMute.onclick = (e) => {
        e.stopPropagation();
        toggleLocalStreamMute(peerId, peerInfo);
      };
    }

    // Eventos exclusivos do Mestre para silenciar/desmutar o jogador
    if (state.userRole === 'mestre') {
      const btnGmMute = tile.querySelector(`#btn-gm-mute-${peerId}`);
      const btnPopoverGmMute = tile.querySelector(`#btn-popover-gm-mute-${peerId}`);
      const handleGmMuteAction = (e) => {
        e.stopPropagation();
        toggleGmMutePlayer(peerId, peerInfo);
      };

      if (btnGmMute) btnGmMute.onclick = handleGmMuteAction;
      if (btnPopoverGmMute) btnPopoverGmMute.onclick = handleGmMuteAction;
    }
  }

  const video = tile.querySelector('video');
  const audio = tile.querySelector('audio');
  const avatarEl = tile.querySelector(`#avatar-${peerId}`);

  const hasLiveVideoTrack = !!(
    stream &&
    stream.getVideoTracks &&
    stream.getVideoTracks().some(t => t.enabled !== false && t.readyState === 'live' && (!t.muted || (video && video.videoWidth > 0)))
  );
  const peerConnData = state.webrtc?.peers?.get(peerId);
  const hasActiveCamGrace = !!peerConnData?.cameraEndGraceTimer;
  const pauseRemoteVideo = !!(state.mobileAudioOnlyMode || (peerConnData && (state.webrtc?._autoAudioOnlyPaused || peerConnData.videoPausedByVivobook)));
  const isVideoVisible = !pauseRemoteVideo && ((peerInfo.videoOff === false) || (peerInfo.videoOff !== true && (hasLiveVideoTrack || hasActiveCamGrace)));

  if (avatarEl && video) {
    if (!isVideoVisible) {
      avatarEl.style.display = 'flex';
      video.style.display = 'none';
    } else {
      avatarEl.style.display = 'none';
      video.style.display = 'block';
    }
  }

  if (video) {
    video.muted = true; // Vídeo sempre mutado para não duplicar som
    bindVideoStreamSafely(video, pauseRemoteVideo ? null : stream);
  }
  if (audio) {
    const audioStream = peerConnData?.remoteAudioStream || stream;
    const audioTracks = audioStream && audioStream.getAudioTracks ? audioStream.getAudioTracks() : [];
    const primaryAudioTrack = audioTracks.find(t => t.readyState === 'live') || audioTracks[0] || null;
    const primaryAudioTrackId = primaryAudioTrack ? primaryAudioTrack.id : null;
    const streamChanged = (audio.srcObject !== audioStream || audio._boundAudioTrackId !== primaryAudioTrackId);
    if (streamChanged) {
      // Se o MediaStream é o mesmo objeto mas recebeu nova faixa, limpa srcObject antes para o Chromium reconectar o sink de áudio
      if (audio.srcObject === audioStream && primaryAudioTrackId) {
        try { audio.srcObject = null; } catch (e) {}
      }
      audio.srcObject = audioStream;
      audio._boundAudioTrackId = primaryAudioTrackId;
    }
    if (primaryAudioTrack) {
      if (!audio._boundUnmuteAudioTracks) audio._boundUnmuteAudioTracks = new WeakSet();
      if (!audio._boundUnmuteAudioTracks.has(primaryAudioTrack)) {
        audio._boundUnmuteAudioTracks.add(primaryAudioTrack);
        primaryAudioTrack.addEventListener('unmute', () => {
          if (!audio.isConnected || audio.srcObject !== audioStream) return;
          const vNow = state.peerVolumes[peerId] !== undefined ? state.peerVolumes[peerId] : 100;
          applyRemoteAudioGain(`peer-${peerId}`, audioStream, [audio], vNow, vNow === 0);
          if (audio.paused && !state.isDeafened) {
            audio.play().catch(() => {});
          }
        });
      }
    }
    if (streamChanged || audio.paused) {
      const p = audio.play();
      if (p !== undefined) {
        p.catch(err => {
          if (err && err.name === 'AbortError') {
            setTimeout(() => {
              if (audio.isConnected && audio.srcObject === audioStream && audio.paused && !state.isDeafened) {
                audio.play().catch(() => {});
              }
            }, 180);
            return;
          }
          console.warn(`[Audio] Autoplay inicial aguardando interação para ${peerId}:`, err.message);
          const unlock = () => {
            audio.play().catch(() => {});
            window.removeEventListener('click', unlock);
            window.removeEventListener('keydown', unlock);
          };
          window.addEventListener('click', unlock, { once: true });
          window.addEventListener('keydown', unlock, { once: true });
        });
      }
    }
  }
  setPeerVolume(peerId, currentVol, { persist: false });

  if (state.currentRoomStage && state.currentRoomStage.peerId === peerId) {
    syncRoomStageLayout({ celebrate: false });
  }
  scheduleGridLayoutUpdate();
}

/**
 * Permite ao espectador mutar a transmissão de outro usuário exclusivamente para si mesmo
 */
function toggleLocalStreamMute(peerId, peerInfo) {
  const peerObj = state.webrtc?.peers?.get(peerId);
  const hasScreenTile = !!document.getElementById(`tile-${peerId}-screen`);
  const hasLiveRemoteScreen = !!(peerObj?.remoteScreenStream?.getTracks?.().some(t => t.readyState === 'live'));
  const isActivelySharing = hasScreenTile || !!peerObj?.peerInfo?.isScreenSharing || !!peerInfo?.isScreenSharing || hasLiveRemoteScreen;
  if (!isActivelySharing) {
    clearPeerStreamEndedState(peerId);
    return;
  }

  const isCurrentlyMuted = !!state.localStreamMutes[peerId];
  const nextMuted = !isCurrentlyMuted;
  if (nextMuted) {
    state.localStreamMutes[peerId] = true;
  } else {
    delete state.localStreamMutes[peerId];
  }

  const tile = document.getElementById(`tile-${peerId}`);
  const screenTile = document.getElementById(`tile-${peerId}-screen`);
  const currentScreenVol = state.peerVolumes[`${peerId}-screen`] !== undefined ? state.peerVolumes[`${peerId}-screen`] : 100;
  setScreenVolume(peerId, currentScreenVol);

  const btn = document.getElementById(`btn-stream-mute-${peerId}`);
  const txt = document.getElementById(`txt-stream-mute-${peerId}`);
  const popoverBtn = document.getElementById(`btn-popover-stream-mute-${peerId}`);
  const badgeMuted = document.getElementById(`badge-stream-muted-${peerId}`);

  const playerName = peerInfo?.name
    || (tile ? tile.querySelector('.participant-name')?.textContent : null)
    || (screenTile ? screenTile.querySelector('.participant-name')?.textContent?.replace(/^🖥️\s*/, '').replace(/\s*\(Tela\)$/, '') : null)
    || 'Jogador';

  if (nextMuted) {
    if (btn) {
      btn.classList.add('is-muted');
      btn.title = 'Desmutar áudio da transmissão';
    }
    if (txt) txt.textContent = 'Desmutar';
    if (popoverBtn) popoverBtn.textContent = '🔊 Desmutar Transmissão';
    if (badgeMuted) badgeMuted.classList.remove('hidden');
    showLayoutNotification(`🔇 Transmissão de ${escapeHtml(playerName)} mutada apenas para você.`);
  } else {
    if (btn) {
      btn.classList.remove('is-muted');
      btn.title = 'Mutar áudio da transmissão apenas para mim';
    }
    if (txt) txt.textContent = 'Mutar';
    if (popoverBtn) popoverBtn.textContent = '🔇 Mutar Transmissão para Mim';
    if (badgeMuted) badgeMuted.classList.add('hidden');
    showLayoutNotification(`🔊 Transmissão de ${escapeHtml(playerName)} desmutada.`);
  }
}

function setPeerVolume(peerId, val, options = {}) {
  const safeVal = Math.max(0, Math.min(200, Math.round(Number(val) || 0)));
  const persist = options.persist !== false;
  state.peerVolumes[peerId] = safeVal;
  if (persist) {
    manuallyAdjustedPeerVolumes.add(peerId);
    const peerName = getPeerDisplayNameById(peerId);
    if (peerName) saveSavedPeerVolume(peerName, safeVal, false);
  }
  const tile = document.getElementById(`tile-${peerId}`);
  if (!tile) return;

  const audio = tile.querySelector('audio');
  const video = tile.querySelector('video');
  const label = tile.querySelector(`#vol-val-${peerId}`);
  const slider = tile.querySelector(`#slider-vol-${peerId}`);
  const btn = tile.querySelector(`#btn-vol-${peerId}`);

  if (label) label.textContent = `${safeVal}%`;
  if (slider && Number(slider.value) !== safeVal) slider.value = String(safeVal);

  const isMuted = (safeVal === 0);

  if (audio) {
    applyRemoteAudioGain(`peer-${peerId}`, audio.srcObject, [audio], safeVal, isMuted);
    if (!isMuted && !state.isDeafened && audio.paused && audio.srcObject) {
      audio.play().catch(() => {});
    }
  }

  if (video) {
    video.muted = true; // Mantém vídeo sempre mutado
  }

  if (btn) {
    if (isMuted) btn.classList.add('is-muted');
    else btn.classList.remove('is-muted');
  }
}

function setScreenVolume(peerId, val, fallbackStream = null, options = {}) {
  const safeVal = Math.max(0, Math.min(200, Math.round(Number(val) || 0)));
  const persist = options.persist !== false;
  state.peerVolumes[`${peerId}-screen`] = safeVal;
  if (persist && peerId !== 'local') {
    manuallyAdjustedPeerVolumes.add(`${peerId}-screen`);
    const peerName = getPeerDisplayNameById(peerId);
    if (peerName) saveSavedPeerVolume(peerName, safeVal, true);
  }
  const screenTile = document.getElementById(`tile-${peerId}-screen`);
  if (!screenTile) return;

  const videoEl = screenTile.querySelector('video');
  const audioEl = screenTile.querySelector('audio');
  const label = screenTile.querySelector(`#vol-val-screen-${peerId}`);
  const slider = screenTile.querySelector(`#slider-vol-screen-${peerId}`);
  const btnVol = screenTile.querySelector(`#btn-vol-screen-${peerId}`);

  if (label) label.textContent = `${safeVal}%`;
  if (slider && Number(slider.value) !== safeVal) slider.value = String(safeVal);

  const isMuted = (peerId === 'local' || safeVal === 0 || !!state.localStreamMutes[peerId]);
  const targetStream = (audioEl && audioEl.srcObject) || (videoEl && videoEl.srcObject) || fallbackStream;

  if (peerId !== 'local') {
    applyRemoteAudioGain(`screen-${peerId}`, targetStream, [videoEl, audioEl], safeVal, isMuted);
    if (videoEl && videoEl.paused && videoEl.srcObject) videoEl.play().catch(() => {});
    if (audioEl && audioEl.paused && !isMuted && !state.isDeafened && audioEl.srcObject) audioEl.play().catch(() => {});
  } else {
    if (videoEl) { videoEl.muted = true; videoEl.volume = 0; }
    if (audioEl) { audioEl.muted = true; audioEl.volume = 0; }
    if (videoEl && videoEl.paused && videoEl.srcObject) videoEl.play().catch(() => {});
  }

  if (btnVol) {
    if (isMuted) btnVol.classList.add('is-muted');
    else btnVol.classList.remove('is-muted');
  }
}

function applyDeafenStateToAllAudio() {
  const grid = document.getElementById('video-grid');
  if (grid) {
    grid.querySelectorAll('.video-tile[id^="tile-"]:not(#tile-local):not(.empty-slot):not(.screen-share)').forEach((tile) => {
      const peerId = tile.id.slice(5);
      const vol = state.peerVolumes[peerId] !== undefined ? state.peerVolumes[peerId] : 100;
      setPeerVolume(peerId, vol, { persist: false });
    });
    grid.querySelectorAll('.video-tile.screen-share[id^="tile-"][id$="-screen"]').forEach((screenTile) => {
      const peerId = screenTile.id.slice(5, -7);
      if (peerId !== 'local') {
        const vol = state.peerVolumes[`${peerId}-screen`] !== undefined ? state.peerVolumes[`${peerId}-screen`] : 100;
        setScreenVolume(peerId, vol, null, { persist: false });
      }
    });
  }
  document.querySelectorAll('.observer-voice-audio').forEach((el) => {
    el.muted = !!state.isDeafened;
    if (!state.isDeafened && el.paused && el.srcObject) {
      el.play().catch(() => {});
    }
  });
}

function removePeerTile(peerId) {
  cleanupRemoteAudioGain(`peer-${peerId}`);
  peerTileCache.delete(peerId);
  const tile = document.getElementById(`tile-${peerId}`);
  const hadTile = !!tile;
  let peerName = 'Um aventureiro';
  if (tile) {
    const nameEl = tile.querySelector('.participant-name');
    if (nameEl && nameEl.textContent) {
      peerName = nameEl.textContent;
    }
    tile.remove();
  }
  removeScreenTile(peerId);
  if (state.isInCall && hadTile) {
    // Toca som de saída, vibração tátil opcional e exibe janela flutuante de presença apenas se alguém saiu da chamada ativa
    playPresenceSound('leave');
    triggerMobileHaptic('presence', { event: 'leave' });
    showPresenceToast(`${peerName} saiu`, 'leave');
  }
  scheduleGridLayoutUpdate();
}

// ---------- Quem está assistindo a MINHA transmissão de tela ----------
const screenViewers = new Map(); // peerId -> nome

function updateScreenViewerBadge() {
  const el = document.getElementById('screen-viewers-badge');
  if (!el) return;
  const names = Array.from(screenViewers.values());
  el.textContent = `👁 ${names.length}`;
  el.title = names.length ? `Assistindo: ${names.join(', ')}` : 'Ninguém assistindo no momento';
}

// Avisa quem transmite se eu estou (ou deixei de estar) assistindo a tela dele
function notifyScreenViewing(sharerId, watching, attempt = 0) {
  if (state.isAdminMonitor || !sharerId || !state.webrtc) return;
  try {
    const payload = { type: 'screen-view-state', watching: !!watching, name: state.userName };
    const peer = state.webrtc.peers?.get(sharerId);
    const dc = !state.webrtc.isSfuMode ? (peer && peer.dataChannel) : null;
    if (dc && dc.readyState === 'open') {
      dc.send(JSON.stringify(payload));
      return;
    }
    if (typeof state.webrtc.sendDirectSignalAction === 'function') {
      state.webrtc.sendDirectSignalAction(sharerId, payload).then((ok) => {
        if (!ok && watching && attempt < 4 && document.getElementById(`tile-${sharerId}-screen`)) {
          setTimeout(() => notifyScreenViewing(sharerId, true, attempt + 1), 1000);
        }
      }).catch(() => {});
    }
  } catch (e) {}
}

let focusedScreenTileId = null;
let screenParticipantsCollapsed = false;
let screenStageResizeRaf = null;

function isTileCameraOn(tile) {
  if (!tile) return false;
  if (tile.classList.contains('screen-share') || tile.classList.contains('is-screen-sharing') || tile.classList.contains('is-room-staged')) {
    return true;
  }
  if (tile.id === 'tile-local') {
    return !state.isVideoOff;
  }
  if (tile.id && tile.id.startsWith('tile-')) {
    const peerId = tile.id.slice(5);
    const peerInfo = state.webrtc?.peers?.get(peerId)?.peerInfo || peerTileCache.get(peerId);
    const videoEl = tile.querySelector('video');
    const isVideoDomShown = !!(videoEl && videoEl.style.display !== 'none' && videoEl.srcObject);
    if (state.mobileAudioOnlyMode) {
      return peerInfo ? (peerInfo.videoOff === false) : isVideoDomShown;
    }
    if (peerInfo && typeof peerInfo.videoOff === 'boolean') {
      return !peerInfo.videoOff || isVideoDomShown;
    }
    return isVideoDomShown;
  }
  return false;
}

function syncCameraOffFilter(grid = document.getElementById('video-grid')) {
  if (!grid) return { visibleCamCount: 0, hiddenCamCount: 0 };
  const active = !!state.hideCamerasOff;
  let visibleCamCount = 0;
  let hiddenCamCount = 0;

  grid.querySelectorAll('.empty-slot').forEach((slot) => {
    slot.classList.toggle('camera-off-hidden', active);
  });

  grid.querySelectorAll('.video-tile:not(.empty-slot):not(.observer-hidden):not(.screen-share):not(.is-screen-sharing)').forEach((tile) => {
    if (tile.classList.contains('is-room-staged')) {
      tile.classList.remove('camera-off-hidden');
      visibleCamCount++;
      return;
    }
    if (!active) {
      tile.classList.remove('camera-off-hidden');
      visibleCamCount++;
      return;
    }
    const camOn = isTileCameraOn(tile);
    tile.classList.toggle('camera-off-hidden', !camOn);
    if (camOn) visibleCamCount++;
    else hiddenCamCount++;
  });

  grid.classList.toggle('filter-cameras-on', active);

  const container = grid.closest('.video-grid-container');
  if (container) {
    let restoreBtn = document.getElementById('cam-filter-restore-btn');
    let emptyEl = document.getElementById('cam-filter-empty-state');

    const hasStageContent = !!grid.querySelector('#screen-stage-tiles .video-tile');

    if (active && state.isInCall) {
      if (visibleCamCount === 0 && !hasStageContent) {
        if (!emptyEl) {
          emptyEl = document.createElement('div');
          emptyEl.id = 'cam-filter-empty-state';
          emptyEl.className = 'cam-filter-empty-state';
          emptyEl.innerHTML = `
            <div>📷 Nenhuma pessoa está com a câmera ligada no momento.</div>
            <button type="button" class="cam-filter-empty-action">Mostrar todas as pessoas</button>
          `;
          emptyEl.querySelector('.cam-filter-empty-action').onclick = (e) => {
            e.stopPropagation();
            toggleHideCamerasOff(false);
          };
          container.appendChild(emptyEl);
        }
        emptyEl.classList.remove('hidden');
        restoreBtn?.classList.add('hidden');
      } else {
        emptyEl?.classList.add('hidden');
        if (!restoreBtn) {
          restoreBtn = document.createElement('button');
          restoreBtn.type = 'button';
          restoreBtn.id = 'cam-filter-restore-btn';
          restoreBtn.className = 'cam-filter-restore-btn';
          restoreBtn.onclick = (e) => {
            e.stopPropagation();
            toggleHideCamerasOff(false);
          };
          container.appendChild(restoreBtn);
        }
        restoreBtn.textContent = hiddenCamCount > 0
          ? `📷 Só câmeras ligadas (${hiddenCamCount} oculta${hiddenCamCount === 1 ? '' : 's'}) · Mostrar todas`
          : '📷 Só câmeras ligadas · Mostrar todas';
        restoreBtn.classList.remove('hidden');
      }
    } else {
      restoreBtn?.classList.add('hidden');
      emptyEl?.classList.add('hidden');
    }
  }

  return { visibleCamCount, hiddenCamCount };
}

function toggleHideCamerasOff(forceState = null) {
  const next = (typeof forceState === 'boolean') ? forceState : !state.hideCamerasOff;
  if (state.hideCamerasOff === next) return;
  state.hideCamerasOff = next;
  applyGridLayout(state.currentLayout);
  if (next) {
    showLayoutNotification('📷 Mostrando somente participantes com câmera ligada.');
  } else {
    showLayoutNotification('👥 Mostrando todos os participantes da chamada.');
  }
}

function clearScreenDockStyles(grid) {
  if (!grid) return;
  grid.classList.remove('has-l-dock', 'has-bottom-dock', 'has-empty-dock');
  grid.style.removeProperty('--stage-grid-cols');
  grid.style.removeProperty('--stage-grid-rows');
  grid.style.removeProperty('--stage-col-span');
  grid.style.removeProperty('--stage-row-span');
  grid.style.removeProperty('--stage-gap');
  grid.querySelectorAll('.video-tile').forEach((tile) => {
    tile.style.removeProperty('--dock-col');
    tile.style.removeProperty('--dock-row');
    tile.style.removeProperty('--dock-h');
  });
}

function computeScreenDockGeometry({ width, height, count, gap }) {
  if (count <= 0) {
    return { mode: 'empty' };
  }

  // Telas estreitas (celular / retrato / faixa vertical): palco em cima e todas as câmeras em grade embaixo
  if (width <= 768 || (height > width * 1.15 && width < 680)) {
    const cols = Math.min(count, Math.max(1, Math.floor((width + gap) / (132 + gap))));
    const bottomRows = Math.ceil(count / cols);
    const maxDockH = Math.max(110, Math.floor(height * 0.48));
    const rowH = Math.max(66, Math.min(115, Math.floor((maxDockH - (bottomRows - 1) * gap) / bottomRows)));
    return {
      mode: 'bottom',
      cols,
      bottomRows,
      rowH
    };
  }

  const sideOnlyW = Math.round(Math.max(190, Math.min(280, width * 0.2)));
  const minRightOnlyH = height >= 720 ? 108 : 98;
  const maxRightOnly = Math.max(1, Math.floor((height + gap) / (minRightOnlyH + gap)));

  if (count <= maxRightOnly) {
    const tileH = Math.min(156, Math.max(76, Math.floor((height - (count - 1) * gap) / count)));
    return {
      mode: 'right',
      sideW: sideOnlyW,
      tileH
    };
  }

  // Muitos participantes: organiza em "L" (coluna à direita + fileira(s) abaixo da transmissão),
  // reduzindo o palco suavemente para que todas as câmeras permaneçam 100% visíveis na tela.
  const sideW = Math.round(Math.max(176, Math.min(256, width * 0.175)));
  const stageW = Math.max(240, width - sideW - gap);
  const minStageH = Math.max(190, Math.round(height * 0.42));
  const maxBotRowH = Math.min(134, Math.max(88, Math.round(height * 0.175)));
  const minBotRowH = Math.min(88, maxBotRowH);

  let best = null;

  for (let bottomRows = 1; bottomRows <= 3; bottomRows++) {
    const rawMaxBot = Math.floor((height - minStageH - bottomRows * gap) / bottomRows);
    if (rawMaxBot < 64) continue;
    const botRowH = Math.max(Math.min(minBotRowH, rawMaxBot), Math.min(maxBotRowH, rawMaxBot));
    const availStageH = height - bottomRows * (botRowH + gap);
    if (availStageH < minStageH && bottomRows > 1) continue;

    const maxR = Math.max(1, Math.floor((availStageH + gap) / (76 + gap)));
    const upperR = Math.min(count - bottomRows - 1, maxR);

    for (let R = upperR; R >= 1; R--) {
      const rightTotal = R + bottomRows;
      const B = count - rightTotal;
      if (B < 1) continue;

      const colsBottom = Math.ceil(B / bottomRows);
      const botTileW = (stageW - (colsBottom - 1) * gap) / colsBottom;
      const rightTileH = (availStageH - (R - 1) * gap) / R;

      if (botTileW < 84 || rightTileH < 68) continue;

      let score = 0;
      if (bottomRows === 1) score += 500;
      else if (bottomRows === 2) score += 160;
      else score += 40;

      if (B % bottomRows === 0) score += 220;
      if (botTileW >= 122 && botTileW <= 310) score += 180;
      else if (botTileW > 310) score -= Math.min(260, (botTileW - 310) * 0.5);
      else score -= Math.min(220, (122 - botTileW) * 3);

      if (rightTileH >= 88 && rightTileH <= 165) score += 150;
      else if (rightTileH > 165) score -= Math.min(120, (rightTileH - 165) * 0.6);
      else score -= Math.min(200, (88 - rightTileH) * 3);

      score += (availStageH / Math.max(1, height)) * 120;

      if (!best || score > best.score) {
        best = {
          mode: 'l-dock',
          score,
          sideW,
          R,
          bottomRows,
          botRowH,
          rightTileH: Math.floor(rightTileH),
          rightTotal,
          colsBottom
        };
      }
    }
    if (best && best.botRowH >= 84 && best.rightTileH >= 82 && best.score >= 600) {
      break;
    }
  }

  if (best) return best;

  // Fallback extremo para janelas minúsculas com muitas câmeras: garante zero corte
  const fallbackBottomRows = Math.min(3, Math.max(1, Math.ceil(count / 5)));
  const fallbackBotH = Math.max(58, Math.min(92, Math.floor((height * 0.48) / fallbackBottomRows)));
  const fallbackAvailH = Math.max(120, height - fallbackBottomRows * (fallbackBotH + gap));
  const fallbackR = Math.max(1, Math.min(count - fallbackBottomRows - 1, Math.max(2, Math.floor(fallbackAvailH / 70))));
  const fallbackRightTotal = fallbackR + fallbackBottomRows;
  const fallbackB = Math.max(1, count - fallbackRightTotal);
  return {
    mode: 'l-dock',
    sideW,
    R: fallbackR,
    bottomRows: fallbackBottomRows,
    botRowH: fallbackBotH,
    rightTileH: Math.max(54, Math.floor((fallbackAvailH - (fallbackR - 1) * gap) / fallbackR)),
    rightTotal: fallbackRightTotal,
    colsBottom: Math.ceil(fallbackB / fallbackBottomRows)
  };
}

function applyScreenDockGeometry(grid, stage) {
  if (!grid || !stage) return;
  if (screenParticipantsCollapsed) {
    clearScreenDockStyles(grid);
    return;
  }

  const cornerScreens = Array.from(grid.children).filter(
    (el) => el.classList?.contains('video-tile') &&
      el.classList.contains('is-cornered-by-stage') &&
      !el.classList.contains('camera-off-hidden') &&
      !el.classList.contains('observer-hidden')
  );
  const participantTiles = Array.from(grid.children).filter(
    (el) => el.classList?.contains('video-tile') &&
      !el.classList.contains('screen-share') &&
      !el.classList.contains('is-screen-sharing') &&
      !el.classList.contains('is-room-staged') &&
      !el.classList.contains('observer-hidden') &&
      !el.classList.contains('camera-off-hidden')
  );

  if (state.currentLayout === 'fixo' && state.fixedGridLock) {
    participantTiles.sort((a, b) => (parseInt(a.style.order, 10) || 0) - (parseInt(b.style.order, 10) || 0));
  }

  const dockTiles = [...cornerScreens, ...participantTiles];
  const container = grid.closest('.video-grid-container');
  const contRect = container?.getBoundingClientRect();
  const gridRect = grid.getBoundingClientRect();
  const pad = window.innerHeight <= 290 ? 8 : (window.innerWidth <= 768 ? 8 : 16);
  const W = Math.max(180, Math.floor((contRect?.width || gridRect.width || window.innerWidth) - pad));
  const H = Math.max(160, Math.floor((contRect?.height || gridRect.height || window.innerHeight) - pad));
  const gap = (H < 340 || W < 300) ? 4 : 8;

  grid.style.setProperty('--stage-gap', `${gap}px`);

  const plan = computeScreenDockGeometry({ width: W, height: H, count: dockTiles.length, gap });

  grid.classList.remove('has-l-dock', 'has-bottom-dock', 'has-empty-dock');

  if (plan.mode === 'empty') {
    grid.classList.add('has-empty-dock');
    grid.style.setProperty('--stage-grid-cols', 'minmax(0, 1fr)');
    grid.style.setProperty('--stage-grid-rows', 'minmax(0, 1fr)');
    grid.style.setProperty('--stage-col-span', '1 / 2');
    grid.style.setProperty('--stage-row-span', '1 / 2');
    return;
  }

  if (plan.mode === 'right') {
    grid.style.setProperty('--stage-grid-cols', `minmax(0, 1fr) ${plan.sideW}px`);
    grid.style.setProperty('--stage-grid-rows', `repeat(${dockTiles.length}, ${plan.tileH}px) minmax(0, 1fr)`);
    grid.style.setProperty('--stage-col-span', '1 / 2');
    grid.style.setProperty('--stage-row-span', '1 / -1');
    dockTiles.forEach((tile, idx) => {
      tile.style.setProperty('--dock-col', '2 / 3');
      tile.style.setProperty('--dock-row', `${idx + 1} / ${idx + 2}`);
      tile.style.setProperty('--dock-h', `${plan.tileH}px`);
    });
    return;
  }

  if (plan.mode === 'bottom') {
    grid.classList.add('has-bottom-dock');
    grid.style.setProperty('--stage-grid-cols', `repeat(${plan.cols}, minmax(0, 1fr))`);
    grid.style.setProperty('--stage-grid-rows', `minmax(160px, 1fr) repeat(${plan.bottomRows}, ${plan.rowH}px)`);
    grid.style.setProperty('--stage-col-span', '1 / -1');
    grid.style.setProperty('--stage-row-span', '1 / 2');
    dockTiles.forEach((tile, idx) => {
      const col = (idx % plan.cols) + 1;
      const row = 2 + Math.floor(idx / plan.cols);
      tile.style.setProperty('--dock-col', `${col} / ${col + 1}`);
      tile.style.setProperty('--dock-row', `${row} / ${row + 1}`);
      tile.style.setProperty('--dock-h', `${plan.rowH}px`);
    });
    return;
  }

  // Modo em "L": coluna vertical à direita + fileira(s) horizontais abaixo do palco
  grid.classList.add('has-l-dock');
  const rightColLine = plan.colsBottom + 1;
  grid.style.setProperty('--stage-grid-cols', `repeat(${plan.colsBottom}, minmax(0, 1fr)) ${plan.sideW}px`);
  grid.style.setProperty('--stage-grid-rows', `repeat(${plan.R}, minmax(0, 1fr)) repeat(${plan.bottomRows}, ${plan.botRowH}px)`);
  grid.style.setProperty('--stage-col-span', `1 / ${rightColLine}`);
  grid.style.setProperty('--stage-row-span', `1 / ${plan.R + 1}`);

  dockTiles.forEach((tile, idx) => {
    if (idx < plan.rightTotal) {
      const row = idx + 1;
      const h = idx < plan.R ? plan.rightTileH : plan.botRowH;
      tile.style.setProperty('--dock-col', `${rightColLine} / ${rightColLine + 1}`);
      tile.style.setProperty('--dock-row', `${row} / ${row + 1}`);
      tile.style.setProperty('--dock-h', `${h}px`);
    } else {
      const bi = idx - plan.rightTotal;
      const bRow = plan.R + 1 + Math.floor(bi / plan.colsBottom);
      const bCol = (bi % plan.colsBottom) + 1;
      tile.style.setProperty('--dock-col', `${bCol} / ${bCol + 1}`);
      tile.style.setProperty('--dock-row', `${bRow} / ${bRow + 1}`);
      tile.style.setProperty('--dock-h', `${plan.botRowH}px`);
    }
  });
}

function setupParticipantsEdgeProximity(grid) {
  const container = grid.closest('.video-grid-container') || grid;
  if (!container || container.dataset.edgeProximityBound === 'true') return;
  container.dataset.edgeProximityBound = 'true';

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (screenStageResizeRaf) return;
      screenStageResizeRaf = requestAnimationFrame(() => {
        screenStageResizeRaf = null;
        const activeGrid = document.getElementById('video-grid');
        const activeStage = document.getElementById('screen-share-stage');
        if (activeGrid && activeStage && activeGrid.classList.contains('has-screen-share')) {
          applyScreenDockGeometry(activeGrid, activeStage);
        }
      });
    });
    ro.observe(container);
  }

  container.addEventListener('mousemove', (e) => {
    const stage = document.getElementById('screen-share-stage');
    if (!stage || !grid.classList.contains('has-screen-share')) return;

    const btn = stage.querySelector('#btn-toggle-participants');
    if (btn && (e.target === btn || btn.contains(e.target))) {
      stage.classList.add('near-participants-toggle');
      return;
    }

    const rect = stage.getBoundingClientRect();
    let isNear = false;
    if (window.innerWidth <= 768) {
      isNear = e.clientX >= rect.left && e.clientX <= rect.right && Math.abs(e.clientY - rect.bottom) <= 72;
    } else {
      isNear = e.clientY >= rect.top && e.clientY <= rect.bottom && Math.abs(e.clientX - rect.right) <= 72;
    }
    stage.classList.toggle('near-participants-toggle', isNear);
  });

  container.addEventListener('mouseleave', () => {
    document.getElementById('screen-share-stage')?.classList.remove('near-participants-toggle');
  });
}

function toggleScreenParticipantsCollapsed(forceState = null) {
  screenParticipantsCollapsed = (typeof forceState === 'boolean')
    ? forceState
    : !screenParticipantsCollapsed;
  updateScreenShareStageLayout();
}

const STAGE_REACTION_EMOJIS = ['👏', '❤️', '🔥', '🎉', '😂'];
let lastAudienceMuteToastAt = 0;
let lastStageReactionSentAt = 0;
let stageTitleEditorOpen = false;

function spawnStageReaction(emoji) {
  const safeEmoji = STAGE_REACTION_EMOJIS.includes(emoji) ? emoji : null;
  if (!safeEmoji) return;
  const stage = document.getElementById('screen-share-stage');
  const tilesWrap = stage?.querySelector('#screen-stage-tiles');
  if (!stage || !tilesWrap) return;

  let layer = tilesWrap.querySelector('.stage-reactions-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'stage-reactions-layer';
    layer.setAttribute('aria-hidden', 'true');
    tilesWrap.appendChild(layer);
  }

  // Limita partículas simultâneas para manter fluidez e nunca poluir a tela
  while (layer.children.length >= 18) {
    layer.firstElementChild?.remove();
  }

  const el = document.createElement('span');
  el.className = 'stage-reaction-float';
  el.textContent = safeEmoji;

  // Distribui na parte inferior horizontal e sobe apenas ~44px a 68px (nunca atinge o rosto)
  const leftPct = 8 + Math.random() * 82;
  const driftPx = Math.round((Math.random() - 0.5) * 28);
  const risePx = -Math.round(44 + Math.random() * 24);
  const durSec = (1.55 + Math.random() * 0.45).toFixed(2);

  el.style.left = `${leftPct.toFixed(1)}%`;
  el.style.setProperty('--rx-drift', `${driftPx}px`);
  el.style.setProperty('--rx-rise', `${risePx}px`);
  el.style.setProperty('--rx-dur', `${durSec}s`);

  el.addEventListener('animationend', () => el.remove(), { once: true });
  setTimeout(() => { if (el.isConnected) el.remove(); }, 2300);
  layer.appendChild(el);
}

function sendStageReaction(emoji) {
  if (!state.isInCall || state.isAdminMonitor) return;
  if (!STAGE_REACTION_EMOJIS.includes(emoji)) return;
  const now = Date.now();
  if (now - lastStageReactionSentAt < 320) return;
  lastStageReactionSentAt = now;

  spawnStageReaction(emoji);
  if (state.webrtc && typeof state.webrtc.broadcastRpgAction === 'function') {
    state.webrtc.broadcastRpgAction({
      type: 'stage-reaction',
      emoji,
      senderName: state.userName || 'Participante'
    });
  }
}

function openInlineStageTitleEditor() {
  const bar = document.getElementById('stage-event-bar');
  const editor = document.getElementById('stage-title-editor');
  const input = document.getElementById('stage-title-input');
  if (!bar || !editor || !input) return;
  stageTitleEditorOpen = true;
  syncStageEventBar();
  input.value = state.currentRoomStage?.title || '';
  setTimeout(() => {
    input.focus();
    input.select();
  }, 20);
}

async function saveRoomStageTitle(nextTitle) {
  if (!state.currentRoomId || !canControlRoomStage() || !state.currentRoomStage?.peerId) return;
  const clean = String(nextTitle || '').trim().slice(0, 80);
  try {
    await updateRoomStageTitle(state.currentRoomId, clean || null);
    stageTitleEditorOpen = false;
    syncStageEventBar();
  } catch (err) {
    showLayoutNotification(`❌ Erro ao atualizar título do palco: ${err?.message || 'erro desconhecido'}`);
  }
}

function syncStageEventBar() {
  const stage = document.getElementById('screen-share-stage');
  const bar = stage?.querySelector('#stage-event-bar');
  const tilesWrap = stage?.querySelector('#screen-stage-tiles');
  if (!stage || !bar) return;

  const hasStaged = !!(state.currentRoomStage && state.currentRoomStage.peerId && tilesWrap?.querySelector('.video-tile.is-room-staged'));
  if (!hasStaged) {
    stageTitleEditorOpen = false;
    bar.classList.add('hidden');
    tilesWrap?.querySelector('.stage-reactions-layer')?.remove();
    return;
  }

  bar.classList.remove('hidden');

  if (tilesWrap && !tilesWrap.querySelector('.stage-reactions-layer')) {
    const layer = document.createElement('div');
    layer.className = 'stage-reactions-layer';
    layer.setAttribute('aria-hidden', 'true');
    tilesWrap.appendChild(layer);
  }

  const reactionsBar = bar.querySelector('#stage-reactions-bar');
  if (reactionsBar) {
    reactionsBar.classList.toggle('hidden', !!state.isAdminMonitor);
  }

  const hostControls = bar.querySelector('#stage-host-controls');
  const isHost = canControlRoomStage();
  if (hostControls) {
    hostControls.classList.toggle('hidden', !isHost);
  }

  if (isHost) {
    const btnTitle = bar.querySelector('#btn-stage-title-edit');
    const editor = bar.querySelector('#stage-title-editor');
    const btnAudMute = bar.querySelector('#btn-stage-audience-mute');

    if (btnTitle) {
      btnTitle.textContent = state.currentRoomStage?.title ? '🏷️ Editar Título' : '🏷️ Título';
      btnTitle.classList.toggle('hidden', stageTitleEditorOpen);
    }
    if (editor) {
      editor.classList.toggle('hidden', !stageTitleEditorOpen);
    }
    if (btnAudMute) {
      const isMuted = !!state.audienceMuteMeta?.active;
      btnAudMute.classList.toggle('is-active', isMuted);
      btnAudMute.textContent = isMuted ? '🔊 Liberar Plateia' : '🔇 Silenciar Plateia';
      btnAudMute.title = isMuted
        ? 'Desativar Modo Plateia Silenciada e liberar microfones'
        : 'Ativar Modo Plateia Silenciada (apenas quem está no palco e dono/admin falam)';
    }
  } else {
    stageTitleEditorOpen = false;
  }
}

function getOrCreateScreenShareStage(grid) {
  let stage = document.getElementById('screen-share-stage');
  if (!stage) {
    stage = document.createElement('div');
    stage.id = 'screen-share-stage';
    stage.className = 'screen-share-stage';
    const reactionBtnsHtml = STAGE_REACTION_EMOJIS.map(
      (emoji) => `<button type="button" class="stage-reaction-btn" data-stage-reaction="${emoji}" title="Enviar reação ${emoji}">${emoji}</button>`
    ).join('');
    stage.innerHTML = `
      <div id="screen-stage-switcher" class="screen-stage-switcher hidden"></div>
      <div id="screen-stage-tiles" class="screen-stage-tiles"></div>
      <div id="stage-event-bar" class="stage-event-bar hidden">
        <div id="stage-reactions-bar" class="stage-reactions-bar">${reactionBtnsHtml}</div>
        <div id="stage-host-controls" class="stage-host-controls hidden">
          <button type="button" id="btn-stage-title-edit" class="stage-host-btn" title="Definir placa/título no palco">🏷️ Título</button>
          <div id="stage-title-editor" class="stage-title-editor hidden">
            <input type="text" id="stage-title-input" class="stage-title-input" maxlength="80" placeholder="Ex: Melhor Interpretação..." />
            <button type="button" id="btn-stage-title-save" class="stage-host-btn">Salvar</button>
            <button type="button" id="btn-stage-title-clear" class="stage-host-btn" title="Remover título">✕</button>
          </div>
          <button type="button" id="btn-stage-audience-mute" class="stage-host-btn">🔇 Silenciar Plateia</button>
          <button type="button" id="btn-stage-close" class="stage-host-btn is-danger" title="Encerrar Palco / Destaque">✖ Encerrar</button>
        </div>
      </div>
      <button type="button" id="btn-toggle-participants" class="participants-collapse-btn" title="Minimizar participantes" aria-label="Minimizar participantes" aria-expanded="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
      </button>
    `;
    const toggleBtn = stage.querySelector('#btn-toggle-participants');
    if (toggleBtn) {
      toggleBtn.onclick = (e) => {
        e.stopPropagation();
        toggleScreenParticipantsCollapsed();
      };
    }

    stage.querySelectorAll('.stage-reaction-btn').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        sendStageReaction(btn.dataset.stageReaction);
      };
    });

    const btnTitleEdit = stage.querySelector('#btn-stage-title-edit');
    const titleInput = stage.querySelector('#stage-title-input');
    const btnTitleSave = stage.querySelector('#btn-stage-title-save');
    const btnTitleClear = stage.querySelector('#btn-stage-title-clear');
    const btnAudMute = stage.querySelector('#btn-stage-audience-mute');
    const btnStageClose = stage.querySelector('#btn-stage-close');

    if (btnTitleEdit) {
      btnTitleEdit.onclick = (e) => {
        e.stopPropagation();
        openInlineStageTitleEditor();
      };
    }
    if (titleInput) {
      titleInput.onclick = (e) => e.stopPropagation();
      titleInput.onkeydown = (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          saveRoomStageTitle(titleInput.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          stageTitleEditorOpen = false;
          syncStageEventBar();
        }
      };
    }
    if (btnTitleSave) {
      btnTitleSave.onclick = (e) => {
        e.stopPropagation();
        saveRoomStageTitle(titleInput?.value || '');
      };
    }
    if (btnTitleClear) {
      btnTitleClear.onclick = (e) => {
        e.stopPropagation();
        if (state.currentRoomStage?.title) {
          saveRoomStageTitle('');
        } else {
          stageTitleEditorOpen = false;
          syncStageEventBar();
        }
      };
    }
    if (btnAudMute) {
      btnAudMute.onclick = (e) => {
        e.stopPropagation();
        toggleRoomAudienceMute();
      };
    }
    if (btnStageClose) {
      btnStageClose.onclick = (e) => {
        e.stopPropagation();
        if (state.currentRoomId && canControlRoomStage()) {
          setRoomStageState(state.currentRoomId, null).catch(() => {});
        }
      };
    }

    grid.prepend(stage);
  }
  setupParticipantsEdgeProximity(grid);
  return {
    stage,
    switcher: stage.querySelector('#screen-stage-switcher'),
    tilesWrap: stage.querySelector('#screen-stage-tiles')
  };
}

function setFocusedScreenTile(tileId) {
  focusedScreenTileId = tileId || null;
  updateScreenShareStageLayout();
}

function toggleScreenTileFocus(tileId) {
  if (focusedScreenTileId === tileId) {
    setFocusedScreenTile(null);
  } else {
    setFocusedScreenTile(tileId);
  }
}

function updateScreenShareStageLayout() {
  const grid = document.getElementById('video-grid');
  if (!grid) return;

  const allStagedTiles = Array.from(grid.querySelectorAll('.video-tile.is-room-staged'));
  const allScreenTiles = Array.from(grid.querySelectorAll('.video-tile.screen-share, .video-tile.is-screen-sharing'));

  if (allStagedTiles.length === 0 && allScreenTiles.length === 0) {
    focusedScreenTileId = null;
    spotlightEffects.stop();
    document.getElementById('screen-share-stage')?.remove();
    clearScreenDockStyles(grid);
    grid.classList.remove('has-screen-share', 'has-room-stage', 'participants-collapsed');
    syncCameraOffFilter(grid);
    return;
  }

  const { stage, switcher, tilesWrap } = getOrCreateScreenShareStage(grid);
  const hasStagedParticipant = allStagedTiles.length > 0;

  if (hasStagedParticipant) {
    // Pessoa em Destaque ou Palco ocupa o palco principal; transmissões de tela vão para o canto
    allStagedTiles.forEach((stagedTile) => {
      stagedTile.classList.remove('is-cornered-by-stage');
      if (stagedTile.parentElement !== tilesWrap) {
        tilesWrap.prepend(stagedTile);
        resumeTileMediaPlayback(stagedTile);
      }
      stagedTile.style.order = '';
    });

    // Mantém a ordem das transmissões ao movê-las para a coluna lateral logo após o palco
    let insertAfterEl = stage;
    allScreenTiles.forEach((screenTile) => {
      const moved = screenTile.parentElement !== grid;
      screenTile.classList.add('is-cornered-by-stage');
      screenTile.classList.remove('is-hidden-by-focus');
      if (moved) {
        if (insertAfterEl && insertAfterEl.parentElement === grid) {
          insertAfterEl.after(screenTile);
        } else {
          grid.appendChild(screenTile);
        }
        resumeTileMediaPlayback(screenTile);
      }
      insertAfterEl = screenTile;
    });
  } else {
    // Palco/Destaque encerrado: todas as transmissões de tela voltam imediatamente ao foco principal
    allScreenTiles.forEach((screenTile) => {
      const moved = screenTile.parentElement !== tilesWrap;
      screenTile.classList.remove('is-cornered-by-stage', 'is-hidden-by-focus');
      screenTile.style.order = '';
      if (moved) {
        tilesWrap.appendChild(screenTile);
        resumeTileMediaPlayback(screenTile);
      }
    });
  }

  const stageTiles = Array.from(
    tilesWrap.querySelectorAll('.video-tile.screen-share, .video-tile.is-screen-sharing, .video-tile.is-room-staged')
  );

  if (stageTiles.length === 0) {
    focusedScreenTileId = null;
    spotlightEffects.stop();
    stage.remove();
    clearScreenDockStyles(grid);
    grid.classList.remove('has-screen-share', 'has-room-stage', 'participants-collapsed');
    syncCameraOffFilter(grid);
    return;
  }

  grid.classList.add('has-screen-share');
  grid.classList.toggle('has-room-stage', hasStagedParticipant);
  grid.classList.toggle('participants-collapsed', screenParticipantsCollapsed);

  if (stageTiles.length <= 1 || !stageTiles.some(t => t.id === focusedScreenTileId)) {
    focusedScreenTileId = null;
  }

  const toggleParticipantsBtn = stage.querySelector('#btn-toggle-participants');
  if (toggleParticipantsBtn) {
    toggleParticipantsBtn.classList.toggle('is-collapsed', screenParticipantsCollapsed);
    const label = screenParticipantsCollapsed ? 'Mostrar participantes' : 'Minimizar participantes';
    toggleParticipantsBtn.title = label;
    toggleParticipantsBtn.setAttribute('aria-label', label);
    toggleParticipantsBtn.setAttribute('aria-expanded', screenParticipantsCollapsed ? 'false' : 'true');
  }

  stage.dataset.screenCount = String(Math.min(5, stageTiles.length));
  stage.classList.toggle('has-focus', !!focusedScreenTileId);

  stageTiles.forEach((tile) => {
    const isHiddenByFocus = !!focusedScreenTileId && tile.id !== focusedScreenTileId;
    tile.classList.toggle('is-hidden-by-focus', isHiddenByFocus);
    const focusBtn = tile.querySelector('.btn-focus-screen');
    if (focusBtn) {
      focusBtn.classList.toggle('hidden', stageTiles.length <= 1);
      if (focusedScreenTileId === tile.id) {
        focusBtn.textContent = '⊞ Ver Todas';
        focusBtn.title = 'Voltar a ver todas as transmissões ao mesmo tempo';
      } else {
        focusBtn.textContent = '📌 Focar';
        focusBtn.title = 'Expandir apenas esta transmissão';
      }
    }
  });

  if (switcher) {
    if (stageTiles.length <= 1) {
      switcher.classList.add('hidden');
      switcher.innerHTML = '';
    } else {
      switcher.classList.remove('hidden');
      switcher.innerHTML = '';

      const allBtn = document.createElement('button');
      allBtn.type = 'button';
      allBtn.className = `screen-switcher-btn${!focusedScreenTileId ? ' active' : ''}`;
      allBtn.textContent = `⊞ Ver Todos (${stageTiles.length})`;
      allBtn.title = 'Assistir todos lado a lado';
      allBtn.onclick = (e) => {
        e.stopPropagation();
        setFocusedScreenTile(null);
      };
      switcher.appendChild(allBtn);

      stageTiles.forEach((tile) => {
        const rawLabel = tile.querySelector('.participant-name')?.textContent?.trim() || 'Transmissão';
        const isSpotlightTile = tile.classList.contains('stage-mode-spotlight');
        const isStageTile = tile.classList.contains('stage-mode-stage');
        const prefix = isSpotlightTile ? '✨ ' : (isStageTile ? '🎤 ' : '');
        const labelText = `${prefix}${rawLabel}`;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `screen-switcher-btn${focusedScreenTileId === tile.id ? ' active' : ''}`;
        btn.textContent = labelText;
        btn.title = `Focar em ${rawLabel}`;
        btn.onclick = (e) => {
          e.stopPropagation();
          toggleScreenTileFocus(tile.id);
        };
        switcher.appendChild(btn);
      });
    }
  }

  syncCameraOffFilter(grid);
  applyScreenDockGeometry(grid, stage);
  syncStageEventBar();
}

// ============================================================================
// PALCO & DESTAQUE DE EVENTO ESPECIAL (EFEITOS VISUAIS, CONFETES E FANFARRA)
// ============================================================================
let staleStageCleanupTimer = null;

function playSpotlightFanfareSound() {
  if (state.isDeafened) return;
  try {
    const ctx = getAudioFeedbackContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 - E5 - G5 - C6
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t = now + idx * 0.065;
      osc.type = idx === notes.length - 1 ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(idx === notes.length - 1 ? 0.14 : 0.1, t + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, t + (idx === notes.length - 1 ? 0.55 : 0.28));
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.6);
    });
  } catch (e) {}
}

const spotlightEffects = (() => {
  const COLORS = ['#ffd56b', '#f59e0b', '#ec4899', '#a855f7', '#38bdf8', '#34d399', '#ffffff'];
  let rafId = null;
  let resizeObs = null;
  let canvas = null;
  let ctx = null;
  let particles = [];
  let hostEl = null;
  let ambientAccMs = 0;
  let lastFrameTs = 0;

  const prefersReducedMotion = () => (
    !!state.hayfaPcMode ||
    (typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  );

  function spawnParticle(width, height, { burst = false } = {}) {
    const fromEdge = Math.floor(Math.random() * 3); // 0=top, 1=left, 2=right
    let x = Math.random() * width;
    let y = -10;
    let vx = (Math.random() - 0.5) * (burst ? 7.2 : 1.6);
    let vy = burst ? (Math.random() * 4.2 + 1.8) : (Math.random() * 1.4 + 0.7);
    if (burst) {
      if (fromEdge === 1) {
        x = Math.random() * (width * 0.15);
        y = Math.random() * (height * 0.65);
        vx = Math.random() * 6 + 2.4;
        vy = -(Math.random() * 4.5 + 1.2);
      } else if (fromEdge === 2) {
        x = width - Math.random() * (width * 0.15);
        y = Math.random() * (height * 0.65);
        vx = -(Math.random() * 6 + 2.4);
        vy = -(Math.random() * 4.5 + 1.2);
      } else {
        x = Math.random() * width;
        y = Math.random() * 16;
        vx = (Math.random() - 0.5) * 6.5;
        vy = Math.random() * 3.8 + 1.4;
      }
    }
    const isSparkle = Math.random() < 0.28;
    return {
      x,
      y,
      vx,
      vy,
      gravity: burst ? 0.085 : 0.018,
      drag: 0.988,
      size: isSparkle ? (Math.random() * 4 + 3.5) : (Math.random() * 6.5 + 4.5),
      aspect: Math.random() * 0.55 + 0.35,
      color: COLORS[Math.floor(Math.random() * COLORS.length)],
      rot: Math.random() * Math.PI * 2,
      vRot: (Math.random() - 0.5) * 0.18,
      tilt: Math.random() * Math.PI * 2,
      vTilt: (Math.random() - 0.5) * 0.22,
      life: 0,
      maxLife: burst ? (140 + Math.random() * 100) : (180 + Math.random() * 120),
      isSparkle
    };
  }

  function resizeCanvas() {
    if (!canvas || !hostEl) return;
    const rect = hostEl.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  function tick(ts) {
    if (!canvas || !ctx || !hostEl || !hostEl.isConnected) {
      stop();
      return;
    }
    if (!lastFrameTs) lastFrameTs = ts;
    const dt = Math.min(40, ts - lastFrameTs);
    lastFrameTs = ts;
    const scale = dt / 16.6667;

    const w = hostEl.clientWidth || 1;
    const h = hostEl.clientHeight || 1;

    ambientAccMs += dt;
    if (ambientAccMs >= 165 && particles.length < 75) {
      ambientAccMs = 0;
      particles.push(spawnParticle(w, h, { burst: false }));
    }

    ctx.clearRect(0, 0, w, h);

    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life += scale;
      p.vx *= Math.pow(p.drag, scale);
      p.vy = p.vy * Math.pow(p.drag, scale) + p.gravity * scale;
      p.x += p.vx * scale;
      p.y += p.vy * scale;
      p.rot += p.vRot * scale;
      p.tilt += p.vTilt * scale;

      if (p.life >= p.maxLife || p.y > h + 24 || p.x < -30 || p.x > w + 30) {
        particles.splice(i, 1);
        continue;
      }

      const fadeStart = p.maxLife * 0.72;
      const alpha = p.life > fadeStart
        ? Math.max(0, 1 - (p.life - fadeStart) / (p.maxLife - fadeStart))
        : 0.92;

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;

      if (p.isSparkle) {
        const r = p.size * (0.75 + 0.25 * Math.sin(p.tilt));
        ctx.beginPath();
        ctx.moveTo(0, -r);
        ctx.quadraticCurveTo(0, 0, r, 0);
        ctx.quadraticCurveTo(0, 0, 0, r);
        ctx.quadraticCurveTo(0, 0, -r, 0);
        ctx.quadraticCurveTo(0, 0, 0, -r);
        ctx.fill();
      } else {
        const rw = p.size;
        const rh = Math.max(2, p.size * p.aspect * Math.abs(Math.cos(p.tilt)));
        ctx.fillRect(-rw * 0.5, -rh * 0.5, rw, rh);
      }
      ctx.restore();
    }

    rafId = requestAnimationFrame(tick);
  }

  function start(targetTile, { burst = true } = {}) {
    if (!targetTile) return;
    let fxLayer = targetTile.querySelector('.spotlight-fx-layer');
    if (!fxLayer) {
      fxLayer = document.createElement('div');
      fxLayer.className = 'spotlight-fx-layer';
      fxLayer.innerHTML = `
        <div class="spotlight-fx-beams"></div>
        <div class="spotlight-fx-shimmer"></div>
        <span class="spotlight-fx-sparkle sp-tr"></span>
        <span class="spotlight-fx-sparkle sp-bl"></span>
        <span class="spotlight-fx-sparkle sp-br"></span>
        <canvas class="spotlight-confetti-canvas"></canvas>
      `;
      targetTile.appendChild(fxLayer);
    }

    if (prefersReducedMotion()) {
      return;
    }

    const nextCanvas = fxLayer.querySelector('.spotlight-confetti-canvas');
    if (!nextCanvas) return;

    if (hostEl !== targetTile || canvas !== nextCanvas) {
      stop({ removeLayer: false });
      hostEl = targetTile;
      canvas = nextCanvas;
      ctx = canvas.getContext('2d');
      resizeCanvas();
      if (typeof ResizeObserver === 'function') {
        resizeObs = new ResizeObserver(() => resizeCanvas());
        resizeObs.observe(hostEl);
      }
    }

    if (burst) {
      const w = hostEl.clientWidth || 640;
      const h = hostEl.clientHeight || 360;
      for (let i = 0; i < 68; i++) {
        particles.push(spawnParticle(w, h, { burst: true }));
      }
    }

    if (!rafId) {
      lastFrameTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  }

  function stop({ removeLayer = true } = {}) {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (resizeObs) {
      try { resizeObs.disconnect(); } catch (e) {}
      resizeObs = null;
    }
    particles = [];
    ambientAccMs = 0;
    lastFrameTs = 0;
    if (removeLayer && hostEl) {
      hostEl.querySelectorAll('.spotlight-fx-layer').forEach(el => el.remove());
    }
    canvas = null;
    ctx = null;
    hostEl = null;
  }

  return { start, stop };
})();

function resumeTileMediaPlayback(tile) {
  if (!tile) return;
  const kick = () => {
    tile.querySelectorAll('video').forEach((v) => {
      if (v.srcObject && v.paused) v.play().catch(() => {});
    });
    tile.querySelectorAll('audio').forEach((a) => {
      if (a.srcObject && a.paused && !state.isDeafened) a.play().catch(() => {});
    });
  };
  kick();
  queueMicrotask(kick);
}

function resolveStageTargetTile(stageData) {
  if (!stageData || !stageData.peerId) return null;
  const myPeerId = state.webrtc?.myPeerId || null;
  if (myPeerId && stageData.peerId === myPeerId) {
    if (state.isObserver || state.isAdminMonitor) return null;
    return document.getElementById('tile-local');
  }
  return document.getElementById(`tile-${stageData.peerId}`);
}

function syncRoomStageLayout({ celebrate = false } = {}) {
  const grid = document.getElementById('video-grid');
  if (!grid) return;

  const stageData = state.currentRoomStage && state.currentRoomStage.peerId ? state.currentRoomStage : null;
  const targetTile = resolveStageTargetTile(stageData);
  const myPeerId = state.webrtc?.myPeerId || null;
  if (state.webrtc) {
    state.webrtc.isLocalOnStage = !!(stageData && myPeerId && stageData.peerId === myPeerId);
    if (typeof state.webrtc.setStagedPeerId === 'function') {
      state.webrtc.setStagedPeerId(stageData?.peerId || null);
    }
  }

  let movedOutAny = false;
  document.querySelectorAll('.video-tile.is-room-staged').forEach((prevTile) => {
    if (prevTile !== targetTile) {
      prevTile.classList.remove('is-room-staged', 'stage-mode-spotlight', 'stage-mode-stage', 'is-hidden-by-focus');
      prevTile.querySelectorAll('.room-stage-badge, .room-stage-title-banner, .spotlight-fx-layer').forEach(el => el.remove());
      if (prevTile.parentElement && prevTile.parentElement.id === 'screen-stage-tiles') {
        if (prevTile.id === 'tile-local') {
          const existingStage = document.getElementById('screen-share-stage');
          if (existingStage && existingStage.parentElement === grid) {
            existingStage.after(prevTile);
          } else {
            grid.prepend(prevTile);
          }
        } else {
          const firstEmpty = grid.querySelector('.empty-slot');
          if (firstEmpty) {
            grid.insertBefore(prevTile, firstEmpty);
          } else {
            grid.appendChild(prevTile);
          }
        }
        resumeTileMediaPlayback(prevTile);
        movedOutAny = true;
      }
    }
  });

  if (!targetTile || !stageData) {
    spotlightEffects.stop();
    updateScreenShareStageLayout();
    syncAudienceMuteUi();
    updateMicUI();
    if (movedOutAny) {
      scheduleGridLayoutUpdate();
    }
    return;
  }

  const mode = stageData.mode === 'spotlight' ? 'spotlight' : 'stage';
  const { tilesWrap } = getOrCreateScreenShareStage(grid);

  if (targetTile.parentElement !== tilesWrap) {
    tilesWrap.prepend(targetTile);
    resumeTileMediaPlayback(targetTile);
  }
  targetTile.style.order = '';

  targetTile.classList.add('is-room-staged');
  targetTile.classList.toggle('stage-mode-spotlight', mode === 'spotlight');
  targetTile.classList.toggle('stage-mode-stage', mode === 'stage');

  let badge = targetTile.querySelector('.room-stage-badge');
  if (!badge) {
    badge = document.createElement('div');
    badge.className = 'room-stage-badge';
    targetTile.appendChild(badge);
  }
  badge.classList.toggle('is-spotlight', mode === 'spotlight');
  badge.classList.toggle('is-stage', mode === 'stage');
  badge.textContent = mode === 'spotlight' ? '✨ Em Destaque' : '🎤 No Palco';

  const cleanTitle = stageData.title ? String(stageData.title).trim() : '';
  let titleBanner = targetTile.querySelector('.room-stage-title-banner');
  if (cleanTitle) {
    if (!titleBanner) {
      titleBanner = document.createElement('div');
      titleBanner.className = 'room-stage-title-banner';
      targetTile.appendChild(titleBanner);
    }
    titleBanner.textContent = `🏷️ ${cleanTitle}`;
  } else if (titleBanner) {
    titleBanner.remove();
  }

  if (mode === 'spotlight') {
    spotlightEffects.start(targetTile, { burst: celebrate });
    if (celebrate) {
      playSpotlightFanfareSound();
    }
  } else {
    spotlightEffects.stop();
  }

  updateScreenShareStageLayout();
  syncAudienceMuteUi();
  updateMicUI();
  scheduleGridLayoutUpdate();
}

const locallyClosedScreens = new Map(); // peerId -> screen stream/track key fechada localmente pelo usuário

function getNativeFullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement || null;
}

function isTileInFullscreen(tileEl) {
  if (!tileEl) return false;
  return getNativeFullscreenElement() === tileEl || tileEl.classList.contains('is-css-fullscreen');
}

function exitCssFullscreen() {
  document.querySelectorAll('.video-tile.is-css-fullscreen').forEach((el) => {
    el.classList.remove('is-css-fullscreen');
  });
  document.body.classList.remove('has-css-fullscreen-tile');
}

function syncFullscreenButtonsState() {
  document.querySelectorAll('.btn-fullscreen-screen').forEach((btn) => {
    const tile = btn.closest('.video-tile');
    const active = isTileInFullscreen(tile);
    btn.textContent = active ? '🗗 Sair' : '⛶ Tela Cheia';
    btn.title = active ? 'Sair da Tela Cheia (Esc)' : 'Tela Cheia (duplo clique)';
    btn.classList.toggle('is-active', active);
  });
}

function toggleTileFullscreen(tileEl) {
  if (!tileEl) return;

  if (isTileInFullscreen(tileEl)) {
    if (getNativeFullscreenElement()) {
      const exitFn = document.exitFullscreen || document.webkitExitFullscreen || document.msExitFullscreen;
      if (typeof exitFn === 'function') {
        try {
          Promise.resolve(exitFn.call(document)).catch(() => {}).finally(() => {
            exitCssFullscreen();
            syncFullscreenButtonsState();
          });
          return;
        } catch (e) {}
      }
    }
    exitCssFullscreen();
    syncFullscreenButtonsState();
    return;
  }

  exitCssFullscreen();

  const reqFn = tileEl.requestFullscreen || tileEl.webkitRequestFullscreen || tileEl.msRequestFullscreen;
  if (typeof reqFn === 'function') {
    try {
      const res = reqFn.call(tileEl);
      if (res && typeof res.then === 'function') {
        res.then(() => {
          syncFullscreenButtonsState();
        }).catch(() => {
          // Fallback em viewport cheia caso o ambiente bloqueie a API nativa de Fullscreen
          tileEl.classList.add('is-css-fullscreen');
          document.body.classList.add('has-css-fullscreen-tile');
          syncFullscreenButtonsState();
        });
        return;
      }
      syncFullscreenButtonsState();
      return;
    } catch (e) {}
  }

  tileEl.classList.add('is-css-fullscreen');
  document.body.classList.add('has-css-fullscreen-tile');
  syncFullscreenButtonsState();
}

if (!window.__tileFullscreenSyncBound) {
  window.__tileFullscreenSyncBound = true;
  document.addEventListener('fullscreenchange', syncFullscreenButtonsState);
  document.addEventListener('webkitfullscreenchange', syncFullscreenButtonsState);
}

function getScreenStreamIdentity(peerId, stream = null) {
  if (peerId === 'local') {
    const s = stream || state.webrtc?.screenStream;
    const vidId = s?.getVideoTracks?.()[0]?.id || '';
    return `${s?.id || 'local'}:${vidId}`;
  }
  const peerObj = state.webrtc?.peers?.get(peerId);
  const s = stream || peerObj?.remoteScreenStream;
  const vidId = s?.getVideoTracks?.()[0]?.id || '';
  return `${peerObj?.screenStreamId || s?.id || 'remote'}:${vidId}`;
}

function updatePeerScreenReopenUI(peerId) {
  const hasScreenTile = !!document.getElementById(`tile-${peerId}-screen`);
  if (peerId === 'local') {
    const localBtn = document.getElementById('btn-stream-reopen-local');
    if (localBtn) {
      const canReopen = !!(state.webrtc?.isScreenSharing && state.webrtc?.screenStream && !hasScreenTile);
      localBtn.classList.toggle('hidden', !canReopen);
    }
    return;
  }

  const peerObj = state.webrtc?.peers?.get(peerId);
  const peerInfo = peerObj?.peerInfo || peerTileCache.get(peerId);
  const hasLiveRemoteScreen = !!(peerObj?.remoteScreenStream?.getTracks?.().some(t => t.readyState === 'live'));
  const isSharing = !!(peerInfo?.isScreenSharing || hasLiveRemoteScreen);
  const showReopen = isSharing && !hasScreenTile;

  const reopenBtn = document.getElementById(`btn-stream-reopen-${peerId}`);
  if (reopenBtn) {
    reopenBtn.classList.toggle('hidden', !showReopen);
  }
  const liveBadge = document.getElementById(`badge-live-${peerId}`);
  if (liveBadge) {
    liveBadge.classList.toggle('is-reopenable', showReopen);
    if (showReopen) {
      liveBadge.title = 'Clique para abrir a transmissão de tela';
    } else {
      liveBadge.removeAttribute('title');
    }
  }
}

function reopenScreenTile(peerId) {
  if (peerId !== 'local' && state.mobileAudioOnlyMode) {
    showLayoutNotification('📶 Modo Economia de Dados ativo: desative o "Somente Áudio" nas Configurações para ver telas compartilhadas.');
    return;
  }
  locallyClosedScreens.delete(peerId);
  if (peerId === 'local') {
    if (state.webrtc && state.webrtc.isScreenSharing && state.webrtc.screenStream) {
      addOrUpdateScreenTile('local', { name: state.userName + ' (Você)' }, state.webrtc.screenStream, { forceReopen: true });
    }
    updatePeerScreenReopenUI('local');
    return;
  }
  const peerObj = state.webrtc?.peers?.get(peerId);
  if (!peerObj) return;
  const screenStream = peerObj.remoteScreenStream;
  const hasLiveScreen = !!(screenStream && screenStream.getTracks && screenStream.getTracks().some(t => t.readyState === 'live'));
  if (hasLiveScreen) {
    addOrUpdateScreenTile(peerId, peerObj.peerInfo || peerTileCache.get(peerId) || {}, screenStream, { forceReopen: true });
    updatePeerScreenReopenUI(peerId);
  } else if (peerObj.peerInfo?.isScreenSharing && typeof state.webrtc.sendSignal === 'function') {
    showLayoutNotification('🖥️ Reconectando transmissão...');
    state.webrtc.sendSignal(peerId, { type: 'request-screen-renegotiation' }).catch(() => {});
  }
}

function addOrUpdateScreenTile(peerId, peerInfo, stream, options = {}) {
  const grid = document.getElementById('video-grid');
  if (!grid) return;
  if (peerId !== 'local' && state.mobileAudioOnlyMode) {
    updatePeerScreenReopenUI(peerId);
    return;
  }

  const currentStreamKey = getScreenStreamIdentity(peerId, stream);
  if (!options.forceReopen && locallyClosedScreens.has(peerId)) {
    const closedKey = locallyClosedScreens.get(peerId);
    if (closedKey === currentStreamKey) {
      updatePeerScreenReopenUI(peerId);
      return;
    }
    // Nova transmissão iniciada depois de ter fechado a anterior: abre normalmente
    locallyClosedScreens.delete(peerId);
  }

  const tileId = `tile-${peerId}-screen`;
  let tile = document.getElementById(tileId);

  const titleName = peerId === 'local' ? 'Sua Tela' : `${peerInfo?.name || 'Aventureiro'} (Tela)`;
  if (peerId !== 'local' && state.peerVolumes[`${peerId}-screen`] === undefined) {
    const peerNameForVol = peerInfo?.name || getPeerDisplayNameById(peerId);
    const rememberedScreen = getSavedPeerVolume(peerNameForVol, true);
    state.peerVolumes[`${peerId}-screen`] = (rememberedScreen !== null) ? rememberedScreen : 100;
  }
  const currentVol = state.peerVolumes[`${peerId}-screen`] !== undefined ? state.peerVolumes[`${peerId}-screen`] : 100;

  if (!tile) {
    const { tilesWrap } = getOrCreateScreenShareStage(grid);
    tile = document.createElement('div');
    tile.className = 'video-tile is-screen-sharing screen-share';
    tile.id = tileId;
    tile.innerHTML = `
      <video autoplay playsinline ${peerId === 'local' ? 'muted' : ''}></video>
      <audio autoplay playsinline style="display:none;" ${peerId === 'local' ? 'muted' : ''}></audio>
      <div class="screen-tile-overlay">
        <div class="screen-tile-meta" style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; flex: 1 1 120px; overflow: hidden;">
          <span class="participant-name">🖥️ ${escapeHtml(titleName)}</span>
          <span class="tile-net-alert hidden" id="net-alert-screen-${peerId}" title="" aria-label="Alerta de conexão">!</span>
          <span class="screen-audio-badge" id="badge-audio-screen-${peerId}"></span>
          ${peerId !== 'local' ? `<span class="tile-stream-muted-badge ${state.localStreamMutes[peerId] ? '' : 'hidden'}" id="badge-stream-muted-${peerId}" title="Áudio da transmissão mutado apenas para você">🔇 Transmissão Mutada</span>` : ''}
          ${peerId === 'local' ? '<span id="screen-viewers-badge" style="font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 10px; background: rgba(0,0,0,0.45); cursor: default;" title="Ninguém assistindo no momento">👁 0</span>' : ''}
        </div>
        <div class="tile-status-icons" style="display: flex; gap: 6px; align-items: center;">
          ${peerId !== 'local' ? `
            <button class="btn btn-unmute-screen hidden" id="btn-unmute-screen-${peerId}" title="Clique para ouvir o áudio transmitido" style="font-size: 11px; padding: 2px 8px; border-radius: 4px; cursor: pointer;" type="button">
              🔊 Ativar Som
            </button>
            <button class="tile-stream-mute-btn ${state.localStreamMutes[peerId] ? 'is-muted' : ''}" id="btn-stream-mute-${peerId}" title="${state.localStreamMutes[peerId] ? 'Desmutar áudio da transmissão' : 'Mutar áudio da transmissão apenas para mim'}" type="button">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                <line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>
              </svg>
              <span id="txt-stream-mute-${peerId}">${state.localStreamMutes[peerId] ? 'Desmutar' : 'Mutar'}</span>
            </button>
          ` : ''}
          <div class="tile-volume-wrapper">
            <button class="tile-volume-btn ${(peerId === 'local' || currentVol === 0 || !!state.localStreamMutes[peerId]) ? 'is-muted' : ''}" id="btn-vol-screen-${peerId}" title="Volume da transmissão de tela" type="button">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
            </button>
            <div class="tile-volume-popover hidden" id="popover-vol-screen-${peerId}">
              <div class="tile-volume-popover-header">
                <span>Volume Tela</span>
                <span class="tile-volume-percent" id="vol-val-screen-${peerId}">${currentVol}%</span>
              </div>
              <input type="range" class="tile-volume-slider" id="slider-vol-screen-${peerId}" min="0" max="200" value="${currentVol}" step="5" />
            </div>
          </div>
          <button class="btn btn-secondary btn-focus-screen hidden" id="btn-focus-screen-${peerId}" title="Expandir apenas esta transmissão" type="button">📌 Focar</button>
          <button class="btn btn-secondary btn-fullscreen-screen" id="btn-fullscreen-screen-${peerId}" title="Tela Cheia (duplo clique)" type="button">⛶ Tela Cheia</button>
          <button class="btn btn-secondary" id="btn-close-screen-${peerId}" title="Fechar esta transmissão apenas para mim" style="font-size: 10px; padding: 2px 6px; background: rgba(220,50,50,0.3); border-color: rgba(220,50,50,0.5);" type="button">❌ Fechar</button>
        </div>
      </div>
    `;
    tilesWrap.appendChild(tile);
    if (peerId === 'local') {
      updateScreenViewerBadge();
    } else {
      notifyScreenViewing(peerId, true);
    }

    const btnStreamMute = tile.querySelector(`#btn-stream-mute-${peerId}`);
    if (btnStreamMute) {
      btnStreamMute.onclick = (e) => {
        e.stopPropagation();
        toggleLocalStreamMute(peerId, peerInfo);
      };
    }

    const btnUnmute = tile.querySelector(`#btn-unmute-screen-${peerId}`);
    if (btnUnmute) {
      btnUnmute.onclick = (e) => {
        e.stopPropagation();
        if (state.localStreamMutes[peerId]) {
          toggleLocalStreamMute(peerId, peerInfo);
        } else {
          const currentV = state.peerVolumes[`${peerId}-screen`] !== undefined ? state.peerVolumes[`${peerId}-screen`] : 100;
          setScreenVolume(peerId, currentV, stream);
        }
        const v = tile.querySelector('video');
        const a = tile.querySelector('audio');
        if (v) v.play().catch(() => {});
        if (a && !state.localStreamMutes[peerId]) a.play().catch(() => {});
        btnUnmute.classList.add('hidden');
      };
    }

    const btnVol = tile.querySelector(`#btn-vol-screen-${peerId}`);
    const popoverVol = tile.querySelector(`#popover-vol-screen-${peerId}`);
    const sliderVol = tile.querySelector(`#slider-vol-screen-${peerId}`);

    if (btnVol && popoverVol && sliderVol) {
      btnVol.onclick = (e) => {
        e.stopPropagation();
        document.querySelectorAll('.tile-volume-popover').forEach(p => {
          if (p !== popoverVol) p.classList.add('hidden');
        });
        popoverVol.classList.toggle('hidden');
      };
      sliderVol.onclick = (e) => e.stopPropagation();
      sliderVol.oninput = (e) => {
        const val = Math.max(0, Math.min(200, parseInt(e.target.value, 10) || 0));
        setScreenVolume(peerId, val, stream);
      };
    }

    const btnFocus = tile.querySelector(`#btn-focus-screen-${peerId}`);
    if (btnFocus) {
      btnFocus.onclick = (e) => {
        e.stopPropagation();
        toggleScreenTileFocus(tileId);
      };
    }

    const btnFullscreen = tile.querySelector(`#btn-fullscreen-screen-${peerId}`);
    if (btnFullscreen) {
      btnFullscreen.onclick = (e) => {
        e.stopPropagation();
        toggleTileFullscreen(tile);
      };
    }

    const btnClose = tile.querySelector(`#btn-close-screen-${peerId}`);
    if (btnClose) {
      btnClose.onclick = (e) => {
        e.stopPropagation();
        removeScreenTile(peerId, { userClosed: true });
        showLayoutNotification('🖥️ Transmissão fechada. Clique em "Ver Tela" no participante para reabrir.');
      };
    }

    tile.onclick = () => {
      // Interação do usuário desmuta o áudio caso o navegador tenha bloqueado autoplay (respeita mute local explícito)
      if (peerId !== 'local' && !state.localStreamMutes[peerId]) {
        const vol = state.peerVolumes[`${peerId}-screen`] !== undefined ? state.peerVolumes[`${peerId}-screen`] : 100;
        if (vol > 0) {
          const v = tile.querySelector('video');
          const a = tile.querySelector('audio');
          const b = tile.querySelector(`#btn-unmute-screen-${peerId}`);
          setScreenVolume(peerId, vol, stream);
          if (v && v.paused) v.play().catch(() => {});
          if (a && a.paused) a.play().catch(() => {});
          if (b) b.classList.add('hidden');
        }
      }
    };

    tile.ondblclick = (e) => {
      if (e.target && e.target.closest('button, input, .tile-volume-popover, .tile-volume-wrapper')) return;
      e.stopPropagation();
      toggleTileFullscreen(tile);
    };
  }

  const hasAudioTrack = (stream && stream.getAudioTracks().length > 0) || (peerInfo && peerInfo.hasScreenAudio);
  const audioBadge = tile.querySelector(`#badge-audio-screen-${peerId}`);
  if (audioBadge) {
    if (peerId === 'local') {
      if (hasAudioTrack) {
        audioBadge.innerHTML = '🔊 <span style="color:#68d391; font-weight:600;">Áudio do sistema ativo</span>';
      } else {
        audioBadge.innerHTML = '🔇 <span style="color:var(--text-muted);">Sem áudio do sistema</span>';
      }
    } else {
      if (hasAudioTrack) {
        audioBadge.innerHTML = '🔊 <span style="color:#68d391; font-weight:600;">Com áudio</span>';
      } else {
        audioBadge.innerHTML = '🔇 <span style="color:var(--text-muted);">Sem áudio</span>';
      }
    }
  }

  const video = tile.querySelector('video');
  const audio = tile.querySelector('audio');
  const btnUnmute = tile.querySelector(`#btn-unmute-screen-${peerId}`);
  const btnVolEl = tile.querySelector(`#btn-vol-screen-${peerId}`);
  const btnStreamMuteEl = tile.querySelector(`#btn-stream-mute-${peerId}`);
  const txtStreamMuteEl = tile.querySelector(`#txt-stream-mute-${peerId}`);
  const badgeStreamMutedEl = tile.querySelector(`#badge-stream-muted-${peerId}`);
  const vol = state.peerVolumes[`${peerId}-screen`] !== undefined ? state.peerVolumes[`${peerId}-screen`] : 100;
  const isLocallyStreamMuted = !!state.localStreamMutes[peerId];
  const isMuted = (peerId === 'local' || vol === 0 || isLocallyStreamMuted);

  if (btnVolEl) {
    if (isMuted) btnVolEl.classList.add('is-muted');
    else btnVolEl.classList.remove('is-muted');
  }
  if (btnStreamMuteEl) {
    btnStreamMuteEl.classList.toggle('is-muted', isLocallyStreamMuted);
    btnStreamMuteEl.title = isLocallyStreamMuted ? 'Desmutar áudio da transmissão' : 'Mutar áudio da transmissão apenas para mim';
  }
  if (txtStreamMuteEl) {
    txtStreamMuteEl.textContent = isLocallyStreamMuted ? 'Desmutar' : 'Mutar';
  }
  if (badgeStreamMutedEl) {
    badgeStreamMutedEl.classList.toggle('hidden', !isLocallyStreamMuted);
  }

  if (video) {
    video.volume = isMuted ? 0 : Math.min(1.0, vol / 100);
    video.muted = isMuted || (peerId !== 'local' && !!audio);
    bindVideoStreamSafely(video, stream, (err) => {
      console.warn('[ScreenShare] Autoplay com som bloqueado pelo navegador. Ativando muted e botão:', err);
      video.muted = true;
      video.play().catch(e => console.error('[ScreenShare] Erro na reprodução de tela:', e));
      if (btnUnmute && peerId !== 'local' && hasAudioTrack && !state.localStreamMutes[peerId]) {
        btnUnmute.classList.remove('hidden');
      }
    });
  }

  if (audio && stream && peerId !== 'local') {
    if (audio.srcObject !== stream) {
      audio.srcObject = stream;
    }
    applyRemoteAudioGain(`screen-${peerId}`, stream, [video, audio], vol, isMuted);
    if (!isMuted) {
      audio.play().catch((err) => {
        if (err && err.name === 'AbortError') return;
        console.warn('[ScreenShare] Autoplay do elemento <audio> bloqueado:', err);
        if (btnUnmute && hasAudioTrack) {
          btnUnmute.classList.remove('hidden');
        }
      });
    }
  }
  const screenTitleEl = tile.querySelector('.participant-name');
  if (screenTitleEl) {
    screenTitleEl.textContent = `🖥️ ${titleName}`;
  }
  const activeScreenNetAlert = peerId === 'local'
    ? (state.webrtc?.userInfo?.netAlert || null)
    : (peerInfo?.netAlert || state.webrtc?.peers?.get(peerId)?.peerInfo?.netAlert || null);
  applyNetAlertBadge(document.getElementById(`net-alert-screen-${peerId}`), activeScreenNetAlert);

  updateScreenShareStageLayout();
  updateParticipantCount();
  updatePeerScreenReopenUI(peerId);
  applyGridLayout(state.currentLayout);
}

function clearPeerStreamEndedState(peerId) {
  if (!peerId || peerId === 'local') return;
  delete state.localStreamMutes[peerId];

  const cached = peerTileCache.get(peerId);
  if (cached) cached.isScreenSharing = false;

  const liveBadge = document.getElementById(`badge-live-${peerId}`);
  if (liveBadge) {
    liveBadge.classList.add('hidden');
    liveBadge.classList.remove('is-reopenable');
    liveBadge.removeAttribute('title');
  }
  const reopenBtn = document.getElementById(`btn-stream-reopen-${peerId}`);
  if (reopenBtn) reopenBtn.classList.add('hidden');

  const popoverStreamAction = document.getElementById(`popover-stream-action-${peerId}`);
  if (popoverStreamAction) popoverStreamAction.classList.add('hidden');

  const popoverStreamMuteBtn = document.getElementById(`btn-popover-stream-mute-${peerId}`);
  if (popoverStreamMuteBtn) popoverStreamMuteBtn.textContent = '🔇 Mutar Transmissão para Mim';
}

function removeScreenTile(peerId, options = {}) {
  if (options.userClosed) {
    locallyClosedScreens.set(peerId, getScreenStreamIdentity(peerId));
  } else {
    locallyClosedScreens.delete(peerId);
    clearPeerStreamEndedState(peerId);
  }
  cleanupRemoteAudioGain(`screen-${peerId}`);
  const tile = document.getElementById(`tile-${peerId}-screen`);
  if (tile && peerId !== 'local') notifyScreenViewing(peerId, false);
  if (tile) {
    if (isTileInFullscreen(tile)) {
      if (getNativeFullscreenElement() === tile) {
        const exitFn = document.exitFullscreen || document.webkitExitFullscreen || document.msExitFullscreen;
        if (typeof exitFn === 'function') {
          try { Promise.resolve(exitFn.call(document)).catch(() => {}); } catch (e) {}
        }
      }
      exitCssFullscreen();
    }
    if (focusedScreenTileId === tile.id) {
      focusedScreenTileId = null;
    }
    const video = tile.querySelector('video');
    const audio = tile.querySelector('audio');
    if (video) {
      try {
        video.pause();
        video.srcObject = null;
      } catch (e) {}
    }
    if (audio) {
      try {
        audio.pause();
        audio.srcObject = null;
      } catch (e) {}
    }
    tile.remove();
  }

  updateScreenShareStageLayout();
  updatePeerScreenReopenUI(peerId);
  updateParticipantCount();
  applyGridLayout(state.currentLayout);
}

// Cache de memoização para evitar re-renderizações e reflows desnecessários no Grid de Vídeo
const peerTileCache = new Map();
let gridLayoutRaf = null;

function scheduleGridLayoutUpdate() {
  if (gridLayoutRaf) return;
  gridLayoutRaf = requestAnimationFrame(() => {
    gridLayoutRaf = null;
    applyGridLayout(state.currentLayout);
  });
}

function formatNetAlertTooltip(netAlert) {
  if (!netAlert || typeof netAlert !== 'object') return '';
  const msg = String(netAlert.msg || '').trim();
  const rtt = Number(netAlert.rtt) || 0;
  if (msg) {
    return (rtt > 0 && !/Ping/i.test(msg)) ? `${msg} • Ping atual: ${rtt} ms` : msg;
  }
  return rtt > 0 ? `Ping atual: ${rtt} ms` : 'Conexão instável';
}

function applyNetAlertBadge(el, netAlert) {
  if (!el) return;
  if (!netAlert || typeof netAlert !== 'object') {
    el.classList.add('hidden');
    el.classList.remove('is-critical');
    el.removeAttribute('title');
    return;
  }
  const tip = formatNetAlertTooltip(netAlert);
  el.classList.remove('hidden');
  el.classList.toggle('is-critical', Number(netAlert.lv) >= 2);
  el.title = tip;
  el.setAttribute('aria-label', tip);
}

function updatePeerNetworkAlertUI(peerId, netAlert) {
  const targetId = peerId === 'local' ? 'local' : peerId;
  applyNetAlertBadge(document.getElementById(`net-alert-${targetId}`), netAlert);
  applyNetAlertBadge(document.getElementById(`net-alert-screen-${targetId}`), netAlert);
}

function updatePeerMetadata(peerId, peerInfo) {
  if (!peerInfo) return;

  const netAlertKey = peerInfo.netAlert
    ? `${peerInfo.netAlert.lv || 1}|${peerInfo.netAlert.rtt || 0}|${peerInfo.netAlert.msg || ''}`
    : '';
  const cached = peerTileCache.get(peerId);
  // Memoização: se nenhum estado relevante mudou, evita tocar no DOM
  if (cached &&
      cached.name === peerInfo.name &&
      cached.audioMuted === peerInfo.audioMuted &&
      cached.videoOff === peerInfo.videoOff &&
      cached.isSpeaking === peerInfo.isSpeaking &&
      cached.isScreenSharing === peerInfo.isScreenSharing &&
      cached.customAvatar === peerInfo.customAvatar &&
      cached.isAdmin === peerInfo.isAdmin &&
      cached.accountUid === peerInfo.accountUid &&
      cached.clientOwnerId === peerInfo.clientOwnerId &&
      cached.netAlertKey === netAlertKey) {
    return;
  }

  peerTileCache.set(peerId, {
    name: peerInfo.name,
    audioMuted: peerInfo.audioMuted,
    videoOff: peerInfo.videoOff,
    videoPausedByVivobook: !!state.webrtc?.peers?.get(peerId)?.videoPausedByVivobook,
    isSpeaking: peerInfo.isSpeaking,
    isScreenSharing: peerInfo.isScreenSharing,
    customAvatar: peerInfo.customAvatar,
    isAdmin: !!peerInfo.isAdmin,
    accountUid: peerInfo.accountUid || null,
    clientOwnerId: peerInfo.clientOwnerId || null,
    netAlertKey
  });
  updatePeerModerationBadge(peerId, peerInfo);
  if (!cached || cached.netAlertKey !== netAlertKey) {
    updatePeerNetworkAlertUI(peerId, peerInfo.netAlert || null);
  }

  const nameEl = document.getElementById(`name-${peerId}`);
  const audioIcon = document.getElementById(`icon-audio-${peerId}`);
  const videoIcon = document.getElementById(`icon-video-${peerId}`);
  const avatarEl = document.getElementById(`avatar-${peerId}`);
  const tile = document.getElementById(`tile-${peerId}`);

  if (avatarEl && (!cached || cached.customAvatar !== peerInfo.customAvatar)) {
    const avatarImg = document.getElementById(`avatar-img-${peerId}`);
    const iconWrap = document.getElementById(`avatar-icon-wrap-${peerId}`);
    if (peerInfo.customAvatar) {
      avatarEl.classList.add('has-custom-img');
      if (iconWrap) iconWrap.style.display = 'none';
      if (avatarImg) {
        applyAvatarImgWithRetry(avatarImg, peerInfo.customAvatar, {
          onTempFallback: () => {
            avatarEl.classList.remove('has-custom-img');
            if (iconWrap) iconWrap.style.display = 'flex';
          },
          onRestored: () => {
            avatarEl.classList.add('has-custom-img');
            if (iconWrap) iconWrap.style.display = 'none';
          }
        });
      }
    } else {
      avatarEl.classList.remove('has-custom-img');
      if (avatarImg) {
        applyAvatarImgWithRetry(avatarImg, '');
      }
      if (iconWrap) iconWrap.style.display = 'flex';
    }
  }

  if (nameEl && (!cached || cached.name !== peerInfo.name)) {
    nameEl.textContent = peerInfo.name;
    const avatarNameEl = document.querySelector(`#avatar-icon-wrap-${peerId} .avatar-name`);
    if (avatarNameEl) {
      avatarNameEl.textContent = peerInfo.name || 'Aventureiro';
    }
    const volBtn = document.getElementById(`btn-vol-${peerId}`);
    if (volBtn && peerInfo.name) {
      volBtn.title = `Ajuste de volume de ${peerInfo.name}`;
    }
    const screenTileTitle = document.querySelector(`#tile-${peerId}-screen .participant-name`);
    if (screenTileTitle && peerInfo.name) {
      screenTileTitle.textContent = `🖥️ ${peerInfo.name} (Tela)`;
      updateScreenShareStageLayout();
    }
    if (screenViewers.has(peerId) && peerInfo.name) {
      screenViewers.set(peerId, peerInfo.name);
      updateScreenViewerBadge();
    }
    if (state.currentRoomStage?.peerId === peerId && peerInfo.name) {
      state.currentRoomStage.name = peerInfo.name;
    }
    if (peerInfo.name && !manuallyAdjustedPeerVolumes.has(peerId)) {
      const remembered = getSavedPeerVolume(peerInfo.name, false);
      if (remembered !== null && remembered !== state.peerVolumes[peerId]) {
        setPeerVolume(peerId, remembered, { persist: false });
      }
    }
  }
  if (audioIcon && (!cached || cached.audioMuted !== peerInfo.audioMuted)) {
    if (peerInfo.audioMuted) audioIcon.classList.add('muted');
    else audioIcon.classList.remove('muted');
  }
  if (peerInfo.isScreenSharing === false) {
    const peerConnData = state.webrtc?.peers?.get(peerId);
    const hasActiveGrace = !!peerConnData?.screenEndGraceTimer;
    const hasLiveScreenTrack = !!(peerConnData?.remoteScreenStream?.getVideoTracks?.().some(t => t.readyState === 'live' && !t.muted));
    if (!hasActiveGrace && !hasLiveScreenTrack) {
      removeScreenTile(peerId);
    }
  }
  const currentPeerConnData = state.webrtc?.peers?.get(peerId);
  const isVivobookPausedNow = !!(state.webrtc?._autoAudioOnlyPaused || currentPeerConnData?.videoPausedByVivobook);
  if (videoIcon && tile && (!cached || cached.videoOff !== peerInfo.videoOff || cached.videoPausedByVivobook !== !!currentPeerConnData?.videoPausedByVivobook || state.mobileAudioOnlyMode)) {
    const video = tile.querySelector('video');
    const peerConnData = currentPeerConnData;
    const hasActiveCamGrace = !!peerConnData?.cameraEndGraceTimer;
    const hasLiveVideo = !!(video && video.srcObject && video.srcObject.getVideoTracks && video.srcObject.getVideoTracks().some(t => t.enabled !== false && t.readyState === 'live' && (!t.muted || video.videoWidth > 0)));
    const showVideo = !state.mobileAudioOnlyMode && !isVivobookPausedNow && ((peerInfo.videoOff === false) || (peerInfo.videoOff !== true && (hasLiveVideo || hasActiveCamGrace)));

    if (peerInfo.videoOff) videoIcon.classList.add('muted');
    else videoIcon.classList.remove('muted');

    if (!showVideo) {
      if (avatarEl) avatarEl.style.display = 'flex';
      if (video) video.style.display = 'none';
    } else {
      if (avatarEl) avatarEl.style.display = 'none';
      if (video) {
        video.style.display = 'block';
        bindVideoStreamSafely(video, peerConnData?.remoteStream || video.srcObject);
      }
    }
    if (state.hideCamerasOff) {
      scheduleGridLayoutUpdate();
    }
  }

  if (tile && (!cached || cached.isSpeaking !== peerInfo.isSpeaking)) {
    if (peerInfo.isSpeaking) {
      tile.classList.add('speaking');
    } else {
      tile.classList.remove('speaking');
    }
  }

  // Indicador de transmissão de tela ao vivo (card do participante) e ações de transmissão no popover
  const liveBadge = document.getElementById(`badge-live-${peerId}`);
  const popoverStreamAction = document.getElementById(`popover-stream-action-${peerId}`);

  if (peerInfo.isScreenSharing) {
    if (liveBadge) liveBadge.classList.remove('hidden');
    if (popoverStreamAction) popoverStreamAction.classList.remove('hidden');
  } else {
    if (liveBadge) liveBadge.classList.add('hidden');
    if (popoverStreamAction) popoverStreamAction.classList.add('hidden');
    const peerConnData = state.webrtc?.peers?.get(peerId);
    const hasActiveGrace = !!peerConnData?.screenEndGraceTimer;
    const hasLiveScreenTrack = !!(peerConnData?.remoteScreenStream?.getVideoTracks?.().some(t => t.readyState === 'live' && !t.muted));
    if (!hasActiveGrace && !hasLiveScreenTrack) {
      clearPeerStreamEndedState(peerId);
    }
  }
  updatePeerScreenReopenUI(peerId);

  // Atualiza estado do botão de silenciamento do Mestre se presente
  const gmMuteBtn = document.getElementById(`btn-gm-mute-${peerId}`);
  const gmMuteTxt = document.getElementById(`txt-gm-mute-${peerId}`);
  const popoverGmBtn = document.getElementById(`btn-popover-gm-mute-${peerId}`);

  if (gmMuteBtn && gmMuteTxt) {
    if (peerInfo.audioMuted) {
      gmMuteBtn.classList.add('is-muted');
      gmMuteTxt.textContent = 'Silenciado';
    } else {
      gmMuteBtn.classList.remove('is-muted');
      gmMuteTxt.textContent = 'Silenciar';
    }
  }
  if (popoverGmBtn) {
    popoverGmBtn.textContent = peerInfo.audioMuted ? '👑 Permitir Voz' : '👑 Silenciar Jogador';
  }
}

// ============================================================================
// CÁLCULO DINÂMICO DE GRADE DE VÍDEO (1 a 15 Câmeras)
// ============================================================================
/**
 * Calcula colunas e linhas ideais para que n câmeras preencham a tela toda
 * com proporção de aspecto próxima de 16:9, evitando scroll horizontal/vertical.
 *
 * Mapeamento otimizado para telas widescreen (16:9 / 16:10 / ultrawide):
 *  1  -> 1 col x 1 lin
 *  2  -> 2 cols x 1 lin
 *  3  -> 3 cols x 1 lin
 *  4  -> 2 cols x 2 lins
 *  5, 6 -> 3 cols x 2 lins
 *  7, 8 -> 4 cols x 2 lins
 *  9, 10, 11, 12 -> 4 cols x 3 lins
 *  13, 14, 15 -> 5 cols x 3 lins
 */
function computeGridLayout(n, layoutMode = state.currentLayout) {
  const count = Math.max(1, Math.min(15, n || 1));
  if (layoutMode === 'vertical') {
    return { cols: 1, rows: count };
  }
  if (layoutMode === 'horizontal') {
    return { cols: count, rows: 1 };
  }
  let cols, rows;

  if (count === 1) {
    cols = 1; rows = 1;
  } else if (count === 2) {
    cols = 2; rows = 1;
  } else if (count === 3) {
    cols = 3; rows = 1;
  } else if (count === 4) {
    cols = 2; rows = 2;
  } else if (count <= 6) {
    cols = 3; rows = 2;
  } else if (count <= 8) {
    cols = 4; rows = 2;
  } else if (count <= 12) {
    cols = 4; rows = 3;
  } else {
    // 13 a 15 câmeras
    cols = 5; rows = 3;
  }

  return { cols, rows };
}

function updateParticipantCount() {
  const grid = document.getElementById('video-grid');
  if (!grid) return;

  const realTiles = grid.querySelectorAll('.video-tile:not(.empty-slot):not(.observer-hidden):not(.screen-share):not(.is-screen-sharing)').length;
  const countEl = document.getElementById('call-participant-count');
  if (countEl) {
    countEl.textContent = `${realTiles}/${MAX_PARTICIPANTS}`;
  }

  syncCameraOffFilter(grid);
  const visibleRealTiles = grid.querySelectorAll('.video-tile:not(.empty-slot):not(.observer-hidden):not(.camera-off-hidden):not(.screen-share):not(.is-screen-sharing)').length;

  // Define total de elementos a acomodar no grid:
  // - No modo Fixo: acomoda a quantidade de vagas escolhida (state.fixedGridSlots), ou só câmeras ativas se filtro ligado
  // - Nos outros modos: acomoda os tiles visíveis existentes
  let totalForLayout = visibleRealTiles;
  if (state.currentLayout === 'fixo' && !state.hideCamerasOff) {
    totalForLayout = state.fixedGridLock
      ? Math.max(visibleRealTiles, state.fixedGridSlots, grid.querySelectorAll('.video-tile:not(.observer-hidden):not(.camera-off-hidden):not(.screen-share):not(.is-screen-sharing)').length)
      : Math.max(visibleRealTiles, state.fixedGridSlots);
  }

  updateScreenShareStageLayout();

  // Atribui variáveis CSS --grid-cols e --grid-rows para o CSS calcular perfeitamente
  const { cols, rows } = computeGridLayout(totalForLayout, state.currentLayout);
  grid.style.setProperty('--grid-cols', cols);
  grid.style.setProperty('--grid-rows', rows);

  grid.setAttribute('data-count', totalForLayout.toString());
}

// ============================================================================
// AÇÕES DE MESTRE: SILENCIAR JOGADORES
// ============================================================================
function toggleGmMutePlayer(peerId, peerInfo) {
  if (state.userRole !== 'mestre' || !state.webrtc) return;

  const tile = document.getElementById(`tile-${peerId}`);
  const gmMuteBtn = document.getElementById(`btn-gm-mute-${peerId}`);
  const isCurrentlyMuted = gmMuteBtn && gmMuteBtn.classList.contains('is-muted');
  const playerName = peerInfo?.name || (tile ? tile.querySelector('.participant-name')?.textContent : 'Jogador') || 'Jogador';

  if (!isCurrentlyMuted) {
    // Mestre silencia o microfone do jogador
    state.webrtc.broadcastRpgAction({
      type: 'gm-mute-player',
      targetId: peerId,
      targetName: playerName,
      gmName: state.userName
    });

    // Muta também localmente para corte de áudio imediato (sem sobrescrever volume pessoal salvo)
    setPeerVolume(peerId, 0, { persist: false });

    const txt = document.getElementById(`txt-gm-mute-${peerId}`);
    if (gmMuteBtn) gmMuteBtn.classList.add('is-muted');
    if (txt) txt.textContent = 'Silenciado';

    const popoverGmBtn = document.getElementById(`btn-popover-gm-mute-${peerId}`);
    if (popoverGmBtn) popoverGmBtn.textContent = '👑 Permitir Voz';

    showLayoutNotification(`👑 Você silenciou o microfone de ${escapeHtml(playerName)}`);
  } else {
    // Mestre autoriza a voz do jogador
    state.webrtc.broadcastRpgAction({
      type: 'gm-unmute-player',
      targetId: peerId,
      targetName: playerName,
      gmName: state.userName
    });

    // Restaura o volume salvo pelo usuário (ou padrão 100%)
    const restoredVol = getSavedPeerVolume(playerName, false) ?? 100;
    setPeerVolume(peerId, restoredVol, { persist: false });

    const txt = document.getElementById(`txt-gm-mute-${peerId}`);
    if (gmMuteBtn) gmMuteBtn.classList.remove('is-muted');
    if (txt) txt.textContent = 'Silenciar';

    const popoverGmBtn = document.getElementById(`btn-popover-gm-mute-${peerId}`);
    if (popoverGmBtn) popoverGmBtn.textContent = '👑 Silenciar Jogador';

    showLayoutNotification(`👑 Você autorizou a voz de ${escapeHtml(playerName)}`);
  }
}

function gmMuteAllPlayers() {
  if (state.userRole !== 'mestre' || !state.webrtc) return;

  // Envia comando para todos os jogadores silenciarem seus microfones
  state.webrtc.broadcastRpgAction({
    type: 'gm-mute-player',
    targetId: 'all',
    gmName: state.userName
  });

  // Muta volume local de todos os remotos para corte imediato (sem sobrescrever volume pessoal salvo)
  const grid = document.getElementById('video-grid');
  const remoteTiles = grid.querySelectorAll('.video-tile:not(#tile-local):not(.empty-slot):not(.screen-share)');
  remoteTiles.forEach(tile => {
    const peerId = tile.id.replace('tile-', '');
    setPeerVolume(peerId, 0, { persist: false });
    const btn = tile.querySelector(`#btn-gm-mute-${peerId}`);
    const txt = tile.querySelector(`#txt-gm-mute-${peerId}`);
    if (btn) btn.classList.add('is-muted');
    if (txt) txt.textContent = 'Silenciado';
    const popoverGmBtn = tile.querySelector(`#btn-popover-gm-mute-${peerId}`);
    if (popoverGmBtn) popoverGmBtn.textContent = '👑 Permitir Voz';
  });

  showLayoutNotification('👑 Você silenciou todos os jogadores da mesa');
}

function handleGmMuteReceived(gmName) {
  // Se o microfone local estiver ativo, desativa-o imediatamente
  if (!state.isAudioMuted) {
    setAudioMute(true);
  }
  showLayoutNotification(`👑 O Mestre (${escapeHtml(gmName)}) silenciou seu microfone!`);
}

function handleGmUnmuteReceived(gmName) {
  showLayoutNotification(`👑 O Mestre (${escapeHtml(gmName)}) autorizou que você fale novamente.`);
}

// ============================================================================
// GESTÃO DOS MODOS DE EXIBIÇÃO DE VÍDEO (Layout Grid: Móvel, Fixo, Destaque)
// ============================================================================
function applyGridLayout(layoutMode, notifyUser = false) {
  const allowed = ['movel', 'fixo', 'destaque', 'vertical', 'horizontal'];
  if (!allowed.includes(layoutMode)) layoutMode = 'movel';

  state.currentLayout = layoutMode;
  StorageService.saveLayoutMode(layoutMode);

  const grid = document.getElementById('video-grid');
  if (!grid) return;

  // Atualiza classes no elemento do grid
  grid.classList.remove('layout-movel', 'layout-fixo', 'layout-destaque', 'layout-vertical', 'layout-horizontal');
  grid.classList.add(`layout-${layoutMode}`);

  // Atualiza botão do cabeçalho
  const iconSpan = document.getElementById('layout-active-icon') || document.getElementById('current-layout-icon');
  const textSpan = document.getElementById('layout-active-label') || document.getElementById('current-layout-text');
  const layoutLabels = {
    movel: { icon: '🔀', text: 'Adaptável' },
    fixo: { icon: '🏛️', text: 'Fixo' },
    destaque: { icon: '⭐', text: 'Destaque' },
    vertical: { icon: '↕️', text: 'Vertical' },
    horizontal: { icon: '↔️', text: 'Horizontal' }
  };

  if (iconSpan) iconSpan.textContent = layoutLabels[layoutMode].icon;
  if (textSpan) textSpan.textContent = layoutLabels[layoutMode].text;

  // Atualiza active nos itens do dropdown
  document.querySelectorAll('.layout-dropdown-item').forEach(item => {
    if (item.getAttribute('data-layout') === layoutMode) {
      item.classList.add('active');
    } else {
      item.classList.remove('active');
    }
  });

  // Atualiza active nos cards do modal de configurações
  document.querySelectorAll('.layout-card-option').forEach(card => {
    const radio = card.querySelector('input[type="radio"]');
    if (radio && radio.value === layoutMode) {
      radio.checked = true;
      card.classList.add('active');
    } else {
      if (radio) radio.checked = false;
      card.classList.remove('active');
    }
  });

  // Limpa a ordem visual aplicada pela trava por nome (só o modo Fixo travado usa)
  grid.querySelectorAll('.video-tile').forEach(t => { t.style.order = ''; });

  // Lógica específica de cada modo:
  if (layoutMode === 'fixo') {
    // Modo Fixo: remove slots vazios anteriores e recria até completar state.fixedGridSlots vagas
    grid.querySelectorAll('.empty-slot').forEach(el => el.remove());
    grid.querySelectorAll('.video-tile').forEach(t => t.classList.remove('featured-speaker'));

    if (state.fixedGridLock) {
      applyFixedGridLock(grid);
    } else {
      const realTiles = grid.querySelectorAll('.video-tile:not(.empty-slot):not(.observer-hidden)').length;
      const slotsNeeded = Math.max(0, state.fixedGridSlots - realTiles);

      for (let i = 0; i < slotsNeeded; i++) {
        grid.appendChild(createEmptyGridSlot());
      }
    }
  } else if (layoutMode === 'destaque') {
    // Modo Destaque: remove slots vazios e atribui destaque a quem está falando
    grid.querySelectorAll('.empty-slot').forEach(el => el.remove());
    setFeaturedSpeaker(state.activeSpeakerId || 'local');
  } else {
    // Modo Móvel: remove slots vazios e remove classes de destaque
    grid.querySelectorAll('.empty-slot').forEach(el => el.remove());
    grid.querySelectorAll('.video-tile').forEach(t => t.classList.remove('featured-speaker'));
  }

  // Atualiza controle rápido de vagas fixas no cabeçalho e no menu mobile
  const fixedHeaderCtrl = document.getElementById('fixed-slots-header-control');
  if (fixedHeaderCtrl) {
    fixedHeaderCtrl.style.display = (layoutMode === 'fixo') ? 'inline-flex' : 'none';
  }
  const labelSlots = document.getElementById('label-fixed-slots');
  if (labelSlots) labelSlots.textContent = state.fixedGridSlots.toString();

  const inputSlots = document.getElementById('input-fixed-grid-slots');
  if (inputSlots) inputSlots.value = state.fixedGridSlots;

  updateFixedGridLockButton();
  updateParticipantCount();
  syncMobileMenuState();

  if (notifyUser) {
    showLayoutNotification(`Modo de exibição alterado para ${layoutLabels[layoutMode].text}`);
  }
}

function createEmptyGridSlot(reservedName = null) {
  const emptySlot = document.createElement('div');
  emptySlot.className = 'video-tile empty-slot';
  emptySlot.innerHTML = reservedName ? `
    <div class="empty-slot-content">
      <span>🔒</span>
      <span>Vaga de ${escapeHtml(reservedName)}</span>
      <span class="empty-slot-sub">Aguardando retorno...</span>
    </div>
  ` : `
    <div class="empty-slot-content">
      <span>🛡️</span>
      <span>Vaga de Aventureiro</span>
      <span class="empty-slot-sub">Aguardando jogador...</span>
    </div>
  `;
  return emptySlot;
}

/**
 * Grid Fixo com trava por nome: cada nome fica gravado na posição em que entrou.
 * Quem sai deixa a vaga reservada (vazia) e, ao voltar, ocupa o mesmo lugar.
 * A posição é aplicada com a propriedade CSS "order", sem mover os vídeos no DOM.
 */
function applyFixedGridLock(grid) {
  const slots = state.fixedLockSlots;
  const tileBySlot = new Map();

  grid.querySelectorAll('.video-tile:not(.empty-slot):not(.screen-share):not(.observer-hidden)').forEach(tile => {
    const name = tile.id === 'tile-local'
      ? state.userName
      : (tile.querySelector('.participant-name')?.textContent || tile.id);
    // Nomes repetidos ocupam vagas diferentes
    let idx = slots.findIndex((n, i) => n === name && !tileBySlot.has(i));
    if (idx === -1) {
      slots.push(name);
      idx = slots.length - 1;
    }
    tileBySlot.set(idx, tile);
  });

  const total = Math.max(slots.length, state.fixedGridSlots);
  for (let i = 0; i < total; i++) {
    const tile = tileBySlot.get(i);
    if (tile) {
      tile.style.order = i;
    } else {
      const emptySlot = createEmptyGridSlot(slots[i] || null);
      emptySlot.style.order = i;
      grid.appendChild(emptySlot);
    }
  }

  // Transmissões de tela recolhidas pelo palco ficam visíveis no topo da coluna lateral
  grid.querySelectorAll('.video-tile.screen-share').forEach((t) => {
    t.style.order = t.classList.contains('is-cornered-by-stage') ? -1 : '';
  });
}

function updateFixedGridLockButton() {
  const btn = document.getElementById('btn-toggle-fixed-lock');
  if (btn) {
    btn.textContent = state.fixedGridLock ? '🔒 Travar: On' : '🔓 Travar: Off';
    btn.style.color = state.fixedGridLock ? 'var(--accent-green)' : 'var(--text-muted)';
    btn.setAttribute('aria-pressed', state.fixedGridLock ? 'true' : 'false');
  }
  const mBtn = document.getElementById('btn-mobile-fixed-lock');
  if (mBtn) {
    mBtn.textContent = state.fixedGridLock ? '🔒 Travar: On' : '🔓 Travar: Off';
    mBtn.style.color = state.fixedGridLock ? 'var(--accent-green)' : 'var(--text-muted)';
    mBtn.setAttribute('aria-pressed', state.fixedGridLock ? 'true' : 'false');
  }
}

/**
 * Liga/desliga a trava por nome. Ligar ou desligar sempre reseta os nomes gravados.
 */
function setFixedGridLock(enabled, notify = true) {
  state.fixedGridLock = !!enabled;
  state.fixedLockSlots = [];
  StorageService.saveFixedGridLock(state.fixedGridLock);
  updateFixedGridLockButton();

  if (state.currentLayout === 'fixo') {
    applyGridLayout('fixo', false);
  }
  if (notify) {
    showLayoutNotification(state.fixedGridLock
      ? '🔒 Posições travadas por nome'
      : '🔓 Trava por nome desligada');
  }
}

/**
 * Permite ao jogador selecionar quantas câmeras ficarão presas ao grid fixo (1 a 15)
 */
function setFixedGridSlots(newSlots, notify = true) {
  const parsed = Math.max(1, Math.min(15, parseInt(newSlots, 10) || 5));
  state.fixedGridSlots = parsed;
  StorageService.saveFixedGridSlots(parsed);

  const labelSlots = document.getElementById('label-fixed-slots');
  if (labelSlots) labelSlots.textContent = parsed.toString();

  const mLabelSlots = document.getElementById('mobile-label-fixed-slots');
  if (mLabelSlots) mLabelSlots.textContent = parsed.toString();

  const inputSlots = document.getElementById('input-fixed-grid-slots');
  if (inputSlots) inputSlots.value = parsed;

  if (state.currentLayout === 'fixo') {
    applyGridLayout('fixo', false);
  }
  if (notify) {
    showLayoutNotification(`Grid Fixo configurado para ${parsed} vagas`);
  }
}

/**
 * Gerenciamento de Supressão de Ruído e Noise Gate
 */
function setNoiseSuppression(enabled) {
  state.noiseSuppressionEnabled = enabled;
  StorageService.saveNoiseSuppression(enabled);
  if (state.webrtc) {
    state.webrtc.setNoiseSuppression(enabled);
  }
  const sliderGroup = document.getElementById('noise-gate-slider-group');
  if (sliderGroup) {
    sliderGroup.style.opacity = enabled ? '1' : '0.5';
    sliderGroup.style.pointerEvents = enabled ? 'auto' : 'none';
  }
  updateNoiseGateIndicator(true, 0, state.noiseGateThreshold);
}

function setNoiseGateThreshold(val) {
  const threshold = Math.max(2, Math.min(40, parseInt(val, 10) || 14));
  state.noiseGateThreshold = threshold;
  StorageService.saveNoiseGateThreshold(threshold);
  const label = document.getElementById('noise-gate-threshold-val');
  if (label) label.textContent = threshold.toString();
  const settingsSlider = document.getElementById('slider-noise-gate');
  if (settingsSlider && settingsSlider.value !== String(threshold)) {
    settingsSlider.value = String(threshold);
  }
  const quickLabel = document.getElementById('quick-noise-gate-val');
  if (quickLabel) quickLabel.textContent = threshold.toString();
  const quickSlider = document.getElementById('quick-slider-noise-gate');
  if (quickSlider && quickSlider.value !== String(threshold)) {
    quickSlider.value = String(threshold);
  }
  if (state.webrtc) {
    state.webrtc.setNoiseGateThreshold(threshold);
  }
}

function setMicGain(val) {
  const gain = Math.max(50, Math.min(300, parseInt(val, 10) || 160));
  state.micGain = gain;
  StorageService.saveMicGain(gain);
  const label = document.getElementById('mic-gain-val');
  if (label) label.textContent = `${gain}%`;
  const settingsSlider = document.getElementById('slider-mic-gain');
  if (settingsSlider && settingsSlider.value !== String(gain)) {
    settingsSlider.value = String(gain);
  }
  const quickLabel = document.getElementById('quick-mic-gain-val');
  if (quickLabel) quickLabel.textContent = `${gain}%`;
  const quickSlider = document.getElementById('quick-slider-mic-gain');
  if (quickSlider && quickSlider.value !== String(gain)) {
    quickSlider.value = String(gain);
  }
  if (lobbyAudioGain && lobbyAudioCtx) {
    try {
      lobbyAudioGain.gain.setTargetAtTime(gain / 100, lobbyAudioCtx.currentTime, 0.02);
    } catch (e) {
      lobbyAudioGain.gain.value = gain / 100;
    }
  }
  if (state.webrtc) {
    state.webrtc.setMicGain(gain);
  }
}

function updateNoiseGateIndicator(isPassingVoice, currentAvg, threshold) {
  const badge = document.getElementById('noise-gate-indicator-badge');
  if (!badge) return;
  if (state.noiseSuppressionMode === 'none') {
    badge.textContent = 'Filtro Desativado';
    badge.style.background = 'rgba(148, 155, 164, 0.2)';
    badge.style.color = 'var(--text-muted)';
    return;
  }
  if (state.noiseSuppressionMode === 'native') {
    badge.textContent = '🛡️ Supressor Nativo Ativo';
    badge.style.background = 'rgba(35, 165, 90, 0.15)';
    badge.style.color = 'var(--accent-green)';
    return;
  }
  if (isPassingVoice) {
    badge.textContent = '🎙️ Voz Transmitindo';
    badge.style.background = 'rgba(35, 165, 90, 0.15)';
    badge.style.color = 'var(--accent-green)';
  } else {
    badge.textContent = '🛡️ Ruído Bloqueado';
    badge.style.background = 'rgba(240, 178, 50, 0.15)';
    badge.style.color = 'var(--accent-gold)';
  }
}

function cycleGridLayout() {
  const modes = ['movel', 'fixo', 'destaque', 'vertical', 'horizontal'];
  const currentIndex = modes.indexOf(state.currentLayout);
  const nextIndex = (currentIndex + 1) % modes.length;
  applyGridLayout(modes[nextIndex], true);
}

function setFeaturedSpeaker(targetId) {
  state.activeSpeakerId = targetId;
  if (state.currentLayout !== 'destaque') return;

  const grid = document.getElementById('video-grid');
  if (!grid) return;

  grid.querySelectorAll('.video-tile').forEach(t => t.classList.remove('featured-speaker'));

  const targetTile = targetId === 'local' 
    ? document.getElementById('tile-local') 
    : document.getElementById(`tile-${targetId}`);

  if (targetTile) {
    targetTile.classList.add('featured-speaker');
  } else {
    const localTile = document.getElementById('tile-local');
    if (localTile) localTile.classList.add('featured-speaker');
  }
}

function showLayoutNotification(message, durationMs = 2200) {
  const toast = document.createElement('div');
  toast.className = 'dice-toast';
  toast.style.borderColor = 'rgba(56, 189, 248, 0.45)';
  toast.style.background = 'rgba(17, 19, 24, 0.96)';
  toast.innerHTML = `<span style="font-size: 13px; font-weight: 600; color: var(--text-bright);">🎛️ ${escapeHtml(message)}</span>`;

  document.body.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(10px)';
    setTimeout(() => toast.remove(), 300);
  }, durationMs);
}

function showUpdateBanner(info) {
  const existing = document.getElementById('app-update-banner');
  if (existing) existing.remove();

  const banner = document.createElement('div');
  banner.id = 'app-update-banner';
  banner.style.cssText = `
    position: fixed;
    top: 38px;
    left: 50%;
    transform: translateX(-50%);
    background: linear-gradient(135deg, #0284c7 0%, #2563eb 100%);
    border: 1px solid rgba(56, 189, 248, 0.55);
    color: #fff;
    padding: 10px 18px;
    border-radius: 12px;
    box-shadow: 0 12px 32px rgba(0,0,0,0.6), 0 0 24px rgba(56,189,248,0.28);
    z-index: 99999;
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 13px;
    font-weight: 600;
  `;
  banner.innerHTML = `
    <span>🚀 Nova versão <strong>v${escapeHtml(info?.version || '1.0.1')}</strong> pronta para instalar!</span>
    <button id="btn-restart-update" style="
      background: #fff;
      color: #0284c7;
      border: none;
      font-weight: 700;
      padding: 6px 12px;
      border-radius: 8px;
      cursor: pointer;
      font-size: 12px;
    ">Reiniciar e Atualizar</button>
    <button id="btn-dismiss-update" style="
      background: transparent;
      border: none;
      color: rgba(255,255,255,0.8);
      cursor: pointer;
      font-size: 14px;
      padding: 2px;
    ">✕</button>
  `;
  document.body.appendChild(banner);

  const btnRestart = banner.querySelector('#btn-restart-update');
  if (btnRestart) {
    btnRestart.onclick = () => {
      if (window.electronAPI && typeof window.electronAPI.restartAndInstallUpdate === 'function') {
        window.electronAPI.restartAndInstallUpdate();
      }
    };
  }

  const btnDismiss = banner.querySelector('#btn-dismiss-update');
  if (btnDismiss) {
    btnDismiss.onclick = () => banner.remove();
  }
}

// ============================================================================
// TEMPLATES VETORIAIS DE ACESSÓRIOS & ADEREÇOS DE RPG
// ============================================================================
const ACCESSORY_TEMPLATES = {
  crown: `<svg viewBox="0 0 100 70" width="100%" height="100%"><defs><linearGradient id="accCrownGold" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#fef08a"/><stop offset="100%" stop-color="#d97706"/></linearGradient></defs><path d="M10 55 L20 18 L40 38 L50 12 L60 38 L80 18 L90 55 Z" fill="url(#accCrownGold)" stroke="#b45309" stroke-width="2.5"/><rect x="8" y="55" width="84" height="12" rx="3" fill="#f59e0b" stroke="#92400e" stroke-width="2"/><circle cx="50" cy="12" r="4.5" fill="#ef4444" stroke="#991b1b"/><circle cx="20" cy="18" r="4" fill="#3b82f6" stroke="#1d4ed8"/><circle cx="80" cy="18" r="4" fill="#3b82f6" stroke="#1d4ed8"/><circle cx="50" cy="61" r="3.5" fill="#10b981"/><circle cx="28" cy="61" r="3" fill="#ec4899"/><circle cx="72" cy="61" r="3" fill="#ec4899"/></svg>`,

  wizard: `<svg viewBox="0 0 100 90" width="100%" height="100%"><defs><linearGradient id="accWizGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#6366f1"/><stop offset="100%" stop-color="#1e1b4b"/></linearGradient></defs><ellipse cx="50" cy="74" rx="46" ry="12" fill="#312e81" stroke="#1e1b4b" stroke-width="2"/><path d="M22 72 Q36 40 46 15 Q52 8 64 6 Q54 18 52 35 Q50 55 78 72 Z" fill="url(#accWizGrad)" stroke="#1e1b4b" stroke-width="2"/><path d="M22 71 Q50 64 78 71 Q50 78 22 71 Z" fill="#f59e0b" stroke="#b45309" stroke-width="1.5"/><polygon points="46,65 52,65 54,72 44,72" fill="#fbbf24"/><polygon points="58,26 60,30 65,30 61,33 63,37 58,34 54,37 56,33 52,30 57,30" fill="#fde047"/></svg>`,

  helm: `<svg viewBox="0 0 100 85" width="100%" height="100%"><defs><linearGradient id="accMetalGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#e2e8f0"/><stop offset="50%" stop-color="#64748b"/><stop offset="100%" stop-color="#1e293b"/></linearGradient></defs><path d="M20 70 C15 35 30 10 50 10 C70 10 85 35 80 70 Z" fill="url(#accMetalGrad)" stroke="#0f172a" stroke-width="2.5"/><rect x="25" y="42" width="50" height="7" rx="3.5" fill="#0f172a"/><path d="M50 10 L50 35 M36 55 L36 68 M64 55 L64 68" stroke="#334155" stroke-width="2"/><path d="M50 8 C44 -2 56 -2 50 8" stroke="#ef4444" stroke-width="7" stroke-linecap="round"/></svg>`,

  horns: `<svg viewBox="0 0 100 55" width="100%" height="100%"><defs><linearGradient id="accHornGrad" x1="0" y1="1" x2="0" y2="0"><stop offset="0%" stop-color="#18181b"/><stop offset="60%" stop-color="#991b1b"/><stop offset="100%" stop-color="#f87171"/></linearGradient></defs><path d="M30 45 C15 38 4 20 10 5 C16 18 24 30 38 38 Z" fill="url(#accHornGrad)" stroke="#450a0a" stroke-width="2"/><path d="M70 45 C85 38 96 20 90 5 C84 18 76 30 62 38 Z" fill="url(#accHornGrad)" stroke="#450a0a" stroke-width="2"/></svg>`,

  eyepatch: `<svg viewBox="0 0 100 45" width="100%" height="100%"><line x1="8" y1="12" x2="92" y2="30" stroke="#1c1917" stroke-width="3"/><path d="M34 18 C28 22 28 36 42 38 C54 39 58 26 52 20 Z" fill="#1c1917" stroke="#44403c" stroke-width="2"/><circle cx="42" cy="28" r="3" fill="#a8a29e"/></svg>`,

  elf: `<svg viewBox="0 0 100 40" width="100%" height="100%"><path d="M24 28 C14 24 2 12 0 4 C10 14 18 18 26 20 Z" fill="#fbcfe8" stroke="#f472b6" stroke-width="1.5"/><path d="M76 28 C86 24 98 12 100 4 C90 14 82 18 74 20 Z" fill="#fbcfe8" stroke="#f472b6" stroke-width="1.5"/></svg>`,

  eyes: `<svg viewBox="0 0 100 30" width="100%" height="100%"><circle cx="34" cy="15" r="8" fill="#38bdf8" filter="drop-shadow(0 0 8px #0284c7)"/><circle cx="34" cy="15" r="3" fill="#ffffff"/><circle cx="66" cy="15" r="8" fill="#38bdf8" filter="drop-shadow(0 0 8px #0284c7)"/><circle cx="66" cy="15" r="3" fill="#ffffff"/></svg>`,

  mask: `<svg viewBox="0 0 100 55" width="100%" height="100%"><path d="M15 15 C35 18 65 18 85 15 C82 38 68 50 50 52 C32 50 18 38 15 15 Z" fill="#1e293b" stroke="#0f172a" stroke-width="2.5"/><line x1="12" y1="16" x2="88" y2="16" stroke="#475569" stroke-width="1.5"/></svg>`,

  beard: `<svg viewBox="0 0 100 70" width="100%" height="100%"><defs><linearGradient id="accBeardGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#b45309"/><stop offset="100%" stop-color="#78350f"/></linearGradient></defs><path d="M22 10 C32 16 68 16 78 10 C82 30 76 52 50 68 C24 52 18 30 22 10 Z" fill="url(#accBeardGrad)" stroke="#451a03" stroke-width="2"/><rect x="44" y="52" width="12" height="6" rx="2" fill="#f59e0b"/></svg>`,

  wings: `<svg viewBox="0 0 120 60" width="100%" height="100%"><path d="M42 35 C28 20 12 10 0 14 C4 24 16 38 38 42 Z" fill="#a78bfa" opacity="0.85" filter="drop-shadow(0 0 6px #7c3aed)"/><path d="M78 35 C92 20 108 10 120 14 C116 24 104 38 82 42 Z" fill="#a78bfa" opacity="0.85" filter="drop-shadow(0 0 6px #7c3aed)"/></svg>`,

  pet: `<svg viewBox="0 0 60 60" width="100%" height="100%"><path d="M15 48 C10 35 15 22 28 18 C38 15 45 22 42 32 C38 42 25 45 15 48 Z" fill="#10b981" stroke="#047857" stroke-width="2"/><circle cx="35" cy="22" r="3" fill="#f59e0b"/><circle cx="36" cy="22" r="1.5" fill="#000"/><path d="M22 18 L18 8 L26 14 Z" fill="#ef4444"/><path d="M38 32 C48 28 55 35 52 44 Z" fill="#059669"/></svg>`
};

const ANCHOR_DEFAULTS = {
  head: { y: -35, x: 0, scale: 100 },
  eyes: { y: -8, x: 0, scale: 90 },
  mouth: { y: 20, x: 0, scale: 95 },
  chest: { y: 45, x: 0, scale: 110 },
  side: { y: 15, x: 38, scale: 80 }
};

const AVATAR_TARGET_MAX_BYTES = 160 * 1024;
const AVATAR_GIF_MAX_BYTES = 220 * 1024;
const AVATAR_UPLOAD_MAX_INPUT_BYTES = 15 * 1024 * 1024;

function isRemoteHttpUrl(val) {
  return typeof val === 'string' && /^https?:\/\//i.test(val.trim());
}

function readBlobAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (evt) => resolve(String(evt.target?.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Falha ao ler imagem'));
    reader.readAsDataURL(blob);
  });
}

function canvasToBlobAsync(canvas, mimeType, quality) {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((blob) => resolve(blob || null), mimeType, quality);
      return;
    }
    try {
      const url = canvas.toDataURL(mimeType, quality);
      fetch(url).then((r) => r.blob()).then(resolve).catch(() => resolve(null));
    } catch (e) {
      resolve(null);
    }
  });
}

async function decodeImageForAvatar(fileOrBlob) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(fileOrBlob);
      return {
        source: bmp,
        width: bmp.width,
        height: bmp.height,
        cleanup: () => { try { bmp.close?.(); } catch (e) {} }
      };
    } catch (e) {}
  }
  const objectUrl = URL.createObjectURL(fileOrBlob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Imagem inválida'));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width || 384,
      height: img.naturalHeight || img.height || 384,
      cleanup: () => { try { URL.revokeObjectURL(objectUrl); } catch (e) {} }
    };
  } catch (err) {
    try { URL.revokeObjectURL(objectUrl); } catch (e) {}
    throw err;
  }
}

async function compressAvatarToBudget(fileOrBlob) {
  if (!fileOrBlob) throw new Error('Arquivo inválido');
  if (fileOrBlob.type === 'image/gif' && fileOrBlob.size <= AVATAR_GIF_MAX_BYTES) {
    const dataUrl = await readBlobAsDataUrl(fileOrBlob);
    return {
      blob: fileOrBlob,
      dataUrl,
      width: null,
      height: null,
      sizeBytes: fileOrBlob.size,
      isAnimatedGif: true,
      wasGifDowngraded: false
    };
  }

  const wasGifDowngraded = fileOrBlob.type === 'image/gif' && fileOrBlob.size > AVATAR_GIF_MAX_BYTES;
  const decoded = await decodeImageForAvatar(fileOrBlob);
  try {
    const srcW = Math.max(1, decoded.width || 384);
    const srcH = Math.max(1, decoded.height || 384);
    const attempts = [
      { maxSide: 384, qualities: [0.84, 0.72, 0.60, 0.48] },
      { maxSide: 256, qualities: [0.76, 0.62, 0.48] }
    ];

    let best = null;
    for (const step of attempts) {
      const scale = Math.min(1, step.maxSide / Math.max(srcW, srcH));
      const w = Math.max(1, Math.round(srcW * scale));
      const h = Math.max(1, Math.round(srcH * scale));
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      const ctx = cv.getContext('2d');
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(decoded.source, 0, 0, w, h);

      for (const q of step.qualities) {
        let blob = await canvasToBlobAsync(cv, 'image/webp', q);
        if (!blob || blob.type !== 'image/webp') {
          blob = await canvasToBlobAsync(cv, 'image/jpeg', q);
        }
        if (!blob) continue;
        if (!best || blob.size < best.blob.size) {
          best = { blob, width: w, height: h };
        }
        if (blob.size <= AVATAR_TARGET_MAX_BYTES) {
          best = { blob, width: w, height: h };
          break;
        }
      }
      if (best && best.blob.size <= AVATAR_TARGET_MAX_BYTES) break;
    }

    if (!best) {
      const cv = document.createElement('canvas');
      cv.width = Math.min(256, srcW);
      cv.height = Math.min(256, srcH);
      cv.getContext('2d').drawImage(decoded.source, 0, 0, cv.width, cv.height);
      const fallbackBlob = await canvasToBlobAsync(cv, 'image/png', 0.9);
      if (!fallbackBlob) throw new Error('Falha ao converter imagem');
      best = { blob: fallbackBlob, width: cv.width, height: cv.height };
    }

    const dataUrl = await readBlobAsDataUrl(best.blob);
    return {
      blob: best.blob,
      dataUrl,
      width: best.width,
      height: best.height,
      sizeBytes: best.blob.size,
      isAnimatedGif: false,
      wasGifDowngraded
    };
  } finally {
    decoded.cleanup();
  }
}

function bindAvatarImgResilience(imgEl) {
  if (!imgEl || imgEl.dataset.avatarResilientBound === '1') return;
  imgEl.dataset.avatarResilientBound = '1';

  imgEl.addEventListener('load', () => {
    if (imgEl._avatarRetryTimer) {
      clearTimeout(imgEl._avatarRetryTimer);
      imgEl._avatarRetryTimer = null;
    }
    imgEl.dataset.avatarRetryCount = '0';
    if (imgEl.dataset.targetAvatarSrc) {
      imgEl.style.display = 'block';
      imgEl._avatarCallbacks?.onRestored?.();
    }
  });

  imgEl.addEventListener('error', () => {
    const target = imgEl.dataset.targetAvatarSrc || '';
    if (!target) return;
    imgEl.style.display = 'none';
    imgEl._avatarCallbacks?.onTempFallback?.();

    if (!isRemoteHttpUrl(target)) return;
    const attempt = Number(imgEl.dataset.avatarRetryCount || '0');
    if (attempt >= 2) return;

    imgEl.dataset.avatarRetryCount = String(attempt + 1);
    const delayMs = attempt === 0 ? 1200 : 3500;
    if (imgEl._avatarRetryTimer) clearTimeout(imgEl._avatarRetryTimer);
    imgEl._avatarRetryTimer = setTimeout(() => {
      imgEl._avatarRetryTimer = null;
      if (!imgEl.isConnected || imgEl.dataset.targetAvatarSrc !== target) return;
      imgEl.removeAttribute('src');
      imgEl.src = target;
    }, delayMs);
  });
}

function applyAvatarImgWithRetry(imgEl, src, callbacks = null) {
  if (!imgEl) return;
  bindAvatarImgResilience(imgEl);
  imgEl._avatarCallbacks = callbacks || null;

  const cleanSrc = String(src || '').trim();
  const prevTarget = imgEl.dataset.targetAvatarSrc || '';
  if (prevTarget !== cleanSrc && imgEl._avatarRetryTimer) {
    clearTimeout(imgEl._avatarRetryTimer);
    imgEl._avatarRetryTimer = null;
  }
  imgEl.dataset.targetAvatarSrc = cleanSrc;

  if (!cleanSrc) {
    imgEl.dataset.avatarRetryCount = '0';
    if (imgEl.getAttribute('src')) imgEl.removeAttribute('src');
    imgEl.style.display = 'none';
    return;
  }

  const currentAttr = imgEl.getAttribute('src') || '';
  const needsAssign = currentAttr !== cleanSrc || (imgEl.complete && imgEl.naturalWidth === 0);
  if (needsAssign) {
    imgEl.dataset.avatarRetryCount = '0';
    imgEl.src = cleanSrc;
  }
  imgEl.style.display = 'block';
  if (imgEl.complete && imgEl.naturalWidth > 0) {
    callbacks?.onRestored?.();
  }
}

// Posições geométricas calibradas para ancoragem precisa sobre o Avatar de Personagem (PNGTuber)
const AVATAR_ANCHOR_POSITIONS = {
  head: { x: 50, y: 16, scale: 1.0 },
  eyes: { x: 50, y: 38, scale: 0.9 },
  mouth: { x: 50, y: 56, scale: 0.95 },
  chest: { x: 50, y: 80, scale: 1.15 },
  side: { x: 80, y: 35, scale: 0.85 }
};

function triggerSpeechVisuals(isSpeaking) {
  const localImg = document.getElementById('local-avatar-custom-img');
  const localAcc = document.getElementById('local-tile-accessory');
  const localFallback = document.getElementById('local-avatar-fallback');

  if (isSpeaking) {
    if (state.pngtuberBounce) {
      localImg?.classList.add('bounce-active');
      localAcc?.classList.add('bounce-active');
    }
    if (state.pngtuberGlow) {
      localFallback?.classList.add('glow-active');
    }
  } else {
    localImg?.classList.remove('bounce-active');
    localAcc?.classList.remove('bounce-active');
    localFallback?.classList.remove('glow-active');
  }
}

function applyFiltersAndAvatarVisuals() {
  const customImg = state.customAvatar;
  const isLowCpuMode = !!state.hayfaPcMode;

  // Só usa fundo/acessório personalizado se o efeito correspondente estiver realmente ativo e não em modo Vivobook
  const bgActive = !isLowCpuMode && state.bgPreset && state.bgPreset !== 'none';
  const accActive = !isLowCpuMode && state.selectedAccessory && state.selectedAccessory !== 'none';
  const customBgUrl = !bgActive ? null : (customBackgroundsMap.get(state.bgPreset)?.url || state.customBg || null);
  const customAccUrl = !accActive ? null : (customAccessoriesMap.get(state.selectedAccessory)?.url || state.customAccessory || null);

  if (customBgUrl && state.bgPreset) {
    videoEffects.registerBackground(state.bgPreset, customBgUrl);
  }
  if (customAccUrl && state.selectedAccessory) {
    videoEffects.registerAccessory(state.selectedAccessory, customAccUrl);
  }

  // 1. Atualiza configuração no processador de vídeo com IA
  videoEffects.updateConfig({
    bgPreset: state.bgPreset,
    customBg: customBgUrl,
    selectedAccessory: state.selectedAccessory,
    customAccessory: customAccUrl,
    accessoryConfig: state.accessoryConfig,
    colorFilter: state.colorFilter,
    isVideoOff: state.isVideoOff,
    rpgGestureMode: state.rpgGestureMode !== false,
    hayfaPcMode: isLowCpuMode
  });

  // Sincroniza faixa de vídeo com efeitos/desfoque para outros participantes da chamada WebRTC
  if (state.webrtc && !state.isVideoOff) {
    const hasEffect = state.bgPreset !== 'none' || (state.colorFilter && state.colorFilter !== 'none');
    if (hasEffect) {
      setTimeout(() => {
        const processedTrack = videoEffects.getProcessedTrack('local');
        if (processedTrack) state.webrtc.updateFilteredVideoTrack(processedTrack);
      }, 50);
    } else if (state.webrtc.rawVideoTrack) {
      state.webrtc.updateFilteredVideoTrack(state.webrtc.rawVideoTrack);
    }
  }

  // 2. Avatar Visuals (Perfil, Configurações, Lobby, Chamada Ativa)
  syncUserHomeProfileAvatar();
  window.__updateAvatarPresetSelection?.();
  const settingsPreviewImg = document.getElementById('pngtuber-preview-img');
  const settingsPlaceholder = document.getElementById('pngtuber-placeholder');
  const settingsBox = document.getElementById('pngtuber-preview-container');
  const lobbyPreviewImg = document.getElementById('lobby-preview-custom-img');
  const lobbyAvatarLetter = document.getElementById('lobby-avatar-letter');
  const lobbyAvatarBox = document.getElementById('lobby-preview-avatar');
  const localAvatarImg = document.getElementById('local-avatar-custom-img');
  const localAvatarIconWrap = document.getElementById('local-avatar-icon-wrap');
  const localAvatarFallback = document.getElementById('local-avatar-fallback');
  const filtersAvatarFallback = document.getElementById('filters-preview-avatar-fallback');
  const filtersAvatarImg = document.getElementById('filters-preview-avatar-img');
  const filtersPlaceholder = document.getElementById('filters-preview-placeholder');

  if (customImg) {
    if (settingsPreviewImg) {
      if (settingsPlaceholder) settingsPlaceholder.style.display = 'none';
      if (settingsBox) settingsBox.classList.add('has-custom-img');
      applyAvatarImgWithRetry(settingsPreviewImg, customImg, {
        onTempFallback: () => {
          if (settingsPlaceholder) {
            settingsPlaceholder.style.display = 'block';
            settingsPlaceholder.textContent = state.userClassIcon || '⚔️';
          }
          if (settingsBox) settingsBox.classList.remove('has-custom-img');
        },
        onRestored: () => {
          if (settingsPlaceholder) settingsPlaceholder.style.display = 'none';
          if (settingsBox) settingsBox.classList.add('has-custom-img');
        }
      });
    }

    if (lobbyPreviewImg) {
      if (lobbyAvatarLetter) lobbyAvatarLetter.style.display = 'none';
      if (lobbyAvatarBox) lobbyAvatarBox.classList.add('has-custom-img');
      applyAvatarImgWithRetry(lobbyPreviewImg, customImg, {
        onTempFallback: () => {
          if (lobbyAvatarLetter) lobbyAvatarLetter.style.display = 'block';
          if (lobbyAvatarBox) lobbyAvatarBox.classList.remove('has-custom-img');
        },
        onRestored: () => {
          if (lobbyAvatarLetter) lobbyAvatarLetter.style.display = 'none';
          if (lobbyAvatarBox) lobbyAvatarBox.classList.add('has-custom-img');
        }
      });
    }

    if (localAvatarImg) {
      if (localAvatarIconWrap) localAvatarIconWrap.style.display = 'none';
      if (localAvatarFallback) localAvatarFallback.classList.add('has-custom-img');
      applyAvatarImgWithRetry(localAvatarImg, customImg, {
        onTempFallback: () => {
          if (localAvatarIconWrap) localAvatarIconWrap.style.display = 'flex';
          if (localAvatarFallback) localAvatarFallback.classList.remove('has-custom-img');
        },
        onRestored: () => {
          if (localAvatarIconWrap) localAvatarIconWrap.style.display = 'none';
          if (localAvatarFallback) localAvatarFallback.classList.add('has-custom-img');
        }
      });
    }

    if (filtersAvatarImg) {
      applyAvatarImgWithRetry(filtersAvatarImg, customImg, {
        onTempFallback: () => {
          if (filtersAvatarFallback) {
            filtersAvatarFallback.classList.remove('has-custom-img');
            filtersAvatarFallback.style.display = 'none';
          }
          const pVid = document.getElementById('filters-preview-video');
          const isCamRunning = pVid && pVid.srcObject && pVid.style.display !== 'none';
          if (!isCamRunning && filtersPlaceholder) filtersPlaceholder.style.display = 'flex';
        },
        onRestored: () => {
          if (filtersAvatarFallback) {
            filtersAvatarFallback.classList.add('has-custom-img');
            const pVid = document.getElementById('filters-preview-video');
            const isCamRunning = pVid && pVid.srcObject && pVid.style.display !== 'none';
            if (!isCamRunning) {
              filtersAvatarFallback.style.display = 'flex';
              if (filtersPlaceholder) filtersPlaceholder.style.display = 'none';
            }
          }
        }
      });
    }
    if (filtersAvatarFallback) {
      filtersAvatarFallback.classList.add('has-custom-img');
      const pVid = document.getElementById('filters-preview-video');
      const isCamRunning = pVid && pVid.srcObject && pVid.style.display !== 'none';
      if (!isCamRunning) {
        filtersAvatarFallback.style.display = 'flex';
        if (filtersPlaceholder) filtersPlaceholder.style.display = 'none';
      }
    }
  } else {
    if (settingsPreviewImg) applyAvatarImgWithRetry(settingsPreviewImg, '');
    if (settingsPlaceholder) { settingsPlaceholder.style.display = 'block'; settingsPlaceholder.textContent = state.userClassIcon || '⚔️'; }
    if (settingsBox) settingsBox.classList.remove('has-custom-img');

    if (lobbyPreviewImg) applyAvatarImgWithRetry(lobbyPreviewImg, '');
    if (lobbyAvatarLetter) lobbyAvatarLetter.style.display = 'block';
    if (lobbyAvatarBox) lobbyAvatarBox.classList.remove('has-custom-img');

    if (localAvatarImg) applyAvatarImgWithRetry(localAvatarImg, '');
    if (localAvatarIconWrap) localAvatarIconWrap.style.display = 'flex';
    if (localAvatarFallback) localAvatarFallback.classList.remove('has-custom-img');

    if (filtersAvatarImg) applyAvatarImgWithRetry(filtersAvatarImg, '');
    if (filtersAvatarFallback) {
      filtersAvatarFallback.classList.remove('has-custom-img');
      filtersAvatarFallback.style.display = 'none';
      const pVid = document.getElementById('filters-preview-video');
      const isCamRunning = pVid && pVid.srcObject && pVid.style.display !== 'none';
      if (!isCamRunning && filtersPlaceholder) {
        filtersPlaceholder.style.display = 'flex';
      }
    }
  }

  // 3. Cenários de Fundo (Temas de RPG aplicados ao container no modo Avatar)
  const themeClasses = ['bg-tavern-theme', 'bg-dungeon-theme', 'bg-forest-theme', 'bg-library-theme', 'bg-blur-theme'];
  const lobbyBox = document.getElementById('lobby-preview-box');
  const localTile = document.getElementById('tile-local');
  const filtersBox = document.getElementById('filters-camera-preview-container');

  [lobbyBox, localTile, filtersBox].forEach(container => {
    if (!container) return;
    themeClasses.forEach(c => container.classList.remove(c));
    container.style.backgroundImage = '';
    container.style.backgroundSize = '';
    container.style.backgroundPosition = '';

    if (state.bgPreset === 'blur') {
      container.classList.add('bg-blur-theme');
    } else if (state.bgPreset === 'tavern') {
      container.classList.add('bg-tavern-theme');
    } else if (state.bgPreset === 'dungeon') {
      container.classList.add('bg-dungeon-theme');
    } else if (state.bgPreset === 'forest') {
      container.classList.add('bg-forest-theme');
    } else if (state.bgPreset === 'library') {
      container.classList.add('bg-library-theme');
    } else if (state.bgPreset === 'custom' && state.customBg) {
      container.style.backgroundImage = `url("${state.customBg}")`;
      container.style.backgroundSize = 'cover';
      container.style.backgroundPosition = 'center';
    } else if (customBgUrl) {
      container.style.backgroundImage = `url("${customBgUrl}")`;
      container.style.backgroundSize = 'cover';
      container.style.backgroundPosition = 'center';
    }
  });

  // 4. Acessório Equipado (HTML e posicionamento em prévias de avatar)
  const accType = state.selectedAccessory;
  const accCfg = state.accessoryConfig || { scale: 100, x: 0, y: -35, anchor: 'head' };
  let accHtml = '';

  if (accType === 'custom' && state.customAccessory) {
    accHtml = `<img src="${state.customAccessory}" alt="Acessório" style="width:100%;height:100%;object-fit:contain;" />`;
  } else if (customAccUrl) {
    accHtml = `<img src="${customAccUrl}" alt="Acessório" style="width:100%;height:100%;object-fit:contain;" />`;
  } else if (accType && ACCESSORY_TEMPLATES[accType]) {
    accHtml = ACCESSORY_TEMPLATES[accType];
  }

  // Prévia do Avatar nas Configurações (Sempre ancorado geometricamente)
  const settingsAcc = document.getElementById('pngtuber-preview-accessory');
  if (settingsAcc) {
    if (!accHtml || accType === 'none') {
      settingsAcc.classList.add('hidden');
      settingsAcc.innerHTML = '';
    } else {
      settingsAcc.classList.remove('hidden');
      settingsAcc.innerHTML = accHtml;
      const anchorKey = accCfg.anchor || 'head';
      const base = AVATAR_ANCHOR_POSITIONS[anchorKey] || AVATAR_ANCHOR_POSITIONS.head;
      const offX = accCfg.x || 0;
      const offY = ((accCfg.y !== undefined ? accCfg.y : -35) + 35);
      settingsAcc.style.left = `${base.x + offX}%`;
      settingsAcc.style.top = `${base.y + offY}%`;
      settingsAcc.style.transform = `translate(-50%, -50%) scale(${base.scale * (accCfg.scale / 100)})`;
    }
  }

  // Overlays na tela do Lobby e da Chamada
  const liveOverlays = [
    document.getElementById('lobby-preview-accessory'),
    document.getElementById('local-tile-accessory')
  ];

  liveOverlays.forEach(overlay => {
    if (!overlay) return;
    if (!accHtml || accType === 'none') {
      overlay.classList.add('hidden');
      overlay.innerHTML = '';
    } else {
      overlay.innerHTML = accHtml;
      // Se a câmera estiver desligada (Avatar PNGTuber), ancora diretamente no avatar
      if (state.isVideoOff) {
        overlay.classList.remove('hidden');
        const anchorKey = accCfg.anchor || 'head';
        const base = AVATAR_ANCHOR_POSITIONS[anchorKey] || AVATAR_ANCHOR_POSITIONS.head;
        const offX = accCfg.x || 0;
        const offY = ((accCfg.y !== undefined ? accCfg.y : -35) + 35);
        overlay.style.left = `${base.x + offX}%`;
        overlay.style.top = `${base.y + offY}%`;
        overlay.style.transform = `translate(-50%, -50%) scale(${base.scale * (accCfg.scale / 100)})`;
      }
    }
  });

  // 5. Camadas Atmosféricas de Iluminação e Clima (Desativadas no modo Vivobook)
  const atmoOverlays = [
    document.getElementById('lobby-atmosphere-overlay'),
    document.getElementById('local-atmosphere-overlay')
  ];
  atmoOverlays.forEach(ao => {
    if (!ao) return;
    ao.className = 'atmosphere-overlay';
    if (!isLowCpuMode && state.colorFilter && state.colorFilter !== 'none') {
      ao.classList.add(`filter-${state.colorFilter}`);
      ao.classList.remove('hidden');
    } else {
      ao.classList.add('hidden');
    }
  });

  const filterClasses = ['filter-campfire', 'filter-dungeon-shadow', 'filter-parchment', 'filter-arcane-night'];
  const lobbyVideo = document.getElementById('lobby-preview-video');
  const localVideo = document.getElementById('local-video');

  [lobbyVideo, localVideo].forEach(v => {
    if (!v) return;
    filterClasses.forEach(c => v.classList.remove(c));
    if (!isLowCpuMode && state.colorFilter && state.colorFilter !== 'none') {
      v.classList.add(`filter-${state.colorFilter}`);
    }
  });
}

function renameSelfDisplayName(rawName, { persistAccount = true } = {}) {
  const cleaned = String(rawName || '').replace(/\s+/g, ' ').trim().slice(0, 32);
  if (!cleaned) return null;

  state.userName = cleaned;
  StorageService.saveUsername(cleaned);

  const nameInput = document.getElementById('input-user-name');
  if (nameInput && document.activeElement !== nameInput) {
    nameInput.value = cleaned;
  }

  syncUserHomeProfileHeader();
  updateAvatarVisuals();

  const localScreenTitle = document.querySelector('#tile-local-screen .participant-name');
  if (localScreenTitle) {
    localScreenTitle.textContent = `${cleaned} (Você)`;
  }

  if (persistAccount && state.authUser) {
    updateAccountDisplayName(cleaned).catch(() => {});
  }

  if (state.isInCall && state.webrtc) {
    state.webrtc.updateLocalUserName(cleaned);
    if (state.isObserver && !state.isAdminMonitor) {
      const observers = [];
      for (const [pid, pObj] of state.webrtc.peers.entries()) {
        if (pObj?.peerInfo?.observer && !pObj?.peerInfo?.adminMonitor) {
          observers.push({ peerId: pid, name: pObj.peerInfo.name || 'Observador' });
        }
      }
      updateObserverPresence(observers);
    }
    if (state.currentRoomStage?.peerId === state.webrtc.myPeerId) {
      state.currentRoomStage.name = cleaned;
    }
  }

  return cleaned;
}

function updateAvatarVisuals() {
  const initial = (state.userName || 'A')[0].toUpperCase();
  const letterEl = document.getElementById('local-avatar-letter');
  if (letterEl) letterEl.textContent = initial;
  const classIconEl = document.getElementById('local-class-icon');
  if (classIconEl) classIconEl.textContent = state.userClassIcon;
  const tileNameEl = document.getElementById('local-tile-name');
  if (tileNameEl) tileNameEl.textContent = `Você (${state.userName})`;

  const badge = document.getElementById('local-tile-badge');
  if (badge) {
    badge.textContent = state.userRole === 'mestre' ? 'Mestre' : 'Jogador';
    badge.className = `badge-role ${state.userRole === 'mestre' ? 'mestre' : 'jogador'}`;
  }

  const localAvatar = document.getElementById('local-avatar-fallback');
  const localVideo = document.getElementById('local-video');
  const localCanvas = document.getElementById('local-video-canvas');
  const localAcc = document.getElementById('local-tile-accessory');
  const localAtmo = document.getElementById('local-atmosphere-overlay');

  if (state.isVideoOff) {
    if (localAvatar) localAvatar.style.display = 'flex';
    if (localVideo) localVideo.style.display = 'none';
    if (localCanvas) localCanvas.classList.add('hidden');
    videoEffects.stopPipeline('local');
    document.getElementById('local-icon-video')?.classList.add('muted');
  } else {
    if (localAvatar) localAvatar.style.display = 'none';
    if (localVideo) {
      localVideo.style.display = 'block';
      if (state.webrtc) {
        const rawStream = state.webrtc.getRawVideoStream();
        if (rawStream) {
          bindVideoStreamSafely(localVideo, rawStream);
        }
      }
      safePlay(localVideo);
      if (state.isInCall && state.webrtc && localVideo.srcObject) {
        videoEffects.startPipeline('local', localVideo, localCanvas, localAcc, localAtmo);
      }
    }
    document.getElementById('local-icon-video')?.classList.remove('muted');
  }

  if (state.isAudioMuted) {
    document.getElementById('local-icon-audio')?.classList.add('muted');
  } else {
    document.getElementById('local-icon-audio')?.classList.remove('muted');
  }

  applyFiltersAndAvatarVisuals();
  if (state.hideCamerasOff) {
    scheduleGridLayoutUpdate();
  }
}

// ============================================================================
// CONTROLES DE ÁUDIO E MICROFONE (Mudo / Desmudo e Push to Talk)
// ============================================================================
function isExemptFromAudienceMute() {
  if (state.isAdmin) return true;
  if (isAnyRoomOwner(state.currentRoomMeta)) return true;
  const myPeerId = state.webrtc?.myPeerId || null;
  if (myPeerId && state.currentRoomStage?.peerId === myPeerId) return true;
  return false;
}

function isAudienceMuteBlockedForMe() {
  return !!(state.isInCall && !state.isAdminMonitor && state.audienceMuteMeta?.active && !isExemptFromAudienceMute());
}

function notifyAudienceMuteBlocked() {
  const now = Date.now();
  if (now - lastAudienceMuteToastAt < 1800) return;
  lastAudienceMuteToastAt = now;
  showLayoutNotification('🔇 Plateia silenciada pelo apresentador. Aguarde a liberação ou suba ao palco para falar.');
}

function setAudioMute(muted, isPtt = false) {
  if (state.isAdminMonitor) return;
  if (!muted && isAudienceMuteBlockedForMe()) {
    muted = true;
    state.isPttActive = false;
    if (!isPtt || !state.isAudioMuted) {
      notifyAudienceMuteBlocked();
    }
  }
  const previousState = state.isAudioMuted;
  state.isAudioMuted = muted;

  // Ao desmutar o microfone manualmente estando ensurdecido, sai do modo ensurdecer automaticamente
  if (!muted && state.isDeafened) {
    state.isDeafened = false;
    state.wasMicMutedBeforeDeafen = false;
    applyDeafenStateToAllAudio();
    updateDeafenUI();
  }

  if (state.webrtc) {
    state.webrtc.setAudioEnabled(!muted);
  }

  updateMicUI();
  updateAvatarVisuals();

  // Toca feedback sonoro se o estado mudou
  if (previousState !== muted) {
    if (!isPtt) {
      playMicFeedbackSound(muted ? 'mute' : 'unmute');
    }
  }
}

function updateDeafenUI() {
  const btn = document.getElementById('btn-toggle-deafen');
  const iconOff = document.getElementById('icon-deafen-off');
  const iconOn = document.getElementById('icon-deafen-on');
  const localBadge = document.getElementById('local-icon-deafen');

  if (btn) {
    btn.classList.toggle('active-danger', !!state.isDeafened);
    btn.setAttribute(
      'data-tooltip',
      state.isDeafened ? 'Reativar áudio recebido' : 'Ensurdecer (Mutar áudio e microfone)'
    );
  }
  if (iconOff) iconOff.classList.toggle('hidden', !!state.isDeafened);
  if (iconOn) iconOn.classList.toggle('hidden', !state.isDeafened);
  if (localBadge) localBadge.classList.toggle('hidden', !state.isDeafened);
  syncMobileMenuState();
  syncInCallActiveBanner();
}

function setDeafen(deafened, { silent = false } = {}) {
  const next = !!deafened;
  if (state.isDeafened === next) return;
  state.isDeafened = next;

  if (next) {
    state.wasMicMutedBeforeDeafen = !!state.isAudioMuted;
    if (!state.isAudioMuted) {
      setAudioMute(true, true);
    }
    if (!silent) playMicFeedbackSound('mute');
  } else {
    const shouldRestoreMic = !state.wasMicMutedBeforeDeafen && state.isAudioMuted;
    state.wasMicMutedBeforeDeafen = false;
    if (shouldRestoreMic) {
      setAudioMute(false, true);
    }
    if (!silent) playMicFeedbackSound('unmute');
  }

  applyDeafenStateToAllAudio();
  updateDeafenUI();
}

function toggleDeafen() {
  setDeafen(!state.isDeafened);
  showLayoutNotification(
    state.isDeafened
      ? '🔇 Ensurdecido: áudio recebido e microfone mutados.'
      : '🎧 Áudio da chamada reativado.'
  );
}

async function grantCallMicrophoneAccess(unmuteOnSuccess = true) {
  if (!state.webrtc || state.isAdminMonitor) return false;
  const res = await state.webrtc.requestMicrophoneAccess();
  if (res?.ok && state.webrtc.hasAudioDevice) {
    document.getElementById('no-audio-warning-banner')?.classList.add('hidden');
    if (unmuteOnSuccess) {
      setAudioMute(false, false);
    } else {
      updateMicUI();
      updateAvatarVisuals();
    }
    enumerateDevices().catch(() => {});
    showLayoutNotification('🎙️ Microfone ativado com sucesso!');
    return true;
  }

  const permState = await getMicPermissionState();
  const isDenied = permState === 'denied' || res?.error?.name === 'NotAllowedError' || res?.error?.name === 'PermissionDeniedError';
  if (isDenied) {
    const standalone = isStandalonePwaEnv();
    const isAndroid = /Android/i.test(navigator.userAgent || '');
    const siteHost = window.location.host || 'Sussurro';
    const msg = (standalone && isAndroid)
      ? `Microfone bloqueado no navegador. Abra o Chrome → ⋮ → Configurações → Configurações do site → Microfone → libere ${siteHost} e volte ao app.`
      : standalone
        ? `Microfone bloqueado para ${siteHost}. Libere o Microfone nas Configurações do site do navegador onde o app foi instalado.`
        : 'Microfone bloqueado. Toque no ícone de ajustes/cadeado 🔒 ao lado da URL → Permissões → Microfone → Permitir.';
    showNoAudioWarning(msg);
    showLayoutNotification('⚠️ ' + msg, 5500);
  } else {
    showLayoutNotification('⚠️ Não foi possível acessar o microfone. Verifique se ele está conectado e liberado.');
  }
  return false;
}

async function toggleMute() {
  if (state.isAdminMonitor) return;
  // Se o usuário estava sem dispositivo/permissão de microfone ao entrar na sala e clicou para liberar/desmutar,
  // solicita a permissão de microfone diretamente no clique do botão (User Gesture no Android/iOS)
  if (state.webrtc && !state.webrtc.hasAudioDevice) {
    await grantCallMicrophoneAccess(!isAudienceMuteBlockedForMe());
    return;
  }
  if (state.isAudioMuted && isAudienceMuteBlockedForMe()) {
    notifyAudienceMuteBlocked();
    return;
  }
  setAudioMute(!state.isAudioMuted, false);
}

function updateMicUI() {
  const btnToggleMic = document.getElementById('btn-toggle-mic');
  const iconOn = document.getElementById('icon-mic-on');
  const iconOff = document.getElementById('icon-mic-off');

  if (!btnToggleMic || !iconOn || !iconOff) return;

  const audienceLocked = isAudienceMuteBlockedForMe();
  btnToggleMic.classList.toggle('audience-mute-locked', !!(state.isAudioMuted && audienceLocked));

  if (state.isAudioMuted) {
    iconOn.classList.add('hidden');
    iconOff.classList.remove('hidden');
    btnToggleMic.classList.add('active-danger');
    btnToggleMic.setAttribute(
      'data-tooltip',
      audienceLocked
        ? 'Microfone travado: plateia silenciada pelo apresentador'
        : `Desmutar Microfone (Atalho: ${state.micHotkey.toUpperCase()})`
    );
  } else {
    iconOn.classList.remove('hidden');
    iconOff.classList.add('hidden');
    btnToggleMic.classList.remove('active-danger');
    btnToggleMic.setAttribute('data-tooltip', `Mutar Microfone (Atalho: ${state.micHotkey.toUpperCase()})`);
  }
  try {
    window.electronAPI?.setTrayAudioState?.({
      muted: !!state.isAudioMuted,
      deafened: !!state.isDeafened
    });
  } catch (e) {}
  syncInCallActiveBanner();
}

function updateCamUI() {
  const btnToggleCam = document.getElementById('btn-toggle-cam');
  const iconOn = document.getElementById('icon-cam-on');
  const iconOff = document.getElementById('icon-cam-off');

  if (!btnToggleCam || !iconOn || !iconOff) return;

  if (state.isVideoOff) {
    iconOn.classList.add('hidden');
    iconOff.classList.remove('hidden');
    btnToggleCam.classList.add('active-danger');
    btnToggleCam.setAttribute('data-tooltip', 'Ligar Câmera');
  } else {
    iconOn.classList.remove('hidden');
    iconOff.classList.add('hidden');
    btnToggleCam.classList.remove('active-danger');
    btnToggleCam.setAttribute('data-tooltip', 'Desligar Câmera');
  }
}

// ============================================================================
// ATALHOS DE TECLADO GLOBAIS (Push-to-Talk, Mute e Modos de Layout)
// ============================================================================
let lastToggleTime = 0;
let pttDebounceTimer = null;

function handlePttDown() {
  if (state.isAdminMonitor || state.micActivationMode !== 'push_to_talk') return;
  if (isAudienceMuteBlockedForMe()) {
    notifyAudienceMuteBlocked();
    return;
  }

  if (pttDebounceTimer) {
    clearTimeout(pttDebounceTimer);
    pttDebounceTimer = null;
  }

  if (!state.isPttActive) {
    state.isPttActive = true;
    playMicFeedbackSound('ptt-start');
    setAudioMute(false, true);
  }
}

function handlePttUp() {
  if (state.micActivationMode !== 'push_to_talk') return;
  if (!state.isPttActive) return;

  if (pttDebounceTimer) clearTimeout(pttDebounceTimer);

  pttDebounceTimer = setTimeout(() => {
    state.isPttActive = false;
    playMicFeedbackSound('ptt-end');
    setAudioMute(true, true);
    pttDebounceTimer = null;
  }, 120);
}

/**
 * Sincroniza o atalho de microfone com o processo principal do Electron.
 * Isso garante funcionamento global no PC, mesmo com o app minimizado ou em segundo plano.
 */
function formatHotkeyLabel(key) {
  if (!key) return 'M';
  const clean = String(key).toLowerCase();
  if (clean === 'mouse4' || clean === 'btn4' || clean === 'button4') return 'MOUSE 4';
  if (clean === 'mouse5' || clean === 'btn5' || clean === 'button5') return 'MOUSE 5';
  if (clean === 'mouse3' || clean === 'middle' || clean === 'btn3') return 'MOUSE 3';
  if (clean.startsWith('mouse')) return clean.toUpperCase();
  return clean.toUpperCase();
}

function syncGlobalHotkeyWithElectron() {
  if (window.electronAPI && typeof window.electronAPI.registerGlobalHotkey === 'function') {
    window.electronAPI.registerGlobalHotkey({
      key: state.micHotkey,
      mode: state.micActivationMode
    });
    console.log(`[Atalhos] Atalho sincronizado com Electron: "${formatHotkeyLabel(state.micHotkey)}" (${state.micActivationMode})`);
  }
}

// Tecla "de digitar" (espaço, letras, números...) usada como atalho: ignorada enquanto a pessoa escreve num campo de texto
function isTypingHotkey(k) {
  const key = String(k || '').toLowerCase();
  if (!key || key.includes('+') || key.startsWith('mouse') || key.startsWith('btn') || key === 'middle') return false;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(key)) return false;
  return !['insert', 'home', 'end', 'pageup', 'pagedown'].includes(key);
}

function isTypingInField() {
  const el = document.activeElement;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

function shouldIgnoreKeyHotkey(payload) {
  if (payload && (payload.source === 'tray' || (payload.button !== undefined && payload.button !== null))) return false; // botão de mouse ou menu da bandeja
  return isTypingHotkey(state.micHotkey) && isTypingInField() && !state.isRecordingHotkey;
}

function setupKeyboardShortcuts() {
  // Registra o atalho global no sistema operacional via Electron
  syncGlobalHotkeyWithElectron();

  // Escuta ações disparadas pelo Electron quando a janela estiver minimizada ou o jogador estiver em outro aplicativo/jogo
  if (window.electronAPI) {
    if (typeof window.electronAPI.onGlobalHotkeyAction === 'function') {
      window.electronAPI.onGlobalHotkeyAction((action) => {
        if (!action) return;
        if (shouldIgnoreKeyHotkey(action)) return;

        if (action.type === 'toggle-mute') {
          const now = Date.now();
          if (now - lastToggleTime < 280) return; // Evita duplo disparo se janela também capturar evento
          lastToggleTime = now;
          toggleMute();
        } else if (action.type === 'ptt-start') {
          handlePttDown();
        } else if (action.type === 'ptt-end') {
          handlePttUp();
        }
      });
    }

    // Canais IPC dedicados de Push to Talk e Toggle (suportando teclado e botões extras de mouse via uIOhook)
    if (typeof window.electronAPI.onPushToTalkStart === 'function') {
      window.electronAPI.onPushToTalkStart((d) => {
        if (shouldIgnoreKeyHotkey(d)) return;
        handlePttDown();
      });
    }

    if (typeof window.electronAPI.onPushToTalkStop === 'function') {
      window.electronAPI.onPushToTalkStop(() => {
        handlePttUp();
      });
    }

    if (typeof window.electronAPI.onPushToTalkToggle === 'function') {
      window.electronAPI.onPushToTalkToggle((d) => {
        if (shouldIgnoreKeyHotkey(d)) return;
        const now = Date.now();
        if (now - lastToggleTime < 280) return;
        lastToggleTime = now;
        toggleMute();
      });
    }

    // Captura teclas e botões gravados no SO via uIOhook
    if (typeof window.electronAPI.onGlobalHotkeyRecorded === 'function') {
      window.electronAPI.onGlobalHotkeyRecorded((data) => {
        if (state.isRecordingHotkey && data) {
          if (data.key === null || data.key === 'escape') {
            finishHotkeyRecording(null);
          } else if (data.key) {
            finishHotkeyRecording(data.key);
          }
        }
      });
    }

    // Captura cliques globais de mouse para permitir gravar Mouse 4, Mouse 5, etc. direto do hardware
    if (typeof window.electronAPI.onGlobalMouseDown === 'function') {
      window.electronAPI.onGlobalMouseDown((data) => {
        if (state.isRecordingHotkey && data && data.button) {
          let recKey = null;
          if (data.button === 4) recKey = 'mouse4';
          else if (data.button === 5) recKey = 'mouse5';
          else if (data.button === 3) recKey = 'mouse3';
          else if (data.button >= 6) recKey = `mouse${data.button}`;

          if (recKey) {
            finishHotkeyRecording(recKey);
          }
        }
      });
    }
  }

  // Gravação de cliques de mouse (Mouse 4, Mouse 5, Mouse 3) no navegador/janela focada
  const handleMouseRecording = (e) => {
    if (!state.isRecordingHotkey) return;
    if (e.button === 0 || e.button === 2) return; // Não grava clique esquerdo/direito comum

    e.preventDefault();
    e.stopPropagation();

    let mouseKey = null;
    if (e.button === 3) mouseKey = 'mouse4'; // XButton1 / Voltar
    else if (e.button === 4) mouseKey = 'mouse5'; // XButton2 / Avançar
    else if (e.button === 1) mouseKey = 'mouse3'; // Clique do meio
    else if (e.button >= 5) mouseKey = `mouse${e.button + 1}`;

    if (mouseKey) {
      finishHotkeyRecording(mouseKey);
    }
  };

  window.addEventListener('mousedown', handleMouseRecording, true);
  window.addEventListener('auxclick', handleMouseRecording, true);
  window.addEventListener('pointerdown', handleMouseRecording, true);

  // Manipulação de cliques de mouse locais na janela quando o atalho ativo for um botão do mouse
  window.addEventListener('mousedown', (e) => {
    if (state.isRecordingHotkey) return;
    const isMouseKey = state.micHotkey.startsWith('mouse') || state.micHotkey === 'middle';
    if (!isMouseKey) return;

    let clickedKey = null;
    if (e.button === 3) clickedKey = 'mouse4';
    else if (e.button === 4) clickedKey = 'mouse5';
    else if (e.button === 1) clickedKey = 'mouse3';
    else if (e.button >= 5) clickedKey = `mouse${e.button + 1}`;

    if (clickedKey === state.micHotkey) {
      if (state.micActivationMode === 'toggle') {
        const now = Date.now();
        if (now - lastToggleTime < 280) return;
        lastToggleTime = now;
        toggleMute();
      } else if (state.micActivationMode === 'push_to_talk') {
        handlePttDown();
      }
    }
  });

  window.addEventListener('mouseup', (e) => {
    if (state.isRecordingHotkey) return;
    const isMouseKey = state.micHotkey.startsWith('mouse') || state.micHotkey === 'middle';
    if (!isMouseKey) return;

    let releasedKey = null;
    if (e.button === 3) releasedKey = 'mouse4';
    else if (e.button === 4) releasedKey = 'mouse5';
    else if (e.button === 1) releasedKey = 'mouse3';
    else if (e.button >= 5) releasedKey = `mouse${e.button + 1}`;

    if (releasedKey === state.micHotkey && state.micActivationMode === 'push_to_talk') {
      handlePttUp();
    }
  });

  window.addEventListener('keydown', (e) => {
    // Se o foco estiver em campo de texto, não dispara atalhos de voz
    const activeEl = document.activeElement;
    const isInput = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT');

    // Se estiver gravando nova tecla de atalho no modal de configurações
    if (state.isRecordingHotkey) {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape') {
        finishHotkeyRecording(null);
        return;
      }

      finishHotkeyRecording(e.key.toLowerCase());
      return;
    }

    if (isInput) return;

    const rawPressed = e.key.toLowerCase();
    const pressedKey = rawPressed === ' ' ? 'space' : (rawPressed === 'control' ? 'ctrl' : rawPressed);
    const pressedCode = e.code.toLowerCase();
    const isHotkeyMatch = (pressedKey === state.micHotkey || pressedCode === state.micHotkey || pressedCode.replace('key', '') === state.micHotkey || pressedCode.replace('digit', '') === state.micHotkey);

    // Atalho configurável de microfone
    if (isHotkeyMatch) {
      if (state.micActivationMode === 'toggle') {
        if (!e.repeat) {
          e.preventDefault();
          const now = Date.now();
          if (now - lastToggleTime < 280) return;
          lastToggleTime = now;
          toggleMute();
        }
      } else if (state.micActivationMode === 'push_to_talk') {
        if (!e.repeat) {
          e.preventDefault();
          handlePttDown();
        }
      }
    }

    // Atalho para alternar Modo de Exibição das câmeras (Tecla: "L")
    if ((pressedKey === 'l' || pressedCode === 'keyl') && !e.repeat) {
      e.preventDefault();
      cycleGridLayout();
    }
  });

  window.addEventListener('keyup', (e) => {
    const activeEl = document.activeElement;
    const isInput = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT');
    if (isInput) return;

    const rawReleased = e.key.toLowerCase();
    const releasedKey = rawReleased === ' ' ? 'space' : (rawReleased === 'control' ? 'ctrl' : rawReleased);
    const releasedCode = e.code.toLowerCase();
    const isHotkeyMatch = (releasedKey === state.micHotkey || releasedCode === state.micHotkey || releasedCode.replace('key', '') === state.micHotkey || releasedCode.replace('digit', '') === state.micHotkey);

    // Push to Talk: muta novamente ao soltar a tecla (com debounce para evitar flicker)
    if (isHotkeyMatch && state.micActivationMode === 'push_to_talk') {
      handlePttUp();
    }
  });
}

function finishHotkeyRecording(newKey) {
  state.isRecordingHotkey = false;
  if (window.electronAPI && typeof window.electronAPI.stopRecordingHotkey === 'function') {
    window.electronAPI.stopRecordingHotkey();
  }
  const badge = document.getElementById('settings-hotkey-display');
  const btn = document.getElementById('btn-record-hotkey');
  const hint = document.getElementById('hotkey-hint');

  if (badge) badge.classList.remove('recording');
  if (btn) btn.querySelector('span').textContent = 'Alterar Tecla / Botão';

  if (newKey) {
    let cleanKey = String(newKey).toLowerCase();
    if (cleanKey === ' ' || cleanKey === 'spacebar') cleanKey = 'space';
    if (cleanKey === 'control') cleanKey = 'ctrl';
    if (cleanKey === 'esc') cleanKey = 'escape';
    if (cleanKey.startsWith('key') && cleanKey.length === 4) cleanKey = cleanKey.slice(3);
    if (cleanKey.startsWith('digit') && cleanKey.length === 6) cleanKey = cleanKey.slice(5);

    state.micHotkey = cleanKey;
    StorageService.saveMicHotkey(cleanKey);
    const label = formatHotkeyLabel(cleanKey);
    if (badge) badge.textContent = label;
    if (hint) {
      hint.innerHTML = `Ao acionar <strong style="color: var(--accent-gold);">${label}</strong>, seu microfone será acionado conforme o modo selecionado.`;
    }
    updateMicUI();
    syncGlobalHotkeyWithElectron();
    showLayoutNotification(`Atalho de voz alterado para "${label}"`);
  } else {
    if (badge) badge.textContent = formatHotkeyLabel(state.micHotkey);
  }
}

let activeCallPipWindow = null;
let pipOriginalParent = null;

function updatePinWindowButtonUI() {
  const btnPin = document.getElementById('btn-pin-window');
  if (!btnPin) return;
  const pinned = !!state.isWindowPinned;
  btnPin.classList.toggle('is-pinned', pinned);
  btnPin.setAttribute('aria-pressed', pinned ? 'true' : 'false');
  const label = pinned ? 'Desafixar janela (voltar ao normal)' : 'Fixar sobre outros apps';
  btnPin.setAttribute('data-tooltip', label);
  btnPin.setAttribute('title', label);
}

function restoreCallGridFromPip() {
  const grid = document.getElementById('video-grid');
  const host = pipOriginalParent || document.querySelector('#call-screen .video-grid-container');
  if (grid && host && grid.parentNode !== host) {
    host.innerHTML = '';
    host.appendChild(grid);
  } else if (host) {
    const notice = host.querySelector('.pip-active-placeholder');
    if (notice) notice.remove();
  }
  pipOriginalParent = null;
  if (activeCallPipWindow) {
    const w = activeCallPipWindow;
    activeCallPipWindow = null;
    try { if (!w.closed) w.close(); } catch (e) {}
  }
}

async function setCallWindowPinned(nextPinned, options = {}) {
  const target = !!nextPinned;
  const silent = !!options.silent;

  if (window.electronAPI && typeof window.electronAPI.setAlwaysOnTop === 'function') {
    try {
      const res = await window.electronAPI.setAlwaysOnTop(target);
      state.isWindowPinned = !!(res && res.pinned);
      updatePinWindowButtonUI();
      if (!silent) {
        showLayoutNotification(state.isWindowPinned
          ? '📌 Sussurro fixado acima de outros apps! Você pode diminuir a janela para acompanhar sua ficha.'
          : '📌 Janela desafixada.');
      }
    } catch (err) {
      console.warn('[WindowPin] Erro ao alternar fixação:', err);
    }
    return;
  }

  if ('documentPictureInPicture' in window && window.documentPictureInPicture) {
    if (!target) {
      restoreCallGridFromPip();
      state.isWindowPinned = false;
      updatePinWindowButtonUI();
      if (!silent) showLayoutNotification('📌 Janela flutuante fechada.');
      return;
    }

    const grid = document.getElementById('video-grid');
    const container = grid?.parentElement;
    if (!grid || !container) return;

    try {
      const isHorizontal = state.currentLayout === 'horizontal';
      const pipWin = await window.documentPictureInPicture.requestWindow({
        width: isHorizontal ? 680 : 310,
        height: isHorizontal ? 210 : 520
      });
      activeCallPipWindow = pipWin;
      pipOriginalParent = container;

      [...document.styleSheets].forEach((sheet) => {
        try {
          if (sheet.href) {
            const link = pipWin.document.createElement('link');
            link.rel = 'stylesheet';
            link.href = sheet.href;
            pipWin.document.head.appendChild(link);
          } else if (sheet.cssRules) {
            const style = pipWin.document.createElement('style');
            style.textContent = [...sheet.cssRules].map((r) => r.cssText).join('\n');
            pipWin.document.head.appendChild(style);
          }
        } catch (e) {}
      });

      const pipBodyStyle = pipWin.document.createElement('style');
      pipBodyStyle.textContent = `
        html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #0d0f14; overflow: hidden; display: flex; flex-direction: column; }
        #video-grid { width: 100%; height: 100%; padding: 6px; box-sizing: border-box; }
      `;
      pipWin.document.head.appendChild(pipBodyStyle);
      pipWin.document.title = 'Sussurro RPG — Câmeras Fixadas';

      const placeholder = document.createElement('div');
      placeholder.className = 'pip-active-placeholder';
      placeholder.innerHTML = '<span>📌 Câmeras fixadas na janela flutuante</span><button type="button" class="btn btn-secondary">Trazer de volta</button>';
      placeholder.querySelector('button').onclick = () => setCallWindowPinned(false);
      container.appendChild(placeholder);

      pipWin.document.body.appendChild(grid);
      pipWin.addEventListener('pagehide', () => {
        if (activeCallPipWindow === pipWin) {
          activeCallPipWindow = null;
          restoreCallGridFromPip();
          state.isWindowPinned = false;
          updatePinWindowButtonUI();
        }
      }, { once: true });

      state.isWindowPinned = true;
      updatePinWindowButtonUI();
      if (!silent) {
        showLayoutNotification('📌 Câmeras fixadas na janela flutuante sobre sua ficha!');
      }
    } catch (err) {
      console.warn('[WindowPin] Erro ao abrir Picture-in-Picture:', err);
      restoreCallGridFromPip();
      state.isWindowPinned = false;
      updatePinWindowButtonUI();
      if (!silent) {
        showLayoutNotification('📌 Não foi possível abrir a janela flutuante neste navegador.');
      }
    }
    return;
  }

  if (!silent) {
    showLayoutNotification('📌 Fixar sobre outros apps é nativo no app Desktop do Sussurro (Windows) ou Chrome/Edge.');
  }
}

// ============================================================================
// SELETOR DE LAYOUT NO CABEÇALHO DA CHAMADA
// ============================================================================
function setupLayoutSelector() {
  const btnToggle = document.getElementById('btn-toggle-layout-menu');
  const dropdown = document.getElementById('layout-dropdown-menu');

  if (!btnToggle || !dropdown) return;

  btnToggle.onclick = (e) => {
    e.stopPropagation();
    const willOpen = dropdown.classList.contains('hidden');
    if (!willOpen) {
      dropdown.classList.add('hidden');
      return;
    }
    dropdown.style.left = '';
    dropdown.style.right = '0';
    dropdown.classList.remove('hidden');
    const rect = dropdown.getBoundingClientRect();
    if (rect.left < 8) {
      dropdown.style.right = 'auto';
      dropdown.style.left = '0';
      const rectLeft = dropdown.getBoundingClientRect();
      if (rectLeft.right > window.innerWidth - 8) {
        dropdown.style.left = `${Math.round(window.innerWidth - rectLeft.right - 8)}px`;
      }
    }
  };

  document.querySelectorAll('.layout-dropdown-item').forEach(item => {
    item.onclick = (e) => {
      e.stopPropagation();
      const selectedMode = item.getAttribute('data-layout');
      applyGridLayout(selectedMode, true);
      dropdown.classList.add('hidden');
    };
  });

  // Botões de ajuste rápido de vagas no cabeçalho (Modo Grid Fixo)
  const btnDecSlots = document.getElementById('btn-dec-slots');
  const btnIncSlots = document.getElementById('btn-inc-slots');
  if (btnDecSlots) {
    btnDecSlots.onclick = (e) => {
      e.stopPropagation();
      setFixedGridSlots(state.fixedGridSlots - 1, true);
    };
  }
  if (btnIncSlots) {
    btnIncSlots.onclick = (e) => {
      e.stopPropagation();
      setFixedGridSlots(state.fixedGridSlots + 1, true);
    };
  }
  const btnToggleFixedLock = document.getElementById('btn-toggle-fixed-lock');
  if (btnToggleFixedLock) {
    btnToggleFixedLock.onclick = (e) => {
      e.stopPropagation();
      setFixedGridLock(!state.fixedGridLock, true);
    };
  }
}

function syncMobileMenuState() {
  // Layout ativo
  document.querySelectorAll('.mobile-layout-option').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-mobile-layout') === state.currentLayout);
  });

  // Controle de vagas no Fixo
  const fixedRow = document.getElementById('mobile-fixed-slots-row');
  if (fixedRow) fixedRow.classList.toggle('hidden', state.currentLayout !== 'fixo');
  const mLabelSlots = document.getElementById('mobile-label-fixed-slots');
  if (mLabelSlots) mLabelSlots.textContent = String(state.fixedGridSlots || 5);
  updateFixedGridLockButton();

  // Ensurdecer
  const mDeafen = document.getElementById('mobile-menu-deafen');
  const mDeafenLabel = document.getElementById('mobile-deafen-label');
  if (mDeafen) mDeafen.classList.toggle('is-active-danger', !!state.isDeafened);
  if (mDeafenLabel) mDeafenLabel.textContent = state.isDeafened ? 'Reativar Áudio (Ensurdecido)' : 'Ensurdecer';

  // Modo observador / Modo Admin / GM / Compartilhar Tela
  const isObs = !!state.isObserver && !state.isAdminMonitor;
  const isAdminMon = !!state.isAdminMonitor;
  const isHiddenMode = isObs || isAdminMon;
  document.getElementById('mobile-menu-whisper')?.classList.toggle('hidden', !isObs);
  document.getElementById('mobile-menu-observer-join')?.classList.toggle('hidden', !isObs);
  document.getElementById('mobile-menu-become-observer')?.classList.toggle('hidden', isHiddenMode);
  document.getElementById('mobile-menu-filters')?.classList.toggle('hidden', isHiddenMode);
  document.getElementById('mobile-menu-copy-room')?.classList.toggle('hidden', isAdminMon);
  document.getElementById('mobile-menu-admin-panel')?.classList.toggle('hidden', !(state.authUser && state.isAdmin));

  const canShareScreen = !!(
    (window.electronAPI && window.electronAPI.isElectron) ||
    (navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function')
  );
  document.getElementById('mobile-menu-sharescreen')?.classList.toggle('hidden', isHiddenMode || !canShareScreen);
  document.getElementById('mobile-menu-gm-mute-all')?.classList.toggle('hidden', isHiddenMode || state.userRole !== 'mestre' || !state.isInCall);

  // Sincroniza badge de não lidas do chat
  syncMobileChatBadge();
}

function syncMobileChatBadge() {
  const roomCount = Number(roomChat?.unread || 0);
  const obsCount = Number(observerChat?.unread || 0);
  const chatTotal = roomCount + ((state.isObserver && !state.isAdminMonitor) ? obsCount : 0);
  const friendsTotal = typeof getTotalFriendsUnreadCount === 'function' ? getTotalFriendsUnreadCount() : 0;
  const total = chatTotal + friendsTotal;

  const menuBadge = document.getElementById('mobile-menu-unread-badge');
  if (menuBadge) {
    menuBadge.textContent = total > 99 ? '99+' : String(total);
    menuBadge.classList.toggle('hidden', total === 0);
  }
  const chatRowBadge = document.getElementById('mobile-chat-unread-badge');
  if (chatRowBadge) {
    chatRowBadge.textContent = chatTotal > 99 ? '99+' : String(chatTotal);
    chatRowBadge.classList.toggle('hidden', chatTotal === 0);
  }
}

function shouldUseInCallOverlayMode() {
  return window.innerWidth > 768 && window.innerHeight > 460;
}

function syncInCallActiveBanner() {
  const banner = document.getElementById('in-call-active-banner');
  const roomEl = document.getElementById('in-call-banner-room-name');
  const btnHome = document.getElementById('btn-call-open-home');
  const btnMic = document.getElementById('btn-banner-toggle-mic');
  const micOn = document.getElementById('banner-icon-mic-on');
  const micOff = document.getElementById('banner-icon-mic-off');
  const btnDeafen = document.getElementById('btn-banner-toggle-deafen');
  const deafenOff = document.getElementById('banner-icon-deafen-off');
  const deafenOn = document.getElementById('banner-icon-deafen-on');
  const btnReturn = document.getElementById('btn-return-to-call-cameras');

  const inCall = !!state.isInCall;
  if (banner) banner.classList.toggle('hidden', !inCall);
  if (roomEl && inCall) roomEl.textContent = state.currentRoomId || 'Sala RPG';

  if (btnHome) {
    const active = inCall && !!state.inCallHomeOpen;
    btnHome.classList.toggle('is-active', active);
    btnHome.setAttribute('aria-expanded', active ? 'true' : 'false');
  }

  if (btnMic) btnMic.classList.toggle('is-danger', !!state.isAudioMuted);
  if (micOn) micOn.classList.toggle('hidden', !!state.isAudioMuted);
  if (micOff) micOff.classList.toggle('hidden', !state.isAudioMuted);

  if (btnDeafen) btnDeafen.classList.toggle('is-danger', !!state.isDeafened);
  if (deafenOff) deafenOff.classList.toggle('hidden', !!state.isDeafened);
  if (deafenOn) deafenOn.classList.toggle('hidden', !state.isDeafened);

  if (btnReturn) {
    const labelSpan = btnReturn.querySelector('span');
    const text = shouldUseInCallOverlayMode() ? 'Fechar' : 'Voltar';
    if (labelSpan) labelSpan.textContent = text;
  }
}

function syncInCallHomePresentation() {
  const userHome = document.getElementById('user-home-screen');
  const callScreen = document.getElementById('call-screen');
  const root = document.documentElement;

  if (!state.isInCall || !state.inCallHomeOpen) {
    root.classList.remove('in-call-home-open');
    if (userHome) {
      userHome.classList.remove('in-call-home-overlay', 'in-call-home-minimized');
      if (state.isInCall) {
        userHome.classList.add('hidden');
      }
    }
    if (callScreen) {
      callScreen.classList.remove('is-minimized-for-home');
      if (state.isInCall) {
        callScreen.classList.remove('hidden');
      }
    }
    syncInCallActiveBanner();
    return;
  }

  const useOverlay = shouldUseInCallOverlayMode();
  root.classList.add('in-call-home-open');

  if (callScreen) {
    callScreen.classList.remove('hidden');
    callScreen.classList.toggle('is-minimized-for-home', !useOverlay);
  }
  if (userHome) {
    userHome.classList.remove('hidden');
    userHome.classList.toggle('in-call-home-overlay', useOverlay);
    userHome.classList.toggle('in-call-home-minimized', !useOverlay);
  }
  syncInCallActiveBanner();
}

function setInCallHomeOpen(open) {
  const next = !!open;
  if (next && !state.isInCall) return;
  if (state.inCallHomeOpen === next) {
    syncInCallHomePresentation();
    return;
  }
  state.inCallHomeOpen = next;

  if (next) {
    document.getElementById('quick-mic-menu')?.classList.add('hidden');
    document.getElementById('quick-cam-menu')?.classList.add('hidden');
    document.getElementById('layout-dropdown-menu')?.classList.add('hidden');
    document.getElementById('mobile-call-menu')?.classList.add('hidden');
    document.getElementById('btn-mobile-menu')?.setAttribute('aria-expanded', 'false');
    document.getElementById('tile-context-menu')?.classList.add('hidden');

    syncUserHomeProfileHeader();
    renderUserSavedRooms();
    renderFriendRooms();
    fetchActiveRoomsFromFirebase();
    const userHome = document.getElementById('user-home-screen');
    if (userHome) userHome.scrollTop = 0;
  }

  syncInCallHomePresentation();
}

function setupInCallHomeNavigation() {
  const btnCallOpenHome = document.getElementById('btn-call-open-home');
  const btnReturn = document.getElementById('btn-return-to-call-cameras');
  const btnBannerMic = document.getElementById('btn-banner-toggle-mic');
  const btnBannerDeafen = document.getElementById('btn-banner-toggle-deafen');
  const btnBannerLeave = document.getElementById('btn-banner-leave-call');
  const userHome = document.getElementById('user-home-screen');
  const userHomeWrapper = document.getElementById('user-home-wrapper');

  if (btnCallOpenHome && btnCallOpenHome.dataset.bound !== '1') {
    btnCallOpenHome.dataset.bound = '1';
    btnCallOpenHome.addEventListener('click', (e) => {
      e.stopPropagation();
      setInCallHomeOpen(!state.inCallHomeOpen);
    });
  }

  if (btnReturn && btnReturn.dataset.bound !== '1') {
    btnReturn.dataset.bound = '1';
    btnReturn.addEventListener('click', () => setInCallHomeOpen(false));
  }

  if (btnBannerMic && btnBannerMic.dataset.bound !== '1') {
    btnBannerMic.dataset.bound = '1';
    btnBannerMic.addEventListener('click', () => toggleMute());
  }

  if (btnBannerDeafen && btnBannerDeafen.dataset.bound !== '1') {
    btnBannerDeafen.dataset.bound = '1';
    btnBannerDeafen.addEventListener('click', () => toggleDeafen());
  }

  if (btnBannerLeave && btnBannerLeave.dataset.bound !== '1') {
    btnBannerLeave.dataset.bound = '1';
    btnBannerLeave.addEventListener('click', () => leaveCall());
  }

  if (userHome && userHome.dataset.inCallOverlayBound !== '1') {
    userHome.dataset.inCallOverlayBound = '1';
    userHome.addEventListener('click', (e) => {
      if (!state.isInCall || !state.inCallHomeOpen) return;
      if (!userHome.classList.contains('in-call-home-overlay')) return;
      if (e.target === userHome || e.target === userHomeWrapper) {
        setInCallHomeOpen(false);
      }
    });
  }

  if (!window.__inCallHomeListenersBound) {
    window.__inCallHomeListenersBound = true;
    let resizeRaf = null;
    window.addEventListener('resize', () => {
      if (!state.isInCall || !state.inCallHomeOpen) return;
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = null;
        if (state.isInCall && state.inCallHomeOpen) {
          syncInCallHomePresentation();
        }
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !state.isInCall || !state.inCallHomeOpen) return;
      const hasOpenModal = !!document.querySelector('.modal-backdrop:not(.hidden), .modal:not(.hidden)');
      if (hasOpenModal) return;
      setInCallHomeOpen(false);
    });
  }

  syncInCallActiveBanner();
}

function setupMobileCallMenu() {
  setupInCallHomeNavigation();
  const btnMenu = document.getElementById('btn-mobile-menu');
  const menu = document.getElementById('mobile-call-menu');
  const btnClose = document.getElementById('btn-close-mobile-menu');
  if (!btnMenu || !menu) return;

  const setMenuOpen = (open) => {
    const next = typeof open === 'boolean' ? open : menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !next);
    btnMenu.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (next) syncMobileMenuState();
  };

  btnMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    setMenuOpen();
  });

  if (btnClose) {
    btnClose.addEventListener('click', (e) => {
      e.stopPropagation();
      setMenuOpen(false);
    });
  }

  // Disposição das câmeras (inline dentro do menu)
  menu.querySelectorAll('.mobile-layout-option').forEach(opt => {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      const mode = opt.getAttribute('data-mobile-layout');
      applyGridLayout(mode, true);
      syncMobileMenuState();
    });
  });

  document.getElementById('btn-mobile-dec-slots')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setFixedGridSlots(state.fixedGridSlots - 1, true);
    syncMobileMenuState();
  });
  document.getElementById('btn-mobile-inc-slots')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setFixedGridSlots(state.fixedGridSlots + 1, true);
    syncMobileMenuState();
  });
  document.getElementById('btn-mobile-fixed-lock')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setFixedGridLock(!state.fixedGridLock, true);
    syncMobileMenuState();
  });

  // Ações
  document.getElementById('mobile-menu-open-home')?.addEventListener('click', () => {
    setMenuOpen(false);
    setInCallHomeOpen(true);
  });

  document.getElementById('mobile-menu-chat')?.addEventListener('click', () => {
    setMenuOpen(false);
    document.getElementById('chat-toggle-btn')?.click();
    syncMobileChatBadge();
  });

  document.getElementById('mobile-menu-whisper')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setMenuOpen(false);
    updateWhisperButton();
    const pop = document.getElementById('whisper-popover');
    if (pop) {
      const isOpen = pop.classList.toggle('hidden') === false;
      if (isOpen) {
        pop.style.top = '64px';
        pop.style.right = '12px';
        pop.style.left = 'auto';
        pop.style.bottom = 'auto';
        renderWhisperPopover(true);
      }
    }
  });

  document.getElementById('mobile-menu-deafen')?.addEventListener('click', () => {
    setMenuOpen(false);
    toggleDeafen();
  });

  document.getElementById('mobile-menu-dice')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setMenuOpen(false);
    document.getElementById('btn-toggle-dice-panel')?.click();
  });

  document.getElementById('mobile-menu-filters')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setMenuOpen(false);
    openSettingsModal('tab-filters');
  });

  document.getElementById('mobile-menu-sharescreen')?.addEventListener('click', () => {
    setMenuOpen(false);
    document.getElementById('btn-share-screen')?.click();
  });

  document.getElementById('mobile-menu-become-observer')?.addEventListener('click', () => {
    setMenuOpen(false);
    switchCallMode(true);
  });

  document.getElementById('mobile-menu-observer-join')?.addEventListener('click', () => {
    setMenuOpen(false);
    switchCallMode(false);
  });

  document.getElementById('mobile-menu-copy-room')?.addEventListener('click', () => {
    setMenuOpen(false);
    document.getElementById('btn-copy-room-id')?.click();
  });

  document.getElementById('mobile-menu-gm-mute-all')?.addEventListener('click', () => {
    setMenuOpen(false);
    gmMuteAllPlayers();
  });

  document.getElementById('mobile-menu-admin-panel')?.addEventListener('click', () => {
    setMenuOpen(false);
    if (state.isAdmin && state.authUser) openAdminPanelModal('rooms');
  });

  document.getElementById('mobile-menu-settings')?.addEventListener('click', () => {
    setMenuOpen(false);
    openSettingsModal('tab-devices');
  });

  // Observa mudanças nos badges de chat para manter a bolinha do hambúrguer sincronizada
  const badgeObserver = new MutationObserver(() => syncMobileChatBadge());
  ['chat-unread-badge', 'observer-chat-unread', 'observer-chat-dot'].forEach(id => {
    const el = document.getElementById(id);
    if (el) badgeObserver.observe(el, { attributes: true, childList: true, characterData: true, subtree: true });
  });

  syncMobileMenuState();
}

// ============================================================================
// CONTROLES DE CHAMADA (Botões da Floating Bar)
// ============================================================================
function setupCallControls() {
  const btnToggleMic = document.getElementById('btn-toggle-mic');
  const btnToggleDeafen = document.getElementById('btn-toggle-deafen');
  const btnToggleCam = document.getElementById('btn-toggle-cam');
  const btnShareScreen = document.getElementById('btn-share-screen');
  const btnLeaveCall = document.getElementById('btn-leave-call');
  const btnCopyRoomId = document.getElementById('btn-copy-room-id');

  // Modo observador: virar observador (jogador) / participar da chamada (observador)
  document.getElementById('btn-become-observer')?.addEventListener('click', () => switchCallMode(true));
  document.getElementById('btn-observer-join-main')?.addEventListener('click', () => switchCallMode(false));
  document.getElementById('btn-call-open-admin')?.addEventListener('click', () => {
    if (state.isAdmin && state.authUser) openAdminPanelModal('rooms');
  });

  // Mutar / Desmutar Microfone
  btnToggleMic.addEventListener('click', () => {
    toggleMute();
  });

  // Ensurdecer / Desativar Ensurdecer
  if (btnToggleDeafen) {
    btnToggleDeafen.addEventListener('click', () => {
      toggleDeafen();
    });
    updateDeafenUI();
  }

  // Ligar / Desligar Câmera
  btnToggleCam.addEventListener('click', async () => {
    if (!state.webrtc || state.isAdminMonitor) return;
    if (btnToggleCam.dataset.toggling === '1') return;
    btnToggleCam.dataset.toggling = '1';
    btnToggleCam.disabled = true;
    try {
      state.isVideoOff = await state.webrtc.toggleVideo();
      updateCamUI();
      updateAvatarVisuals();
    } catch (camErr) {
      console.error('[WebRTC] Erro ao alternar câmera:', camErr);
      recordUserTelemetryLog({
        level: 'error',
        category: 'camera',
        message: `Erro inesperado ao alternar câmera: ${camErr?.message || camErr}`,
        details: camErr?.stack || null,
        immediate: true
      });
      showLayoutNotification('⚠️ Ocorreu um erro ao tentar abrir/fechar a câmera.', 4500);
    } finally {
      btnToggleCam.dataset.toggling = '0';
      btnToggleCam.disabled = false;
    }
  });

  // Liberar / Fechar banner de ausência de microfone
  const btnRetryAudioPerm = document.getElementById('btn-retry-audio-permission');
  if (btnRetryAudioPerm) {
    btnRetryAudioPerm.addEventListener('click', () => {
      grantCallMicrophoneAccess(true);
    });
  }
  const btnCloseAudioWarning = document.getElementById('btn-close-audio-warning');
  if (btnCloseAudioWarning) {
    btnCloseAudioWarning.addEventListener('click', () => {
      document.getElementById('no-audio-warning-banner')?.classList.add('hidden');
    });
  }

  setupMobileCallMenu();

  const btnReopenLocalScreen = document.getElementById('btn-stream-reopen-local');
  if (btnReopenLocalScreen) {
    btnReopenLocalScreen.addEventListener('click', (e) => {
      e.stopPropagation();
      reopenScreenTile('local');
    });
  }

  // Compartilhar Tela (Abre modal para configuração de áudio, qualidade e instruções)
  btnShareScreen.addEventListener('click', async () => {
    if (!state.webrtc || state.isAdminMonitor) return;
    if (state.webrtc.isScreenSharing) {
      await state.webrtc.stopScreenShare();
      btnShareScreen.classList.remove('active-danger');
      btnShareScreen.setAttribute('data-tooltip', 'Compartilhar Tela');
      showLayoutNotification('Transmissão de tela finalizada.');
    } else {
      const canShareScreen = !!(
        (window.electronAPI && window.electronAPI.isElectron) ||
        (navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function')
      );
      if (!canShareScreen) {
        showLayoutNotification('📱 No celular você assiste às telas compartilhadas da mesa. Para transmitir sua tela, use no PC.');
        return;
      }
      openScreenShareModal();
    }
  });

  // Sair da Sala (Botão Vermelho Discord)
  btnLeaveCall.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    leaveCall();
  };

  // Botão Convidar (abre modal com opção de copiar código e link clicável da sala)
  if (btnCopyRoomId) {
    btnCopyRoomId.addEventListener('click', () => {
      openRoomInviteModal();
    });
  }
  setupRoomInviteModal();

  // Atalhos para abrir modal de configurações e botão Fixar por cima no canto direito
  const btnOpenSettings = document.getElementById('btn-open-settings');
  if (btnOpenSettings) btnOpenSettings.onclick = () => openSettingsModal('tab-devices');
  const btnPinWindow = document.getElementById('btn-pin-window');
  if (btnPinWindow) {
    updatePinWindowButtonUI();
    btnPinWindow.onclick = (e) => {
      e.stopPropagation();
      setCallWindowPinned(!state.isWindowPinned);
    };
  }
  const btnControlSettings = document.getElementById('btn-control-settings');
  if (btnControlSettings) btnControlSettings.onclick = () => openSettingsModal('tab-devices');

  // Setinhas (▾) abrem menu rápido de dispositivos
  document.getElementById('btn-mic-arrow').onclick = (e) => {
    e.stopPropagation();
    toggleQuickDeviceMenu('mic');
  };
  document.getElementById('btn-cam-arrow').onclick = (e) => {
    e.stopPropagation();
    toggleQuickDeviceMenu('cam');
  };

  const btnOpenFilters = document.getElementById('btn-open-filters');
  if (btnOpenFilters) {
    btnOpenFilters.onclick = (e) => {
      e.stopPropagation();
      openSettingsModal('tab-filters');
    };
  }

  const btnLobbyFilters = document.getElementById('btn-lobby-filters');
  if (btnLobbyFilters) {
    btnLobbyFilters.onclick = (e) => {
      e.stopPropagation();
      openSettingsModal('tab-filters');
    };
  }
}

// ============================================================================
// DADOS DE RPG (Rolagens, Sons e Notificações)
// ============================================================================
let diceToastTimeout = null;

function displayDiceToast(message) {
  const toast = document.getElementById('dice-toast');
  const toastText = document.getElementById('dice-toast-text');
  if (!toast || !toastText) return;

  toastText.innerHTML = message;
  toast.classList.remove('hidden');

  if (diceToastTimeout) clearTimeout(diceToastTimeout);
  diceToastTimeout = setTimeout(() => {
    toast.classList.add('hidden');
  }, 4000);
}

function setupDiceRoller() {
  const dicePanel = document.getElementById('dice-roller-modal');
  const btnToggle = document.getElementById('btn-toggle-dice-panel');
  const btnQuick = document.getElementById('btn-quick-dice');
  const btnClose = document.getElementById('btn-close-dice');
  const btnDismissBottom = document.getElementById('btn-dismiss-dice-bottom');
  const resultDisplay = document.getElementById('dice-result-display');
  const btnGmMuteSound = document.getElementById('btn-gm-mute-dice-sound');
  const btnGmBlockAll = document.getElementById('btn-gm-block-dice-all');

  function refreshGmDiceControls() {
    const isMestre = state.userRole === 'mestre';
    if (btnGmMuteSound) {
      if (isMestre) {
        btnGmMuteSound.classList.remove('hidden');
        btnGmMuteSound.classList.toggle('active', state.gmDiceSoundMuted);
        btnGmMuteSound.setAttribute('title', state.gmDiceSoundMuted ? 'Som dos dados silenciado para você (Clique para reativar som)' : 'Desabilitar som dos dados para mim (Mestre)');
      } else {
        btnGmMuteSound.classList.add('hidden');
      }
    }
    if (btnGmBlockAll) {
      if (isMestre) {
        btnGmBlockAll.classList.remove('hidden');
        btnGmBlockAll.classList.toggle('active', state.diceBlockedForAll);
        btnGmBlockAll.setAttribute('title', state.diceBlockedForAll ? 'Rolagem de dados bloqueada para todos (Clique para liberar)' : 'Desabilitar rolagem de dados para todos');
      } else {
        btnGmBlockAll.classList.add('hidden');
      }
    }
    updateDiceButtonsBlockedState();
  }

  if (btnGmMuteSound) {
    btnGmMuteSound.onclick = (e) => {
      e.stopPropagation();
      state.gmDiceSoundMuted = !state.gmDiceSoundMuted;
      refreshGmDiceControls();
      showLayoutNotification(state.gmDiceSoundMuted ? '🔇 Som dos dados desativado para você (Mestre).' : '🔊 Som dos dados ativado.');
    };
  }

  if (btnGmBlockAll) {
    btnGmBlockAll.onclick = (e) => {
      e.stopPropagation();
      state.diceBlockedForAll = !state.diceBlockedForAll;
      refreshGmDiceControls();
      if (state.webrtc) {
        state.webrtc.broadcastRpgAction({
          type: 'gm-toggle-dice-rolling',
          blocked: state.diceBlockedForAll,
          gmName: state.userName
        });
      }
      showLayoutNotification(state.diceBlockedForAll ? '🚫 Rolagem de dados desabilitada para todos os jogadores.' : '🎲 Rolagem de dados liberada para todos.');
    };
  }

  function openDicePanel() {
    dicePanel.classList.remove('hidden');
    btnToggle.classList.add('active-tool');
    refreshGmDiceControls();
  }

  function closeDicePanel() {
    dicePanel.classList.add('hidden');
    btnToggle.classList.remove('active-tool');
  }

  function toggleDicePanel() {
    if (dicePanel.classList.contains('hidden')) {
      openDicePanel();
    } else {
      closeDicePanel();
    }
  }

  btnToggle.onclick = (e) => {
    e.stopPropagation();
    toggleDicePanel();
  };

  btnQuick.onclick = () => {
    rollDie(20);
  };

  if (btnClose) btnClose.onclick = closeDicePanel;
  if (btnDismissBottom) btnDismissBottom.onclick = closeDicePanel;

  // Fechar no ESC
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !dicePanel.classList.contains('hidden')) {
      closeDicePanel();
    }
  });

  dicePanel.querySelectorAll('.dice-btn').forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const sides = parseInt(btn.getAttribute('data-die'), 10);
      rollDie(sides);
    };
  });

  function rollDie(sides) {
    if (state.diceBlockedForAll && state.userRole !== 'mestre') {
      showLayoutNotification('🚫 O Mestre desabilitou a rolagem de dados para todos os jogadores.');
      displayDiceToast('🚫 A rolagem de dados foi bloqueada pelo Mestre.');
      return;
    }

    const roll = Math.floor(Math.random() * sides) + 1;
    const isCritical = (sides === 20 && roll === 20);
    const isCriticalFumble = (sides === 20 && roll === 1);

    if (!(state.userRole === 'mestre' && state.gmDiceSoundMuted)) {
      playDiceSound(isCritical);
    }
    triggerMobileHaptic('dice', { critical: isCritical });

    let criticalLabel = '';
    if (isCritical) criticalLabel = ' 🌟 ACERTO CRÍTICO!';
    else if (isCriticalFumble) criticalLabel = ' 💀 FALHA CRÍTICA!';

    resultDisplay.innerHTML = `Você rolou D${sides}: <span class="dice-result-val">${roll}</span>${criticalLabel}`;

    // Mostra toast flutuante sem forçar abertura do painel
    displayDiceToast(`<strong>Você</strong> rolou D${sides}: <span style="font-weight: 800; color: var(--accent-gold); font-size: 15px;">${roll}</span>${criticalLabel}`);

    // Notifica os outros participantes via DataChannel WebRTC
    if (state.webrtc) {
      state.webrtc.broadcastRpgAction({
        type: 'rpg-dice-roll',
        dieSides: sides,
        result: roll,
        isCritical,
        isCriticalFumble
      });
    }
  }
}

function showDiceRollNotification(data) {
  if (!data) return;
  if (!(state.userRole === 'mestre' && state.gmDiceSoundMuted)) {
    playDiceSound(data.isCritical);
  }
  triggerMobileHaptic('dice', { critical: !!data.isCritical });

  const senderName = data.senderName || getPeerDisplayNameById(data.from) || 'Aventureiro';
  let critText = '';
  if (data.isCritical) critText = ' 🌟 CRÍTICO!';
  if (data.isCriticalFumble) critText = ' 💀 FALHA CRÍTICA!';

  const resultDisplay = document.getElementById('dice-result-display');
  if (resultDisplay) {
    resultDisplay.innerHTML = `<strong>${escapeHtml(senderName)}</strong> rolou D${data.dieSides}: <span class="dice-result-val">${data.result}</span>${critText}`;
  }

  // Notificação flutuante leve e não-intrusiva (não abre o modal na tela)
  displayDiceToast(`<strong>${escapeHtml(senderName)}</strong> rolou D${data.dieSides}: <span style="font-weight: 800; color: var(--accent-gold); font-size: 15px;">${data.result}</span>${critText}`);
}

function updateDiceButtonsBlockedState() {
  const dicePanel = document.getElementById('dice-roller-modal');
  if (!dicePanel) return;
  const isBlocked = state.diceBlockedForAll && state.userRole !== 'mestre';
  dicePanel.querySelectorAll('.dice-btn').forEach(btn => {
    btn.disabled = isBlocked;
    if (isBlocked) {
      btn.classList.add('blocked');
      btn.setAttribute('title', 'Rolagem temporariamente bloqueada pelo Mestre');
    } else {
      btn.classList.remove('blocked');
      btn.removeAttribute('title');
    }
  });
  const btnQuick = document.getElementById('btn-quick-dice');
  if (btnQuick) {
    btnQuick.disabled = isBlocked;
  }
}

function showVersionMismatchModal(yourVer, roomVer) {
  const modal = document.getElementById('version-mismatch-modal');
  if (!modal) return;
  if (modal.parentElement !== document.body) {
    document.body.appendChild(modal);
  }
  const yourEl = document.getElementById('mismatch-your-version');
  const roomEl = document.getElementById('mismatch-room-version');
  if (yourEl) yourEl.textContent = `v${yourVer}`;
  if (roomEl) roomEl.textContent = `v${roomVer}`;
  modal.classList.remove('hidden');
  modal.scrollTop = 0;
  modal.querySelector('.warning-modal-box')?.scrollTo(0, 0);

  const closeMismatch = () => modal.classList.add('hidden');
  bindBackdropClose(modal, closeMismatch);

  const btnClose = document.getElementById('btn-close-version-mismatch');
  if (btnClose) {
    btnClose.onclick = closeMismatch;
  }
}

function setNoiseSuppressionMode(mode) {
  const normalized = normalizeNoiseSuppressionMode(mode);
  state.noiseSuppressionMode = normalized;
  StorageService.saveNoiseSuppressionMode(normalized);
  const sliderGroup = document.getElementById('noise-gate-slider-group');
  if (sliderGroup) {
    sliderGroup.style.display = (normalized === 'noisegate') ? 'block' : 'none';
  }
  if (lobbyHighpassFilter && lobbyAudioCtx) {
    try {
      lobbyHighpassFilter.frequency.setTargetAtTime(getLobbyEffectiveHighpassFreq(), lobbyAudioCtx.currentTime, 0.02);
    } catch (e) {}
  }
  if (!state.isInCall && lobbyStream) {
    const track = lobbyStream.getAudioTracks()[0];
    if (track && typeof track.applyConstraints === 'function') {
      track.applyConstraints({
        echoCancellation: normalized !== 'none',
        noiseSuppression: normalized === 'native',
        autoGainControl: normalized === 'noisegate'
      }).catch(() => {});
    }
  }
  if (state.webrtc) {
    state.webrtc.setNoiseSuppressionMode(normalized);
  }
  updateNoiseGateIndicator(true, 0, state.noiseGateThreshold);
  const quickMicMenu = document.getElementById('quick-mic-menu');
  if (quickMicMenu && !quickMicMenu.classList.contains('hidden')) {
    renderQuickMicMenuContent(quickMicMenu);
  }
  const modeRadio = document.querySelector(`input[name="noise-suppression-mode"][value="${normalized}"]`);
  if (modeRadio) modeRadio.checked = true;
  showLayoutNotification(`Supressor de ruído alterado para: ${normalized === 'native' ? 'Supressor de ruído' : normalized === 'noisegate' ? 'Portão de ruído (Noise Gate)' : 'Microfone aberto'}`);
}

// ============================================================================
// MODAL DE CONFIGURAÇÕES (ICE / STUN / TURN / FIREBASE)
// ============================================================================
function bindBackdropClose(modalEl, closeFn) {
  if (!modalEl || typeof closeFn !== 'function' || modalEl.dataset.backdropBound === 'true') return;
  modalEl.dataset.backdropBound = 'true';
  let pointerDownOnBackdrop = false;
  modalEl.addEventListener('pointerdown', (e) => {
    pointerDownOnBackdrop = (e.target === modalEl);
  });
  modalEl.addEventListener('click', (e) => {
    if (pointerDownOnBackdrop && e.target === modalEl) {
      closeFn();
    }
    pointerDownOnBackdrop = false;
  });
}

function setupTileContextMenu() {
  const grid = document.getElementById('video-grid');
  if (!grid || grid.dataset.ctxMenuBound === 'true') return;
  grid.dataset.ctxMenuBound = 'true';

  let menu = document.getElementById('tile-context-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'tile-context-menu';
    menu.className = 'tile-context-menu hidden';
    menu.setAttribute('role', 'menu');
    document.body.appendChild(menu);
  }

  const closeMenu = () => menu.classList.add('hidden');

  const addActionItem = (label, onClick, variant = '') => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `tile-ctx-item${variant ? ` ${variant}` : ''}`;
    btn.textContent = label;
    btn.onclick = (e) => {
      e.stopPropagation();
      closeMenu();
      onClick();
    };
    menu.appendChild(btn);
  };

  const addDivider = () => {
    const div = document.createElement('div');
    div.className = 'tile-ctx-divider';
    menu.appendChild(div);
  };

  const addVolumeControl = (titleText, initialVol, onInput) => {
    const box = document.createElement('div');
    box.className = 'tile-ctx-volume-box';

    const row = document.createElement('div');
    row.className = 'tile-ctx-volume-row';
    const labelSpan = document.createElement('span');
    labelSpan.textContent = titleText;
    const valSpan = document.createElement('span');
    valSpan.className = 'tile-ctx-volume-val';
    valSpan.textContent = `${initialVol}%`;
    row.appendChild(labelSpan);
    row.appendChild(valSpan);

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'tile-volume-slider';
    slider.min = '0';
    slider.max = '200';
    slider.step = '5';
    slider.value = String(initialVol);
    slider.onclick = (e) => e.stopPropagation();
    slider.oninput = (e) => {
      const nextVal = Math.max(0, Math.min(200, parseInt(e.target.value, 10) || 0));
      valSpan.textContent = `${nextVal}%`;
      onInput(nextVal);
    };

    box.appendChild(row);
    box.appendChild(slider);
    menu.appendChild(box);
  };

  const addCameraFilterItem = () => {
    addActionItem(
      state.hideCamerasOff ? '👥 Mostrar Todas as Câmeras' : '📷 Mostrar Somente Câmeras Ligadas',
      () => toggleHideCamerasOff()
    );
  };

  grid.addEventListener('contextmenu', (e) => {
    const tile = e.target.closest('.video-tile');
    if (!tile || tile.classList.contains('empty-slot') || tile.classList.contains('observer-hidden')) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    // Fecha outros popovers antes de abrir o menu de contexto
    document.querySelectorAll('.tile-volume-popover:not(.hidden)').forEach(p => p.classList.add('hidden'));
    document.getElementById('quick-mic-menu')?.classList.add('hidden');
    document.getElementById('quick-cam-menu')?.classList.add('hidden');
    document.getElementById('layout-dropdown-menu')?.classList.add('hidden');
    document.getElementById('whisper-popover')?.classList.add('hidden');

    menu.innerHTML = '';

    const tileId = tile.id || '';
    const isLocalTile = (tileId === 'tile-local');
    const isScreenTile = (tileId.startsWith('tile-') && tileId.endsWith('-screen'));

    const header = document.createElement('div');
    header.className = 'tile-ctx-header';

    if (isLocalTile) {
      header.textContent = `👤 Você (${state.userName})`;
      menu.appendChild(header);
      addDivider();

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'tile-ctx-item';
      renameBtn.textContent = '✏️ Alterar Meu Nome';
      renameBtn.onclick = (ev) => {
        ev.stopPropagation();
        menu.innerHTML = '';

        const editHeader = document.createElement('div');
        editHeader.className = 'tile-ctx-header';
        editHeader.textContent = '✏️ Alterar Meu Nome';
        menu.appendChild(editHeader);
        addDivider();

        const box = document.createElement('div');
        box.className = 'tile-ctx-rename-box';
        box.onclick = (e2) => e2.stopPropagation();

        const labelEl = document.createElement('label');
        labelEl.className = 'tile-ctx-rename-label';
        labelEl.textContent = 'Nome na chamada (visível para todos)';

        const inputEl = document.createElement('input');
        inputEl.type = 'text';
        inputEl.className = 'tile-ctx-rename-input';
        inputEl.maxLength = 32;
        inputEl.value = state.userName || '';
        inputEl.placeholder = 'Digite seu nome...';
        inputEl.onclick = (e2) => e2.stopPropagation();

        const actionsEl = document.createElement('div');
        actionsEl.className = 'tile-ctx-rename-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'tile-ctx-rename-btn cancel';
        cancelBtn.textContent = 'Cancelar';
        cancelBtn.onclick = (e2) => {
          e2.stopPropagation();
          closeMenu();
        };

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'tile-ctx-rename-btn save';
        saveBtn.textContent = 'Salvar';

        const submitRename = () => {
          const saved = renameSelfDisplayName(inputEl.value);
          if (!saved) {
            showLayoutNotification('⚠️ Digite um nome válido.', 3000);
            inputEl.focus();
            return;
          }
          closeMenu();
          showLayoutNotification(`✅ Nome alterado para "${saved}" na chamada.`);
        };

        saveBtn.onclick = (e2) => {
          e2.stopPropagation();
          submitRename();
        };

        inputEl.addEventListener('keydown', (e2) => {
          e2.stopPropagation();
          if (e2.key === 'Enter') {
            e2.preventDefault();
            submitRename();
          } else if (e2.key === 'Escape') {
            e2.preventDefault();
            closeMenu();
          }
        });

        actionsEl.appendChild(cancelBtn);
        actionsEl.appendChild(saveBtn);
        box.appendChild(labelEl);
        box.appendChild(inputEl);
        box.appendChild(actionsEl);
        menu.appendChild(box);

        setTimeout(() => {
          inputEl.focus();
          inputEl.select();
        }, 15);
      };
      menu.appendChild(renameBtn);

      addActionItem(
        state.isAudioMuted ? '🎙️ Desmutar meu Microfone' : '🔇 Mutar meu Microfone',
        () => toggleMute()
      );
      addActionItem(
        state.isVideoOff ? '📷 Ligar Câmera' : '📷 Desligar Câmera',
        async () => {
          if (!state.webrtc) return;
          try {
            state.isVideoOff = await state.webrtc.toggleVideo();
            updateCamUI();
            updateAvatarVisuals();
          } catch (err) {
            console.error('[WebRTC] Erro ao alternar câmera pelo menu:', err);
            recordUserTelemetryLog({
              level: 'error',
              category: 'camera',
              message: `Erro ao alternar câmera pelo menu: ${err?.message || err}`,
              details: err?.stack || null,
              immediate: true
            });
            showLayoutNotification('⚠️ Ocorreu um erro ao tentar abrir/fechar a câmera.', 4500);
          }
        }
      );
      addActionItem(
        state.isDeafened ? '🎧 Reativar Áudio Recebido' : '🔇 Ensurdecer Chamada',
        () => toggleDeafen()
      );
      if (state.webrtc?.isScreenSharing && state.webrtc?.screenStream && !document.getElementById('tile-local-screen')) {
        addActionItem('👁️ Abrir Minha Transmissão', () => reopenScreenTile('local'));
      }
      if (canControlRoomStage() && !state.isObserver && !state.isAdminMonitor && state.webrtc?.myPeerId) {
        const myPeerId = state.webrtc.myPeerId;
        const isMySpotlight = state.currentRoomStage?.peerId === myPeerId && state.currentRoomStage?.mode === 'spotlight';
        const isMyStage = state.currentRoomStage?.peerId === myPeerId && state.currentRoomStage?.mode === 'stage';
        addDivider();
        addActionItem(
          isMySpotlight ? '✨ Tirar do Destaque' : '✨ Colocar em Destaque',
          () => toggleRoomStageForTarget(myPeerId, { accountUid: state.authUser?.uid || null }, state.userName, 'spotlight'),
          'is-spotlight'
        );
        addActionItem(
          isMyStage ? '🎤 Tirar do Palco' : '🎤 Colocar no Palco',
          () => toggleRoomStageForTarget(myPeerId, { accountUid: state.authUser?.uid || null }, state.userName, 'stage'),
          'is-stage'
        );
        if (state.currentRoomStage?.peerId) {
          addActionItem(
            state.currentRoomStage?.title ? '🏷️ Editar Título do Palco...' : '🏷️ Definir Título do Palco...',
            () => openInlineStageTitleEditor(),
            'is-stage'
          );
        }
        addActionItem(
          state.audienceMuteMeta?.active ? '🔊 Liberar Microfones da Plateia' : '🔇 Silenciar Plateia (Evento)',
          () => toggleRoomAudienceMute(),
          'is-audience-mute'
        );
      } else if (canControlRoomStage()) {
        addDivider();
        addActionItem(
          state.audienceMuteMeta?.active ? '🔊 Liberar Microfones da Plateia' : '🔇 Silenciar Plateia (Evento)',
          () => toggleRoomAudienceMute(),
          'is-audience-mute'
        );
      }
      addDivider();
      addCameraFilterItem();
      addActionItem('🎭 Câmera e Filtros...', () => openSettingsModal('tab-filters'));
      addActionItem(
        isTileInFullscreen(tile) ? '🗗 Sair da Tela Cheia' : '⛶ Tela Cheia',
        () => toggleTileFullscreen(tile)
      );
    } else if (isScreenTile) {
      const peerId = tileId.slice(5, -7);
      const totalScreens = grid.querySelectorAll('.video-tile.screen-share, .video-tile.is-screen-sharing').length;
      if (peerId === 'local') {
        header.textContent = '🖥️ Sua Transmissão de Tela';
        menu.appendChild(header);
        if (totalScreens > 1) {
          addDivider();
          addActionItem(
            focusedScreenTileId === tileId ? '⊞ Ver Todas as Transmissões' : '📌 Focar esta Transmissão',
            () => toggleScreenTileFocus(tileId)
          );
        }
        addDivider();
        addActionItem('⏹️ Encerrar Transmissão', async () => {
          if (state.webrtc && state.webrtc.isScreenSharing) {
            await state.webrtc.stopScreenShare();
            const btnShare = document.getElementById('btn-share-screen');
            if (btnShare) {
              btnShare.classList.remove('active-danger');
              btnShare.setAttribute('data-tooltip', 'Compartilhar Tela');
            }
            showLayoutNotification('Transmissão de tela finalizada.');
          }
        }, 'is-danger');
        addCameraFilterItem();
        addActionItem(
          isTileInFullscreen(tile) ? '🗗 Sair da Tela Cheia' : '⛶ Tela Cheia',
          () => toggleTileFullscreen(tile)
        );
      } else {
        const peerInfo = state.webrtc?.peers?.get(peerId)?.peerInfo || peerTileCache.get(peerId) || {};
        const name = getPeerDisplayNameById(peerId) || 'Aventureiro';
        const curVol = state.peerVolumes[`${peerId}-screen`] !== undefined ? state.peerVolumes[`${peerId}-screen`] : 100;

        header.textContent = `🖥️ Tela de ${name}`;
        menu.appendChild(header);
        addVolumeControl('Volume da Tela', curVol, (nextVal) => setScreenVolume(peerId, nextVal));
        addActionItem(
          state.localStreamMutes[peerId] ? '🔊 Desmutar Som da Tela' : '🔇 Mutar Som da Tela para Mim',
          () => toggleLocalStreamMute(peerId, peerInfo)
        );
        if (totalScreens > 1) {
          addActionItem(
            focusedScreenTileId === tileId ? '⊞ Ver Todas as Transmissões' : '📌 Focar esta Transmissão',
            () => toggleScreenTileFocus(tileId)
          );
        }
        addDivider();
        addCameraFilterItem();
        addActionItem('❌ Fechar Transmissão para Mim', () => {
          removeScreenTile(peerId, { userClosed: true });
          showLayoutNotification('🖥️ Transmissão fechada. Clique em "Ver Tela" no participante para reabrir.');
        }, 'is-danger');
        addActionItem(
          isTileInFullscreen(tile) ? '🗗 Sair da Tela Cheia' : '⛶ Tela Cheia',
          () => toggleTileFullscreen(tile)
        );
      }
    } else if (tileId.startsWith('tile-')) {
      const peerId = tileId.slice(5);
      const peerInfo = state.webrtc?.peers?.get(peerId)?.peerInfo || peerTileCache.get(peerId) || {};
      const name = getPeerDisplayNameById(peerId) || 'Aventureiro';
      const curVol = state.peerVolumes[peerId] !== undefined ? state.peerVolumes[peerId] : 100;

      const targetIsOwner = isPeerPermanentRoomOwner(peerInfo, state.currentRoomMeta);
      const targetIsMod = isPeerPermanentRoomModerator(peerInfo, state.currentRoomMeta);
      const isMyPermOwner = isPermanentRoomOwner(state.currentRoomMeta);
      const isMyPermMod = isPermanentRoomModerator(state.currentRoomMeta);
      const roleSuffix = targetIsOwner ? ' • 👑 Dono' : (peerInfo.isAdmin ? ' • ⭐ Admin' : (targetIsMod ? ' • 🛡️ Mod' : ''));

      header.textContent = `👤 ${name}${roleSuffix}`;
      menu.appendChild(header);
      addVolumeControl('Volume do Usuário', curVol, (nextVal) => setPeerVolume(peerId, nextVal));

      addActionItem(
        curVol === 0 ? '🔊 Desmutar para Mim' : '🔇 Mutar para Mim',
        () => {
          if (curVol > 0) {
            preLocalMuteVolumes.set(peerId, curVol);
            setPeerVolume(peerId, 0);
            showLayoutNotification(`🔇 ${escapeHtml(name)} mutado apenas para você.`);
          } else {
            const restore = preLocalMuteVolumes.get(peerId) || 100;
            setPeerVolume(peerId, restore);
            showLayoutNotification(`🔊 ${escapeHtml(name)} desmutado (${restore}%).`);
          }
        }
      );

      if (peerInfo.isScreenSharing || document.getElementById(`tile-${peerId}-screen`)) {
        if (!document.getElementById(`tile-${peerId}-screen`)) {
          addActionItem('👁️ Abrir Transmissão de Tela', () => reopenScreenTile(peerId));
        }
        addActionItem(
          state.localStreamMutes[peerId] ? '🔊 Desmutar Transmissão' : '🔇 Mutar Transmissão para Mim',
          () => toggleLocalStreamMute(peerId, peerInfo)
        );
      }

      if (state.userRole === 'mestre' && !state.isAdminMonitor && !state.isObserver) {
        const gmBtn = document.getElementById(`btn-gm-mute-${peerId}`);
        const isGmMuted = !!(gmBtn && gmBtn.classList.contains('is-muted'));
        addDivider();
        addActionItem(
          isGmMuted ? '👑 Permitir Voz (Mestre)' : '👑 Silenciar Jogador (Mestre)',
          () => toggleGmMutePlayer(peerId, peerInfo),
          'is-gm'
        );
      }

      if (canControlRoomStage()) {
        const isTargetSpotlight = state.currentRoomStage?.peerId === peerId && state.currentRoomStage?.mode === 'spotlight';
        const isTargetStage = state.currentRoomStage?.peerId === peerId && state.currentRoomStage?.mode === 'stage';
        addDivider();
        addActionItem(
          isTargetSpotlight ? '✨ Tirar do Destaque' : '✨ Colocar em Destaque',
          () => toggleRoomStageForTarget(peerId, peerInfo, name, 'spotlight'),
          'is-spotlight'
        );
        addActionItem(
          isTargetStage ? '🎤 Tirar do Palco' : '🎤 Colocar no Palco',
          () => toggleRoomStageForTarget(peerId, peerInfo, name, 'stage'),
          'is-stage'
        );
        if (state.currentRoomStage?.peerId === peerId) {
          addActionItem(
            state.currentRoomStage?.title ? '🏷️ Editar Título do Palco...' : '🏷️ Definir Título do Palco...',
            () => openInlineStageTitleEditor(),
            'is-stage'
          );
        }
        addActionItem(
          state.audienceMuteMeta?.active ? '🔊 Liberar Microfones da Plateia' : '🔇 Silenciar Plateia (Evento)',
          () => toggleRoomAudienceMute(),
          'is-audience-mute'
        );
      }

      // Moderação da sala permanente (Dono delega poder de expulsar; Dono nunca pode ser expulso) + Admin
      const canManageModerator = isMyPermOwner && peerInfo.accountUid && !targetIsOwner && peerInfo.accountUid !== state.authUser?.uid;
      const canKickTarget = !targetIsOwner && (state.isAdmin || (state.currentRoomMeta?.isPermanent && (isMyPermOwner || isMyPermMod)));
      if (canManageModerator || canKickTarget) {
        addDivider();
        if (canManageModerator) {
          addActionItem(
            targetIsMod ? '🛡️ Remover Poder de Expulsar' : '🛡️ Dar Poder de Expulsar',
            () => togglePermanentModeratorRole(peerId, peerInfo, name, !targetIsMod),
            'is-gm'
          );
        }
        if (canKickTarget) {
          addActionItem(
            '🚫 Expulsar da Chamada',
            () => kickPeerFromCurrentRoom(peerId, peerInfo, name),
            'is-danger'
          );
        }
      }

      if (StorageService.hasActiveAccount() && state.usernameLocked && peerInfo.accountUid && peerInfo.accountUid !== state.authUser?.uid) {
        addDivider();
        if (state.friendUidSet.has(peerInfo.accountUid)) {
          addActionItem('✅ Já é seu amigo', () => {
            showLayoutNotification(`🤝 ${name} já está na sua lista de amigos.`);
          });
        } else if ((state.incomingRequests || []).some(r => r.fromUid === peerInfo.accountUid)) {
          const reqObj = state.incomingRequests.find(r => r.fromUid === peerInfo.accountUid);
          addActionItem('🤝 Aceitar Amizade', async () => {
            await acceptFriendRequest(state.authUser, getMySocialProfile(), reqObj).catch(() => {});
            showLayoutNotification(`🤝 ${name} agora é seu amigo!`);
          });
        } else if (state.outgoingRequests && state.outgoingRequests[peerInfo.accountUid]) {
          addActionItem('⏳ Pedido de Amizade Enviado', () => {
            showLayoutNotification(`⏳ Solicitação para ${name} ainda está pendente.`);
          });
        } else {
          const targetHandle = peerInfo.accountUsername || peerInfo.accountHandle || '';
          addActionItem(
            targetHandle ? `➕ Adicionar Amigo (@${targetHandle})` : '➕ Adicionar Amigo',
            async () => {
              try {
                await sendFriendRequest(state.authUser, getMySocialProfile(), {
                  uid: peerInfo.accountUid,
                  username: peerInfo.accountUsername || peerInfo.accountHandle || name,
                  handle: peerInfo.accountHandle || normalizeUsernameHandle(peerInfo.accountUsername || name),
                  nickname: name
                });
                showLayoutNotification(`👋 Pedido de amizade enviado para ${name}!`);
              } catch (err) {
                showLayoutNotification(`❌ ${err?.message || 'Não foi possível adicionar amigo.'}`);
              }
            }
          );
        }
      }

      addDivider();
      addCameraFilterItem();
      addActionItem(
        isTileInFullscreen(tile) ? '🗗 Sair da Tela Cheia' : '⛶ Tela Cheia',
        () => toggleTileFullscreen(tile)
      );
    } else {
      return;
    }

    // Posiciona próximo ao ponteiro respeitando as bordas da janela
    menu.style.left = '0px';
    menu.style.top = '0px';
    menu.classList.remove('hidden');
    const rect = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - rect.height - 8));
    menu.style.left = `${Math.round(x)}px`;
    menu.style.top = `${Math.round(y)}px`;
  });

  grid.closest('.video-grid-container')?.addEventListener('scroll', closeMenu, { passive: true });
  window.addEventListener('resize', closeMenu);
}

function setupGlobalDismissHandlers() {
  if (window.__globalDismissHandlersBound) return;
  window.__globalDismissHandlersBound = true;

  const closeTransientPopovers = () => {
    document.querySelectorAll('.tile-volume-popover:not(.hidden)').forEach((pop) => {
      pop.classList.add('hidden');
    });
    document.getElementById('layout-dropdown-menu')?.classList.add('hidden');
    document.getElementById('whisper-popover')?.classList.add('hidden');
    document.getElementById('quick-mic-menu')?.classList.add('hidden');
    document.getElementById('quick-cam-menu')?.classList.add('hidden');
    document.getElementById('tile-context-menu')?.classList.add('hidden');
    document.getElementById('mobile-call-menu')?.classList.add('hidden');
    document.getElementById('btn-mobile-menu')?.setAttribute('aria-expanded', 'false');
  };

  // Capture phase garante que cliques em outros botões com stopPropagation() ainda fechem menus/popovers abertos
  document.addEventListener('pointerdown', (e) => {
    const target = e.target;
    if (!target || !target.closest) return;

    // 0. Menu hambúrguer mobile
    const mobileMenu = document.getElementById('mobile-call-menu');
    const btnMobileMenu = document.getElementById('btn-mobile-menu');
    if (mobileMenu && !mobileMenu.classList.contains('hidden')) {
      if (!mobileMenu.contains(target) && (!btnMobileMenu || !btnMobileMenu.contains(target))) {
        mobileMenu.classList.add('hidden');
        btnMobileMenu?.setAttribute('aria-expanded', 'false');
      }
    }

    // 1. Popovers de volume (participantes e transmissões de tela)
    document.querySelectorAll('.tile-volume-popover:not(.hidden)').forEach((pop) => {
      const wrapper = pop.closest('.tile-volume-wrapper');
      if (!wrapper || !wrapper.contains(target)) {
        pop.classList.add('hidden');
      }
    });

    // 2. Menu suspenso de Layout
    const layoutDropdown = document.getElementById('layout-dropdown-menu');
    const btnLayout = document.getElementById('btn-toggle-layout-menu');
    if (layoutDropdown && !layoutDropdown.classList.contains('hidden')) {
      if (!layoutDropdown.contains(target) && (!btnLayout || !btnLayout.contains(target))) {
        layoutDropdown.classList.add('hidden');
      }
    }

    // 3. Painel de Rolagem de Dados
    const dicePanel = document.getElementById('dice-roller-modal');
    const btnDice = document.getElementById('btn-toggle-dice-panel');
    if (dicePanel && !dicePanel.classList.contains('hidden')) {
      if (!dicePanel.contains(target) && (!btnDice || !btnDice.contains(target))) {
        dicePanel.classList.add('hidden');
        if (btnDice) btnDice.classList.remove('active-tool');
      }
    }

    // 4. Popover de Sussurro (Observadores)
    const whisperPop = document.getElementById('whisper-popover');
    const btnWhisper = document.getElementById('btn-whisper');
    if (whisperPop && !whisperPop.classList.contains('hidden')) {
      if (!whisperPop.contains(target) && (!btnWhisper || !btnWhisper.contains(target))) {
        whisperPop.classList.add('hidden');
      }
    }

    // 5. Menus rápidos de Microfone e Câmera (setinha ▾)
    const quickMic = document.getElementById('quick-mic-menu');
    const btnMicArrow = document.getElementById('btn-mic-arrow');
    if (quickMic && !quickMic.classList.contains('hidden')) {
      if (!quickMic.contains(target) && (!btnMicArrow || !btnMicArrow.contains(target))) {
        quickMic.classList.add('hidden');
      }
    }

    const quickCam = document.getElementById('quick-cam-menu');
    const btnCamArrow = document.getElementById('btn-cam-arrow');
    if (quickCam && !quickCam.classList.contains('hidden')) {
      if (!quickCam.contains(target) && (!btnCamArrow || !btnCamArrow.contains(target))) {
        quickCam.classList.add('hidden');
      }
    }

    // 6. Menu de contexto (botão direito) nos cards
    const ctxMenu = document.getElementById('tile-context-menu');
    if (ctxMenu && !ctxMenu.classList.contains('hidden')) {
      if (!ctxMenu.contains(target)) {
        ctxMenu.classList.add('hidden');
      }
    }
  }, true);

  window.addEventListener('blur', closeTransientPopovers);

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (document.body.classList.contains('has-css-fullscreen-tile')) {
      exitCssFullscreen();
      syncFullscreenButtonsState();
    }
    closeTransientPopovers();
    ['app-update-ready-modal', 'app-install-ready-modal', 'pwa-install-guide-modal', 'version-mismatch-modal'].forEach((id) => {
      document.getElementById(id)?.classList.add('hidden');
    });
  });

  // Evita que o Electron abra um arquivo solto fora do chat da chamada
  document.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) e.preventDefault();
  });
  document.addEventListener('drop', (e) => {
    if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) e.preventDefault();
  });
}

function hasVerifiedAdminAccess() {
  return !!(state.isAdmin && state.authUser && state.authUser.uid);
}

let adminDevToolsRetryTimer = null;

async function syncAdminDevToolsAccessWithDesktop(user = null, { forceRefresh = false, retryOnFail = true } = {}) {
  const api = window.electronAPI;
  if (!api || typeof api.syncAdminDevToolsAccess !== 'function') return { allowed: false };
  if (adminDevToolsRetryTimer) {
    clearTimeout(adminDevToolsRetryTimer);
    adminDevToolsRetryTimer = null;
  }
  try {
    if (!user || !user.uid || !state.isAdmin) {
      return await api.syncAdminDevToolsAccess({ idToken: null, uid: null, dbUrl: getFirebaseDbUrl() });
    }
    const idToken = forceRefresh
      ? await user.getIdToken(true).catch(() => user.getIdToken())
      : await user.getIdToken();
    const res = await api.syncAdminDevToolsAccess({
      idToken,
      uid: user.uid,
      dbUrl: getFirebaseDbUrl()
    });
    if (!res?.allowed && res?.tokenExpired && !forceRefresh && state.authUser?.uid === user.uid && state.isAdmin) {
      return await syncAdminDevToolsAccessWithDesktop(user, { forceRefresh: true, retryOnFail: false });
    }
    if (!res?.allowed && retryOnFail && state.authUser?.uid === user.uid && state.isAdmin) {
      adminDevToolsRetryTimer = setTimeout(() => {
        adminDevToolsRetryTimer = null;
        if (state.authUser?.uid === user.uid && state.isAdmin) {
          syncAdminDevToolsAccessWithDesktop(state.authUser, { forceRefresh: true, retryOnFail: false }).catch(() => {});
        }
      }, 2000);
    }
    return res || { allowed: false };
  } catch (e) {
    return { allowed: false };
  }
}

function setupBrowserConsoleLockdown() {
  if (window.__browserConsoleLockdownBound) return;
  window.__browserConsoleLockdownBound = true;

  if (window.electronAPI && typeof window.electronAPI.onAdminDevToolsShortcutRequested === 'function') {
    window.electronAPI.onAdminDevToolsShortcutRequested(async () => {
      if (!hasVerifiedAdminAccess()) return;
      try {
        const user = state.authUser;
        const idToken = await user.getIdToken(true).catch(() => user.getIdToken());
        if (typeof window.electronAPI.toggleAdminDevTools === 'function') {
          await window.electronAPI.toggleAdminDevTools({
            idToken,
            uid: user.uid,
            dbUrl: getFirebaseDbUrl()
          });
        } else if (typeof window.electronAPI.syncAdminDevToolsAccess === 'function') {
          await window.electronAPI.syncAdminDevToolsAccess({
            idToken,
            uid: user.uid,
            dbUrl: getFirebaseDbUrl()
          });
        }
      } catch (e) {}
    });
  }

  // Bloqueia console, DevTools, inspetor e menus do navegador para usuários comuns e visitantes
  window.addEventListener('keydown', (e) => {
    if (hasVerifiedAdminAccess()) return;
    if (state.isRecordingHotkey) return;

    const key = String(e.key || '').toLowerCase();
    const code = String(e.code || '').toLowerCase();
    const ctrlOrMeta = !!(e.ctrlKey || e.metaKey);
    const shift = !!e.shiftKey;
    const alt = !!e.altKey;

    // Preserva Ctrl+Shift+M (desbloqueio de Mestre / GM)
    if (ctrlOrMeta && shift && (key === 'm' || code === 'keym')) return;

    const isBlockedShortcut =
      key === 'f12' ||
      code === 'f12' ||
      (ctrlOrMeta && shift && (['i', 'j', 'c', 'k', 'e', 's', 'p'].includes(key) || ['keyi', 'keyj', 'keyc', 'keyk', 'keye', 'keys', 'keyp'].includes(code))) ||
      (ctrlOrMeta && alt && (['i', 'j', 'c', 'k', 'u'].includes(key) || ['keyi', 'keyj', 'keyc', 'keyk', 'keyu'].includes(code))) ||
      (ctrlOrMeta && !shift && !alt && ['u', 's', 'p', 'h', 'j', 'd', 'o'].includes(key));

    if (isBlockedShortcut) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  // Bloqueia menu de contexto padrão ("Inspecionar") para não-admins, mantendo o menu dos participantes (.video-tile)
  document.addEventListener('contextmenu', (e) => {
    if (hasVerifiedAdminAccess()) return;
    const target = e.target;
    const tile = target && target.closest ? target.closest('.video-tile') : null;
    if (tile && !tile.classList.contains('empty-slot') && !tile.classList.contains('observer-hidden')) {
      return;
    }
    e.preventDefault();
  }, true);
}

let pendingDuplicateCallRequest = null;

function normalizeRoomIdForSignaling(roomId) {
  return String(roomId || '').trim().toLowerCase().replace(/[\.#$\[\]\/]/g, '-').replace(/\s+/g, '-');
}

function openDuplicateSessionCallModal({ rawRoomId, normalizedRoomId, options, duplicatePeers }) {
  const modal = document.getElementById('duplicate-session-call-modal');
  if (!modal) {
    startCall(rawRoomId, { ...options, forceTakeover: true });
    return;
  }
  const roomLabelEl = document.getElementById('duplicate-session-room-label');
  const descEl = document.getElementById('duplicate-session-desc');
  const displayRoom = String(options?.roomName || normalizedRoomId || rawRoomId || '').trim();
  if (roomLabelEl) {
    roomLabelEl.textContent = displayRoom;
  }
  if (descEl) {
    descEl.textContent = 'Sua conta já está conectada nesta chamada em outro dispositivo. Se você prosseguir, o outro dispositivo será desconectado da sala.';
  }
  pendingDuplicateCallRequest = {
    rawRoomId,
    normalizedRoomId,
    options: options || {},
    duplicatePeers: Array.isArray(duplicatePeers) ? duplicatePeers : []
  };
  modal.classList.remove('hidden');
}

function cancelDuplicateSessionCallModal() {
  pendingDuplicateCallRequest = null;
  document.getElementById('duplicate-session-call-modal')?.classList.add('hidden');
  if (!state.isInCall && !document.getElementById('call-screen')?.classList.contains('hidden')) {
    showUserHomeScreen();
  }
}

async function confirmDuplicateSessionCallTakeover() {
  const req = pendingDuplicateCallRequest;
  if (!req) {
    document.getElementById('duplicate-session-call-modal')?.classList.add('hidden');
    return;
  }
  const btnConfirm = document.getElementById('btn-confirm-duplicate-session-takeover');
  if (btnConfirm) {
    btnConfirm.disabled = true;
    btnConfirm.textContent = 'Desconectando outro dispositivo...';
  }
  try {
    await sendRoomSessionTakeover(
      req.normalizedRoomId,
      state.authUser,
      req.duplicatePeers,
      APP_SESSION_ID
    );
  } catch (e) {
    // Segue com a entrada mesmo se a limpeza prévia falhar por oscilação momentânea
  } finally {
    if (btnConfirm) {
      btnConfirm.disabled = false;
      btnConfirm.textContent = 'Prosseguir e Desconectar Outro';
    }
  }
  pendingDuplicateCallRequest = null;
  document.getElementById('duplicate-session-call-modal')?.classList.add('hidden');
  startCall(req.rawRoomId, { ...req.options, forceTakeover: true });
}

function setupDuplicateSessionCallModal() {
  const modal = document.getElementById('duplicate-session-call-modal');
  const btnConfirm = document.getElementById('btn-confirm-duplicate-session-takeover');
  const btnCancel = document.getElementById('btn-cancel-duplicate-session-takeover');
  if (!modal) return;
  if (btnConfirm) btnConfirm.addEventListener('click', confirmDuplicateSessionCallTakeover);
  if (btnCancel) btnCancel.addEventListener('click', cancelDuplicateSessionCallModal);
  bindBackdropClose(modal, cancelDuplicateSessionCallModal);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
      cancelDuplicateSessionCallModal();
    }
  });
}

function setupSettingsModal() {
  const modal = document.getElementById('settings-modal');
  const btnClose = document.getElementById('btn-close-settings-modal');
  const settingsWindow = modal.querySelector('.settings-window');
  const navItems = modal.querySelectorAll('.settings-nav-item');
  const tabPanes = modal.querySelectorAll('.settings-tab-pane');

  btnClose.onclick = closeSettingsModal;
  bindBackdropClose(modal, closeSettingsModal);

  settingsWindow?.classList.add('is-fullscreen');

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
      closeSettingsModal();
    }

    // Atalho secreto Ctrl+Shift+C para desocultar a aba de Rede e Conexão caso necessário
    if (e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c' || e.code === 'KeyC')) {
      e.preventDefault();
      const navTabIce = document.getElementById('nav-tab-ice');
      if (navTabIce) {
        const isHidden = window.getComputedStyle(navTabIce).display === 'none' || navTabIce.style.display === 'none';
        if (isHidden) {
          navTabIce.style.display = 'flex';
          openSettingsModal('tab-ice');
          showLayoutNotification('Aba "Rede e Conexão" desocultada');
        } else {
          navTabIce.style.display = 'none';
          openSettingsModal('tab-devices');
          showLayoutNotification('Aba "Rede e Conexão" ocultada');
        }
      }
    }
  });

  navItems.forEach(nav => {
    nav.addEventListener('click', () => {
      const tabId = nav.getAttribute('data-tab');
      navItems.forEach(n => n.classList.remove('active'));
      tabPanes.forEach(p => p.classList.remove('active'));
      nav.classList.add('active');
      document.getElementById(tabId).classList.add('active');

      if (tabId !== 'tab-devices' && !state.isInCall) {
        stopLobbyPreview();
      } else if (tabId === 'tab-devices' && !state.isInCall && !lobbyStream) {
        initLobbyPreview(false).then(() => enumerateDevices()).catch(() => {});
      }

      if (tabId !== 'tab-filters' && typeof window.__stopSettingsCamPreview === 'function') {
        window.__stopSettingsCamPreview();
      } else if (tabId === 'tab-filters') {
        window.__ensureCustomAssetsLoaded?.();
        const hasActiveCam = (lobbyStream && lobbyStream.getVideoTracks().some(t => t.readyState === 'live')) ||
                             (state.webrtc && !state.isVideoOff);
        if (hasActiveCam && typeof window.__startSettingsCamPreview === 'function') {
          setTimeout(() => window.__startSettingsCamPreview(), 80);
        }
      }
    });
  });

  // Espelho de vídeo
  const checkMirror = document.getElementById('settings-check-mirror');
  const previewContainer = document.getElementById('filters-camera-preview-container');
  if (previewContainer) {
    previewContainer.classList.toggle('no-mirror', !state.mirrorLocalVideo);
  }
  if (checkMirror) {
    checkMirror.checked = state.mirrorLocalVideo;
    checkMirror.onchange = (e) => {
      state.mirrorLocalVideo = e.target.checked;
      StorageService.savePreference('tavern_mirror_video', state.mirrorLocalVideo);
      const localTile = document.getElementById('tile-local');
      if (localTile) {
        localTile.classList.toggle('local-tile', state.mirrorLocalVideo);
      }
      if (previewContainer) {
        previewContainer.classList.toggle('no-mirror', !state.mirrorLocalVideo);
      }
    };
  }

  // Sons de feedback do microfone e Push to Talk (sincronizado entre Geral e Voz)
  const checkSoundFeedback = document.getElementById('settings-check-sound-feedback');
  const toggleGeneralSound = document.getElementById('toggle-general-sound');
  const syncSoundFeedbackSetting = (enabled) => {
    state.soundFeedbackEnabled = !!enabled;
    StorageService.saveSoundFeedback(state.soundFeedbackEnabled);
    if (checkSoundFeedback) checkSoundFeedback.checked = state.soundFeedbackEnabled;
    if (toggleGeneralSound) toggleGeneralSound.checked = state.soundFeedbackEnabled;
    if (state.soundFeedbackEnabled) {
      playMicFeedbackSound('unmute');
    }
  };
  if (checkSoundFeedback) {
    checkSoundFeedback.checked = state.soundFeedbackEnabled;
    checkSoundFeedback.onchange = (e) => syncSoundFeedbackSetting(e.target.checked);
  }
  if (toggleGeneralSound) {
    toggleGeneralSound.checked = state.soundFeedbackEnabled;
    toggleGeneralSound.onchange = (e) => syncSoundFeedbackSetting(e.target.checked);
  }

  // Preferências exclusivas do celular (Wake Lock, Somente Áudio e Vibração tátil separada)
  const toggleMobileWakeLock = document.getElementById('toggle-mobile-wakelock');
  if (toggleMobileWakeLock) {
    toggleMobileWakeLock.checked = !!state.mobileWakeLockEnabled;
    toggleMobileWakeLock.onchange = (e) => {
      const enabled = !!e.target.checked;
      state.mobileWakeLockEnabled = enabled;
      StorageService.set(STORAGE_KEYS.MOBILE_WAKELOCK, enabled ? 'true' : 'false');
      if (state.isInCall) {
        if (enabled) acquireWakeLock();
        else releaseWakeLock();
      }
    };
  }

  const toggleMobileAudioOnly = document.getElementById('toggle-mobile-audio-only');
  if (toggleMobileAudioOnly) {
    toggleMobileAudioOnly.checked = !!state.mobileAudioOnlyMode;
    toggleMobileAudioOnly.onchange = (e) => {
      applyMobileAudioOnlyMode(!!e.target.checked, { notify: true });
    };
  }

  const bindMobileHapticToggle = (elId, storageKey, stateKey) => {
    const el = document.getElementById(elId);
    if (!el) return;
    el.checked = !!state[stateKey];
    el.onchange = (e) => {
      const enabled = !!e.target.checked;
      state[stateKey] = enabled;
      StorageService.set(storageKey, enabled ? 'true' : 'false');
      if (enabled && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try { navigator.vibrate(18); } catch (err) {}
      }
    };
  };
  bindMobileHapticToggle('toggle-mobile-vibrate-presence', STORAGE_KEYS.MOBILE_VIBRATE_PRESENCE, 'mobileVibratePresence');
  bindMobileHapticToggle('toggle-mobile-vibrate-ptt', STORAGE_KEYS.MOBILE_VIBRATE_PTT, 'mobileVibratePtt');
  bindMobileHapticToggle('toggle-mobile-vibrate-dice', STORAGE_KEYS.MOBILE_VIBRATE_DICE, 'mobileVibrateDice');

  syncSettingsDeviceContext();

  // Carrega configuração de TURN salva
  const savedIce = getSavedIceServers();
  const turnServer = savedIce.find(s => {
    const u = Array.isArray(s.urls) ? s.urls[0] : s.urls;
    return u && (u.startsWith('turn:') || u.startsWith('turns:'));
  });

  if (turnServer) {
    const url = Array.isArray(turnServer.urls) ? turnServer.urls[0] : turnServer.urls;
    document.getElementById('input-turn-url').value = url || '';
    document.getElementById('input-turn-username').value = turnServer.username || '';
    document.getElementById('input-turn-credential').value = turnServer.credential || '';
  }

  // Salvar Servidores TURN / STUN
  document.getElementById('btn-save-turn').onclick = () => {
    const turnUrl = document.getElementById('input-turn-url').value.trim();
    const turnUser = document.getElementById('input-turn-username').value.trim();
    const turnPass = document.getElementById('input-turn-credential').value.trim();

    const servers = [...DEFAULT_ICE_SERVERS];
    if (turnUrl) {
      const turnEntry = { urls: turnUrl };
      if (turnUser) turnEntry.username = turnUser;
      if (turnPass) turnEntry.credential = turnPass;
      servers.push(turnEntry);
    }

    saveIceServers(servers);
    alert('Configurações de servidores ICE salvas com sucesso!');
  };

  // Restaurar TURN Padrão
  document.getElementById('btn-reset-turn').onclick = () => {
    saveIceServers(DEFAULT_ICE_SERVERS);
    document.getElementById('input-turn-url').value = '';
    document.getElementById('input-turn-username').value = '';
    document.getElementById('input-turn-credential').value = '';
    alert('Servidores ICE restaurados para os padrões gratuitos da Google.');
  };

  // Configuração do Modo de Microfone (Alternar Mudo vs Push to Talk)
  const radioToggle = modal.querySelector('input[name="mic-activation-mode"][value="toggle"]');
  const radioPtt = modal.querySelector('input[name="mic-activation-mode"][value="push_to_talk"]');
  if (radioToggle && radioPtt) {
    if (state.micActivationMode === 'push_to_talk') {
      radioPtt.checked = true;
    } else {
      radioToggle.checked = true;
    }

    modal.querySelectorAll('input[name="mic-activation-mode"]').forEach(radio => {
      radio.onchange = (e) => {
        state.micActivationMode = e.target.value;
        StorageService.saveMicMode(state.micActivationMode);

        // Se ativou Push to Talk, inicia mutado por padrão
        if (state.micActivationMode === 'push_to_talk') {
          setAudioMute(true);
        }
        updateMicUI();
        updateMobilePttVisibility();
        syncGlobalHotkeyWithElectron();
      };
    });
  }

  // Tecla de atalho configurável
  const hotkeyDisplay = document.getElementById('settings-hotkey-display');
  const btnRecordHotkey = document.getElementById('btn-record-hotkey');
  const btnResetHotkey = document.getElementById('btn-reset-hotkey');
  const hotkeyHint = document.getElementById('hotkey-hint');

  if (hotkeyDisplay) {
    hotkeyDisplay.textContent = formatHotkeyLabel(state.micHotkey);
  }
  if (hotkeyHint) {
    hotkeyHint.innerHTML = `Ao acionar <strong style="color: var(--accent-gold);">${formatHotkeyLabel(state.micHotkey)}</strong>, seu microfone será acionado instantaneamente.`;
  }

  if (btnRecordHotkey) {
    btnRecordHotkey.onclick = (e) => {
      e.stopPropagation();
      state.isRecordingHotkey = true;
      if (window.electronAPI && typeof window.electronAPI.startRecordingHotkey === 'function') {
        window.electronAPI.startRecordingHotkey();
      }
      if (hotkeyDisplay) {
        hotkeyDisplay.textContent = '...';
        hotkeyDisplay.classList.add('recording');
      }
      btnRecordHotkey.querySelector('span').textContent = 'Pressione tecla ou botão do mouse...';
    };
  }

  if (btnResetHotkey) {
    btnResetHotkey.onclick = (e) => {
      e.stopPropagation();
      finishHotkeyRecording('=');
    };
  }

  // Seleção de Modos de Exibição na aba de Configurações
  modal.querySelectorAll('.layout-card-option').forEach(card => {
    card.onclick = () => {
      const radio = card.querySelector('input[type="radio"]');
      if (radio) {
        applyGridLayout(radio.value, true);
      }
    };
  });

  // Input de quantidade de vagas fixas no grid
  const inputFixedSlots = document.getElementById('input-fixed-grid-slots');
  if (inputFixedSlots) {
    inputFixedSlots.value = state.fixedGridSlots;
    inputFixedSlots.onchange = (e) => {
      setFixedGridSlots(e.target.value, true);
    };
  }

  // Controles de Supressão de Ruído (Nativo Chromium, Noise Gate, Microfone aberto)
  const radioNoiseModes = modal.querySelectorAll('input[name="noise-suppression-mode"]');
  const sliderGroup = document.getElementById('noise-gate-slider-group');
  const sliderNoiseGate = document.getElementById('slider-noise-gate');
  const thresholdVal = document.getElementById('noise-gate-threshold-val');

  const normalizedMode = normalizeNoiseSuppressionMode(state.noiseSuppressionMode);
  radioNoiseModes.forEach(radio => {
    if (radio.value === normalizedMode) {
      radio.checked = true;
    }
    radio.onchange = (e) => {
      setNoiseSuppressionMode(e.target.value);
    };
  });

  if (sliderGroup) {
    sliderGroup.style.display = (normalizedMode === 'noisegate') ? 'block' : 'none';
  }

  if (sliderNoiseGate) {
    sliderNoiseGate.value = state.noiseGateThreshold;
    if (thresholdVal) thresholdVal.textContent = state.noiseGateThreshold.toString();
    sliderNoiseGate.oninput = (e) => {
      setNoiseGateThreshold(e.target.value);
    };
  }

  // Controle de Ganho / Amplificação do Microfone (50% a 300%)
  const sliderMicGain = document.getElementById('slider-mic-gain');
  const micGainVal = document.getElementById('mic-gain-val');
  if (sliderMicGain) {
    sliderMicGain.value = state.micGain;
    if (micGainVal) micGainVal.textContent = `${state.micGain}%`;
    sliderMicGain.oninput = (e) => {
      setMicGain(e.target.value);
    };
  }

  // Seleção de classe de RPG
  modal.querySelectorAll('.rpg-class-pick').forEach(btn => {
    btn.onclick = () => {
      modal.querySelectorAll('.rpg-class-pick').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.userClassIcon = btn.getAttribute('data-icon');
      StorageService.saveClassIcon(state.userClassIcon);
      updateAvatarVisuals();
    };
  });

  // Configuração da aba de Filtros, Cenários e Avatar
  setupFilterAndAvatarSettings(modal);

  // Configuração da aba de Versão e Atualizações
  setupVersionSettingsTab(modal);
}

// ============================================================================
// CONFIGURAÇÃO DA ABA DE FILTROS, CENÁRIOS E AVATAR
// ============================================================================
function setupFilterAndAvatarSettings(modal) {
  if (!modal) return;
  applyFiltersAndAvatarVisuals();

  // --- SEÇÃO 0: PRÉVIA DA CÂMERA EM TEMPO REAL NO MENU ---
  const btnToggleCam = document.getElementById('btn-toggle-filters-cam');
  const btnToggleCamText = document.getElementById('btn-toggle-filters-cam-text');
  const camBadge = document.getElementById('filters-cam-status-badge');
  const camPlaceholder = document.getElementById('filters-preview-placeholder');
  const previewVideo = document.getElementById('filters-preview-video');
  const previewCanvas = document.getElementById('filters-preview-canvas');
  const previewAcc = document.getElementById('filters-preview-accessory');
  const previewAtmo = document.getElementById('filters-atmosphere-overlay');
  let settingsPreviewStream = null;
  let isSettingsCamOn = false;

  async function startSettingsCamPreview() {
    try {
      // 1. Tenta reaproveitar stream existente (WebRTC ou Lobby)
      let streamToUse = null;
      if (state.webrtc && state.webrtc.localStream) {
        const vTrack = state.webrtc.localStream.getVideoTracks().find(t => t.readyState === 'live');
        if (vTrack && vTrack.enabled) {
          streamToUse = new MediaStream([vTrack]);
        }
      }
      if (!streamToUse && lobbyStream) {
        const lTrack = lobbyStream.getVideoTracks().find(t => t.readyState === 'live');
        if (lTrack && lTrack.enabled) {
          streamToUse = new MediaStream([lTrack]);
        }
      }

      // 2. Se não houver câmera já ligada, solicita permissão para a prévia do menu com timeout de segurança
      if (!streamToUse) {
        const videoConstraints = {
          ...(state.selectedVideoDeviceId ? { deviceId: { ideal: state.selectedVideoDeviceId } } : { facingMode: 'user' }),
          width: { ideal: 640 },
          height: { ideal: 480 }
        };
        const getUserMediaTimed = (constraints, timeoutMs = 8500) => {
          let timedOut = false;
          let t = null;
          return Promise.race([
            navigator.mediaDevices.getUserMedia(constraints).then((s) => {
              if (timedOut && s) {
                try { s.getTracks().forEach(tr => tr.stop()); } catch (e) {}
              }
              return s;
            }),
            new Promise((_, reject) => {
              t = setTimeout(() => {
                timedOut = true;
                const err = new Error('Prévia da câmera demorou para responder (hardware travado).');
                err.name = 'MediaTimeoutError';
                err.code = 'MEDIA_TIMEOUT';
                reject(err);
              }, timeoutMs);
            })
          ]).finally(() => { if (t) clearTimeout(t); });
        };
        try {
          safeStorage.setItem('sussurro_camera_pending_breadcrumb_v1', JSON.stringify({
            ts: Date.now(),
            phase: 'settings-preview',
            deviceId: state.selectedVideoDeviceId || 'default',
            roomId: state.currentRoomId || null,
            appVersion: APP_VERSION
          }));
        } catch (e) {}
        try {
          try {
            settingsPreviewStream = await getUserMediaTimed({
              video: videoConstraints,
              audio: false
            }, 8500);
          } catch (deviceErr) {
            settingsPreviewStream = await getUserMediaTimed({
              video: true,
              audio: false
            }, 7500);
          }
        } finally {
          try { safeStorage.removeItem('sussurro_camera_pending_breadcrumb_v1'); } catch (e) {}
        }
        streamToUse = settingsPreviewStream;
      }

      if (previewVideo && streamToUse) {
        previewVideo.srcObject = streamToUse;
        previewVideo.style.display = 'block';
        await previewVideo.play().catch(() => {});
        if (camPlaceholder) camPlaceholder.style.display = 'none';
        const filtersAvatar = document.getElementById('filters-preview-avatar-fallback');
        if (filtersAvatar) filtersAvatar.style.display = 'none';

        videoEffects.startPipeline('settings', previewVideo, previewCanvas, previewAcc, previewAtmo);

        isSettingsCamOn = true;
        if (btnToggleCamText) btnToggleCamText.textContent = '⏹️ Desligar Câmera';
        btnToggleCam?.classList.add('active-danger');
        if (camBadge) {
          camBadge.textContent = '🟢 Câmera Ativa';
          camBadge.style.color = 'var(--accent-green)';
          camBadge.style.background = 'rgba(35, 165, 90, 0.2)';
        }
      }
    } catch (err) {
      console.warn('[Filtros] Falha ao iniciar câmera na prévia:', err);
      recordUserTelemetryLog({
        level: 'error',
        category: 'camera',
        message: 'Falha ao iniciar câmera na prévia de filtros',
        details: `${err?.name || 'Error'}: ${err?.message || String(err)} (device=${state.selectedVideoDeviceId || 'default'})`,
        immediate: true
      });
      showLayoutNotification('⚠️ Não foi possível iniciar a prévia da câmera.');
    }
  }

  function stopSettingsCamPreview() {
    videoEffects.stopPipeline('settings');
    if (settingsPreviewStream) {
      settingsPreviewStream.getTracks().forEach(t => t.stop());
      settingsPreviewStream = null;
    }
    if (previewVideo) {
      previewVideo.pause();
      previewVideo.srcObject = null;
      previewVideo.style.display = 'none';
    }
    if (previewCanvas) previewCanvas.classList.add('hidden');
    if (previewAcc) previewAcc.classList.add('hidden');
    if (previewAtmo) previewAtmo.classList.add('hidden');

    const filtersAvatar = document.getElementById('filters-preview-avatar-fallback');
    if (state.customAvatar && filtersAvatar) {
      filtersAvatar.style.display = 'flex';
      if (camPlaceholder) camPlaceholder.style.display = 'none';
    } else if (camPlaceholder) {
      camPlaceholder.style.display = 'flex';
    }

    isSettingsCamOn = false;
    if (btnToggleCamText) btnToggleCamText.textContent = '▶️ Ligar Câmera na Prévia';
    btnToggleCam?.classList.remove('active-danger');
    if (camBadge) {
      camBadge.textContent = 'Desativada';
      camBadge.style.color = 'var(--accent-blurple)';
      camBadge.style.background = 'rgba(88, 101, 242, 0.15)';
    }
  }

  if (btnToggleCam) {
    btnToggleCam.onclick = (e) => {
      e.stopPropagation();
      if (isSettingsCamOn) {
        stopSettingsCamPreview();
      } else {
        startSettingsCamPreview();
      }
    };
  }

  window.__startSettingsCamPreview = startSettingsCamPreview;
  window.__stopSettingsCamPreview = stopSettingsCamPreview;
  window.__isSettingsCamPreviewActive = () => isSettingsCamOn;

  // --- SEÇÃO 1: AVATAR PNGTUBER REATIVO & FOTOS PRONTAS ---
  const avatarGrid = document.getElementById('avatar-presets-grid');
  const btnReloadAvatarsFolder = document.getElementById('btn-reload-avatars-folder');
  const inputUploadAvatar = document.getElementById('input-upload-avatar');
  const btnRemoveAvatar = document.getElementById('btn-remove-custom-avatar');
  const checkBounce = document.getElementById('check-pngtuber-bounce');
  const checkGlow = document.getElementById('check-pngtuber-glow');
  const btnTestVoice = document.getElementById('btn-test-pngtuber-voice');

  const getAvatarBasePrefix = () => (
    typeof window !== 'undefined' && window.location?.protocol === 'file:' ? 'public/avatars/' : '/avatars/'
  );

  const getBuiltinAvatarPresets = () => {
    const prefix = getAvatarBasePrefix();
    return [
      { id: 'guerreiro', name: 'Guerreiro', url: `${prefix}guerreiro.jpg` },
      { id: 'maga', name: 'Maga', url: `${prefix}maga.jpg` },
      { id: 'arqueira', name: 'Arqueira', url: `${prefix}arqueira.jpg` },
      { id: 'ladino', name: 'Ladino', url: `${prefix}ladino.jpg` },
      { id: 'clerigo', name: 'Clérigo', url: `${prefix}clerigo.jpg` },
      { id: 'bardo', name: 'Bardo', url: `${prefix}bardo.jpg` }
    ];
  };

  const getActiveAvatarCardId = () => {
    if (!state.customAvatar) return 'none';
    if (state.avatarPreset) return state.avatarPreset;
    return 'custom';
  };

  const updateAvatarPresetSelection = () => {
    if (!avatarGrid) return;
    const activeId = getActiveAvatarCardId();
    avatarGrid.querySelectorAll('.avatar-preset-card').forEach((card) => {
      const cardId = card.getAttribute('data-avatar-preset');
      card.classList.toggle('active', cardId === activeId);
    });
  };
  window.__updateAvatarPresetSelection = updateAvatarPresetSelection;

  async function clearSelectedAvatar({ notify = false } = {}) {
    state.customAvatar = null;
    state.avatarPreset = null;
    try { safeStorage.removeItem(STORAGE_KEYS.CUSTOM_AVATAR); } catch (err) {}
    try { safeStorage.removeItem(STORAGE_KEYS.AVATAR_PRESET); } catch (err) {}
    if (state.webrtc) {
      state.webrtc.userInfo.customAvatar = null;
      state.webrtc.broadcastAvatarViaDataChannel?.();
    }
    applyFiltersAndAvatarVisuals();
    updateAvatarPresetSelection();
    if (state.authUser?.uid) {
      deleteUserAvatarFromR2(state.authUser).catch(() => {});
    }
    if (notify) {
      showLayoutNotification('Foto removida. Usando inicial e ícone de classe.');
    }
  }

  let presetApplyToken = 0;
  async function applyBuiltInAvatarPreset(preset) {
    if (!preset || !preset.url) return;
    const applyToken = ++presetApplyToken;
    state.avatarPreset = preset.id;
    StorageService.set(STORAGE_KEYS.AVATAR_PRESET, preset.id);
    updateAvatarPresetSelection();

    try {
      const res = await fetch(preset.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rawBlob = await res.blob();
      const compressed = await compressAvatarToBudget(rawBlob);
      if (applyToken !== presetApplyToken) return;

      state.customAvatar = compressed.dataUrl;
      StorageService.set(STORAGE_KEYS.CUSTOM_AVATAR, compressed.dataUrl);
      applyFiltersAndAvatarVisuals();

      let finalAvatar = compressed.dataUrl;
      if (state.authUser?.uid && compressed.blob) {
        const uploadRes = await uploadUserAvatarToR2(state.authUser, compressed.blob);
        if (applyToken !== presetApplyToken) return;
        if (uploadRes?.uploaded && uploadRes.url) {
          finalAvatar = uploadRes.url;
        }
      }

      state.customAvatar = finalAvatar;
      StorageService.set(STORAGE_KEYS.CUSTOM_AVATAR, finalAvatar);
      if (state.webrtc) {
        state.webrtc.userInfo.customAvatar = finalAvatar;
        state.webrtc.broadcastAvatarViaDataChannel?.();
      }
      applyFiltersAndAvatarVisuals();
      showLayoutNotification(`🎭 Foto "${preset.name}" selecionada!`);
    } catch (err) {
      if (applyToken !== presetApplyToken) return;
      console.warn('[Avatar] Falha ao processar preset local:', err);
      showLayoutNotification('❌ Não foi possível carregar essa foto.');
    }
  }

  function renderAvatarPresetCards() {
    if (!avatarGrid) return;
    const displayName = (state.userName || 'Aventureiro').trim() || 'Aventureiro';
    const initialLetter = escapeHtml(displayName[0].toUpperCase());

    const builtins = getBuiltinAvatarPresets();
    const builtinIds = new Set(builtins.map(a => a.id));
    const extras = [];
    customAvatarsMap.forEach((av) => {
      if (av && av.id && !builtinIds.has(av.id)) {
        extras.push(av);
      }
    });

    const allPresets = [...builtins, ...extras];
    const activeId = getActiveAvatarCardId();

    let html = `
      <button type="button" class="avatar-preset-card ${activeId === 'none' ? 'active' : ''}" data-avatar-preset="none" title="Usar inicial do nome e ícone de classe">
        <span class="avatar-preset-thumb is-letter">${initialLetter}</span>
        <span class="avatar-preset-label">Sem foto</span>
      </button>
    `;

    allPresets.forEach((av) => {
      const active = activeId === av.id ? 'active' : '';
      const safeId = escapeHtml(av.id);
      const safeName = escapeHtml(av.name || av.id);
      const safeUrl = escapeHtml(av.url);
      html += `
        <button type="button" class="avatar-preset-card ${active}" data-avatar-preset="${safeId}" title="${safeName}">
          <span class="avatar-preset-thumb">
            <img src="${safeUrl}" class="avatar-preset-thumb-img" alt="${safeName}" referrerpolicy="no-referrer" loading="lazy" />
          </span>
          <span class="avatar-preset-label">${safeName}</span>
        </button>
      `;
    });

    if (state.customAvatar && activeId === 'custom') {
      const safeCustom = escapeHtml(state.customAvatar);
      html += `
        <button type="button" class="avatar-preset-card active" data-avatar-preset="custom" title="Sua foto personalizada">
          <span class="avatar-preset-thumb">
            <img src="${safeCustom}" class="avatar-preset-thumb-img" alt="Personalizada" referrerpolicy="no-referrer" />
          </span>
          <span class="avatar-preset-label">Sua foto</span>
        </button>
      `;
    }

    avatarGrid.innerHTML = html;

    avatarGrid.querySelectorAll('.avatar-preset-card').forEach((card) => {
      card.onclick = () => {
        const id = card.getAttribute('data-avatar-preset');
        if (id === 'none') {
          clearSelectedAvatar({ notify: true });
          return;
        }
        if (id === 'custom') return;
        const found = allPresets.find(p => p.id === id);
        if (found) applyBuiltInAvatarPreset(found);
      };
    });
  }

  renderAvatarPresetCards();
  window.__renderAvatarPresetCards = renderAvatarPresetCards;

  if (checkBounce) {
    checkBounce.checked = state.pngtuberBounce;
    checkBounce.onchange = (e) => {
      state.pngtuberBounce = e.target.checked;
      StorageService.set(STORAGE_KEYS.PNGTUBER_BOUNCE, state.pngtuberBounce);
    };
  }

  if (checkGlow) {
    checkGlow.checked = state.pngtuberGlow;
    checkGlow.onchange = (e) => {
      state.pngtuberGlow = e.target.checked;
      StorageService.set(STORAGE_KEYS.PNGTUBER_GLOW, state.pngtuberGlow);
    };
  }

  if (inputUploadAvatar) {
    inputUploadAvatar.onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        if (file.size > AVATAR_UPLOAD_MAX_INPUT_BYTES) {
          showLayoutNotification('⚠️ Escolha uma imagem de até 15 MB.');
          return;
        }
        const compressed = await compressAvatarToBudget(file);
        state.customAvatar = compressed.dataUrl;
        state.avatarPreset = 'custom';
        StorageService.set(STORAGE_KEYS.AVATAR_PRESET, 'custom');
        applyFiltersAndAvatarVisuals();
        renderAvatarPresetCards();

        let finalAvatar = compressed.dataUrl;
        let savedInR2 = false;
        let finalBytes = compressed.sizeBytes || compressed.blob?.size || 0;

        if (state.authUser?.uid && compressed.blob) {
          const uploadRes = await uploadUserAvatarToR2(state.authUser, compressed.blob);
          if (uploadRes?.uploaded && uploadRes.url) {
            finalAvatar = uploadRes.url;
            savedInR2 = true;
            finalBytes = uploadRes.sizeBytes || finalBytes;
          }
        }

        state.customAvatar = finalAvatar;
        StorageService.set(STORAGE_KEYS.CUSTOM_AVATAR, finalAvatar);
        if (state.webrtc) {
          state.webrtc.userInfo.customAvatar = finalAvatar;
          state.webrtc.broadcastAvatarViaDataChannel?.();
        }
        applyFiltersAndAvatarVisuals();
        renderAvatarPresetCards();

        const kb = Math.max(1, Math.round(finalBytes / 1024));
        if (savedInR2) {
          showLayoutNotification(
            compressed.wasGifDowngraded
              ? `🎭 GIF acima de 220 KB convertido e salvo na nuvem (${kb} KB).`
              : `🎭 Avatar otimizado (${kb} KB) e salvo na nuvem!`
          );
        } else {
          showLayoutNotification(
            compressed.wasGifDowngraded
              ? `🎭 GIF acima de 220 KB convertido para imagem leve (${kb} KB).`
              : `🎭 Imagem do personagem atualizada (${kb} KB)!`
          );
        }
      } catch (err) {
        showLayoutNotification('❌ Não foi possível processar essa imagem.');
      } finally {
        try { inputUploadAvatar.value = ''; } catch (err) {}
      }
    };
  }

  if (btnRemoveAvatar) {
    btnRemoveAvatar.onclick = (e) => {
      e.stopPropagation();
      clearSelectedAvatar({ notify: true });
      renderAvatarPresetCards();
    };
  }

  if (btnTestVoice) {
    let testTimer = null;
    btnTestVoice.onclick = (e) => {
      e.stopPropagation();
      const pContainer = document.getElementById('pngtuber-preview-container');
      const pImg = document.getElementById('pngtuber-preview-img');
      const pAcc = document.getElementById('pngtuber-preview-accessory');
      if (testTimer) clearTimeout(testTimer);
      if (state.pngtuberGlow) pContainer?.classList.add('glow-active');
      if (state.pngtuberBounce) {
        pImg?.classList.add('bounce-active');
        pAcc?.classList.add('bounce-active');
      }
      btnTestVoice.classList.add('active');
      testTimer = setTimeout(() => {
        pContainer?.classList.remove('glow-active');
        pImg?.classList.remove('bounce-active');
        pAcc?.classList.remove('bounce-active');
        btnTestVoice.classList.remove('active');
      }, 1500);
    };
  }

  // --- SEÇÃO 2 & 3: CARREGAMENTO DINÂMICO DE CENÁRIOS E ACESSÓRIOS (PASTAS DO PC & VAULT) ---
  const bgGrid = document.getElementById('background-cards-grid');
  const accGrid = document.getElementById('accessory-cards-grid');
  const inputUploadBg = document.getElementById('input-upload-bg');
  const btnRemoveBg = document.getElementById('btn-remove-custom-bg');
  const inputUploadAcc = document.getElementById('input-upload-accessory');
  const btnRemoveAcc = document.getElementById('btn-remove-custom-acc');
  const customAccCard = document.getElementById('acc-card-custom');
  const anchorBtns = modal.querySelectorAll('.btn-acc-anchor');

  const btnReloadBgFolder = document.getElementById('btn-reload-backgrounds-folder');
  const btnReloadAccFolder = document.getElementById('btn-reload-accessories-folder');

  const sliderScale = document.getElementById('slider-acc-scale');
  const sliderPosY = document.getElementById('slider-acc-posy');
  const sliderPosX = document.getElementById('slider-acc-posx');
  const labelScale = document.getElementById('label-acc-scale');
  const labelPosY = document.getElementById('label-acc-posy');
  const labelPosX = document.getElementById('label-acc-posx');
  const btnResetPos = document.getElementById('btn-reset-acc-pos');

  const updateAccSlidersUi = () => {
    const cfg = state.accessoryConfig || { scale: 100, x: 0, y: -35, anchor: 'head' };
    if (sliderScale) sliderScale.value = cfg.scale;
    if (sliderPosY) sliderPosY.value = cfg.y;
    if (sliderPosX) sliderPosX.value = cfg.x;
    if (labelScale) labelScale.textContent = `${cfg.scale}%`;
    if (labelPosY) labelPosY.textContent = `${cfg.y}%`;
    if (labelPosX) labelPosX.textContent = `${cfg.x}%`;

    anchorBtns.forEach(btn => {
      if (btn.getAttribute('data-anchor') === cfg.anchor) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });
  };

  const setAccessoryAnchor = (anchor, save = true) => {
    const def = ANCHOR_DEFAULTS[anchor] || ANCHOR_DEFAULTS.head;
    state.accessoryConfig.anchor = anchor;
    state.accessoryConfig.scale = def.scale;
    state.accessoryConfig.y = def.y;
    state.accessoryConfig.x = def.x;

    updateAccSlidersUi();
    if (save) {
      StorageService.set(STORAGE_KEYS.ACCESSORY_CONFIG, JSON.stringify(state.accessoryConfig));
    }
    applyFiltersAndAvatarVisuals();
  };

  anchorBtns.forEach(btn => {
    btn.onclick = () => {
      const anchor = btn.getAttribute('data-anchor');
      setAccessoryAnchor(anchor, true);
    };
  });

  const updateBgCardSelection = () => {
    if (!bgGrid) return;
    const cards = bgGrid.querySelectorAll('.bg-preset-card');
    cards.forEach(card => {
      const bgId = card.getAttribute('data-bg');
      if (bgId === state.bgPreset) {
        card.classList.add('active');
      } else {
        card.classList.remove('active');
      }
    });
    if (btnRemoveBg) {
      if (state.bgPreset !== 'none' && state.bgPreset !== 'blur') {
        btnRemoveBg.classList.remove('hidden');
      } else {
        btnRemoveBg.classList.add('hidden');
      }
    }
  };

  const updateAccCardSelection = () => {
    if (!accGrid) return;
    const cards = accGrid.querySelectorAll('.acc-card');
    cards.forEach(card => {
      const accId = card.getAttribute('data-acc');
      if (accId === state.selectedAccessory) {
        card.classList.add('active');
      } else {
        card.classList.remove('active');
      }
    });

    if (btnRemoveAcc) {
      if (state.selectedAccessory && state.selectedAccessory !== 'none') {
        btnRemoveAcc.classList.remove('hidden');
      } else {
        btnRemoveAcc.classList.add('hidden');
      }
    }
  };

  let customAssetsLoadedOnce = false;
  let customAssetsLoadingPromise = null;

  async function loadCustomAssets(showToast = false) {
    if (customAssetsLoadingPromise) return customAssetsLoadingPromise;
    customAssetsLoadingPromise = (async () => {
    try {
      // 1. Carrega do IndexedDB permanente local (seguro contra resets e atualizações)
      const vaultBgs = await RPGAssetVault.getAll('backgrounds');
      vaultBgs.forEach(b => {
        customBackgroundsMap.set(b.id, b);
        videoEffects.registerBackground(b.id, b.url || b.dataUrl);
      });

      const vaultAccs = await RPGAssetVault.getAll('accessories');
      vaultAccs.forEach(a => {
        customAccessoriesMap.set(a.id, a);
        videoEffects.registerAccessory(a.id, a.url || a.dataUrl);
      });

      // 2. Consulta mídias padrão locais via Electron IPC ou API do servidor
      let customData = null;
      if (window.electronAPI && typeof window.electronAPI.getCustomAssets === 'function') {
        try {
          customData = await window.electronAPI.getCustomAssets();
        } catch (ipcErr) {
          console.warn('[Assets] Erro ao obter assets via Electron IPC:', ipcErr);
        }
      }

      if (!customData || !customData.success) {
        try {
          const res = await fetch('/api/custom-assets/list');
          if (res.ok) {
            customData = await res.json();
          }
        } catch (e) {
          console.warn('[Assets] Modo offline ou servidor estático:', e);
        }
      }

      if (customData && customData.success) {
        (customData.backgrounds || []).forEach(b => {
          customBackgroundsMap.set(b.id, b);
          videoEffects.registerBackground(b.id, b.url);
          RPGAssetVault.save('backgrounds', b);
        });
        (customData.accessories || []).forEach(a => {
          customAccessoriesMap.set(a.id, a);
          videoEffects.registerAccessory(a.id, a.url);
          RPGAssetVault.save('accessories', a);
        });
        (customData.avatars || []).forEach(av => {
          customAvatarsMap.set(av.id, av);
        });
      }

      // 3. Renderiza o Grid de Cenários
      renderBackgroundCards();

      // 4. Renderiza o Grid de Fotos / Avatares
      renderAvatarPresetCards();

      // 5. Renderiza o Grid de Acessórios
      renderAccessoryCards();
      customAssetsLoadedOnce = true;

      if (showToast) {
        showLayoutNotification('🔄 Pastas de cenários, fotos e acessórios sincronizadas!');
      }
    } catch (err) {
      console.error('[Assets] Falha ao carregar mídias customizadas:', err);
    } finally {
      customAssetsLoadingPromise = null;
    }
    })();
    return customAssetsLoadingPromise;
  }

  window.__ensureCustomAssetsLoaded = () => {
    if (customAssetsLoadedOnce) return Promise.resolve();
    return loadCustomAssets(false);
  };

  function renderBackgroundCards() {
    if (!bgGrid) return;

    // Presets base
    const defaultPresets = [
      { id: 'none', name: 'Natural', icon: '🚫', thumbClass: 'bg-preset-none' },
      { id: 'blur', name: 'Desfocado', icon: '💧', thumbClass: 'bg-preset-blur' },
      { id: 'tavern', name: 'Taverna', icon: '🍺', thumbClass: 'bg-preset-tavern' },
      { id: 'dungeon', name: 'Masmorra', icon: '🗝️', thumbClass: 'bg-preset-dungeon' },
      { id: 'forest', name: 'Floresta', icon: '🌲', thumbClass: 'bg-preset-forest' },
      { id: 'library', name: 'Biblioteca', icon: '📜', thumbClass: 'bg-preset-library' }
    ];

    let html = '';
    defaultPresets.forEach(p => {
      const active = state.bgPreset === p.id ? 'active' : '';
      html += `
        <div class="bg-preset-card ${active}" data-bg="${p.id}">
          <div class="bg-preset-thumb ${p.thumbClass}">${p.icon}</div>
          <span class="bg-preset-label">${p.name}</span>
        </div>
      `;
    });

    // Cenários escaneados das pastas
    customBackgroundsMap.forEach(bg => {
      if (['none', 'blur', 'tavern', 'dungeon', 'forest', 'library'].includes(bg.id)) return;
      const active = state.bgPreset === bg.id ? 'active' : '';
      html += `
        <div class="bg-preset-card ${active}" data-bg="${bg.id}" title="${bg.name}">
          <div class="bg-preset-thumb">
            <img src="${bg.url}" class="bg-preset-thumb-img" alt="${bg.name}" loading="lazy" />
          </div>
          <span class="bg-preset-label">${bg.name}</span>
        </div>
      `;
    });

    bgGrid.innerHTML = html;

    bgGrid.querySelectorAll('.bg-preset-card').forEach(card => {
      card.onclick = () => {
        const bgId = card.getAttribute('data-bg');
        state.bgPreset = bgId;
        if (customBackgroundsMap.has(bgId)) {
          state.customBg = customBackgroundsMap.get(bgId).url;
          StorageService.set(STORAGE_KEYS.CUSTOM_BG, state.customBg);
        } else {
          state.customBg = null;
        }
        StorageService.set(STORAGE_KEYS.BG_PRESET, bgId);
        updateBgCardSelection();
        applyFiltersAndAvatarVisuals();
      };
    });

    updateBgCardSelection();
  }

  function renderAccessoryCards() {
    if (!accGrid) return;

    // Presets base vetoriais
    const defaultAccs = [
      { id: 'none', name: 'Nenhum', icon: '🚫', anchor: 'head' },
      { id: 'crown', name: 'Coroa GM', icon: '👑', anchor: 'head' },
      { id: 'wizard', name: 'Mago', icon: '🧙‍♂️', anchor: 'head' },
      { id: 'helm', name: 'Elmo', icon: '🪖', anchor: 'head' },
      { id: 'horns', name: 'Chifres', icon: '😈', anchor: 'head' },
      { id: 'eyepatch', name: 'Tapa-olho', icon: '🏴‍☠️', anchor: 'eyes' },
      { id: 'elf', name: 'Orelhas Elfo', icon: '🧝', anchor: 'head' },
      { id: 'eyes', name: 'Olhos Mágicos', icon: '✨', anchor: 'eyes' },
      { id: 'mask', name: 'Máscara', icon: '🥷', anchor: 'mouth' },
      { id: 'beard', name: 'Barba Anão', icon: '🧔', anchor: 'mouth' },
      { id: 'wings', name: 'Asas Astrais', icon: '🪽', anchor: 'side' },
      { id: 'pet', name: 'Dragãozinho', icon: '🐉', anchor: 'side' }
    ];

    let html = '';
    defaultAccs.forEach(a => {
      const active = state.selectedAccessory === a.id ? 'active' : '';
      html += `
        <div class="acc-card ${active}" data-acc="${a.id}" data-anchor="${a.anchor}" title="${a.name}">
          <span class="acc-card-icon">${a.icon}</span>
          <span class="acc-card-label">${a.name}</span>
        </div>
      `;
    });

    // Acessórios adicionais da pasta public/accessories
    customAccessoriesMap.forEach(acc => {
      const active = state.selectedAccessory === acc.id ? 'active' : '';
      const anchor = acc.defaultAnchor || 'head';
      html += `
        <div class="acc-card ${active}" data-acc="${acc.id}" data-anchor="${anchor}" title="${acc.name}">
          <span class="acc-card-icon">
            <img src="${acc.url}" class="acc-card-thumb-img" alt="${acc.name}" loading="lazy" />
          </span>
          <span class="acc-card-label">${acc.name}</span>
          <span class="acc-card-badge">${anchor}</span>
        </div>
      `;
    });

    accGrid.innerHTML = html;

    accGrid.querySelectorAll('.acc-card').forEach(card => {
      card.onclick = () => {
        const accId = card.getAttribute('data-acc');
        const defaultAnchor = card.getAttribute('data-anchor') || 'head';

        state.selectedAccessory = accId;
        if (customAccessoriesMap.has(accId)) {
          state.customAccessory = customAccessoriesMap.get(accId).url;
          StorageService.set(STORAGE_KEYS.CUSTOM_ACCESSORY, state.customAccessory);
        } else {
          state.customAccessory = null;
        }

        StorageService.set(STORAGE_KEYS.ACCESSORY, accId);
        setAccessoryAnchor(defaultAnchor, false);

        updateAccCardSelection();
        applyFiltersAndAvatarVisuals();
      };
    });

    updateAccCardSelection();
  }

  if (btnReloadBgFolder) btnReloadBgFolder.onclick = () => loadCustomAssets(true);
  if (btnReloadAccFolder) btnReloadAccFolder.onclick = () => loadCustomAssets(true);
  if (btnReloadAvatarsFolder) btnReloadAvatarsFolder.onclick = () => loadCustomAssets(true);

  // Validação e sanitização rigorosa de imagens enviadas pelo usuário
  async function validateAndSanitizeImageUpload(file, type) {
    if (!file) throw new Error('Nenhum arquivo selecionado.');

    // 1. Limite de Tamanho do Arquivo (Background 10MB, Acessório 6MB)
    const isAcc = type === 'accessory';
    const maxSize = isAcc ? 6 * 1024 * 1024 : 10 * 1024 * 1024;
    const maxMb = isAcc ? 6 : 10;
    if (file.size > maxSize) {
      throw new Error(`O arquivo excede o limite de ${maxMb} MB. Por favor, envie uma imagem otimizada.`);
    }
    if (file.size < 64) {
      throw new Error('O arquivo está vazio ou inválido.');
    }

    // 2. Verificação de Tipo MIME e Extensão
    const nameLower = file.name.toLowerCase();
    if (isAcc) {
      const isPngOrWebp = file.type === 'image/png' || file.type === 'image/webp' || nameLower.endsWith('.png') || nameLower.endsWith('.webp');
      if (!isPngOrWebp) {
        throw new Error('Acessórios devem ser em formato PNG ou WebP com fundo transparente. Imagens JPG têm fundo sólido e cobrem toda a sua câmera.');
      }
    } else {
      const isAllowedBg = file.type.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(nameLower);
      if (!isAllowedBg) {
        throw new Error('O cenário deve ser uma imagem válida nos formatos JPG, PNG ou WebP.');
      }
    }

    // 3. Sanitização e Limite do Nome do Arquivo (máximo 28 caracteres para o nome base)
    const dotIndex = file.name.lastIndexOf('.');
    const rawExt = dotIndex !== -1 ? file.name.substring(dotIndex).toLowerCase() : (isAcc ? '.png' : '.jpg');
    let rawBase = dotIndex !== -1 ? file.name.substring(0, dotIndex) : 'item';
    rawBase = rawBase
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .trim();

    if (rawBase.length > 26) {
      rawBase = rawBase.substring(0, 26);
    }
    if (!rawBase) rawBase = isAcc ? 'item_rpg' : 'cenario_rpg';

    const safeFileName = `${rawBase}${rawExt}`;
    const displayName = rawBase
      .replace(/[_-]+/g, ' ')
      .replace(/\b\w/g, l => l.toUpperCase())
      .slice(0, 22);

    // 4. Leitura e Decodificação da Imagem na Memória
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (evt) => resolve(evt.target.result);
      reader.onerror = () => reject(new Error('Falha ao ler os dados do arquivo no navegador.'));
      reader.readAsDataURL(file);
    });

    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('O arquivo selecionado está corrompido ou não é uma imagem decodificável.'));
      image.src = dataUrl;
    });

    // Dimensões mínimas e máximas de segurança
    if (img.naturalWidth < 32 || img.naturalHeight < 32) {
      throw new Error('A imagem é muito pequena (mínimo de 32x32 pixels necessário).');
    }
    if (img.naturalWidth > 4096 || img.naturalHeight > 4096) {
      throw new Error('A resolução da imagem é muito alta (acima de 4096 pixels). Use uma imagem de até 1920x1080.');
    }

    return {
      id: rawBase,
      name: displayName,
      fileName: safeFileName,
      dataUrl,
      width: img.naturalWidth,
      height: img.naturalHeight
    };
  }

  if (inputUploadBg) {
    inputUploadBg.onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const validated = await validateAndSanitizeImageUpload(file, 'background');

        const newBg = {
          id: validated.id,
          name: validated.name,
          fileName: validated.fileName,
          url: validated.dataUrl
        };

        await RPGAssetVault.save('backgrounds', newBg);
        customBackgroundsMap.set(validated.id, newBg);
        videoEffects.registerBackground(validated.id, validated.dataUrl);

        try {
          const res = await fetch('/api/custom-assets/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              type: 'background',
              fileName: validated.fileName,
              dataUrl: validated.dataUrl
            })
          });
          if (res.ok) {
            const data = await res.json();
            if (data?.file?.url) {
              newBg.url = data.file.url;
              customBackgroundsMap.set(validated.id, newBg);
              videoEffects.registerBackground(validated.id, data.file.url);
              RPGAssetVault.save('backgrounds', newBg);
            }
          }
        } catch (err) {}

        state.bgPreset = validated.id;
        state.customBg = newBg.url;
        StorageService.set(STORAGE_KEYS.BG_PRESET, validated.id);
        StorageService.set(STORAGE_KEYS.CUSTOM_BG, newBg.url);

        renderBackgroundCards();
        applyFiltersAndAvatarVisuals();
        showLayoutNotification('🏰 Cenário validado e salvo com sucesso!');
      } catch (err) {
        alert(err.message || 'Erro ao processar imagem de cenário.');
      } finally {
        if (e.target) e.target.value = '';
      }
    };
  }

  if (inputUploadAcc) {
    inputUploadAcc.onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const validated = await validateAndSanitizeImageUpload(file, 'accessory');
        const defaultAnchor = state.accessoryConfig?.anchor || 'head';

        const newAcc = {
          id: validated.id,
          name: validated.name,
          fileName: validated.fileName,
          url: validated.dataUrl,
          defaultAnchor
        };

        await RPGAssetVault.save('accessories', newAcc);
        customAccessoriesMap.set(validated.id, newAcc);
        videoEffects.registerAccessory(validated.id, validated.dataUrl);

        try {
          const res = await fetch('/api/custom-assets/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              type: 'accessory',
              fileName: validated.fileName,
              dataUrl: validated.dataUrl,
              anchor: defaultAnchor
            })
          });
          if (res.ok) {
            const data = await res.json();
            if (data?.file?.url) {
              newAcc.url = data.file.url;
              customAccessoriesMap.set(validated.id, newAcc);
              videoEffects.registerAccessory(validated.id, data.file.url);
              RPGAssetVault.save('accessories', newAcc);
            }
          }
        } catch (err) {}

        state.selectedAccessory = validated.id;
        state.customAccessory = newAcc.url;
        StorageService.set(STORAGE_KEYS.ACCESSORY, validated.id);
        StorageService.set(STORAGE_KEYS.CUSTOM_ACCESSORY, newAcc.url);

        renderAccessoryCards();
        applyFiltersAndAvatarVisuals();
        showLayoutNotification('🎩 Acessório validado e salvo com sucesso!');
      } catch (err) {
        alert(err.message || 'Erro ao processar imagem do acessório.');
      } finally {
        if (e.target) e.target.value = '';
      }
    };
  }

  if (btnRemoveBg) {
    btnRemoveBg.onclick = (e) => {
      e.stopPropagation();
      state.customBg = null;
      state.bgPreset = 'none';
      try { safeStorage.removeItem(STORAGE_KEYS.CUSTOM_BG); } catch (err) {}
      StorageService.set(STORAGE_KEYS.BG_PRESET, 'none');
      updateBgCardSelection();
      applyFiltersAndAvatarVisuals();
      showLayoutNotification('Cenário desativado.');
    };
  }

  if (btnRemoveAcc) {
    btnRemoveAcc.onclick = (e) => {
      e.stopPropagation();
      state.customAccessory = null;
      state.selectedAccessory = 'none';
      try { safeStorage.removeItem(STORAGE_KEYS.CUSTOM_ACCESSORY); } catch (err) {}
      StorageService.set(STORAGE_KEYS.ACCESSORY, 'none');
      updateAccCardSelection();
      applyFiltersAndAvatarVisuals();
      showLayoutNotification('Acessório desativado.');
    };
  }

  const handleSliderInput = () => {
    if (sliderScale) state.accessoryConfig.scale = parseInt(sliderScale.value, 10);
    if (sliderPosY) state.accessoryConfig.y = parseInt(sliderPosY.value, 10);
    if (sliderPosX) state.accessoryConfig.x = parseInt(sliderPosX.value, 10);

    if (labelScale) labelScale.textContent = `${state.accessoryConfig.scale}%`;
    if (labelPosY) labelPosY.textContent = `${state.accessoryConfig.y}%`;
    if (labelPosX) labelPosX.textContent = `${state.accessoryConfig.x}%`;

    StorageService.set(STORAGE_KEYS.ACCESSORY_CONFIG, JSON.stringify(state.accessoryConfig));
    applyFiltersAndAvatarVisuals();
  };

  [sliderScale, sliderPosY, sliderPosX].forEach(s => {
    if (s) s.oninput = handleSliderInput;
  });

  if (btnResetPos) {
    btnResetPos.onclick = () => {
      const anchor = state.accessoryConfig?.anchor || 'head';
      setAccessoryAnchor(anchor, true);
      showLayoutNotification('Posição restaurada para a âncora padrão.');
    };
  }

  // Mídias customizadas de cenários/acessórios carregam sob demanda apenas quando a aba de filtros for aberta
  updateBgCardSelection();
  updateAccCardSelection();
  updateAccSlidersUi();

  // --- SEÇÃO 4: FILTROS DE CLIMA & ILUMINAÇÃO ---
  const filterBtns = modal.querySelectorAll('.btn-color-filter');
  const updateFilterBtnsUi = () => {
    filterBtns.forEach(btn => {
      if (btn.getAttribute('data-filter') === state.colorFilter) {
        btn.classList.add('active');
      } else {
        btn.classList.remove('active');
      }
    });
  };

  filterBtns.forEach(btn => {
    btn.onclick = () => {
      const filter = btn.getAttribute('data-filter');
      state.colorFilter = filter;
      StorageService.set(STORAGE_KEYS.COLOR_FILTER, filter);
      updateFilterBtnsUi();
      applyFiltersAndAvatarVisuals();
    };
  });

  updateFilterBtnsUi();
}

// ============================================================================
// ABA DE VERSÃO E ATUALIZAÇÕES NAS CONFIGURAÇÕES
// ============================================================================
function setupVersionSettingsTab(modal) {
  const versionPill = document.getElementById('version-pill-badge');
  const versionText = document.getElementById('version-current-text');
  const envText = document.getElementById('version-runtime-env');
  const updatedAtText = document.getElementById('version-updated-at');
  const btnCheckUpdate = document.getElementById('btn-check-update-manual');
  const btnCheckText = document.getElementById('btn-check-update-text');
  const btnInstallNow = document.getElementById('btn-install-update-now');
  const btnDirectDownloadExe = document.getElementById('btn-download-direct-exe');
  const btnStoreWingetUpdate = document.getElementById('btn-store-winget-update');
  const btnOpenStoreUpdate = document.getElementById('btn-open-store-update');
  const btnOpenStoreDownloads = document.getElementById('btn-open-store-downloads');
  const btnForceRefreshWeb = document.getElementById('btn-force-refresh-web');
  const statusIndicator = document.getElementById('version-status-indicator');
  const feedbackBox = document.getElementById('version-feedback-box');
  const feedbackIcon = document.getElementById('version-feedback-icon');
  const feedbackMsg = document.getElementById('version-feedback-msg');
  const progressWrapper = document.getElementById('version-progress-wrapper');
  const progressLabel = document.getElementById('version-download-status-label');
  const progressPct = document.getElementById('version-download-pct');
  const progressBar = document.getElementById('version-download-bar');

  const isElectronApp = !!(window.electronAPI && window.electronAPI.isElectron);
  let currentAppVersion = APP_VERSION;
  let isWindowsStoreApp = false;
  let hasWingetUpdater = false;
  let wingetFailedOnMachine = false;
  if (versionPill) versionPill.textContent = `v${currentAppVersion}`;
  if (versionText) versionText.innerHTML = `Versão atual: <strong>v${currentAppVersion}</strong>`;

  function syncStoreUpdateButtonsVisibility() {
    if (!isWindowsStoreApp) return;
    const showWinget = hasWingetUpdater && !wingetFailedOnMachine;
    if (btnStoreWingetUpdate) {
      btnStoreWingetUpdate.classList.toggle('hidden', !showWinget);
    }
    if (btnOpenStoreUpdate) {
      btnOpenStoreUpdate.classList.remove('hidden');
      btnOpenStoreUpdate.style.background = showWinget ? 'rgba(35, 165, 90, 0.2)' : 'var(--accent-green)';
      btnOpenStoreUpdate.style.border = showWinget ? '1px solid var(--accent-green)' : 'none';
    }
    if (btnOpenStoreDownloads) {
      btnOpenStoreDownloads.classList.remove('hidden');
    }
  }

  if (btnStoreWingetUpdate) {
    btnStoreWingetUpdate.onclick = async () => {
      btnStoreWingetUpdate.disabled = true;
      setFeedback('🔄', 'Fechando o Sussurro para forçar a atualização pela Microsoft Store (winget) e reabrir automaticamente...', 'info');
      const ok = await triggerWindowsStoreUpdateFlow('winget', latestGhReleaseTag || currentAppVersion, false);
      if (!ok) {
        btnStoreWingetUpdate.disabled = false;
        hasWingetUpdater = false;
        wingetFailedOnMachine = true;
        syncStoreUpdateButtonsVisibility();
        setFeedback('⚠️', 'O winget não conseguiu atualizar neste PC. Clique em <strong>Fechar e Atualizar na Store</strong> para atualizar direto pela Microsoft Store.', 'warn');
      }
    };
  }
  if (btnOpenStoreUpdate) {
    btnOpenStoreUpdate.onclick = async () => {
      btnOpenStoreUpdate.disabled = true;
      setFeedback('🛍️', 'Fechando o Sussurro e abrindo a Microsoft Store — aguarde alguns segundos na Loja para concluir a atualização...', 'info');
      const ok = await triggerWindowsStoreUpdateFlow('store', latestGhReleaseTag || currentAppVersion, false);
      if (!ok) {
        btnOpenStoreUpdate.disabled = false;
      }
    };
  }
  if (btnOpenStoreDownloads) {
    btnOpenStoreDownloads.onclick = () => openMicrosoftStore(STORE_DOWNLOADS_URI);
  }

  // Obter versão instalada do Electron
  if (isElectronApp && typeof window.electronAPI.getAppVersion === 'function') {
    window.electronAPI.getAppVersion().then(async (info) => {
      if (info && info.version) {
        currentAppVersion = info.version;
        isWindowsStoreApp = !!info.isWindowsStore;
        if (versionPill) versionPill.textContent = `v${info.version}`;
        if (versionText) versionText.innerHTML = `Versão instalada: <strong>v${info.version}</strong>`;
        if (envText) {
          envText.textContent = isWindowsStoreApp
            ? 'Microsoft Store (Windows)'
            : (info.isPackaged ? 'Desktop Oficial (Electron Windows)' : 'Modo Desenvolvimento (Electron)');
        }
        syncSettingsDeviceContext({ isWindowsStore: isWindowsStoreApp, version: info.version });
        if (isWindowsStoreApp) {
          if (statusIndicator) {
            statusIndicator.textContent = '🛍️ Microsoft Store';
          }
          if (typeof window.electronAPI.getStoreUpdaterStatus === 'function') {
            try {
              const st = await window.electronAPI.getStoreUpdaterStatus(currentAppVersion);
              hasWingetUpdater = !!st?.hasWinget;
              wingetFailedOnMachine = !!st?.wingetFailed;
            } catch (e) {}
          }
          syncStoreUpdateButtonsVisibility();
        }
      }
    }).catch(() => {});
  } else {
    const plat = getSettingsPlatformInfo();
    if (envText) envText.textContent = plat.versionEnvLabel;
  }

  function setFeedback(icon, message, type = 'info') {
    if (feedbackIcon) feedbackIcon.textContent = icon;
    if (feedbackMsg) feedbackMsg.innerHTML = message;
    if (feedbackBox) {
      if (type === 'success') {
        feedbackBox.style.borderColor = 'rgba(35, 165, 90, 0.4)';
        feedbackBox.style.backgroundColor = 'rgba(35, 165, 90, 0.08)';
      } else if (type === 'warn') {
        feedbackBox.style.borderColor = 'rgba(240, 178, 50, 0.4)';
        feedbackBox.style.backgroundColor = 'rgba(240, 178, 50, 0.08)';
      } else if (type === 'error') {
        feedbackBox.style.borderColor = 'rgba(237, 66, 69, 0.4)';
        feedbackBox.style.backgroundColor = 'rgba(237, 66, 69, 0.08)';
      } else {
        feedbackBox.style.borderColor = 'var(--border-subtle)';
        feedbackBox.style.backgroundColor = 'var(--bg-card)';
      }
    }
  }

  // Listener para o botão de Procurar Update
  if (btnCheckUpdate) {
    btnCheckUpdate.onclick = async () => {
      if (btnCheckText) btnCheckText.textContent = 'procurando...';
      btnCheckUpdate.disabled = true;
      if (progressWrapper) progressWrapper.classList.add('hidden');
      if (btnDirectDownloadExe) btnDirectDownloadExe.classList.add('hidden');
      if (btnForceRefreshWeb) btnForceRefreshWeb.classList.add('hidden');
      setFeedback('🔍', 'Verificando atualizações no GitHub e no servidor...', 'info');

      // --- MODO WEB / PWA ---
      if (!isElectronApp) {
        try {
          // Consulta versão do servidor
          const resVersion = await fetch(`/api/version?t=${Date.now()}`, { cache: 'no-store' });
          let serverVer = currentAppVersion;
          if (resVersion.ok) {
            const vData = await resVersion.json();
            if (vData?.version) serverVer = vData.version;
          }

          // Consulta versão mais recente no GitHub Releases
          let latestGhVer = serverVer;
          let ghPublishedAt = 'Hoje';
          try {
            const ghRes = await fetch('https://api.github.com/repos/Hardiscore/Sussuro/releases/latest', {
              headers: { 'Accept': 'application/vnd.github.v3+json' }
            });
            if (ghRes.ok) {
              const ghData = await ghRes.json();
              latestGhVer = (ghData.tag_name || ghData.name || '').replace(/^v/, '');
              if (ghData.published_at) {
                ghPublishedAt = new Date(ghData.published_at).toLocaleDateString('pt-BR');
              }
            }
          } catch (e) {}

          if (updatedAtText) updatedAtText.textContent = ghPublishedAt;

          const isNewer = compareVersions(latestGhVer, currentAppVersion) > 0 || compareVersions(serverVer, currentAppVersion) > 0;
          if (isNewer) {
            const targetVer = compareVersions(latestGhVer, serverVer) > 0 ? latestGhVer : serverVer;
            setFeedback('🚀', `Nova versão <strong>v${targetVer}</strong> encontrada! Atualizando aplicação Web agora...`, 'success');
            if (btnForceRefreshWeb) btnForceRefreshWeb.classList.remove('hidden');

            // Limpa caches e Service Worker para carregar a versão nova
            if ('caches' in window) {
              const keys = await caches.keys();
              await Promise.all(keys.map(k => caches.delete(k)));
            }
            if ('serviceWorker' in navigator) {
              const regs = await navigator.serviceWorker.getRegistrations();
              await Promise.all(regs.map(r => r.unregister()));
            }

            setTimeout(() => {
              window.location.href = window.location.origin + window.location.pathname + '?v=' + Date.now();
            }, 800);
            return;
          } else {
            setFeedback('✅', `O Sussurro Web já está na versão mais recente (<strong>v${currentAppVersion}</strong>).`, 'success');
            if (btnForceRefreshWeb) btnForceRefreshWeb.classList.remove('hidden');
          }
        } catch (webErr) {
          console.warn('[VersionTab] Erro ao verificar versão web:', webErr);
          setFeedback('ℹ️', `Versão Web atual: <strong>v${currentAppVersion}</strong>.`, 'info');
          if (btnForceRefreshWeb) btnForceRefreshWeb.classList.remove('hidden');
        } finally {
          setTimeout(() => {
            if (btnCheckText) btnCheckText.textContent = 'procurar update';
            btnCheckUpdate.disabled = false;
          }, 800);
        }
        return;
      }

      // --- MODO DESKTOP ELECTRON ---
      if (isWindowsStoreApp) {
        try {
          const ghInfo = await fetchLatestGithubReleaseInfo();
          if (ghInfo) {
            if (updatedAtText) updatedAtText.textContent = ghInfo.releaseDate;
            if (typeof window.electronAPI.getStoreUpdaterStatus === 'function') {
              try {
                const st = await window.electronAPI.getStoreUpdaterStatus(ghInfo.latestTag || currentAppVersion);
                hasWingetUpdater = !!st?.hasWinget;
                wingetFailedOnMachine = !!st?.wingetFailed;
              } catch (e) {}
            }
            syncStoreUpdateButtonsVisibility();
            if (ghInfo.latestTag && compareVersions(ghInfo.latestTag, currentAppVersion) > 0) {
              latestGhReleaseTag = ghInfo.latestTag;
              const showWinget = hasWingetUpdater && !wingetFailedOnMachine;
              if (showWinget) {
                setFeedback('🚀', `Nova versão <strong>v${escapeHtml(ghInfo.latestTag)}</strong> disponível! Use <strong>Atualizar Automático (winget)</strong> ou <strong>Fechar e Atualizar na Store</strong> (o app precisa fechar para a Loja concluir sem erros).`, 'success');
              } else if (wingetFailedOnMachine) {
                setFeedback('🛍️', `Nova versão <strong>v${escapeHtml(ghInfo.latestTag)}</strong> disponível! O winget não conseguiu atualizar neste PC — use <strong>Fechar e Atualizar na Store</strong> e aguarde alguns segundos na Loja.`, 'warn');
              } else {
                setFeedback('🚀', `Nova versão <strong>v${escapeHtml(ghInfo.latestTag)}</strong> disponível! Clique em <strong>Fechar e Atualizar na Store</strong> e aguarde alguns segundos na Loja.`, 'success');
              }
              showAppUpdateReadyModal(ghInfo.latestTag, {
                isStore: true,
                hasWinget: showWinget,
                wingetFailed: wingetFailedOnMachine,
                autoTrigger: false
              });
            } else {
              setFeedback('✅', `Seu Sussurro da Microsoft Store já está na versão mais recente (<strong>v${escapeHtml(currentAppVersion)}</strong>).`, 'success');
            }
          } else {
            setFeedback('🛍️', `Versão instalada via <strong>Microsoft Store (v${escapeHtml(currentAppVersion)})</strong>. Use os botões acima para abrir a página do Sussurro ou verificar atualizações na Loja.`, 'info');
          }
        } catch (storeErr) {
          console.warn('[VersionTab] Erro ao verificar update da Store:', storeErr);
          setFeedback('🛍️', `Não foi possível consultar a última versão agora. Você pode abrir diretamente a Microsoft Store pelos botões acima.`, 'warn');
        } finally {
          setTimeout(() => {
            if (btnCheckText) btnCheckText.textContent = 'procurar update';
            btnCheckUpdate.disabled = false;
          }, 600);
        }
        return;
      }
      try {
        updaterState = 'checking';
        updaterError = null;
        if (typeof window.electronAPI.checkForUpdatesManual === 'function') {
          window.electronAPI.checkForUpdatesManual();
        }

        const ghRes = await fetch('https://api.github.com/repos/Hardiscore/Sussuro/releases/latest', {
          headers: { 'Accept': 'application/vnd.github.v3+json' }
        });

        if (ghRes.ok) {
          const release = await ghRes.json();
          const latestTag = (release.tag_name || release.name || '').replace(/^v/, '');
          const releaseDate = release.published_at ? new Date(release.published_at).toLocaleDateString('pt-BR') : 'Hoje';
          if (updatedAtText) updatedAtText.textContent = releaseDate;

          const isNewer = compareVersions(latestTag, currentAppVersion) > 0;
          if (isNewer) {
            latestGhReleaseTag = latestTag;
            const exeAsset = Array.isArray(release.assets) && release.assets.find(a => a.name && a.name.toLowerCase().endsWith('.exe'));
            ghHasLatestYml = Array.isArray(release.assets) && release.assets.some(a => a.name === 'latest.yml');
            latestGhExeUrl = exeAsset ? exeAsset.browser_download_url : null;
            if (latestGhExeUrl && btnDirectDownloadExe) {
              btnDirectDownloadExe.href = latestGhExeUrl;
              btnDirectDownloadExe.classList.remove('hidden');
            }
            showUpdaterOutcome();
          } else if (!updaterState || updaterState === 'checking' || updaterState === 'not-available') {
            setFeedback('✅', `O Sussurro RPG já está atualizado na versão mais recente (<strong>v${currentAppVersion}</strong>).`, 'success');
            if (progressWrapper) progressWrapper.classList.add('hidden');
          }
        }
      } catch (err) {
        console.warn('[VersionTab] Erro ao consultar GitHub API:', err);
      } finally {
        setTimeout(() => {
          if (btnCheckText) btnCheckText.textContent = 'procurar update';
          btnCheckUpdate.disabled = false;
        }, 1200);
      }
    };
  }

  let latestGhReleaseTag = null;
  let latestGhExeUrl = null;
  let ghHasLatestYml = false;
  // Estado do atualizador automático (electron-updater): null | checking | available | downloading | downloaded | not-available | error | missing
  let updaterState = null;
  let updaterError = null;
  const logLink = ' <a href="#" class="open-updater-log" style="color: var(--accent-blurple); text-decoration: underline;">abrir registro de atualização</a>';

  // Decide a mensagem combinando o resultado do GitHub com o do atualizador automático (sem um sobrescrever o outro)
  function showUpdaterOutcome() {
    const hasNewer = latestGhReleaseTag && compareVersions(latestGhReleaseTag, currentAppVersion) > 0;
    if (updaterState === 'downloaded' || updaterState === 'available' || updaterState === 'downloading') return; // já tratado pelos eventos
    if (updaterState === 'error') {
      setFeedback('⚠️', `A atualização automática falhou: <strong>${escapeHtml(updaterError || 'erro desconhecido')}</strong>.${hasNewer && latestGhExeUrl ? ' Baixe o instalador pelo botão abaixo.' : ''}${logLink}`, 'warn');
      if (progressWrapper) progressWrapper.classList.add('hidden');
      return;
    }
    if (updaterState === 'missing') {
      setFeedback('⚠️', `O atualizador automático não carregou neste computador (${escapeHtml(updaterError || 'motivo desconhecido')}).${hasNewer ? ` Versão <strong>v${latestGhReleaseTag}</strong> disponível: baixe pelo botão abaixo.` : ''}${logLink}`, 'warn');
      return;
    }
    if (!hasNewer) return;
    if (!latestGhExeUrl) {
      setFeedback('⚠️', `Versão <strong>v${latestGhReleaseTag}</strong> encontrada no GitHub, porém o instalador ainda não foi anexado à Release. Tente novamente em alguns instantes.`, 'warn');
      return;
    }
    if (updaterState === 'not-available') {
      setFeedback('⚠️', `Versão <strong>v${latestGhReleaseTag}</strong> existe no GitHub, mas o atualizador automático não a reconheceu${ghHasLatestYml ? '' : ' (falta o latest.yml na Release)'}. Baixe pelo botão abaixo.${logLink}`, 'warn');
      return;
    }
    setFeedback('📦', `Nova versão <strong>v${latestGhReleaseTag}</strong> encontrada! Aguardando o atualizador automático iniciar o download...`, 'info');
  }

  document.addEventListener('click', (e) => {
    const link = e.target.closest && e.target.closest('.open-updater-log');
    if (!link) return;
    e.preventDefault();
    if (window.electronAPI && typeof window.electronAPI.openUpdaterLog === 'function') window.electronAPI.openUpdaterLog();
  });

  // Ouvintes de eventos do Electron AutoUpdater
  if (isElectronApp) {
    if (typeof window.electronAPI.onUpdateChecking === 'function') {
      window.electronAPI.onUpdateChecking(() => {
        setFeedback('🔍', 'Verificando atualizações no GitHub Releases...', 'info');
      });
    }

    if (typeof window.electronAPI.onUpdateAvailable === 'function') {
      window.electronAPI.onUpdateAvailable((info) => {
        const newVer = info?.version || '';
        updaterState = 'available';
        latestGhReleaseTag = newVer;
        setFeedback('📦', `Nova versão <strong>v${newVer}</strong> detectada! Baixando atualização em segundo plano...`, 'success');
        if (progressWrapper) progressWrapper.classList.remove('hidden');
      });
    }

    if (typeof window.electronAPI.onUpdateProgress === 'function') {
      window.electronAPI.onUpdateProgress((progress) => {
        updaterState = 'downloading';
        if (progressWrapper) progressWrapper.classList.remove('hidden');
        const pct = Math.round(progress.percent || 0);
        if (progressPct) progressPct.textContent = `${pct}%`;
        if (progressBar) progressBar.style.width = `${pct}%`;
        const mbTransferred = (progress.transferred / 1048576).toFixed(1);
        const mbTotal = (progress.total / 1048576).toFixed(1);
        if (progressLabel) progressLabel.textContent = `Baixando instalador: ${mbTransferred}MB de ${mbTotal}MB (${pct}%)`;
      });
    }

    if (typeof window.electronAPI.onUpdateDownloaded === 'function') {
      window.electronAPI.onUpdateDownloaded((info) => {
        const newVer = info?.version || '';
        updaterState = 'downloaded';
        setFeedback('🎉', `Atualização <strong>v${newVer}</strong> pronta para instalação!`, 'success');
        if (progressWrapper) progressWrapper.classList.add('hidden');
        if (btnInstallNow) btnInstallNow.classList.remove('hidden');
        showAppUpdateReadyModal(newVer);
      });
    }

    if (typeof window.electronAPI.onUpdateNotAvailable === 'function') {
      window.electronAPI.onUpdateNotAvailable((info) => {
        if (info && info.reason === 'updater-missing') {
          updaterState = 'missing';
          updaterError = info.error || null;
          showUpdaterOutcome();
          return;
        }
        if (info && info.reason === 'windows-store') {
          updaterState = 'not-available';
          setFeedback('🛍️', `Versão instalada via <strong>Microsoft Store (v${currentAppVersion})</strong>. As atualizações são gerenciadas pela própria Loja.`, 'info');
          return;
        }
        if (info && info.reason === 'dev') {
          updaterState = 'not-available';
          setFeedback('ℹ️', 'Modo de desenvolvimento: a atualização automática só funciona no app instalado (.exe).', 'info');
          return;
        }
        updaterState = 'not-available';
        if (latestGhReleaseTag && compareVersions(latestGhReleaseTag, currentAppVersion) > 0) {
          showUpdaterOutcome();
          return;
        }
        setFeedback('✅', `O Sussurro RPG já está atualizado na versão mais recente (<strong>v${currentAppVersion}</strong>).`, 'success');
        if (progressWrapper) progressWrapper.classList.add('hidden');
      });
    }

    if (typeof window.electronAPI.onUpdateError === 'function') {
      window.electronAPI.onUpdateError((err) => {
        console.warn('[AutoUpdater] Evento de erro:', err);
        updaterState = 'error';
        updaterError = err?.message || 'Falha no download';
        if (progressWrapper) progressWrapper.classList.add('hidden');
        showUpdaterOutcome();
      });
    }
  }

  // Ação de forçar atualização / recarregamento Web
  if (btnForceRefreshWeb) {
    btnForceRefreshWeb.onclick = async () => {
      btnForceRefreshWeb.disabled = true;
      setFeedback('🔄', 'Limpando caches do navegador e recarregando para a versão mais recente...', 'info');
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
      setTimeout(() => {
        window.location.href = window.location.origin + window.location.pathname + '?v=' + Date.now();
      }, 500);
    };
  }

  // Ação de Reiniciar e Atualizar (Abre modal estilizado)
  if (btnInstallNow) {
    btnInstallNow.onclick = () => {
      showAppUpdateReadyModal(latestGhReleaseTag || currentAppVersion);
    };
  }
}

/**
 * Exibe a janela modal moderna com as cores do Sussurro (azul e branco) avisando
 * que a atualização foi baixada e só precisa reiniciar para aplicar tudo sozinho.
 */
let storeAutoCountdownTimer = null;

function clearStoreAutoCountdown() {
  if (storeAutoCountdownTimer) {
    clearInterval(storeAutoCountdownTimer);
    storeAutoCountdownTimer = null;
  }
}

export function showAppUpdateReadyModal(newVersion = '', options = {}) {
  const isStore = !!(options && options.isStore);
  const wingetFailed = !!(options && options.wingetFailed);
  const hasWinget = !!(options && options.hasWinget) && !wingetFailed;
  const autoTrigger = !!(options && options.autoTrigger) && hasWinget;
  const cleanVer = String(newVersion || '').replace(/^v/i, '').trim();

  const modal = document.getElementById('app-update-ready-modal');
  const titleEl = document.getElementById('update-modal-title');
  const descEl = document.getElementById('update-modal-desc');
  const infoTextEl = document.getElementById('update-modal-info-text');
  const tag = document.getElementById('update-modal-version-tag');
  const btnRestart = document.getElementById('btn-update-modal-restart');
  const btnRestartText = document.getElementById('btn-update-modal-restart-text');
  const btnStoreOpen = document.getElementById('btn-update-modal-store-open');
  const btnStoreDownloads = document.getElementById('btn-update-modal-store-downloads');
  const btnDismiss = document.getElementById('btn-update-modal-dismiss');

  if (!modal) return;
  clearStoreAutoCountdown();
  if (tag && cleanVer) {
    tag.textContent = `v${cleanVer}`;
  }

  if (btnRestart) btnRestart.disabled = false;
  if (btnStoreOpen) btnStoreOpen.disabled = false;

  const closeUpdateModal = (markCancelled = false) => {
    clearStoreAutoCountdown();
    if (markCancelled && isStore && cleanVer && window.electronAPI && typeof window.electronAPI.markStoreAutoAttempted === 'function') {
      window.electronAPI.markStoreAutoAttempted(cleanVer).catch(() => {});
    }
    modal.classList.add('hidden');
  };

  if (isStore) {
    const startStoreFlow = async (mode, isAuto = false) => {
      clearStoreAutoCountdown();
      if (btnRestart) btnRestart.disabled = true;
      if (btnStoreOpen) btnStoreOpen.disabled = true;
      if (btnRestartText) {
        btnRestartText.textContent = mode === 'winget'
          ? 'Fechando e atualizando via winget...'
          : 'Fechando e abrindo Microsoft Store...';
      }
      if (infoTextEl) {
        infoTextEl.textContent = mode === 'winget'
          ? 'O Sussurro está fechando para rodar o winget sem bloqueio e reabrir sozinho na versão nova.'
          : 'O Sussurro está fechando para abrir a Microsoft Store — aguarde alguns segundos na Loja que ela atualiza e reabre o app.';
      }
      const ok = await triggerWindowsStoreUpdateFlow(mode, cleanVer, isAuto);
      if (!ok) {
        if (mode === 'winget') {
          showAppUpdateReadyModal(cleanVer, {
            isStore: true,
            hasWinget: false,
            wingetFailed: true,
            autoTrigger: false
          });
          return;
        }
        if (btnRestart) btnRestart.disabled = false;
        if (btnStoreOpen) btnStoreOpen.disabled = false;
        closeUpdateModal(false);
      }
    };

    if (titleEl) {
      titleEl.textContent = wingetFailed ? 'Atualizar pela Microsoft Store' : 'Nova Versão Disponível';
    }
    if (descEl) {
      if (wingetFailed) {
        descEl.innerHTML = 'A atualização automática pelo <strong>winget</strong> não funcionou neste computador. Feche o Sussurro por aqui e abra direto na <strong>Microsoft Store</strong> para atualizar.';
      } else if (hasWinget) {
        descEl.innerHTML = 'Uma nova versão do <strong>Sussurro RPG</strong> foi lançada! Como o app veio da Microsoft Store, ele precisa fechar por completo para atualizar sem erro.';
      } else {
        descEl.innerHTML = 'Uma nova versão do <strong>Sussurro RPG</strong> foi lançada! Como você instalou pela Microsoft Store, o app precisa fechar para a Loja concluir a atualização.';
      }
    }

    if (hasWinget) {
      if (btnRestartText) btnRestartText.textContent = 'Atualizar Agora (winget)';
      if (btnRestart) btnRestart.onclick = () => startStoreFlow('winget', false);
      if (btnStoreOpen) {
        btnStoreOpen.classList.remove('hidden');
        btnStoreOpen.onclick = () => startStoreFlow('store', false);
      }
    } else {
      if (btnRestartText) btnRestartText.textContent = 'Fechar e Abrir na Microsoft Store';
      if (btnRestart) btnRestart.onclick = () => startStoreFlow('store', false);
      if (btnStoreOpen) {
        btnStoreOpen.classList.add('hidden');
        btnStoreOpen.onclick = null;
      }
    }

    if (btnStoreDownloads) {
      btnStoreDownloads.classList.remove('hidden');
      btnStoreDownloads.onclick = () => openMicrosoftStore(STORE_DOWNLOADS_URI);
    }

    if (autoTrigger && hasWinget) {
      let secondsLeft = 4;
      const updateAutoNotice = () => {
        if (infoTextEl) {
          infoTextEl.textContent = `Atualizando automaticamente via winget em ${secondsLeft}s... O Sussurro vai fechar, atualizar e reabrir sozinho.`;
        }
        if (btnRestartText) {
          btnRestartText.textContent = `Atualizar Agora (${secondsLeft}s)`;
        }
      };
      updateAutoNotice();
      if (btnDismiss) btnDismiss.textContent = 'Cancelar / Depois';
      storeAutoCountdownTimer = setInterval(() => {
        secondsLeft -= 1;
        if (secondsLeft <= 0) {
          clearStoreAutoCountdown();
          startStoreFlow('winget', true);
        } else {
          updateAutoNotice();
        }
      }, 1000);
    } else {
      if (infoTextEl) {
        if (hasWinget) {
          infoTextEl.textContent = 'Clique em "Atualizar Agora (winget)" para fechar o app, forçar a atualização pela Store e reabrir sozinho automaticamente.';
        } else if (wingetFailed) {
          infoTextEl.textContent = 'Clique em "Fechar e Abrir na Microsoft Store" acima. Na página da Loja, aguarde alguns segundos que a atualização inicia e o Sussurro reabre sozinho.';
        } else {
          infoTextEl.textContent = 'Clique em "Fechar e Abrir na Microsoft Store" para encerrar o app, abrir a Loja sem erro de arquivo em uso e reabrir automaticamente após atualizar.';
        }
      }
      if (btnDismiss) btnDismiss.textContent = 'Depois';
    }
  } else {
    if (titleEl) titleEl.textContent = 'Atualização Pronta';
    if (descEl) descEl.innerHTML = 'Uma nova versão do <strong>Sussurro RPG</strong> foi baixada com sucesso e está pronta para uso!';
    if (infoTextEl) infoTextEl.textContent = 'O aplicativo só precisa reiniciar rapidinho. Ao confirmar, o app atualiza silenciosamente em segundo plano e reabre sozinho!';
    if (btnRestartText) btnRestartText.textContent = 'Reiniciar e Atualizar';
    if (btnStoreOpen) {
      btnStoreOpen.classList.add('hidden');
      btnStoreOpen.onclick = null;
    }
    if (btnStoreDownloads) {
      btnStoreDownloads.classList.add('hidden');
      btnStoreDownloads.onclick = null;
    }
    if (btnDismiss) btnDismiss.textContent = 'Depois (ao fechar o app)';
    if (btnRestart) {
      btnRestart.onclick = () => {
        btnRestart.disabled = true;
        if (btnRestartText) btnRestartText.textContent = 'Reiniciando o Sussurro...';
        if (window.electronAPI && typeof window.electronAPI.restartAndInstallUpdate === 'function') {
          window.electronAPI.restartAndInstallUpdate();
        }
      };
    }
  }

  modal.classList.remove('hidden');

  bindBackdropClose(modal, () => closeUpdateModal(autoTrigger));

  if (btnDismiss) {
    btnDismiss.onclick = () => closeUpdateModal(autoTrigger);
  }
}

const PUBLIC_APP_URL = 'https://sussurro-rpg.web.app';

function buildRoomInviteUrl(roomId, isPrivate = false) {
  let base = PUBLIC_APP_URL;
  if (typeof window !== 'undefined' && /^https?:$/i.test(window.location.protocol)) {
    const host = window.location.hostname || '';
    if (host && host !== 'localhost' && host !== '127.0.0.1') {
      base = window.location.origin;
    }
  }
  const url = new URL(base);
  url.searchParams.set('sala', roomId);
  if (isPrivate) url.searchParams.set('priv', '1');
  return url.toString();
}

function buildDesktopProtocolUrl(roomId, isPrivate = false) {
  const safeId = encodeURIComponent(String(roomId || '').trim());
  return `sussurro://sala/${safeId}${isPrivate ? '?priv=1' : ''}`;
}

async function copyTextToClipboardSafe(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch (e) {}
  return false;
}

let inviteCodeCopyTimer = null;
let inviteLinkCopyTimer = null;
let inviteModalBound = false;

function resetRoomInviteCopyBadges() {
  const btnCopyCode = document.getElementById('btn-invite-copy-code');
  const btnCopyLink = document.getElementById('btn-invite-copy-link');
  const linkBadge = document.getElementById('invite-link-copy-badge');
  clearTimeout(inviteCodeCopyTimer);
  clearTimeout(inviteLinkCopyTimer);
  if (btnCopyCode) {
    btnCopyCode.classList.remove('is-copied');
    btnCopyCode.textContent = 'Copiar Código';
  }
  if (btnCopyLink) {
    btnCopyLink.classList.remove('is-copied');
  }
  if (linkBadge) {
    linkBadge.textContent = 'Copiar';
  }
}

function setInviteBanFeedback(msg = '', isError = false) {
  const el = document.getElementById('invite-ban-feedback');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('hidden', !msg);
  el.classList.toggle('is-error', !!isError);
}

async function blockAccountInCurrentPermanentRoom(targetUser) {
  if (!state.currentRoomId || !state.authUser?.uid || !isPermanentRoomOwner(state.currentRoomMeta)) {
    setInviteBanFeedback('Apenas o dono da sala permanente pode bloquear contas.', true);
    return false;
  }
  if (!targetUser || !targetUser.uid) {
    setInviteBanFeedback('Conta não encontrada.', true);
    return false;
  }
  if (targetUser.uid === state.authUser.uid) {
    setInviteBanFeedback('Você não pode bloquear sua própria conta.', true);
    return false;
  }

  const displayName = targetUser.name || targetUser.nickname || targetUser.username || targetUser.handle || 'Aventureiro';
  try {
    await updatePermanentRoomBlockedUser(state.currentRoomId, state.authUser, targetUser.uid, {
      username: targetUser.username || targetUser.handle || null,
      handle: targetUser.handle || null,
      name: displayName
    });

    // Se o usuário bloqueado estiver na sala agora, expulsa imediatamente
    if (state.webrtc?.peers) {
      for (const [peerId, peerObj] of state.webrtc.peers.entries()) {
        const info = peerObj?.peerInfo;
        if (info?.accountUid === targetUser.uid) {
          await kickPeerFromCurrentRoom(peerId, info, info.name || displayName);
        }
      }
    }

    setInviteBanFeedback(`🚫 ${displayName} foi bloqueado(a) desta sala permanente.`);
    showLayoutNotification(`🚫 ${displayName} bloqueado(a) desta sala permanente.`);
    renderInviteModalFriends();
    renderInviteModalBanSection();
    return true;
  } catch (err) {
    setInviteBanFeedback(err?.message || 'Erro ao bloquear conta.', true);
    return false;
  }
}

async function unblockAccountInCurrentPermanentRoom(targetUid, displayLabel = 'Conta') {
  if (!state.currentRoomId || !state.authUser?.uid || !isPermanentRoomOwner(state.currentRoomMeta) || !targetUid) return false;
  try {
    await updatePermanentRoomBlockedUser(state.currentRoomId, state.authUser, targetUid, null);
    setInviteBanFeedback(`✅ ${displayLabel} desbloqueado(a) e liberado(a) para entrar novamente.`);
    showLayoutNotification(`✅ ${displayLabel} foi desbloqueado(a) da sala.`);
    renderInviteModalFriends();
    renderInviteModalBanSection();
    return true;
  } catch (err) {
    setInviteBanFeedback(err?.message || 'Erro ao desbloquear conta.', true);
    return false;
  }
}

function renderInviteModalBanSection() {
  const sec = document.getElementById('invite-modal-ban-section');
  const onlineWrap = document.getElementById('invite-ban-online-wrap');
  const onlineList = document.getElementById('invite-ban-online-list');
  const banList = document.getElementById('invite-ban-list');
  const banCount = document.getElementById('invite-ban-count');
  if (!sec) return;

  const canManage = !!(
    state.isInCall &&
    state.authUser?.uid &&
    state.currentRoomMeta?.isPermanent === true &&
    isPermanentRoomOwner(state.currentRoomMeta)
  );
  sec.classList.toggle('hidden', !canManage);
  if (!canManage) return;

  const blockedMap = (state.currentRoomBlockedUsers && typeof state.currentRoomBlockedUsers === 'object')
    ? state.currentRoomBlockedUsers
    : {};

  // Participantes com conta atualmente na chamada (rápido 1-clique para bloquear)
  if (onlineWrap && onlineList) {
    const onlineAccountPeers = [];
    const seenUids = new Set();
    if (state.webrtc?.peers) {
      for (const [, peerObj] of state.webrtc.peers.entries()) {
        const info = peerObj?.peerInfo;
        const uid = info?.accountUid;
        if (!uid || uid === state.authUser.uid || seenUids.has(uid) || blockedMap[uid]) continue;
        if (info.adminMonitor || info.isAdmin) continue;
        seenUids.add(uid);
        onlineAccountPeers.push({
          uid,
          name: info.name || info.accountUsername || 'Participante',
          username: info.accountUsername || info.accountHandle || null,
          handle: info.accountHandle || null
        });
      }
    }
    onlineWrap.classList.toggle('hidden', onlineAccountPeers.length === 0);
    onlineList.innerHTML = onlineAccountPeers.map((p) => {
      const label = p.handle ? `${p.name} (@${p.handle})` : p.name;
      return `<button type="button" class="btn-invite-ban-online-chip" data-ban-online-uid="${escapeHtml(p.uid)}" title="Bloquear e expulsar da sala">🚫 ${escapeHtml(label)}</button>`;
    }).join('');
    onlineList.querySelectorAll('.btn-invite-ban-online-chip').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const uid = btn.getAttribute('data-ban-online-uid');
        const target = onlineAccountPeers.find(p => p.uid === uid);
        if (!target) return;
        btn.disabled = true;
        await blockAccountInCurrentPermanentRoom(target);
      });
    });
  }

  // Lista de contas já bloqueadas
  const entries = Object.values(blockedMap).filter(Boolean).sort((a, b) => (b.blockedAt || 0) - (a.blockedAt || 0));
  if (banCount) banCount.textContent = String(entries.length);
  if (!banList) return;

  if (entries.length === 0) {
    banList.innerHTML = '<div class="invite-ban-empty">Nenhuma conta bloqueada nesta sala.</div>';
    return;
  }

  banList.innerHTML = entries.map((entry) => {
    const label = entry.name || entry.username || entry.handle || 'Conta';
    const handle = entry.username || entry.handle || '';
    return `
      <div class="friend-row-card" style="padding: 6px 9px;">
        <div class="friend-row-main">
          <div class="friend-row-text">
            <div class="friend-row-name">${escapeHtml(label)}</div>
            ${handle ? `<div class="friend-row-sub">@${escapeHtml(handle)}</div>` : ''}
          </div>
        </div>
        <button type="button" class="btn-friend-action btn-invite-unban-user" data-unban-uid="${escapeHtml(entry.uid)}" data-unban-label="${escapeHtml(label)}">Desbloquear</button>
      </div>
    `;
  }).join('');

  banList.querySelectorAll('.btn-invite-unban-user').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const uid = btn.getAttribute('data-unban-uid');
      const label = btn.getAttribute('data-unban-label') || 'Conta';
      if (!uid) return;
      btn.disabled = true;
      await unblockAccountInCurrentPermanentRoom(uid, label);
    });
  });
}

function setupRoomInviteModal() {
  if (inviteModalBound) return;
  inviteModalBound = true;

  const modal = document.getElementById('room-invite-modal');
  const btnCloseTop = document.getElementById('btn-close-invite-modal');
  const btnCloseBottom = document.getElementById('btn-invite-modal-close');
  const btnCopyCode = document.getElementById('btn-invite-copy-code');
  const btnCopyLink = document.getElementById('btn-invite-copy-link');
  const linkBadge = document.getElementById('invite-link-copy-badge');
  const banInput = document.getElementById('invite-ban-handle-input');
  const btnBanAdd = document.getElementById('btn-invite-ban-add');

  const closeModal = () => {
    modal?.classList.add('hidden');
  };

  if (modal) bindBackdropClose(modal, closeModal);
  if (btnCloseTop) btnCloseTop.addEventListener('click', closeModal);
  if (btnCloseBottom) btnCloseBottom.addEventListener('click', closeModal);

  const submitBanByHandle = async () => {
    if (!banInput || !btnBanAdd || !state.authUser?.uid) return;
    const raw = String(banInput.value || '').trim();
    const cleanHandle = normalizeUsernameHandle(raw);
    if (!cleanHandle || cleanHandle.length < 3) {
      setInviteBanFeedback('Digite um @usuário válido (mín. 3 caracteres).', true);
      return;
    }

    btnBanAdd.disabled = true;
    setInviteBanFeedback('Buscando conta...');
    try {
      // 1. Verifica entre participantes online na sala
      let target = null;
      if (state.webrtc?.peers) {
        for (const [, peerObj] of state.webrtc.peers.entries()) {
          const info = peerObj?.peerInfo;
          const pHandle = normalizeUsernameHandle(info?.accountHandle || info?.accountUsername || '');
          if (info?.accountUid && pHandle === cleanHandle) {
            target = {
              uid: info.accountUid,
              name: info.name || info.accountUsername || cleanHandle,
              username: info.accountUsername || info.accountHandle || cleanHandle,
              handle: info.accountHandle || cleanHandle
            };
            break;
          }
        }
      }
      // 2. Verifica na lista de amigos
      if (!target && Array.isArray(state.friends)) {
        const fMatch = state.friends.find(f => normalizeUsernameHandle(f.handle || f.username || '') === cleanHandle);
        if (fMatch?.uid) {
          target = {
            uid: fMatch.uid,
            name: fMatch.nickname || fMatch.username || cleanHandle,
            username: fMatch.username || fMatch.handle || cleanHandle,
            handle: fMatch.handle || cleanHandle
          };
        }
      }
      // 3. Busca direta no RTDB (/usernames/{handle})
      if (!target) {
        const results = await searchUsersByHandle(state.authUser, cleanHandle);
        const exact = results.find(r =>
          normalizeUsernameHandle(r.handle || r.username || '') === cleanHandle
        ) || (results.length === 1 ? results[0] : null);
        if (exact) target = exact;
      }

      if (!target) {
        const myHandle = normalizeUsernameHandle(state.accountHandle || state.accountUsername || '');
        if (myHandle && cleanHandle === myHandle) {
          setInviteBanFeedback('Você não pode bloquear sua própria conta.', true);
        } else {
          setInviteBanFeedback(`Nenhuma conta encontrada com @${cleanHandle}.`, true);
        }
        return;
      }

      const blocked = await blockAccountInCurrentPermanentRoom(target);
      if (blocked) {
        banInput.value = '';
      }
    } finally {
      btnBanAdd.disabled = false;
    }
  };

  if (btnBanAdd) {
    btnBanAdd.addEventListener('click', submitBanByHandle);
  }
  if (banInput) {
    banInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitBanByHandle();
      }
    });
  }

  if (btnCopyCode) {
    btnCopyCode.addEventListener('click', async () => {
      const roomId = state.currentRoomId || document.getElementById('call-room-title')?.textContent?.trim() || '';
      if (!roomId) return;
      const ok = await copyTextToClipboardSafe(roomId);
      if (ok) {
        btnCopyCode.classList.add('is-copied');
        btnCopyCode.textContent = '✓ Copiado!';
        clearTimeout(inviteCodeCopyTimer);
        inviteCodeCopyTimer = setTimeout(() => {
          btnCopyCode.classList.remove('is-copied');
          btnCopyCode.textContent = 'Copiar Código';
        }, 2000);
        showLayoutNotification(`📋 Código "${roomId}" copiado!`);
      }
    });
  }

  if (btnCopyLink) {
    btnCopyLink.addEventListener('click', async () => {
      const roomId = state.currentRoomId || document.getElementById('call-room-title')?.textContent?.trim() || '';
      if (!roomId) return;
      const inviteUrl = buildRoomInviteUrl(roomId, !!state.currentRoomIsPrivate);
      const ok = await copyTextToClipboardSafe(inviteUrl);
      if (ok) {
        btnCopyLink.classList.add('is-copied');
        if (linkBadge) linkBadge.textContent = '✓ Copiado!';
        clearTimeout(inviteLinkCopyTimer);
        inviteLinkCopyTimer = setTimeout(() => {
          btnCopyLink.classList.remove('is-copied');
          if (linkBadge) linkBadge.textContent = 'Copiar';
        }, 2000);
        showLayoutNotification('🔗 Link de convite copiado!');
      }
    });
  }
}

function openRoomInviteModal() {
  const modal = document.getElementById('room-invite-modal');
  const codeText = document.getElementById('invite-modal-code-text');
  const linkText = document.getElementById('invite-modal-link-text');
  const privacyTag = document.getElementById('invite-modal-privacy-tag');
  const roomId = state.currentRoomId || document.getElementById('call-room-title')?.textContent?.trim() || '';
  if (!modal || !roomId) return;

  const isPrivate = !!state.currentRoomIsPrivate;
  const inviteUrl = buildRoomInviteUrl(roomId, isPrivate);

  if (codeText) codeText.textContent = roomId;
  if (linkText) linkText.textContent = inviteUrl;
  if (privacyTag) {
    privacyTag.textContent = isPrivate ? '🔒 Sala Privada' : 'Sala Aberta';
  }

  setInviteBanFeedback('');
  resetRoomInviteCopyBadges();
  renderInviteModalFriends();
  renderInviteModalBanSection();
  modal.classList.remove('hidden');
}

function applyInviteToLobbyFields(roomId, isPrivate) {
  const roomInput = document.getElementById('input-room-id');
  if (roomInput) roomInput.value = roomId;

  state.isPrivateRoom = !!isPrivate;
  updatePrivateRoomBtnUI();
}

let incomingInviteSwitchTimer = null;
function showIncomingInviteModal(invite, mode = 'web') {
  const modal = document.getElementById('incoming-invite-modal');
  const titleEl = document.getElementById('incoming-invite-title');
  const privacyTag = document.getElementById('incoming-invite-privacy-tag');
  const descEl = document.getElementById('incoming-invite-desc');
  const hintEl = document.getElementById('incoming-invite-hint');
  const btnPrimary = document.getElementById('btn-incoming-invite-primary');
  const btnPrimaryText = document.getElementById('btn-incoming-invite-primary-text');
  const btnSecondary = document.getElementById('btn-incoming-invite-secondary');
  const btnDismiss = document.getElementById('btn-incoming-invite-dismiss');
  const btnCloseTop = document.getElementById('btn-close-incoming-invite-modal');

  if (!modal || !invite || !invite.roomId) return;

  const { roomId, isPrivate } = invite;
  const closeModal = () => modal.classList.add('hidden');
  bindBackdropClose(modal, closeModal);
  if (btnCloseTop) btnCloseTop.onclick = closeModal;
  if (btnDismiss) btnDismiss.onclick = closeModal;

  if (privacyTag) {
    privacyTag.textContent = isPrivate ? '🔒 Sala Privada' : 'Sala Aberta';
  }

  const isMobile = /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '') ||
    (window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const standalone = isStandalonePwa();

  if (mode === 'friend') {
    const invName = invite.roomName || roomId;
    if (titleEl) titleEl.textContent = isPrivate ? 'Chamada Privada de Amigo' : 'Convite de Amigo';
    if (descEl) {
      descEl.innerHTML = `<strong>${escapeHtml(invite.fromLabel || 'Seu amigo')}</strong> convidou você para ${isPrivate ? 'uma <strong>chamada privada</strong>' : `a sala <strong>${escapeHtml(invName)}</strong>`}.`;
    }
    if (hintEl) {
      hintEl.textContent = isPrivate
        ? 'Esta chamada é privada e não aparece na lista pública.'
        : 'Clique abaixo para entrar diretamente com seu amigo.';
    }
    if (btnPrimaryText) btnPrimaryText.textContent = '🎙️ Entrar na Chamada';
    if (btnPrimary) {
      btnPrimary.onclick = () => {
        closeModal();
        if (invite.id && state.authUser) {
          dismissRoomInvite(state.authUser, invite.id).catch(() => {});
        }
        setFriendsPanelOpen(false);
        startCall(roomId, { isPrivate: !!isPrivate, roomName: invName });
      };
    }
    if (btnSecondary) {
      btnSecondary.classList.remove('hidden');
      btnSecondary.textContent = '👁️ Entrar como Observador';
      btnSecondary.onclick = () => {
        closeModal();
        if (invite.id && state.authUser) {
          dismissRoomInvite(state.authUser, invite.id).catch(() => {});
        }
        setFriendsPanelOpen(false);
        startCall(roomId, { observer: true, isPrivate: !!isPrivate, roomName: invName });
      };
    }
    if (btnDismiss) {
      btnDismiss.textContent = 'Depois';
      btnDismiss.onclick = () => {
        closeModal();
      };
    }
  } else if (mode === 'electron-switch') {
    if (titleEl) titleEl.textContent = 'Trocar de Sala?';
    if (descEl) {
      descEl.innerHTML = `Você clicou em um convite para <strong>${escapeHtml(roomId)}</strong>, mas já está em outra chamada.`;
    }
    if (hintEl) {
      hintEl.textContent = 'Ao confirmar, você sairá da sala atual e entrará automaticamente na sala convidada.';
    }
    if (btnPrimaryText) btnPrimaryText.textContent = '🔄 Trocar para esta Sala';
    if (btnSecondary) btnSecondary.classList.add('hidden');
    if (btnDismiss) btnDismiss.textContent = 'Continuar na Sala Atual';
    if (btnPrimary) {
      btnPrimary.onclick = () => {
        closeModal();
        leaveCall({ toLobby: false });
        clearTimeout(incomingInviteSwitchTimer);
        incomingInviteSwitchTimer = setTimeout(() => {
          applyInviteToLobbyFields(roomId, isPrivate);
          startCall(roomId, { isPrivate: !!isPrivate });
        }, 700);
      };
    }
  } else if (!isMobile && !standalone) {
    // Navegador Desktop: oferece abrir no app instalado do PC (protocolo sussurro://) ou entrar direto no navegador
    if (titleEl) titleEl.textContent = 'Convite para Chamada';
    if (descEl) {
      descEl.innerHTML = `Você recebeu um convite para entrar na sala <strong>${escapeHtml(roomId)}</strong>.`;
    }
    if (hintEl) {
      hintEl.textContent = 'Se você já tem o Sussurro instalado no Windows, clique em "Abrir no App do PC". Ou entre direto pelo navegador.';
    }
    if (btnPrimaryText) btnPrimaryText.textContent = '💻 Abrir no App do PC';
    if (btnPrimary) {
      btnPrimary.onclick = () => {
        const protoUrl = buildDesktopProtocolUrl(roomId, isPrivate);
        const link = document.createElement('a');
        link.href = protoUrl;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        link.remove();
      };
    }
    if (btnSecondary) {
      btnSecondary.classList.remove('hidden');
      btnSecondary.textContent = '🌐 Entrar pelo Navegador';
      btnSecondary.onclick = () => {
        closeModal();
        startCall(roomId, { isPrivate: !!isPrivate });
      };
    }
    if (btnDismiss) btnDismiss.textContent = 'Agora não';
  } else {
    // Celular / PWA: toque único desbloqueia microfone e áudio em segundo plano
    if (titleEl) titleEl.textContent = 'Convite para Chamada';
    if (descEl) {
      descEl.innerHTML = `Você recebeu um convite para entrar na sala <strong>${escapeHtml(roomId)}</strong>.`;
    }
    if (hintEl) {
      hintEl.textContent = 'Toque abaixo para entrar na conversa com áudio e microfone liberados.';
    }
    if (btnPrimaryText) btnPrimaryText.textContent = '🎙️ Entrar na Chamada';
    if (btnPrimary) {
      btnPrimary.onclick = () => {
        closeModal();
        startCall(roomId, { isPrivate: !!isPrivate });
      };
    }
    if (btnSecondary) {
      btnSecondary.classList.remove('hidden');
      btnSecondary.textContent = '👁️ Entrar como Observador';
      btnSecondary.onclick = () => {
        closeModal();
        startCall(roomId, { observer: true, isPrivate: !!isPrivate });
      };
    }
    if (btnDismiss) btnDismiss.textContent = 'Agora não';
  }

  modal.classList.remove('hidden');
}

function handleIncomingRoomInvite(invite) {
  if (!invite || !invite.roomId) return;
  const roomId = String(invite.roomId).trim();
  const isPrivate = !!invite.isPrivate;
  if (!roomId) return;

  applyInviteToLobbyFields(roomId, isPrivate);

  const isElectron = !!(window.electronAPI && window.electronAPI.isElectron);
  if (isElectron) {
    if (!state.isInCall) {
      document.getElementById('room-invite-modal')?.classList.add('hidden');
      document.getElementById('incoming-invite-modal')?.classList.add('hidden');
      startCall(roomId, { isPrivate });
    } else if (state.currentRoomId === roomId) {
      showLayoutNotification(`🎙️ Você já está conectado na sala "${roomId}".`);
    } else {
      showIncomingInviteModal({ roomId, isPrivate }, 'electron-switch');
    }
    return;
  }

  if (state.isInCall) {
    if (state.currentRoomId === roomId) {
      showLayoutNotification(`🎙️ Você já está conectado na sala "${roomId}".`);
    } else {
      showIncomingInviteModal({ roomId, isPrivate }, 'electron-switch');
    }
    return;
  }

  showIncomingInviteModal({ roomId, isPrivate }, 'web');
}

async function setupIncomingInviteHandling() {
  const isElectron = !!(window.electronAPI && window.electronAPI.isElectron);

  if (isElectron && window.electronAPI) {
    if (typeof window.electronAPI.onInviteJoin === 'function') {
      window.electronAPI.onInviteJoin((invite) => {
        handleIncomingRoomInvite(invite);
      });
    }
    if (typeof window.electronAPI.consumePendingInvite === 'function') {
      const pending = await window.electronAPI.consumePendingInvite().catch(() => null);
      if (pending && pending.roomId) {
        handleIncomingRoomInvite(pending);
        return;
      }
    }
  }

  try {
    const params = new URLSearchParams(window.location.search || '');
    const roomParam = String(params.get('sala') || '').trim();
    if (roomParam) {
      const privParam = params.get('priv');
      const isPrivate = privParam === '1' || privParam === 'true';
      params.delete('sala');
      params.delete('priv');
      const nextQuery = params.toString();
      const nextUrl = window.location.pathname + (nextQuery ? `?${nextQuery}` : '') + window.location.hash;
      try {
        window.history.replaceState({}, document.title, nextUrl);
      } catch (e) {}
      handleIncomingRoomInvite({ roomId: roomParam, isPrivate });
    }
  } catch (e) {}
}

function compareVersions(v1, v2) {
  if (!v1 || !v2) return 0;
  const parts1 = v1.replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const parts2 = v2.replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const p1 = parts1[i] || 0;
    const p2 = parts2[i] || 0;
    if (p1 > p2) return 1;
    if (p1 < p2) return -1;
  }
  return 0;
}

function getSettingsPlatformInfo() {
  const isElectron = !!(window.electronAPI && window.electronAPI.isElectron);
  const isStandalone = isStandalonePwaEnv();
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  const isAndroid = /Android/i.test(ua);
  const isIOS = /iPhone|iPad|iPod/i.test(ua);
  const isMobile = !isElectron && (
    isAndroid ||
    isIOS ||
    /Mobile|SamsungBrowser/i.test(ua) ||
    (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches && window.innerWidth <= 900)
  );

  let platformName = 'Sussurro RPG';
  let platformStatus = '';
  let versionEnvLabel = '';

  if (isElectron) {
    platformName = 'Sussurro RPG (Desktop Windows)';
    platformStatus = 'Modo Nativo Desktop com Bandeja do Sistema';
    versionEnvLabel = 'Desktop Oficial (Electron Windows)';
  } else if (isMobile) {
    if (isAndroid) {
      platformName = isStandalone ? 'Sussurro RPG (App Android)' : 'Sussurro RPG (Android Web)';
      platformStatus = isStandalone
        ? 'Modo App Instalado no Android (PWA com áudio em 2º plano)'
        : 'Navegador no Android (instale na Tela Inicial para melhor uso)';
      versionEnvLabel = isStandalone ? 'App Instalado no Android (PWA)' : 'Navegador Android (Mobile)';
    } else if (isIOS) {
      platformName = isStandalone ? 'Sussurro RPG (App iPhone / iPad)' : 'Sussurro RPG (iPhone / iPad Web)';
      platformStatus = isStandalone
        ? 'Modo App Instalado no iOS (Tela Cheia)'
        : 'Navegador no iOS (use Adicionar à Tela de Início no Safari)';
      versionEnvLabel = isStandalone ? 'App Instalado no iOS (PWA)' : 'Navegador iOS / Safari (Mobile)';
    } else {
      platformName = 'Sussurro RPG (Dispositivo Móvel)';
      platformStatus = isStandalone ? 'Modo App Móvel (PWA)' : 'Navegador Móvel';
      versionEnvLabel = isStandalone ? 'Aplicativo Móvel (PWA)' : 'Navegador Mobile (Web)';
    }
  } else {
    platformName = isStandalone ? 'Sussurro RPG (App Web no PC)' : 'Sussurro RPG (Navegador PC)';
    platformStatus = isStandalone
      ? 'Modo App Web Instalado no Computador (sem bandeja do Windows)'
      : 'Modo Navegador Desktop (sem bandeja do Windows)';
    versionEnvLabel = isStandalone ? 'App Web Instalado no PC (PWA)' : 'Navegador Web (PC Desktop)';
  }

  return { isElectron, isStandalone, isAndroid, isIOS, isMobile, platformName, platformStatus, versionEnvLabel };
}

function syncSettingsDeviceContext(electronInfo = null) {
  const info = getSettingsPlatformInfo();
  const groupDesktop = document.getElementById('group-desktop-behavior');
  const rowTray = document.getElementById('row-setting-minimize-tray');
  const rowLogin = document.getElementById('row-setting-open-login');
  const groupMobileBehavior = document.getElementById('group-mobile-behavior');
  const groupMobileHaptics = document.getElementById('group-mobile-haptics');
  const toggleMobileWakeLock = document.getElementById('toggle-mobile-wakelock');
  const toggleMobileAudioOnly = document.getElementById('toggle-mobile-audio-only');
  const toggleMobileVibratePresence = document.getElementById('toggle-mobile-vibrate-presence');
  const toggleMobileVibratePtt = document.getElementById('toggle-mobile-vibrate-ptt');
  const toggleMobileVibrateDice = document.getElementById('toggle-mobile-vibrate-dice');
  const generalDesc = document.getElementById('general-section-desc');
  const hayfaDesc = document.getElementById('hayfa-mode-desc');
  const platNameEl = document.getElementById('general-platform-name');
  const platStatusEl = document.getElementById('general-platform-status');
  const platBadgeEl = document.getElementById('general-platform-badge');
  const rowHotkeyPicker = document.getElementById('row-hotkey-picker');
  const mobilePttHint = document.getElementById('mobile-ptt-hint');
  const layoutDesc = document.getElementById('layout-section-desc');
  const layoutTip = document.getElementById('layout-keyboard-tip');
  const accFolderHint = document.getElementById('custom-accessory-folder-hint');
  const versionDesc = document.getElementById('version-section-desc');
  const envText = document.getElementById('version-runtime-env');

  // Opções de Windows (bandeja e iniciar com Windows) existem apenas no app Desktop Electron
  if (groupDesktop) groupDesktop.classList.toggle('hidden', !info.isElectron);
  if (rowTray) rowTray.classList.toggle('hidden', !info.isElectron);
  if (rowLogin) rowLogin.classList.toggle('hidden', !info.isElectron);

  // Opções exclusivas de celular (Wake Lock, Somente Áudio e Vibração tátil no Android)
  const supportsVibration = (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function');
  if (groupMobileBehavior) groupMobileBehavior.classList.toggle('hidden', !info.isMobile);
  if (groupMobileHaptics) groupMobileHaptics.classList.toggle('hidden', !(info.isMobile && supportsVibration));
  if (toggleMobileWakeLock) toggleMobileWakeLock.checked = !!state.mobileWakeLockEnabled;
  if (toggleMobileAudioOnly) toggleMobileAudioOnly.checked = !!state.mobileAudioOnlyMode;
  if (toggleMobileVibratePresence) toggleMobileVibratePresence.checked = !!state.mobileVibratePresence;
  if (toggleMobileVibratePtt) toggleMobileVibratePtt.checked = !!state.mobileVibratePtt;
  if (toggleMobileVibrateDice) toggleMobileVibrateDice.checked = !!state.mobileVibrateDice;

  if (generalDesc) {
    if (info.isElectron) {
      generalDesc.textContent = 'Comportamento da janela no Windows, bandeja do sistema (System Tray), desempenho e áudio.';
    } else if (info.isMobile) {
      generalDesc.textContent = 'Preferências do aplicativo no celular, desempenho e efeitos sonoros.';
    } else {
      generalDesc.textContent = 'Preferências do aplicativo no navegador, desempenho e efeitos sonoros.';
    }
  }

  if (hayfaDesc) {
    hayfaDesc.textContent = info.isMobile
      ? 'Modo econômico para celular e conexões móveis. Limita a câmera para 360p / 15 FPS, mantém todas as câmeras visíveis priorizando qualidade nas 3 principais e baixa resolução nas demais, e desliga animações e segmentação de IA para poupar bateria, aquecimento e dados.'
      : 'Otimização para notebooks e PCs modestos (Vivobook). Reduz a captura da câmera para 360p / 15 FPS, mantém todas as câmeras visíveis priorizando qualidade nas 3 principais (palco, tela e quem fala) e baixa resolução nas demais, e desliga animações/IA para manter o app leve e o áudio em 1º lugar.';
  }

  if (platNameEl) {
    platNameEl.textContent = (info.isElectron && electronInfo?.isWindowsStore)
      ? 'Sussurro RPG (Microsoft Store)'
      : info.platformName;
  }
  if (platStatusEl) {
    platStatusEl.textContent = (info.isElectron && electronInfo?.isWindowsStore)
      ? 'App Windows Store com Bandeja do Sistema'
      : info.platformStatus;
  }
  if (platBadgeEl) {
    platBadgeEl.textContent = `v${electronInfo?.version || APP_VERSION}`;
  }

  if (rowHotkeyPicker) rowHotkeyPicker.classList.toggle('hidden', info.isMobile);
  if (mobilePttHint) mobilePttHint.classList.toggle('hidden', !info.isMobile);

  if (layoutDesc) {
    layoutDesc.textContent = info.isMobile
      ? 'Escolha como os vídeos dos aventureiros serão organizados na tela durante a chamada.'
      : 'Escolha como os vídeos dos aventureiros serão organizados na tela. Você também pode alternar rapidamente a qualquer momento pressionando o atalho "L".';
  }
  if (layoutTip) {
    layoutTip.innerHTML = info.isMobile
      ? '💡 <strong>Dica Rápida:</strong> Durante a partida, você pode mudar o modo de exibição direto pela barra superior da chamada.'
      : '💡 <strong>Dica Rápida:</strong> Durante a partida, você pode mudar o modo na barra superior da sala ou simplesmente pressionar a tecla <strong>L</strong> no seu teclado.';
  }

  if (accFolderHint) {
    if (info.isMobile) {
      accFolderHint.textContent = '📱 Envie uma imagem PNG ou WEBP com fundo transparente direto do seu celular.';
    } else if (!info.isElectron) {
      accFolderHint.textContent = '🌐 Envie qualquer imagem PNG ou WEBP com fundo transparente do seu dispositivo.';
    }
  }

  if (versionDesc && !info.isElectron) {
    versionDesc.textContent = info.isMobile
      ? 'Consulte a versão atual no seu aparelho, data do último lançamento e verifique atualizações.'
      : 'Consulte a versão atual no navegador, data do último lançamento e verifique atualizações.';
  }
  if (envText && !info.isElectron) {
    envText.textContent = info.versionEnvLabel;
  }
}

let settingsFocusHighlightTimer = null;

function openSettingsModal(targetTabId = null, options = {}) {
  const modal = document.getElementById('settings-modal');
  syncSettingsDeviceContext();
  const checkSoundFeedback = document.getElementById('settings-check-sound-feedback');
  const toggleGeneralSound = document.getElementById('toggle-general-sound');
  if (checkSoundFeedback) checkSoundFeedback.checked = state.soundFeedbackEnabled;
  if (toggleGeneralSound) toggleGeneralSound.checked = state.soundFeedbackEnabled;
  const toggleLogin = document.getElementById('toggle-open-at-login');
  if (toggleLogin && window.electronAPI && typeof window.electronAPI.getDesktopSettings === 'function') {
    window.electronAPI.getDesktopSettings().then((s) => {
      if (s && typeof s.openAtLogin === 'boolean' && !toggleLogin.disabled) {
        toggleLogin.checked = s.openAtLogin;
      }
    }).catch(() => {});
  }
  modal.classList.remove('hidden');

  if (!state.isInCall && !lobbyStream && (!targetTabId || targetTabId === 'tab-devices')) {
    initLobbyPreview(false).then(() => enumerateDevices()).catch(() => {});
  } else if (!state.isInCall && targetTabId && targetTabId !== 'tab-devices') {
    stopLobbyPreview();
  }

  if (targetTabId) {
    const navItems = modal.querySelectorAll('.settings-nav-item');
    const tabPanes = modal.querySelectorAll('.settings-tab-pane');
    navItems.forEach(n => {
      if (n.getAttribute('data-tab') === targetTabId) {
        n.classList.add('active');
      } else {
        n.classList.remove('active');
      }
    });
    tabPanes.forEach(p => {
      if (p.id === targetTabId) {
        p.classList.add('active');
      } else {
        p.classList.remove('active');
      }
    });

    if (targetTabId === 'tab-filters') {
      window.__ensureCustomAssetsLoaded?.();
      window.__renderAvatarPresetCards?.();
      const hasActiveCam = (lobbyStream && lobbyStream.getVideoTracks().some(t => t.readyState === 'live')) ||
                           (state.webrtc && !state.isVideoOff);
      if (hasActiveCam && typeof window.__startSettingsCamPreview === 'function') {
        setTimeout(() => window.__startSettingsCamPreview(), 100);
      }

      if (options?.focusSection === 'avatar') {
        const avatarCard = document.getElementById('filters-section-avatar');
        if (avatarCard) {
          if (settingsFocusHighlightTimer) {
            clearTimeout(settingsFocusHighlightTimer);
            settingsFocusHighlightTimer = null;
          }
          avatarCard.classList.remove('is-focus-highlight');
          requestAnimationFrame(() => {
            setTimeout(() => {
              avatarCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
              void avatarCard.offsetWidth;
              avatarCard.classList.add('is-focus-highlight');
              settingsFocusHighlightTimer = setTimeout(() => {
                avatarCard.classList.remove('is-focus-highlight');
                settingsFocusHighlightTimer = null;
              }, 2400);
            }, 60);
          });
        }
      }
    } else if (typeof window.__stopSettingsCamPreview === 'function') {
      window.__stopSettingsCamPreview();
    }
  }
}

function closeSettingsModal() {
  document.getElementById('settings-modal').classList.add('hidden');
  if (typeof window.__stopSettingsCamPreview === 'function') {
    window.__stopSettingsCamPreview();
  }
  if (!state.isInCall) {
    stopLobbyPreview();
  }
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// ============================================================================
// MODAL DE COMPARTILHAMENTO DE TELA (DISCORD STYLE)
// ============================================================================
function setupScreenShareModal() {
  const modal = document.getElementById('screenshare-modal');
  const btnClose = document.getElementById('btn-close-screenshare-modal');
  const btnCancel = document.getElementById('btn-cancel-screenshare');
  const btnConfirm = document.getElementById('btn-confirm-screenshare');
  const tabScreens = document.getElementById('tab-btn-screens');
  const tabWindows = document.getElementById('tab-btn-windows');

  if (!modal) return;

  const handleClose = () => closeScreenShareModal();
  if (btnClose) btnClose.onclick = handleClose;
  if (btnCancel) btnCancel.onclick = handleClose;
  bindBackdropClose(modal, closeScreenShareModal);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
      closeScreenShareModal();
    }
  });

  if (tabScreens) {
    tabScreens.onclick = () => {
      state.selectedScreenTab = 'screen';
      state.selectedScreenSource = state.screenShareSources?.screens?.[0] || null;
      tabScreens.classList.add('active');
      tabWindows?.classList.remove('active');
      renderScreenShareSources();
    };
  }

  if (tabWindows) {
    tabWindows.onclick = () => {
      state.selectedScreenTab = 'window';
      state.selectedScreenSource = state.screenShareSources?.windows?.[0] || null;
      tabWindows.classList.add('active');
      tabScreens?.classList.remove('active');
      renderScreenShareSources();
    };
  }

  if (btnConfirm) {
    btnConfirm.onclick = confirmScreenShare;
  }
}

async function openScreenShareModal() {
  const modal = document.getElementById('screenshare-modal');
  if (!modal) return;

  state.selectedScreenSource = null;
  state.selectedScreenTab = 'screen';

  const tabScreens = document.getElementById('tab-btn-screens');
  const tabWindows = document.getElementById('tab-btn-windows');
  if (tabScreens) tabScreens.classList.add('active');
  if (tabWindows) tabWindows.classList.remove('active');

  modal.classList.remove('hidden');
  await loadScreenShareSources();
}

function closeScreenShareModal() {
  const modal = document.getElementById('screenshare-modal');
  if (modal) modal.classList.add('hidden');
}

async function loadScreenShareSources() {
  const grid = document.getElementById('screenshare-source-grid');
  if (!grid) return;

  grid.innerHTML = '<div style="grid-column: 1/-1; text-align: center; color: var(--text-muted); padding: 30px 0;">Carregando telas e janelas disponíveis...</div>';

  if (window.electronAPI && typeof window.electronAPI.getDesktopSources === 'function') {
    try {
      const sources = await window.electronAPI.getDesktopSources();
      const screens = [];
      const windows = [];

      sources.forEach(s => {
        if (s.id.startsWith('screen:')) {
          screens.push(s);
        } else {
          windows.push(s);
        }
      });

      state.screenShareSources = { screens, windows };
      renderScreenShareSources();
      return;
    } catch (err) {
      console.warn('[ScreenShare] Erro ao carregar fontes via Electron:', err);
    }
  }

  // Fallback padrão Navegador WebRTC
  state.screenShareSources = { screens: [], windows: [] };
  renderScreenShareSources();
}

function renderScreenShareSources() {
  const grid = document.getElementById('screenshare-source-grid');
  if (!grid) return;

  grid.innerHTML = '';
  const isScreenTab = state.selectedScreenTab === 'screen';
  const list = isScreenTab ? state.screenShareSources.screens : state.screenShareSources.windows;

  // Se houver lista de fontes do Electron com miniaturas
  if (list && list.length > 0) {
    list.forEach((source, index) => {
      const card = document.createElement('div');
      card.className = `screenshare-source-card ${index === 0 ? 'selected' : ''}`;
      if (index === 0 && !state.selectedScreenSource) {
        state.selectedScreenSource = source;
      }

      card.innerHTML = `
        <img class="screenshare-card-thumb" src="${source.thumbnail}" alt="${escapeHtml(source.name)}" />
        <div class="screenshare-card-info">
          ${source.appIcon ? `<img class="screenshare-card-icon" src="${source.appIcon}" />` : (isScreenTab ? '🖥️' : '🪟')}
          <span class="screenshare-card-title" title="${escapeHtml(source.name)}">${escapeHtml(source.name)}</span>
        </div>
      `;

      card.onclick = () => {
        grid.querySelectorAll('.screenshare-source-card').forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
        state.selectedScreenSource = source;
      };

      grid.appendChild(card);
    });
  } else {
    // Opção genérica / Navegador WebRTC
    const isScreen = state.selectedScreenTab === 'screen';
    const card = document.createElement('div');
    card.className = 'screenshare-generic-card selected';
    card.style.gridColumn = '1 / -1';

    card.innerHTML = `
      <div style="font-size: 36px;">${isScreen ? '🖥️' : '🪟'}</div>
      <h3 style="font-size: 15px; font-weight: 700; color: var(--text-bright); margin: 0;">
        ${isScreen ? 'Transmitir Tela Inteira' : 'Transmitir Janela de Aplicativo'}
      </h3>
      <p style="font-size: 12px; color: var(--text-muted); margin: 0; line-height: 1.5; max-width: 480px;">
        ${isScreen 
          ? 'Transmita o monitor completo do seu computador (jogos, mapas e vídeos). Para transmitir áudio no Windows, marque a caixinha "Compartilhar áudio do sistema" no canto inferior da tela de seleção.' 
          : 'Transmita uma janela específica. Nota: Por restrição de segurança dos navegadores web, o Chrome/Edge não captura áudio de janelas isoladas. Para transmitir com som, escolha Tela Inteira ou Guia.'}
      </p>
    `;

    grid.appendChild(card);
  }
}

async function confirmScreenShare() {
  if (state._startingScreenShare) return;
  closeScreenShareModal();
  if (!state.webrtc) return;

  state._startingScreenShare = true;
  const btnShareScreen = document.getElementById('btn-share-screen');
  if (btnShareScreen) btnShareScreen.disabled = true;

  try {
  const checkAudio = document.getElementById('screenshare-check-audio')?.checked ?? true;
  const qualityVal = document.getElementById('screenshare-select-quality')?.value || '720p30';

  let width = 1280;
  let height = 720;
  let frameRate = 30;

  if (qualityVal === '1080p60') {
    width = 1920;
    height = 1080;
    frameRate = 60;
  } else if (qualityVal === '1080p30') {
    width = 1920;
    height = 1080;
    frameRate = 30;
  }

  const isWindow = state.selectedScreenTab === 'window';
  const options = {
    sourceId: state.selectedScreenSource?.id || null,
    sourceType: isWindow ? 'window' : 'screen',
    includeAudio: checkAudio,
    includeMic: true,
    width,
    height,
    frameRate,
    title: state.selectedScreenSource?.name || (isWindow ? 'Janela de Aplicativo' : 'Tela Inteira')
  };

  const isSharing = await state.webrtc.startScreenShare(options);

  if (isSharing) {
    if (btnShareScreen) {
      btnShareScreen.classList.add('active-danger');
      btnShareScreen.setAttribute('data-tooltip', 'Parar Compartilhamento de Tela');
    }
    if (state.webrtc.hasScreenAudio) {
      showLayoutNotification(`🖥️ Transmitindo: ${options.title} (com áudio do sistema/guia)`);
    } else if (checkAudio) {
      showLayoutNotification(`ℹ️ Transmitindo: ${options.title} (somente vídeo). Para enviar som de jogos/vídeos, selecione Tela Inteira marcando "Compartilhar áudio do sistema" ou Guia.`);
    } else {
      showLayoutNotification(`🖥️ Transmitindo: ${options.title} (somente vídeo)`);
    }
  } else {
    const shareErr = state.webrtc?.lastScreenShareError;
    const isCancel = !shareErr || shareErr.name === 'NotAllowedError' || shareErr.name === 'AbortError';
    if (isCancel) {
      showLayoutNotification('Compartilhamento de tela cancelado.');
    }
  }
  } finally {
    state._startingScreenShare = false;
    if (btnShareScreen) btnShareScreen.disabled = false;
  }
}

// ============================================================================
// SUPORTE COMPLETO A PWA, WAKE LOCK (TELA ACESA), MEDIA SESSION (2º PLANO ANDROID)
// E PUSH-TO-TALK TOUCH PARA CELULAR
// ============================================================================
let deferredPwaPrompt = null;
// Captura o convite de instalação desde o início (a tela de boas-vindas usa antes do app iniciar)
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPwaPrompt = e;
});
let screenWakeLock = null;
let silentKeepAliveUrl = null;
let bgKeepAliveInterval = null;

function isStandalonePwa() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

let swRegistrationStarted = false;
function registerAppServiceWorker() {
  if (swRegistrationStarted) return;
  const isElectron = !!(window.electronAPI && window.electronAPI.isElectron);
  const isDesktopGoogleAuthFlow = (() => {
    try {
      return new URLSearchParams(window.location.search || '').get('desktop_google_auth') === '1';
    } catch (e) {
      return false;
    }
  })();
  if (isElectron || isDesktopGoogleAuthFlow || !('serviceWorker' in navigator) || !window.location.protocol.startsWith('http')) {
    return;
  }
  swRegistrationStarted = true;
  const isPreviewOrIframe = (window.self !== window.top) || (typeof window !== 'undefined' && window.location.hostname.includes('run.app'));

  let refreshingSw = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (refreshingSw || isPreviewOrIframe) return;
    refreshingSw = true;
    if (!state.isInCall) {
      showLayoutNotification('✨ Sussurro RPG atualizado com sucesso em segundo plano!');
    }
  });

  const doRegister = () => {
    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        reg.update().catch(() => {});
        reg.addEventListener('updatefound', () => {
          const newWorker = reg.installing;
          if (!newWorker) return;
          newWorker.addEventListener('statechange', () => {
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
              newWorker.postMessage({ type: 'SKIP_WAITING' });
            }
          });
        });
      })
      .catch(() => {});
  };

  if (document.readyState === 'complete') {
    doRegister();
  } else {
    window.addEventListener('load', doRegister);
  }
}

function setupPwaAndOfflineSupport() {
  const isElectron = !!(window.electronAPI && window.electronAPI.isElectron);
  const isDesktopGoogleAuthFlow = (() => {
    try {
      return new URLSearchParams(window.location.search || '').get('desktop_google_auth') === '1';
    } catch (e) {
      return false;
    }
  })();
  const btnTitlebarInstall = document.getElementById('btn-titlebar-pwa-install');
  const guideModal = document.getElementById('pwa-install-guide-modal');
  const btnCloseGuide = document.getElementById('btn-close-pwa-guide');
  const offlineBanner = document.getElementById('offline-indicator-banner');

  // Registra Service Worker com checagem imediata de atualização (updateViaCache: 'none')
  if (!isElectron && !isDesktopGoogleAuthFlow && 'serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
    const isPreviewOrIframe = (window.self !== window.top) || (typeof window !== 'undefined' && window.location.hostname.includes('run.app'));
    registerAppServiceWorker();

    // Em ambiente de preview/iframe (AI Studio), nunca faz auto-reload forçado
    if (!isPreviewOrIframe) {
      checkPwaAutoUpdate(true);
      setInterval(() => {
        if (!state.isInCall) {
          checkPwaAutoUpdate(true);
        }
      }, 60000);
    }
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPwaPrompt = e;
  });

  window.addEventListener('appinstalled', () => {
    deferredPwaPrompt = null;
    showLayoutNotification('🎉 Sussurro RPG instalado com sucesso como Aplicativo!');
  });

  const installModal = document.getElementById('app-install-ready-modal');
  const btnInstallConfirm = document.getElementById('btn-install-modal-confirm');
  const btnInstallDismiss = document.getElementById('btn-install-modal-dismiss');
  const btnCloseInstallModal = document.getElementById('btn-close-install-modal');

  const showAppInstallReadyModal = () => {
    if (installModal) {
      installModal.classList.remove('hidden');
    } else {
      handleDirectInstallPrompt();
    }
  };

  const closeInstallReadyModal = () => {
    if (installModal) installModal.classList.add('hidden');
  };

  if (btnCloseInstallModal) btnCloseInstallModal.onclick = closeInstallReadyModal;
  if (btnInstallDismiss) btnInstallDismiss.onclick = closeInstallReadyModal;

  const handleDirectInstallPrompt = async () => {
    if (deferredPwaPrompt) {
      try {
        await deferredPwaPrompt.prompt();
        const choice = await deferredPwaPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          deferredPwaPrompt = null;
        }
      } catch (err) {
        console.warn('[PWA] Erro ao exibir prompt nativo:', err);
      }
      return;
    }
    // Se o navegador não disparou beforeinstallprompt (ex: iOS Safari ou já instalado/aba anônima), abre guia prático
    if (guideModal) {
      guideModal.classList.remove('hidden');
    }
  };

  if (btnInstallConfirm) {
    btnInstallConfirm.onclick = () => {
      closeInstallReadyModal();
      handleDirectInstallPrompt();
    };
  }

  const handleInstallClick = () => {
    showAppInstallReadyModal();
  };

  if (btnTitlebarInstall) btnTitlebarInstall.onclick = handleInstallClick;
  if (installModal) bindBackdropClose(installModal, closeInstallReadyModal);
  if (btnCloseGuide && guideModal) {
    const closeGuide = () => guideModal.classList.add('hidden');
    btnCloseGuide.onclick = closeGuide;
    bindBackdropClose(guideModal, closeGuide);
  }

  // Monitoramento de conectividade Online / Offline
  const updateOnlineStatus = () => {
    if (!offlineBanner) return;
    if (navigator.onLine) {
      offlineBanner.classList.add('hidden');
    } else {
      offlineBanner.classList.remove('hidden');
    }
  };

  window.addEventListener('online', () => {
    updateOnlineStatus();
    showLayoutNotification('🌐 Conexão com a internet restabelecida!');
  });
  window.addEventListener('offline', updateOnlineStatus);
  updateOnlineStatus();
}

/**
 * Solicita Screen Wake Lock para manter a tela do Android/iOS acesa enquanto estiver na chamada de RPG
 */
async function acquireWakeLock() {
  if (!state.mobileWakeLockEnabled) {
    await releaseWakeLock();
    return;
  }

  const badge = document.getElementById('call-wakelock-badge');
  if (badge) badge.classList.remove('hidden');

  if (!('wakeLock' in navigator)) return;
  try {
    if (screenWakeLock) return;
    screenWakeLock = await navigator.wakeLock.request('screen');
    screenWakeLock.addEventListener('release', () => {
      screenWakeLock = null;
    });
    console.log('[WakeLock] Tela mantida ativa para a sessão de RPG.');
  } catch (err) {
    console.debug('[WakeLock] Não concedido no momento:', err.message);
  }
}

async function releaseWakeLock() {
  const badge = document.getElementById('call-wakelock-badge');
  if (badge) badge.classList.add('hidden');

  if (screenWakeLock) {
    try {
      await screenWakeLock.release();
    } catch (e) {}
    screenWakeLock = null;
  }
}

// Reativa Wake Lock, AudioContext, modo nativo de mic em segundo plano e verifica atualizações no Android/iOS
document.addEventListener('visibilitychange', () => {
  if (state.isInCall) {
    const isHidden = document.visibilityState === 'hidden';
    if (!isHidden) {
      acquireWakeLock();
    }
    if (isMobileTouchOrPwa() && state.webrtc && typeof state.webrtc.setBackgroundAudioMode === 'function') {
      state.webrtc.setBackgroundAudioMode(isHidden);
    }
    // Garante que os AudioContexts de voz e reprodução e a MediaSession continuem ativos em segundo plano
    resumeAllCallAudioContexts();
  } else if (document.visibilityState === 'visible') {
    checkPwaAutoUpdate(true);
  }
});

/**
 * Consulta a versão ativa no servidor (/api/version) e no Service Worker.
 * Se houver nova versão publicada, limpa caches antigos e recarrega o PWA automaticamente.
 */
async function checkPwaAutoUpdate(autoReload = true) {
  const isElectron = !!(window.electronAPI && window.electronAPI.isElectron);
  if (isElectron || !window.location.protocol.startsWith('http')) return false;

  // Em iframe ou preview de desenvolvimento (AI Studio / Cloud Run), não executa recargas automáticas
  const isPreviewOrIframe = (window.self !== window.top) || (typeof window !== 'undefined' && window.location.hostname.includes('run.app'));
  if (isPreviewOrIframe) return false;

  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) {
        await reg.update().catch(() => {});
      }
    }

    const res = await fetch(`/api/version?t=${Date.now()}`, {
      cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache' }
    });
    if (!res.ok) return false;

    const data = await res.json();
    const serverVersion = (data?.version || '').trim();
    // Atualiza APENAS se a versão do servidor for comprovadamente MAIOR que a versão do app atual
    if (serverVersion && typeof compareVersions === 'function' && compareVersions(serverVersion, APP_VERSION) > 0) {
      console.log(`[PWA AutoUpdate] Nova versão detectada no servidor: v${serverVersion} (atual: v${APP_VERSION})`);
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      const lastReload = sessionStorage.getItem('last_pwa_update_reload');
      if (lastReload === serverVersion) {
        return false;
      }
      sessionStorage.setItem('last_pwa_update_reload', serverVersion);

      if (autoReload && !state.isInCall) {
        showLayoutNotification(`🚀 Atualizando Sussurro para v${serverVersion}...`);
        setTimeout(() => {
          window.location.reload();
        }, 800);
      }
      return true;
    }
  } catch (err) {
    // Offline ou sem endpoint /api/version disponível
  }
  return false;
}

function resumeAllCallAudioContexts() {
  try {
    const tryResume = (ctx) => {
      if (ctx && (ctx.state === 'suspended' || ctx.state === 'interrupted')) {
        ctx.resume().catch(() => {});
      }
    };
    if (state.webrtc) {
      tryResume(state.webrtc.audioContext);
      tryResume(state.webrtc.remoteAudioContext);
      tryResume(state.webrtc.mixerCtx);
    }
    tryResume(remotePlaybackCtx);

    if (state.isInCall) {
      const keepAliveEl = document.getElementById('bg-keepalive-audio');
      if (keepAliveEl && keepAliveEl.paused && keepAliveEl.src) {
        keepAliveEl.play().catch(() => {});
      }
      if ('mediaSession' in navigator) {
        try { navigator.mediaSession.playbackState = 'playing'; } catch (e) {}
      }
      if (!state.isDeafened) {
        document.querySelectorAll('#video-grid audio, audio.observer-voice-audio').forEach(peerAudio => {
          if (peerAudio.paused && !peerAudio.muted && peerAudio.srcObject) {
            peerAudio.play().catch(() => {});
          }
        });
      }
    }
  } catch (e) {}
}

/**
 * Gera um WAV de 4 segundos com sinal sub-audível (18Hz em amplitude mínima, inaudível ao ouvido humano)
 * para o detector de silêncio do Chromium/Android (Samsung One UI / S23) manter a MediaSession
 * e o processo de áudio ativos em segundo plano sem congelar a aba.
 */
function getSilentWavBlobUrl() {
  if (silentKeepAliveUrl) return silentKeepAliveUrl;
  const sampleRate = 8000;
  const durationSec = 4;
  const numSamples = sampleRate * durationSec;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  // Sinal sub-audível de 18Hz (~-65 dBFS) para não ser descartado como silêncio puro pelo Chromium no Android
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 18 * i) / sampleRate) * 18);
    view.setInt16(44 + i * 2, sample, true);
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  silentKeepAliveUrl = URL.createObjectURL(blob);
  return silentKeepAliveUrl;
}

/**
 * Inicia Media Session e Keep-Alive de áudio para o Android não encerrar a chamada ao minimizar o PWA
 */
function startBackgroundAudioKeepAlive(roomId) {
  try {
    const isMobileEnv = isMobileTouchOrPwa();
    const audioEl = document.getElementById('bg-keepalive-audio');

    // Silent WAV + loop de 3s só é necessário no celular/PWA (Android/Samsung One UI suspende áudio em segundo plano)
    if (isMobileEnv && audioEl) {
      const targetSrc = getSilentWavBlobUrl();
      if (audioEl.src !== targetSrc) {
        audioEl.src = targetSrc;
      }
      audioEl.removeAttribute('muted');
      audioEl.muted = false;
      audioEl.loop = true;
      audioEl.volume = 0.04;
      if (!audioEl.dataset.keepAlivePauseBound) {
        audioEl.dataset.keepAlivePauseBound = 'true';
        audioEl.addEventListener('pause', () => {
          if (state.isInCall && isMobileTouchOrPwa()) {
            setTimeout(() => {
              if (state.isInCall && audioEl.paused && audioEl.src) {
                audioEl.play().catch(() => {});
              }
            }, 150);
          }
        });
      }
      if (audioEl.paused) {
        audioEl.play().catch(() => {});
      }
    }

    if ('mediaSession' in navigator && typeof MediaMetadata !== 'undefined') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: `Sala RPG: ${roomId}`,
        artist: `${state.userName} (${state.userRole === 'mestre' ? 'Mestre' : 'Jogador'})`,
        album: 'Sussurro RPG — Chamada de Voz Ativa',
        // No .exe (file://) o caminho absoluto não existe; só define o ícone quando roda como site (http/https)
        artwork: /^https?:$/.test(location.protocol) ? [
          { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
          { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' }
        ] : []
      });
      navigator.mediaSession.playbackState = 'playing';

      try {
        navigator.mediaSession.setActionHandler('play', () => {
          if (isMobileEnv) audioEl?.play().catch(() => {});
          resumeAllCallAudioContexts();
        });
        navigator.mediaSession.setActionHandler('pause', () => {
          if (isMobileEnv) audioEl?.play().catch(() => {});
          resumeAllCallAudioContexts();
        });
        navigator.mediaSession.setActionHandler('hangup', () => {
          leaveCall();
        });
      } catch (e) {}
    }

    if (bgKeepAliveInterval) {
      clearInterval(bgKeepAliveInterval);
      bgKeepAliveInterval = null;
    }
    if (isMobileEnv) {
      bgKeepAliveInterval = setInterval(() => {
        if (!state.isInCall) return;
        resumeAllCallAudioContexts();
      }, 3000);
    }
  } catch (err) {
    console.debug('[BackgroundAudio] MediaSession aviso:', err);
  }
}

function stopBackgroundAudioKeepAlive() {
  if (bgKeepAliveInterval) {
    clearInterval(bgKeepAliveInterval);
    bgKeepAliveInterval = null;
  }
  try {
    const audioEl = document.getElementById('bg-keepalive-audio');
    if (audioEl) {
      audioEl.pause();
      audioEl.removeAttribute('src');
    }
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'none';
      navigator.mediaSession.metadata = null;
    }
  } catch (e) {}
}

/**
 * Configura o botão Touch Flutuante de Push-to-Talk para dispositivos móveis / Modo PTT
 */
function setupMobilePushToTalk() {
  const btnMobilePtt = document.getElementById('btn-mobile-ptt');
  const labelMobilePtt = document.getElementById('mobile-ptt-label');
  if (!btnMobilePtt) return;

  const startHold = (e) => {
    if (e.cancelable) e.preventDefault();
    triggerMobileHaptic('ptt');
    btnMobilePtt.classList.add('ptt-holding');
    if (labelMobilePtt) labelMobilePtt.textContent = '🎙️ Transmitindo Voz...';
    handlePttDown();
  };

  const endHold = (e) => {
    if (e && e.cancelable) e.preventDefault();
    btnMobilePtt.classList.remove('ptt-holding');
    if (labelMobilePtt) labelMobilePtt.textContent = 'Segure para Falar (PTT)';
    handlePttUp();
  };

  btnMobilePtt.addEventListener('touchstart', startHold, { passive: false });
  btnMobilePtt.addEventListener('touchend', endHold, { passive: false });
  btnMobilePtt.addEventListener('touchcancel', endHold, { passive: false });
  btnMobilePtt.addEventListener('mousedown', startHold);
  btnMobilePtt.addEventListener('mouseup', endHold);
  btnMobilePtt.addEventListener('mouseleave', endHold);
}

function updateMobilePttVisibility() {
  const wrapper = document.getElementById('mobile-ptt-wrapper');
  if (!wrapper) return;
  if (state.isInCall && state.micActivationMode === 'push_to_talk') {
    wrapper.classList.remove('hidden');
  } else {
    wrapper.classList.add('hidden');
  }
}

/**
 * Monitora se o usuário mobile está em rede móvel (4G/5G/celular) ou Economia de Dados do sistema
 * por mais de 10 segundos contínuos e sugere ativar o Modo Somente Áudio.
 */
let mobileDataSaverPromptDismissed = false;
let mobileDataNetworkTimer = null;

function setupMobileDataNetworkMonitor() {
  const info = getSettingsPlatformInfo();
  if (!info.isMobile) return;

  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (!conn) return;

  const modal = document.getElementById('mobile-data-saver-modal');
  const btnEnable = document.getElementById('btn-enable-mobile-data-saver');
  const btnDismiss = document.getElementById('btn-dismiss-mobile-data-saver');
  const btnClose = document.getElementById('btn-close-mobile-data-saver-modal');

  const closeModal = () => {
    if (modal) modal.classList.add('hidden');
  };

  const dismissPrompt = () => {
    mobileDataSaverPromptDismissed = true;
    clearTimeout(mobileDataNetworkTimer);
    mobileDataNetworkTimer = null;
    closeModal();
  };

  if (modal) bindBackdropClose(modal, dismissPrompt);
  if (btnClose) btnClose.onclick = dismissPrompt;
  if (btnDismiss) btnDismiss.onclick = dismissPrompt;
  if (btnEnable) {
    btnEnable.onclick = () => {
      mobileDataSaverPromptDismissed = true;
      clearTimeout(mobileDataNetworkTimer);
      mobileDataNetworkTimer = null;
      applyMobileAudioOnlyMode(true, { notify: true });
      closeModal();
    };
  }

  const isCellularConnection = () => !!(conn.type === 'cellular' || conn.saveData === true);

  const evaluateNetwork = () => {
    clearTimeout(mobileDataNetworkTimer);
    mobileDataNetworkTimer = null;

    if (state.mobileAudioOnlyMode || mobileDataSaverPromptDismissed) return;
    if (document.visibilityState !== 'visible') return;
    if (!isCellularConnection()) return;
    if (!modal || !modal.classList.contains('hidden')) return;

    mobileDataNetworkTimer = setTimeout(() => {
      mobileDataNetworkTimer = null;
      if (state.mobileAudioOnlyMode || mobileDataSaverPromptDismissed) return;
      if (document.visibilityState !== 'visible') return;
      if (!isCellularConnection()) return;
      // Não exibe por cima da tela inicial de boas-vindas antes do usuário entrar no app
      if (document.documentElement.classList.contains('show-welcome')) return;
      modal.classList.remove('hidden');
    }, 10000);
  };

  if (typeof conn.addEventListener === 'function') {
    conn.addEventListener('change', evaluateNetwork);
  } else {
    conn.onchange = evaluateNetwork;
  }
  document.addEventListener('visibilitychange', evaluateNetwork);

  const btnWelcomeOpenWeb = document.getElementById('btn-welcome-open-web');
  if (btnWelcomeOpenWeb) {
    btnWelcomeOpenWeb.addEventListener('click', () => {
      setTimeout(evaluateNetwork, 300);
    });
  }

  evaluateNetwork();
}

// ============================================================================
// PONTO DE ENTRADA DO APLICATIVO
// ============================================================================
// No navegador comum, a tela de boas-vindas aparece primeiro e o app só é iniciado
// quando a pessoa escolhe usar a versão web (assim não pede microfone/câmera à toa).
function setupWelcomeScreen() {
  if (!document.documentElement.classList.contains('show-welcome')) {
    initApp();
    return;
  }

  // Pré-registra o Service Worker para que o prompt nativo de instalação (PWA) funcione direto na tela inicial mobile
  registerAppServiceWorker();

  // Resolve o link direto do instalador .exe mais recente no GitHub para a tela inicial do Windows
  const btnDownloadWin = document.getElementById('btn-welcome-download');
  const labelDownloadWin = document.getElementById('btn-welcome-download-label');
  if (btnDownloadWin && document.documentElement.classList.contains('welcome-windows')) {
    fetch('https://api.github.com/repos/Hardiscore/Sussuro/releases/latest', {
      headers: { 'Accept': 'application/vnd.github.v3+json' }
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((release) => {
        if (!release || !Array.isArray(release.assets)) return;
        const exeAsset = release.assets.find((a) => a.name && a.name.toLowerCase().endsWith('.exe'));
        if (exeAsset && exeAsset.browser_download_url) {
          btnDownloadWin.href = exeAsset.browser_download_url;
          btnDownloadWin.setAttribute('download', exeAsset.name || 'Sussurro-RPG-Setup.exe');
          const verTag = (release.tag_name || release.name || '').replace(/^v/, '');
          if (verTag && labelDownloadWin) {
            labelDownloadWin.textContent = `Baixar para Windows (v${verTag})`;
          }
        }
      })
      .catch(() => {});
  }

  const enterWebApp = () => {
    document.documentElement.classList.remove('show-welcome');
    initApp();
  };

  const btnOpenWeb = document.getElementById('btn-welcome-open-web');
  if (btnOpenWeb) btnOpenWeb.onclick = enterWebApp;

  const btnInstall = document.getElementById('btn-welcome-install');
  if (btnInstall) {
    btnInstall.onclick = async () => {
      if (deferredPwaPrompt) {
        try {
          await deferredPwaPrompt.prompt();
          const choice = await deferredPwaPrompt.userChoice;
          if (choice && choice.outcome === 'accepted') deferredPwaPrompt = null;
        } catch (err) {
          console.warn('[PWA] Erro ao exibir prompt nativo:', err);
        }
        return;
      }
      // Sem prompt nativo (ex: iPhone/Safari): abre o app e mostra o guia de instalação
      enterWebApp();
      document.getElementById('pwa-install-guide-modal')?.classList.remove('hidden');
    };
  }
}

// ============================================================================
// TELEMETRIA DOS ÚLTIMOS 20 LOGS DE ERRO / DESCONEXÃO POR USUÁRIO
// ============================================================================
const MAX_USER_LOGS = 20;
let telemetrySyncTimer = null;
let telemetrySyncDirty = false;
let telemetryHooksInstalled = false;

function getTelemetryStorageKey() {
  const uid = state.authUser?.uid || 'guest';
  return `tavern_user_logs_v1_${uid}`;
}

function loadLocalTelemetryLogs() {
  try {
    const raw = safeStorage.getItem(getTelemetryStorageKey());
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(Boolean).slice(-MAX_USER_LOGS) : [];
  } catch (e) {
    return [];
  }
}

function saveLocalTelemetryLogs(logs) {
  try {
    safeStorage.setItem(getTelemetryStorageKey(), JSON.stringify((logs || []).slice(-MAX_USER_LOGS)));
  } catch (e) {}
}

async function flushUserLogsToRtdb() {
  clearTimeout(telemetrySyncTimer);
  telemetrySyncTimer = null;
  if (!state.authUser || !state.authUser.uid) return false;
  const logs = loadLocalTelemetryLogs();
  if (!logs.length) {
    telemetrySyncDirty = false;
    return true;
  }
  const ok = await saveUserLogsToRtdb(state.authUser, logs).catch(() => false);
  if (ok) telemetrySyncDirty = false;
  return ok;
}

function recordUserTelemetryLog(entry = {}) {
  try {
    const message = String(entry.message || '').trim().slice(0, 220);
    if (!message) return;
    const level = ['error', 'disconnect', 'warn'].includes(entry.level) ? entry.level : 'error';
    const category = String(entry.category || 'runtime').slice(0, 24);
    const details = entry.details ? String(entry.details).slice(0, 2000) : null;
    const roomId = entry.roomId || state.currentRoomId || null;
    const now = Date.now();
    const info = getSettingsPlatformInfo();
    const platform = info.isElectron ? 'desktop' : (info.isMobile ? 'mobile' : 'web');

    const logs = loadLocalTelemetryLogs();
    const last = logs[logs.length - 1];
    if (
      last &&
      last.category === category &&
      last.message === message &&
      (last.roomId || null) === (roomId || null) &&
      (now - (last.ts || 0)) < 10000
    ) {
      last.ts = now;
      last.count = (Number(last.count) || 1) + 1;
      if (details) last.details = details;
    } else {
      logs.push({
        id: `${now}_${Math.random().toString(36).slice(2, 6)}`,
        ts: now,
        level,
        category,
        message,
        details,
        roomId: roomId ? String(roomId).slice(0, 64) : null,
        platform,
        appVersion: APP_VERSION,
        count: 1
      });
    }

    const capped = logs.slice(-MAX_USER_LOGS);
    saveLocalTelemetryLogs(capped);
    telemetrySyncDirty = true;

    if (state.authUser && state.authUser.uid) {
      if (entry.immediate) {
        flushUserLogsToRtdb().catch(() => {});
      } else if (!telemetrySyncTimer) {
        telemetrySyncTimer = setTimeout(() => {
          flushUserLogsToRtdb().catch(() => {});
        }, 2500);
      }
    }
  } catch (e) {}
}

function promotePendingCameraCrashBreadcrumb() {
  try {
    const key = 'sussurro_camera_pending_breadcrumb_v1';
    const raw = safeStorage.getItem(key);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const ageMs = Date.now() - (Number(parsed?.ts) || 0);
    if (ageMs < 6000) return;
    safeStorage.removeItem(key);
    recordUserTelemetryLog({
      level: 'error',
      category: 'camera',
      message: 'App travou ou foi fechado durante tentativa de abrir câmera na sessão anterior',
      details: `phase=${parsed?.phase || 'open'}; device=${parsed?.deviceId || 'default'}; ageMs=${ageMs}; version=${parsed?.appVersion || ''}`,
      roomId: parsed?.roomId || null,
      immediate: true
    });
  } catch (e) {}
}

function setupTelemetryErrorCapture() {
  if (telemetryHooksInstalled) return;
  telemetryHooksInstalled = true;
  promotePendingCameraCrashBreadcrumb();

  window.addEventListener('error', (event) => {
    const msg = event?.message || event?.error?.message || 'Erro de execução inesperado';
    const src = event?.filename ? `${event.filename.split('/').pop()}:${event.lineno || 0}` : null;
    recordUserTelemetryLog({
      level: 'error',
      category: 'runtime',
      message: msg,
      details: event?.error?.stack || src || null,
      immediate: true
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event?.reason;
    const msg = reason?.message || (typeof reason === 'string' ? reason : 'Promessa rejeitada sem tratamento');
    recordUserTelemetryLog({
      level: 'error',
      category: 'promise',
      message: msg,
      details: reason?.stack || null,
      immediate: true
    });
  });

  window.addEventListener('offline', () => {
    if (state.isInCall || state.authUser) {
      recordUserTelemetryLog({
        level: 'disconnect',
        category: 'network',
        message: 'Dispositivo ficou offline (sem conexão de rede)',
        immediate: false
      });
    }
  });

  window.addEventListener('online', () => {
    if (telemetrySyncDirty && state.authUser?.uid) {
      flushUserLogsToRtdb().catch(() => {});
    }
  });
}

// ============================================================================
// MODERAÇÃO DE CONTA EM TEMPO REAL (BANIMENTO / EXCLUSÃO / RESET REMOTO)
// ============================================================================
let userModerationUnsub = null;
let roomModerationUnsub = null;
let callJoinedTimestamp = 0;
let seenKickIds = new Set();
let seenCallTakeoverKeys = new Set();

function cleanupUserModerationSubscription() {
  if (typeof userModerationUnsub === 'function') {
    try { userModerationUnsub(); } catch (e) {}
  }
  userModerationUnsub = null;
}

async function initUserModerationSubscription(user) {
  cleanupUserModerationSubscription();
  if (!user || !user.uid) return;

  userModerationUnsub = await subscribeUserModeration(user, {
    onBanned: async (banInfo) => {
      if (!state.authUser || state.authUser.uid !== user.uid) return;
      state.isAdmin = false;
      state.adminSource = null;
      syncAdminDevToolsAccessWithDesktop(null).catch(() => {});
      const reason = banInfo?.reason || 'Sua conta foi removida ou suspensa pela administração.';
      if (state.isInCall) leaveCall({ toLobby: true });
      closeAdminPanelModal();
      cleanupUserModerationSubscription();
      cleanupSocialSubscriptions();
      StorageService.setActiveAccount(null);
      await logoutAccount().catch(() => {});
      setLobbyAuthNotice(reason, 'error');
      showLoginScreen();
      showLayoutNotification(`🚫 ${reason}`, 7000);
    },
    onCommand: async (cmd) => {
      if (!cmd || !state.authUser || state.authUser.uid !== user.uid) return;
      if (cmd.type === 'force-reset') {
        await ackUserModerationCommand(user);
        if (state.isInCall) leaveCall({ toLobby: true });
        closeAdminPanelModal();
        StorageService.applyRemoteAccountRooms({ savedRooms: [], ownedPermanentRooms: [] });
        state.accountUsername = null;
        state.accountHandle = null;
        state.usernameLocked = false;
        state.userName = 'Aventureiro';
        StorageService.saveUsername('Aventureiro');
        saveLocalTelemetryLogs([]);
        cleanupSocialSubscriptions();
        syncUserHomeProfileHeader();
        renderUserSavedRooms();
        updateCreateRoomModalModeUI();
        openChooseUsernameModal(user);
        showLayoutNotification('🔄 Sua conta foi resetada pela administração. Escolha um novo @usuário.', 7000);
      }
    },
    onCallTakeover: (takeover) => {
      if (!takeover || !state.authUser || state.authUser.uid !== user.uid) return;
      if (!state.isInCall || !state.currentRoomId) return;
      const targetRoomId = normalizeRoomIdForSignaling(takeover.roomId);
      const myRoomId = normalizeRoomIdForSignaling(state.currentRoomId);
      if (!targetRoomId || targetRoomId !== myRoomId) return;
      if (!takeover.newSessionId || takeover.newSessionId === APP_SESSION_ID) return;
      const createdAt = Number(takeover.createdAt || 0);
      if (!createdAt || createdAt < callJoinedTimestamp - 5000) return;
      if (Date.now() - createdAt > 120000) return;

      const dedupeKey = `${targetRoomId}:${takeover.newSessionId}:${createdAt}`;
      if (seenCallTakeoverKeys.has(dedupeKey)) return;
      seenCallTakeoverKeys.add(dedupeKey);

      if (state.webrtc) {
        state.webrtc._takenOver = true;
      }
      const leftRoomId = state.currentRoomId;
      recordUserTelemetryLog({
        level: 'disconnect',
        category: 'session-takeover',
        message: 'Sessão desconectada porque a conta entrou na mesma chamada em outro dispositivo',
        roomId: leftRoomId,
        immediate: true
      });
      leaveCall();
      showLayoutNotification('📱 Sua conta entrou nesta chamada em outro dispositivo. Esta sessão foi desconectada.', 8000);
    }
  });
}

// ============================================================================
// MODERAÇÃO NAS SALAS PERMANENTES (DONO IMUNE, MODERADORES DELEGADOS E EXPULSÃO)
// ============================================================================
function isPermanentRoomOwner(meta = state.currentRoomMeta) {
  if (!meta || meta.isPermanent !== true) return false;
  const myUid = state.authUser?.uid || null;
  const myClientId = StorageService.getClientOwnerId();
  if (myUid && meta.ownerUid && meta.ownerUid === myUid) return true;
  if (myClientId && meta.ownerClientId && meta.ownerClientId === myClientId) return true;
  return false;
}

function isPeerPermanentRoomOwner(peerInfo, meta = state.currentRoomMeta) {
  if (!meta || meta.isPermanent !== true || !peerInfo) return false;
  if (peerInfo.accountUid && meta.ownerUid && peerInfo.accountUid === meta.ownerUid) return true;
  if (peerInfo.clientOwnerId && meta.ownerClientId && peerInfo.clientOwnerId === meta.ownerClientId) return true;
  return false;
}

function isPermanentRoomModerator(meta = state.currentRoomMeta) {
  if (!meta || meta.isPermanent !== true) return false;
  const myUid = state.authUser?.uid || null;
  if (!myUid || !meta.moderators || typeof meta.moderators !== 'object') return false;
  return !!meta.moderators[myUid];
}

function isPeerPermanentRoomModerator(peerInfo, meta = state.currentRoomMeta) {
  if (!meta || meta.isPermanent !== true || !peerInfo?.accountUid) return false;
  if (!meta.moderators || typeof meta.moderators !== 'object') return false;
  return !!meta.moderators[peerInfo.accountUid];
}

function updatePeerModerationBadge(peerId, peerInfo) {
  const badge = document.getElementById(`badge-mod-${peerId}`);
  if (!badge) return;
  const resolvedInfo = peerInfo || state.webrtc?.peers?.get(peerId)?.peerInfo || peerTileCache.get(peerId) || {};
  badge.classList.remove('is-owner', 'is-admin', 'is-mod', 'hidden');
  if (isPeerPermanentRoomOwner(resolvedInfo, state.currentRoomMeta)) {
    badge.textContent = '👑 Dono';
    badge.classList.add('is-owner');
  } else if (resolvedInfo.isAdmin) {
    badge.textContent = '⭐ Admin';
    badge.classList.add('is-admin');
  } else if (isPeerPermanentRoomModerator(resolvedInfo, state.currentRoomMeta)) {
    badge.textContent = '🛡️ Mod';
    badge.classList.add('is-mod');
  } else {
    badge.textContent = '';
    badge.classList.add('hidden');
  }
}

function refreshAllPeerModerationBadges() {
  if (!state.webrtc || !state.webrtc.peers) return;
  for (const [peerId, peerObj] of state.webrtc.peers.entries()) {
    updatePeerModerationBadge(peerId, peerObj?.peerInfo);
  }
}

function isAnyRoomOwner(meta = state.currentRoomMeta) {
  if (!meta || typeof meta !== 'object') return false;
  const myUid = state.authUser?.uid || null;
  const myClientId = StorageService.getClientOwnerId();
  if (myUid && meta.ownerUid && meta.ownerUid === myUid) return true;
  if (myClientId && meta.ownerClientId && meta.ownerClientId === myClientId) return true;
  return false;
}

function canControlRoomStage() {
  if (!state.isInCall) return false;
  if (state.isAdmin) return true;
  return isAnyRoomOwner(state.currentRoomMeta);
}

function syncAudienceMuteUi() {
  const banner = document.getElementById('audience-mute-banner');
  const iconEl = document.getElementById('audience-mute-banner-icon');
  const textEl = document.getElementById('audience-mute-banner-text');
  const releaseBtn = document.getElementById('btn-banner-release-audience');
  if (!banner || !textEl) return;

  const isActive = !!(state.isInCall && state.audienceMuteMeta?.active);
  if (!isActive) {
    banner.classList.add('hidden');
    banner.classList.remove('is-exempt');
    releaseBtn?.classList.add('hidden');
    return;
  }

  banner.classList.remove('hidden');
  const canControl = canControlRoomStage();
  const myPeerId = state.webrtc?.myPeerId || null;
  const isMeOnStage = !!(myPeerId && state.currentRoomStage?.peerId === myPeerId);

  banner.classList.toggle('is-exempt', canControl || isMeOnStage);

  if (canControl) {
    if (iconEl) iconEl.textContent = '🔇';
    textEl.textContent = 'Modo Plateia Silenciada ativo: microfones da plateia estão travados (você e quem está no palco seguem liberados).';
    if (releaseBtn) {
      releaseBtn.classList.remove('hidden');
      releaseBtn.onclick = () => toggleRoomAudienceMute(false);
    }
  } else if (isMeOnStage) {
    if (iconEl) iconEl.textContent = '🎤';
    textEl.textContent = 'Plateia silenciada — você está no palco com microfone liberado para falar.';
    releaseBtn?.classList.add('hidden');
  } else {
    if (iconEl) iconEl.textContent = '🔇';
    textEl.textContent = 'Plateia silenciada pelo apresentador. Aguarde a liberação para abrir o microfone.';
    releaseBtn?.classList.add('hidden');
  }
}

async function toggleRoomAudienceMute(forceActive = null) {
  if (!state.currentRoomId || !canControlRoomStage()) {
    showLayoutNotification('❌ Apenas o dono da sala ou um administrador pode controlar o áudio da plateia.');
    return;
  }
  const nextActive = typeof forceActive === 'boolean' ? forceActive : !state.audienceMuteMeta?.active;
  try {
    if (nextActive) {
      await setRoomAudienceMuteState(state.currentRoomId, {
        active: true,
        setByUid: state.authUser?.uid || null,
        setByName: state.userName || 'Apresentador'
      });
    } else {
      await setRoomAudienceMuteState(state.currentRoomId, null);
    }
  } catch (err) {
    showLayoutNotification(`❌ Erro ao atualizar modo plateia silenciada: ${err?.message || 'erro desconhecido'}`);
  }
}

async function toggleRoomStageForTarget(targetPeerId, targetPeerInfo = {}, targetName = 'Participante', mode = 'spotlight') {
  if (!state.currentRoomId || !canControlRoomStage() || !targetPeerId) {
    showLayoutNotification('❌ Apenas o dono da sala ou um administrador pode usar Destaque e Palco.');
    return;
  }
  const normalizedMode = mode === 'spotlight' ? 'spotlight' : 'stage';
  const cur = state.currentRoomStage;
  const isSameActive = !!(cur && cur.peerId === targetPeerId && cur.mode === normalizedMode);
  const preservedTitle = (cur && cur.peerId === targetPeerId && cur.title) ? cur.title : null;
  try {
    if (isSameActive) {
      await setRoomStageState(state.currentRoomId, null);
    } else {
      await setRoomStageState(state.currentRoomId, {
        peerId: targetPeerId,
        accountUid: targetPeerInfo?.accountUid || null,
        name: targetName || 'Participante',
        mode: normalizedMode,
        title: preservedTitle,
        setByPeerId: state.webrtc?.myPeerId || null,
        setByUid: state.authUser?.uid || null,
        setByName: state.userName || 'Dono da Sala'
      });
    }
  } catch (err) {
    showLayoutNotification(`❌ Não foi possível atualizar o palco: ${err?.message || 'erro desconhecido'}`);
  }
}

function handleRoomMetaSnapshot(roomId, metaVal) {
  const safeMeta = (metaVal && typeof metaVal === 'object') ? metaVal : null;
  const prevStage = state.currentRoomStage;
  const nextStage = (safeMeta && safeMeta.stage && typeof safeMeta.stage === 'object' && safeMeta.stage.peerId)
    ? safeMeta.stage
    : null;
  const prevAudienceActive = !!state.audienceMuteMeta?.active;
  const nextAudienceMeta = (safeMeta && safeMeta.audienceMuted && typeof safeMeta.audienceMuted === 'object' && safeMeta.audienceMuted.active)
    ? safeMeta.audienceMuted
    : null;
  const nextAudienceActive = !!nextAudienceMeta?.active;
  const myPeerId = state.webrtc?.myPeerId || null;
  const wasLocalOnStage = !!(myPeerId && prevStage?.peerId === myPeerId);
  const isLocalOnStage = !!(myPeerId && nextStage?.peerId === myPeerId);

  const prevStageKey = prevStage ? `${prevStage.peerId}:${prevStage.mode}` : '';
  const nextStageKey = nextStage ? `${nextStage.peerId}:${nextStage.mode}` : '';
  const prevStageTitle = prevStage?.title || '';
  const nextStageTitle = nextStage?.title || '';

  if (!safeMeta) {
    state.currentRoomMeta = null;
    state.currentRoomModerators = {};
    state.currentRoomBlockedUsers = {};
    state.isCurrentRoomOwner = false;
    state.isCurrentRoomModerator = false;
    state.currentRoomStage = null;
    state.audienceMuteMeta = null;
    clearTimeout(staleStageCleanupTimer);
    staleStageCleanupTimer = null;
    if (prevStageKey) {
      syncRoomStageLayout({ celebrate: false });
      if (state.isInCall) {
        showLayoutNotification(prevStage.mode === 'spotlight' ? '✨ O destaque foi encerrado.' : '🎤 O palco foi encerrado.');
      }
    }
    syncAudienceMuteUi();
    updateMicUI();
    if (state.isInCall && prevAudienceActive) {
      showLayoutNotification('🔊 Microfones da plateia liberados!');
    }
    return;
  }

  const wasMod = state.isCurrentRoomModerator;
  state.currentRoomMeta = safeMeta;
  state.currentRoomModerators = (safeMeta.moderators && typeof safeMeta.moderators === 'object') ? safeMeta.moderators : {};
  state.currentRoomBlockedUsers = (safeMeta.blockedUsers && typeof safeMeta.blockedUsers === 'object') ? safeMeta.blockedUsers : {};
  state.isCurrentRoomOwner = isPermanentRoomOwner(safeMeta);
  state.isCurrentRoomModerator = isPermanentRoomModerator(safeMeta);
  state.currentRoomStage = nextStage;
  state.audienceMuteMeta = nextAudienceMeta;

  // Expulsa imediatamente caso a conta atual tenha acabado de ser bloqueada pelo dono da sala permanente
  const myUid = state.authUser?.uid || null;
  if (
    state.isInCall &&
    safeMeta.isPermanent === true &&
    myUid &&
    !state.isAdmin &&
    !state.isCurrentRoomOwner &&
    state.currentRoomBlockedUsers[myUid]
  ) {
    StorageService.deleteRoom(roomId);
    leaveCall();
    showLayoutNotification('🚫 Você foi bloqueado desta sala permanente pelo dono.', 7000);
    return;
  }

  // Vincula automaticamente o UID da conta do dono em salas permanentes criadas antes desta atualização
  if (
    safeMeta.isPermanent === true &&
    !safeMeta.ownerUid &&
    state.authUser?.uid &&
    safeMeta.ownerClientId &&
    safeMeta.ownerClientId === StorageService.getClientOwnerId()
  ) {
    state.authUser.getIdToken().then((idToken) => {
      return fetch(`${getFirebaseDbUrl()}/rooms/${encodeURIComponent(roomId)}/meta.json?auth=${encodeURIComponent(idToken)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerUid: state.authUser.uid,
          ownerHandle: state.accountHandle || null,
          ownerUsername: state.accountUsername || null
        })
      });
    }).catch(() => {});
  }

  if (state.isInCall && !state.isCurrentRoomOwner) {
    if (!wasMod && state.isCurrentRoomModerator) {
      showLayoutNotification('🛡️ O dono desta sala permanente concedeu a você permissão para expulsar participantes.', 6000);
    } else if (wasMod && !state.isCurrentRoomModerator) {
      showLayoutNotification('🛡️ Sua permissão para expulsar participantes nesta sala foi removida.', 5000);
    }
  }

  if (state.isInCall && prevStageKey !== nextStageKey) {
    const celebrate = !!(nextStage && nextStage.mode === 'spotlight');
    syncRoomStageLayout({ celebrate });
    if (nextStage) {
      const targetName = escapeHtml(nextStage.name || 'Participante');
      showLayoutNotification(
        nextStage.mode === 'spotlight'
          ? `✨ ${targetName} foi colocado em destaque!`
          : `🎤 ${targetName} subiu ao palco!`
      );
    } else if (prevStage) {
      showLayoutNotification(prevStage.mode === 'spotlight' ? '✨ O destaque foi encerrado.' : '🎤 O palco foi encerrado.');
    }
  } else if (state.isInCall) {
    syncRoomStageLayout({ celebrate: false });
    if (prevStageTitle !== nextStageTitle && nextStageTitle) {
      showLayoutNotification(`🏷️ Palco: ${escapeHtml(nextStageTitle)}`);
    }
  }

  // Modo Plateia Silenciada: aplica mudo para quem não está isento (Dono, Admin ou no Palco)
  if (state.isInCall) {
    if (isAudienceMuteBlockedForMe() && !state.isAudioMuted) {
      setAudioMute(true, true);
    }
    if (!prevAudienceActive && nextAudienceActive) {
      if (canControlRoomStage()) {
        showLayoutNotification('🔇 Modo Plateia Silenciada ativado.');
      } else if (isLocalOnStage) {
        showLayoutNotification('🔇 Plateia silenciada — você está no palco com microfone liberado.');
      } else {
        showLayoutNotification('🔇 O apresentador silenciou a plateia.');
      }
    } else if (prevAudienceActive && !nextAudienceActive) {
      showLayoutNotification('🔊 Microfones da plateia liberados!');
    } else if (nextAudienceActive && !canControlRoomStage()) {
      if (!wasLocalOnStage && isLocalOnStage) {
        showLayoutNotification('🎤 Você está no palco! Seu microfone está liberado para falar.');
      } else if (wasLocalOnStage && !isLocalOnStage) {
        showLayoutNotification('🔇 Você saiu do palco e voltou para a plateia silenciada.');
      }
    }
    syncAudienceMuteUi();
    updateMicUI();
  }

  // Se o participante em destaque/palco não está mais na sala, limpa registro órfão automaticamente
  clearTimeout(staleStageCleanupTimer);
  staleStageCleanupTimer = null;
  if (state.isInCall && nextStage && nextStage.peerId && canControlRoomStage()) {
    const myPeerId = state.webrtc?.myPeerId || null;
    const isMe = !!(myPeerId && nextStage.peerId === myPeerId);
    const inPeers = !!(state.webrtc?.peers?.has(nextStage.peerId) || state.webrtc?.roomRoster?.has(nextStage.peerId));
    if (!isMe && !inPeers) {
      const stalePeerId = nextStage.peerId;
      staleStageCleanupTimer = setTimeout(() => {
        if (!state.isInCall || state.currentRoomId !== roomId) return;
        if (state.currentRoomStage?.peerId !== stalePeerId) return;
        const stillMissing = !(
          (state.webrtc?.myPeerId && stalePeerId === state.webrtc.myPeerId) ||
          state.webrtc?.peers?.has(stalePeerId) ||
          state.webrtc?.roomRoster?.has(stalePeerId)
        );
        if (stillMissing && canControlRoomStage()) {
          setRoomStageState(roomId, null).catch(() => {});
        }
      }, 3000);
    }
  }

  const inviteModal = document.getElementById('room-invite-modal');
  if (inviteModal && !inviteModal.classList.contains('hidden')) {
    renderInviteModalFriends();
    renderInviteModalBanSection();
  }

  refreshAllPeerModerationBadges();
}

function handleIncomingRoomKick(kickPayload) {
  if (!state.isInCall || !kickPayload) return;
  const now = Date.now();
  if (kickPayload.expiresAt && now > kickPayload.expiresAt) return;
  if (kickPayload.createdAt && kickPayload.createdAt < callJoinedTimestamp - 3000) return;

  const myPeerId = state.webrtc?.myPeerId || null;
  const myUid = state.authUser?.uid || null;
  const myClientOwnerId = StorageService.getClientOwnerId();

  const matchesMe = (
    (kickPayload.targetPeerId && myPeerId && kickPayload.targetPeerId === myPeerId) ||
    (kickPayload.targetAccountUid && myUid && kickPayload.targetAccountUid === myUid) ||
    (kickPayload.targetClientOwnerId && myClientOwnerId && kickPayload.targetClientOwnerId === myClientOwnerId)
  );
  if (!matchesMe) return;

  // Regra absoluta: o dono de uma sala permanente NUNCA pode ser expulso dela
  if (isPermanentRoomOwner(state.currentRoomMeta)) {
    return;
  }

  if (kickPayload.id && seenKickIds.has(kickPayload.id)) return;
  if (kickPayload.id) seenKickIds.add(kickPayload.id);

  const kickerName = kickPayload.kickedByName || 'moderação';
  const roomLeft = state.currentRoomId;
  recordUserTelemetryLog({
    level: 'disconnect',
    category: 'kicked',
    message: `Expulso da chamada por ${kickerName}`,
    details: kickPayload.reason || `kickedByRole=${kickPayload.kickedByRole || 'moderator'}`,
    roomId: roomLeft,
    immediate: true
  });

  leaveCall();
  showLayoutNotification(`🚫 Você foi expulso da chamada por ${kickerName}.`, 7000);
}

function cleanupRoomModerationSubscription() {
  if (typeof roomModerationUnsub === 'function') {
    try { roomModerationUnsub(); } catch (e) {}
  }
  roomModerationUnsub = null;
}

async function initRoomModerationSubscription(roomId) {
  cleanupRoomModerationSubscription();
  if (!roomId) return;
  roomModerationUnsub = await subscribeRoomModeration(roomId, {
    onMetaChanged: (metaVal) => {
      if (state.currentRoomId !== roomId) return;
      handleRoomMetaSnapshot(roomId, metaVal);
    },
    onKicksChanged: (kicks) => {
      if (state.currentRoomId !== roomId || !Array.isArray(kicks)) return;
      for (const k of kicks) {
        handleIncomingRoomKick(k);
      }
    }
  });
}

async function togglePermanentModeratorRole(peerId, peerInfo, displayName, grant) {
  if (!state.currentRoomId || !isPermanentRoomOwner(state.currentRoomMeta)) {
    showLayoutNotification('❌ Apenas o dono da sala permanente pode alterar permissões de expulsão.');
    return;
  }
  if (!peerInfo?.accountUid) {
    showLayoutNotification('❌ Este participante precisa estar conectado a uma conta para receber permissão.');
    return;
  }
  if (isPeerPermanentRoomOwner(peerInfo, state.currentRoomMeta)) {
    return;
  }
  try {
    await updatePermanentRoomModerators(
      state.currentRoomId,
      state.authUser,
      peerInfo.accountUid,
      grant
        ? {
            username: peerInfo.accountUsername || null,
            handle: peerInfo.accountHandle || null,
            name: displayName || peerInfo.name || 'Aventureiro'
          }
        : null
    );
    showLayoutNotification(
      grant
        ? `🛡️ ${displayName} agora pode expulsar participantes desta sala permanente.`
        : `🛡️ Poder de expulsão removido de ${displayName}.`
    );
  } catch (err) {
    showLayoutNotification(`❌ ${err?.message || 'Erro ao atualizar permissão de moderador.'}`);
  }
}

async function kickPeerFromCurrentRoom(peerId, peerInfo, displayName) {
  if (!state.currentRoomId) return;
  if (isPeerPermanentRoomOwner(peerInfo, state.currentRoomMeta)) {
    showLayoutNotification('👑 O dono da sala permanente nunca pode ser expulso.');
    return;
  }
  const isOwner = isPermanentRoomOwner(state.currentRoomMeta);
  const isMod = isPermanentRoomModerator(state.currentRoomMeta);
  if (!state.isAdmin && !(state.currentRoomMeta?.isPermanent && (isOwner || isMod))) {
    showLayoutNotification('❌ Você não tem permissão para expulsar participantes nesta sala.');
    return;
  }

  const kickPayload = {
    id: `kick_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    targetPeerId: peerId,
    targetAccountUid: peerInfo?.accountUid || null,
    targetClientOwnerId: peerInfo?.clientOwnerId || null,
    targetName: displayName || peerInfo?.name || 'Participante',
    kickedByUid: state.authUser?.uid || null,
    kickedByName: state.isAdminMonitor ? 'Administração' : (state.userName || state.accountUsername || 'Moderação'),
    kickedByRole: isOwner ? 'owner' : (state.isAdmin ? 'admin' : 'moderator'),
    createdAt: Date.now()
  };

  try {
    await sendRoomKickToRtdb(state.currentRoomId, kickPayload, { removePeerNode: true });
    if (state.webrtc && typeof state.webrtc.broadcastRpgAction === 'function') {
      state.webrtc.broadcastRpgAction({
        type: 'room-kick',
        ...kickPayload
      });
    }
    showLayoutNotification(`🚫 ${kickPayload.targetName} foi expulso da chamada.`);
  } catch (err) {
    showLayoutNotification(`❌ Falha ao expulsar participante: ${err?.message || 'Erro desconhecido'}`);
  }
}

// ============================================================================
// MONITORAMENTO DE CONSUMO DO SERVIDOR & ALERTAS AUTOMÁTICOS
// ============================================================================
let usageSyncIntervalTimer = null;

async function syncCurrentUserUsage({ force = false } = {}) {
  if (!state.authUser || !state.authUser.uid) return { synced: false, alertTriggered: false };
  return syncUserUsageToRtdb(state.authUser, {
    force,
    username: state.accountUsername || null,
    nickname: state.userName || null,
    appVersion: APP_VERSION
  });
}

function startPeriodicUsageSync() {
  stopPeriodicUsageSync();
  usageSyncIntervalTimer = setInterval(() => {
    if (state.authUser && state.authUser.uid) {
      syncCurrentUserUsage({ force: false }).catch(() => {});
    }
  }, 180000);
}

function stopPeriodicUsageSync() {
  if (usageSyncIntervalTimer) {
    clearInterval(usageSyncIntervalTimer);
    usageSyncIntervalTimer = null;
  }
}

async function checkAdminUsageAlertsOnLogin(user) {
  if (!user || !state.isAdmin) return;
  const alerts = await adminFetchUsageAlerts(user).catch(() => []);
  const localSummary = getLocalRtdbUsageSummary();
  const hasHighLocal = (
    (localSummary?.monthDownloadBytes || 0) >= RTDB_SPARK_MONTHLY_LIMIT_BYTES * 0.7 ||
    (localSummary?.sfuMonthEgressBytes || 0) >= CF_SFU_MONTHLY_LIMIT_BYTES * 0.7
  );
  adminUiState.hasUsageAlert = (alerts.length > 0 || hasHighLocal);
  syncAdminCallButtons();

  if (alerts.length > 0) {
    showLayoutNotification(
      `⚠️ Alerta do Servidor: ${alerts.length} aviso(s) de alto consumo de dados detectado(s). Confira no Painel Admin.`,
      8000
    );
  }
}

function formatBytesCompact(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

// ============================================================================
// PAINEL ADMINISTRATIVO (USUÁRIOS, RESET/EXCLUSÃO, SALAS E ÚLTIMOS 20 LOGS)
// ============================================================================
const adminUiState = {
  activeTab: 'users',
  users: [],
  userSearchResults: null,
  orderedUserIds: [],
  userCursor: 0,
  totalUsersCount: 0,
  hasMoreUsers: false,
  userSearchMode: false,
  userSearchCursor: 0,
  userSearchHasMore: false,
  userSearchQuery: '',
  userSearchFilter: 'all',
  rooms: [],
  roomSearchResults: null,
  allRoomIds: [],
  roomCursor: 0,
  totalRoomKeysCount: 0,
  hasMoreRooms: false,
  roomSearchMode: false,
  roomSearchCursor: 0,
  roomSearchHasMore: false,
  roomSearchQuery: '',
  bans: {},
  admins: {},
  usageSummary: null,
  sfuConfig: { enabled: false, rawEnabled: true, workerUrl: '' },
  sfuProbeStatus: null,
  sfuCloudflareUsage: null,
  hasUsageAlert: false,
  selectedLogUid: '',
  renderedLogs: [],
  expandedLogIds: new Set(),
  isLoading: false,
  isLoadingMoreUsers: false,
  isLoadingMoreRooms: false,
  lastFetchedAt: 0,
  pendingConfirmAction: null
};

let adminUserSearchTimer = null;
let adminRoomSearchTimer = null;

function getAdminActiveUsersList() {
  return adminUiState.userSearchMode && Array.isArray(adminUiState.userSearchResults)
    ? adminUiState.userSearchResults
    : (adminUiState.users || []);
}

function getAdminActiveRoomsList() {
  return adminUiState.roomSearchMode && Array.isArray(adminUiState.roomSearchResults)
    ? adminUiState.roomSearchResults
    : (adminUiState.rooms || []);
}

function findAdminUserByUid(uid) {
  if (!uid) return null;
  return (adminUiState.users || []).find(u => u.uid === uid)
    || (adminUiState.userSearchResults || []).find(u => u.uid === uid)
    || null;
}

function findAdminRoomById(roomId) {
  if (!roomId) return null;
  return (adminUiState.rooms || []).find(r => r.roomId === roomId)
    || (adminUiState.roomSearchResults || []).find(r => r.roomId === roomId)
    || null;
}

function setAdminFeedback(message = '', isError = false) {
  const el = document.getElementById('admin-panel-feedback');
  if (!el) return;
  el.classList.toggle('is-error', !!isError);
  if (!message) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = message;
  el.classList.remove('hidden');
}

function formatAdminTimestamp(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  } catch (e) {
    return '—';
  }
}

function openConfirmAdminActionModal({ title, description, confirmLabel = 'Confirmar', withReason = false, danger = true, onConfirm }) {
  const modal = document.getElementById('confirm-admin-action-modal');
  const titleEl = document.getElementById('confirm-admin-action-title');
  const descEl = document.getElementById('confirm-admin-action-desc');
  const reasonWrap = document.getElementById('confirm-admin-reason-wrap');
  const reasonInput = document.getElementById('input-admin-action-reason');
  const btnConfirm = document.getElementById('btn-confirm-admin-action');
  if (!modal) return;

  if (titleEl) titleEl.textContent = title || 'Confirmar Ação';
  if (descEl) descEl.textContent = description || '';
  if (reasonWrap) reasonWrap.classList.toggle('hidden', !withReason);
  if (reasonInput) reasonInput.value = '';
  if (btnConfirm) {
    btnConfirm.textContent = confirmLabel;
    btnConfirm.classList.toggle('btn-danger-action', !!danger);
    btnConfirm.disabled = false;
  }
  adminUiState.pendingConfirmAction = onConfirm || null;
  modal.classList.remove('hidden');
}

function closeConfirmAdminActionModal() {
  adminUiState.pendingConfirmAction = null;
  document.getElementById('confirm-admin-action-modal')?.classList.add('hidden');
}

function isAdminStandaloneWindow() {
  try {
    return document.documentElement.classList.contains('admin-standalone-window')
      || new URLSearchParams(window.location.search || '').get('adminWindow') === '1';
  } catch (e) {
    return false;
  }
}

function getAdminStandaloneInitialTab() {
  try {
    const tab = new URLSearchParams(window.location.search || '').get('adminTab');
    return ['users', 'rooms', 'logs'].includes(tab) ? tab : 'users';
  } catch (e) {
    return 'users';
  }
}

function syncAdminCallButtons() {
  const isAdminUser = !!(state.authUser && state.isAdmin);
  const hasAlert = !!(isAdminUser && adminUiState.hasUsageAlert);
  const btnHome = document.getElementById('btn-user-home-admin');
  if (btnHome) {
    btnHome.classList.toggle('hidden', !(StorageService.hasActiveAccount() && state.isAdmin));
    btnHome.classList.toggle('has-alert', hasAlert);
  }
  const btnCall = document.getElementById('btn-call-open-admin');
  if (btnCall) {
    btnCall.classList.toggle('hidden', !isAdminUser);
    btnCall.classList.toggle('has-alert', hasAlert);
  }
  const btnMobile = document.getElementById('mobile-menu-admin-panel');
  if (btnMobile) {
    btnMobile.classList.toggle('hidden', !isAdminUser);
  }
}

function syncAdminStandaloneView() {
  if (!isAdminStandaloneWindow()) return;
  const modal = document.getElementById('admin-panel-modal');
  if (!modal) return;
  modal.classList.remove('hidden');
  const subtitle = document.getElementById('admin-panel-subtitle');
  if (!state.authUser) {
    if (!state.authReady) {
      if (subtitle) subtitle.textContent = 'Conectando sessão administrativa...';
      setAdminFeedback('Carregando sessão autenticada...', false);
      return;
    }
    if (subtitle) subtitle.textContent = 'Sessão não conectada';
    setAdminFeedback('Faça login com uma conta de Administrador na janela principal para carregar este painel.', true);
    return;
  }
  if (!state.isAdmin) {
    if (subtitle) subtitle.textContent = 'Acesso restrito';
    setAdminFeedback('Esta conta não possui permissão de Administrador.', true);
    return;
  }
  if (subtitle) subtitle.textContent = 'Janela separada • Gestão de contas, salas e últimos 20 logs por usuário';
  syncAdminDevToolsAccessWithDesktop(state.authUser).catch(() => {});
  openAdminPanelModal(getAdminStandaloneInitialTab());
}

function closeAdminPanelModal() {
  closeConfirmAdminActionModal();
  if (isAdminStandaloneWindow()) {
    if (window.electronAPI && typeof window.electronAPI.close === 'function') {
      window.electronAPI.close();
    } else {
      window.close();
    }
    return;
  }
  document.getElementById('admin-panel-modal')?.classList.add('hidden');
}

function switchAdminTab(tabName) {
  adminUiState.activeTab = ['users', 'rooms', 'logs'].includes(tabName) ? tabName : 'users';
  document.querySelectorAll('.admin-tab-btn[data-admin-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.adminTab === adminUiState.activeTab);
  });
  document.getElementById('admin-pane-users')?.classList.toggle('hidden', adminUiState.activeTab !== 'users');
  document.getElementById('admin-pane-rooms')?.classList.toggle('hidden', adminUiState.activeTab !== 'rooms');
  document.getElementById('admin-pane-logs')?.classList.toggle('hidden', adminUiState.activeTab !== 'logs');
}

function updateAdminStatsBar() {
  const users = adminUiState.users || [];
  const rooms = adminUiState.rooms || [];
  const totalUsers = adminUiState.totalUsersCount || users.length;
  const onlineCount = users.filter(u => u.online).length;
  const totalErrors = users.reduce((sum, u) => sum + (u.errorLogsCount || 0), 0);

  const elUsers = document.getElementById('admin-stat-users');
  const elOnline = document.getElementById('admin-stat-online');
  const elRooms = document.getElementById('admin-stat-rooms');
  const elErrors = document.getElementById('admin-stat-errors');
  if (elUsers) elUsers.textContent = String(totalUsers);
  if (elOnline) elOnline.textContent = String(onlineCount);
  if (elRooms) elRooms.textContent = `${rooms.length}${adminUiState.hasMoreRooms ? '+' : ''}`;
  if (elErrors) elErrors.textContent = String(totalErrors);
}

function renderAdminUsageMonitor() {
  const monitorEl = document.getElementById('admin-usage-monitor');
  const subEl = document.getElementById('admin-usage-sub');
  const metricsEl = document.getElementById('admin-usage-metrics');
  const fillEl = document.getElementById('admin-usage-progress-fill');
  const breakdownEl = document.getElementById('admin-usage-breakdown');
  const alertsEl = document.getElementById('admin-usage-alerts-list');
  if (!monitorEl) return;

  const summary = adminUiState.usageSummary || {};
  const local = getLocalRtdbUsageSummary();
  const monthDl = Math.max(Number(summary.totalMonthDownloadBytes) || 0, Number(local?.monthDownloadBytes) || 0);
  const monthUl = Math.max(Number(summary.totalMonthUploadBytes) || 0, Number(local?.monthUploadBytes) || 0);
  const todayDl = Math.max(Number(summary.totalTodayDownloadBytes) || 0, Number(local?.todayDownloadBytes) || 0);
  const monthReads = Math.max(Number(summary.totalMonthReads) || 0, Number(local?.monthReads) || 0);
  const limitBytes = Number(summary.sparkLimitBytes) || RTDB_SPARK_MONTHLY_LIMIT_BYTES;
  const pct = limitBytes > 0 ? Math.min(100, (monthDl / limitBytes) * 100) : 0;
  const alerts = Array.isArray(summary.alerts) ? summary.alerts : [];
  const hasCritical = pct >= 85 || alerts.some(a => a.severity === 'critical');
  const hasWarn = pct >= 65 || alerts.length > 0;

  monitorEl.classList.toggle('is-critical', hasCritical);
  monitorEl.classList.toggle('is-warning', !hasCritical && hasWarn);

  if (metricsEl) {
    metricsEl.textContent = `${formatBytesCompact(monthDl)} / 10 GB (${pct.toFixed(1)}%)`;
  }
  if (subEl) {
    const sampled = Number(summary.sampledUsersCount) || (adminUiState.users || []).length;
    const totalAccounts = Number(adminUiState.totalUsersCount) || sampled;
    const sampleNote = totalAccounts > sampled
      ? ` • Amostra: ${sampled}/${totalAccounts} contas + alertas`
      : '';
    subEl.textContent = `Hoje: ${formatBytesCompact(todayDl)} baixados • Envio no mês: ${formatBytesCompact(monthUl)} • Leituras medidas: ${monthReads.toLocaleString('pt-BR')}${sampleNote}`;
  }
  if (fillEl) {
    fillEl.style.width = `${Math.max(monthDl > 0 ? 2 : 0, Math.min(100, pct)).toFixed(1)}%`;
  }

  if (breakdownEl) {
    const catLabels = {
      rooms: 'Salas',
      peers: 'Peers',
      signals: 'Sinalização',
      users: 'Contas/Logs',
      social: 'Amigos/DM',
      chat: 'Chat'
    };
    const cats = summary.byCategory || local?.byCategory || {};
    const chips = Object.entries(catLabels)
      .map(([key, label]) => ({ label, bytes: Number(cats[key]) || 0 }))
      .filter((c) => c.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 5)
      .map((c) => `<span class="admin-badge is-cyan">${escapeHtml(c.label)}: ${escapeHtml(formatBytesCompact(c.bytes))}</span>`);
    breakdownEl.innerHTML = chips.length > 0
      ? chips.join('')
      : '<span class="admin-badge">Sem tráfego significativo medido neste mês ainda</span>';
  }

  adminUiState.hasUsageAlert = (alerts.length > 0 || pct >= 70);
  syncAdminCallButtons();

  if (alertsEl) {
    if (!alerts.length) {
      alertsEl.innerHTML = '';
      alertsEl.classList.add('hidden');
    } else {
      alertsEl.classList.remove('hidden');
      alertsEl.innerHTML = alerts.map((a) => {
        const isWarn = a.severity !== 'critical';
        const userLabel = a.username ? `${a.nickname || 'Usuário'} (@${a.username})` : (a.nickname || a.uid);
        return `
          <div class="admin-usage-alert-row ${isWarn ? 'is-warning' : ''}">
            <div class="admin-usage-alert-info">
              <strong>${isWarn ? '⚠️' : '🚨'} ${escapeHtml(userLabel)} — ${escapeHtml(a.reason || 'Alto consumo no Firebase')}</strong>
              <span class="admin-usage-alert-meta">Hoje: ${escapeHtml(formatBytesCompact(a.todayDownloadBytes || 0))} • Mês: ${escapeHtml(formatBytesCompact(a.monthDownloadBytes || 0))} • Origem: ${escapeHtml(a.topCategory || 'geral')} • ${escapeHtml(formatAdminTimestamp(a.updatedAt))}</span>
            </div>
            <button type="button" class="btn btn-secondary btn-admin-small" data-dismiss-alert-id="${escapeHtml(a.id)}">Dispensar</button>
          </div>
        `;
      }).join('');
    }
  }
}

function renderAdminReadsMonitor() {
  const monitorEl = document.getElementById('admin-reads-monitor');
  const subEl = document.getElementById('admin-reads-sub');
  const metricsEl = document.getElementById('admin-reads-metrics');
  const fillEl = document.getElementById('admin-reads-progress-fill');
  const breakdownEl = document.getElementById('admin-reads-breakdown');
  if (!monitorEl) return;

  const summary = adminUiState.usageSummary || {};
  const local = getLocalRtdbUsageSummary();
  const localWinActive = !!(local && local.windowStartAt && (Date.now() - local.windowStartAt) <= 3600000);
  const localWinReads = localWinActive ? (Number(local.windowReads) || 0) : 0;

  const windowReads = Math.max(Number(summary.totalWindowReads) || 0, localWinReads);
  const todayReads = Math.max(Number(summary.totalTodayReads) || 0, Number(local?.todayReads) || 0);
  const monthReads = Math.max(Number(summary.totalMonthReads) || 0, Number(local?.monthReads) || 0);
  const monthWrites = Math.max(Number(summary.totalMonthWrites) || 0, Number(local?.monthWrites) || 0);
  const onlineUsers = Number(summary.onlineUsersCount)
    || (adminUiState.users || []).filter((u) => u.online).length;

  const hourlyReadsLimit = Number(summary.hourlyReadsLimit) || RTDB_GLOBAL_HOURLY_READS_LIMIT || 25000;
  const perUserLimit = Number(summary.perUserHourlyReadsLimit) || RTDB_PER_USER_HOURLY_READS_LIMIT || 2500;
  const maxConnections = Number(summary.maxConnectionsLimit) || RTDB_SPARK_MAX_CONNECTIONS || 100;
  const alerts = Array.isArray(summary.alerts) ? summary.alerts : [];

  const readsPct = hourlyReadsLimit > 0 ? Math.min(100, (windowReads / hourlyReadsLimit) * 100) : 0;
  const connPct = maxConnections > 0 ? Math.min(100, (onlineUsers / maxConnections) * 100) : 0;
  const peakPct = Math.max(readsPct, connPct);

  const hasCritical = peakPct >= 85 || alerts.some((a) => a.severity === 'critical');
  const hasWarn = peakPct >= 65 || alerts.length > 0;
  monitorEl.classList.toggle('is-critical', hasCritical);
  monitorEl.classList.toggle('is-warning', !hasCritical && hasWarn);

  if (metricsEl) {
    metricsEl.textContent = `${windowReads.toLocaleString('pt-BR')} / ${hourlyReadsLimit.toLocaleString('pt-BR')}/h (${readsPct.toFixed(1)}%)`;
  }
  if (subEl) {
    subEl.textContent = `Hoje: ${todayReads.toLocaleString('pt-BR')} leituras • Mês: ${monthReads.toLocaleString('pt-BR')} leituras • Online: ${onlineUsers} / ${maxConnections} conexões (máx. Spark)`;
  }
  if (fillEl) {
    fillEl.style.width = `${Math.max(windowReads > 0 ? 2 : 0, Math.min(100, readsPct)).toFixed(1)}%`;
  }
  if (breakdownEl) {
    const connBadgeClass = connPct >= 70 ? 'is-warn' : 'is-online';
    const alertBadgeClass = alerts.length > 0 ? 'is-warn' : 'is-cyan';
    breakdownEl.innerHTML = [
      `<span class="admin-badge ${connBadgeClass}">Conexões online: ${onlineUsers} / ${maxConnections}</span>`,
      `<span class="admin-badge is-cyan">Escritas mês: ${monthWrites.toLocaleString('pt-BR')}</span>`,
      `<span class="admin-badge">Alerta individual: &gt;${perUserLimit.toLocaleString('pt-BR')}/h</span>`,
      `<span class="admin-badge ${alertBadgeClass}">Alertas ativos: ${alerts.length}</span>`
    ].join('');
  }
}

function renderAdminSfuMonitor() {
  const monitorEl = document.getElementById('admin-sfu-monitor');
  const subEl = document.getElementById('admin-sfu-sub');
  const metricsEl = document.getElementById('admin-sfu-metrics');
  const fillEl = document.getElementById('admin-sfu-progress-fill');
  const breakdownEl = document.getElementById('admin-sfu-breakdown');
  const chkEnabled = document.getElementById('chk-admin-sfu-enabled');
  const urlInput = document.getElementById('input-admin-sfu-worker-url');
  if (!monitorEl) return;

  const summary = adminUiState.usageSummary || {};
  const local = getLocalRtdbUsageSummary();
  const cfGql = adminUiState.sfuCloudflareUsage || null;
  const hasOfficial = !!(cfGql && cfGql.available);

  const appMonthEgress = Math.max(Number(summary.totalSfuMonthEgressBytes) || 0, Number(local?.sfuMonthEgressBytes) || 0);
  const appTodayEgress = Math.max(Number(summary.totalSfuTodayEgressBytes) || 0, Number(local?.sfuTodayEgressBytes) || 0);
  const appMonthIngress = Math.max(Number(summary.totalSfuMonthIngressBytes) || 0, Number(local?.sfuMonthIngressBytes) || 0);

  const displayEgress = hasOfficial ? (Number(cfGql.totalEgressBytes) || 0) : appMonthEgress;
  const displayIngress = hasOfficial ? ((Number(cfGql.sfuIngressBytes) || 0) + (Number(cfGql.turnIngressBytes) || 0)) : appMonthIngress;
  const limitBytes = Number(summary.sfuLimitBytes) || CF_SFU_MONTHLY_LIMIT_BYTES;
  const pct = limitBytes > 0 ? Math.min(100, (displayEgress / limitBytes) * 100) : 0;

  const hasCritical = pct >= 85;
  const hasWarn = pct >= 65;
  monitorEl.classList.toggle('is-critical', hasCritical);
  monitorEl.classList.toggle('is-warning', !hasCritical && hasWarn);

  if (metricsEl) {
    metricsEl.textContent = `${formatBytesCompact(displayEgress)} / 1.000 GB (${pct.toFixed(2)}%)`;
  }
  if (subEl) {
    const sourceText = hasOfficial
      ? 'Dados oficiais da API Cloudflare (mês UTC atual)'
      : 'Medido via WebRTC SFU nos clientes (amostra + uso local)';
    subEl.textContent = `Hoje: ${formatBytesCompact(appTodayEgress)} • Envio (grátis): ${formatBytesCompact(displayIngress)} • ${sourceText}`;
  }
  if (fillEl) {
    fillEl.style.width = `${Math.max(displayEgress > 0 ? 2 : 0, Math.min(100, pct)).toFixed(2)}%`;
  }

  const cfg = adminUiState.sfuConfig || { enabled: false, rawEnabled: true, workerUrl: '' };
  if (chkEnabled && document.activeElement !== chkEnabled) {
    chkEnabled.checked = cfg.rawEnabled !== false && !!cfg.workerUrl;
  }
  if (urlInput && document.activeElement !== urlInput && !urlInput.dataset.dirty) {
    urlInput.value = cfg.workerUrl || '';
  }

  if (breakdownEl) {
    const probe = adminUiState.sfuProbeStatus;
    let statusChip = '<span class="admin-badge is-warn">Mesh ativo (Worker SFU não configurado)</span>';
    if (probe && probe.ok && probe.configured) {
      statusChip = '<span class="admin-badge is-online">SFU Ativo • Worker OK</span>';
    } else if (probe && probe.ok && !probe.configured) {
      statusChip = '<span class="admin-badge is-warn">Worker online sem CF_APP_ID / CF_APP_SECRET</span>';
    } else if (cfg.workerUrl && cfg.rawEnabled === false) {
      statusChip = '<span class="admin-badge">Desativado manualmente (usando Mesh)</span>';
    } else if (cfg.workerUrl) {
      statusChip = '<span class="admin-badge is-cyan">Worker configurado</span>';
    }

    const originChip = hasOfficial
      ? '<span class="admin-badge is-cyan">Telemetria Oficial Cloudflare</span>'
      : '<span class="admin-badge">Estimativa WebRTC Local</span>';

    const r2Chip = probe && probe.ok
      ? (probe.r2Configured
          ? '<span class="admin-badge is-online">Avatares R2 OK</span>'
          : '<span class="admin-badge is-warn">Avatares R2: adicione binding AVATARS_BUCKET</span>')
      : '';

    breakdownEl.innerHTML = `${statusChip}${originChip}${r2Chip}`;
  }

  if (pct >= 70) {
    adminUiState.hasUsageAlert = true;
    syncAdminCallButtons();
  }
}

function populateAdminLogUserSelect() {
  const select = document.getElementById('select-admin-log-user');
  if (!select) return;
  const current = adminUiState.selectedLogUid || select.value;

  const uniqueMap = new Map();
  for (const u of [...(adminUiState.users || []), ...(adminUiState.userSearchResults || [])]) {
    if (u && u.uid && !uniqueMap.has(u.uid)) uniqueMap.set(u.uid, u);
  }
  const sorted = [...uniqueMap.values()].sort((a, b) => {
    if ((b.errorLogsCount || 0) !== (a.errorLogsCount || 0)) return (b.errorLogsCount || 0) - (a.errorLogsCount || 0);
    if ((b.logsCount || 0) !== (a.logsCount || 0)) return (b.logsCount || 0) - (a.logsCount || 0);
    return (a.nickname || '').localeCompare(b.nickname || '');
  });

  let html = '<option value="">Selecione um usuário para ver os últimos 20 logs...</option>';
  for (const u of sorted) {
    const labelName = u.username ? `${u.nickname} (@${u.username})` : (u.nickname || u.email || u.uid);
    const countLabel = u.logsCount > 0 ? ` — ${u.logsCount} log(s), ${u.errorLogsCount} erro(s)` : ' — sem logs';
    html += `<option value="${escapeHtml(u.uid)}">${escapeHtml(labelName + countLabel)}</option>`;
  }
  select.innerHTML = html;
  if (current && sorted.some(u => u.uid === current)) {
    select.value = current;
    adminUiState.selectedLogUid = current;
  } else if (!adminUiState.selectedLogUid && sorted[0]?.logsCount > 0) {
    select.value = sorted[0].uid;
    adminUiState.selectedLogUid = sorted[0].uid;
  }
}

function updateAdminUsersPaginationFooter() {
  const footer = document.getElementById('admin-users-footer');
  const infoEl = document.getElementById('admin-users-pagination-info');
  const btnMore = document.getElementById('btn-admin-load-more-users');
  if (!footer || !infoEl || !btnMore) return;

  const list = getAdminActiveUsersList();
  const total = adminUiState.totalUsersCount || list.length;
  const hasMore = adminUiState.userSearchMode ? !!adminUiState.userSearchHasMore : !!adminUiState.hasMoreUsers;

  if (total === 0 && list.length === 0) {
    footer.classList.add('hidden');
    return;
  }

  footer.classList.remove('hidden');
  if (adminUiState.userSearchMode) {
    infoEl.textContent = `Busca leve: ${list.length} conta(s) encontrada(s)${hasMore ? ' (clique para buscar mais)' : ''}`;
    btnMore.textContent = adminUiState.isLoadingMoreUsers ? 'Buscando...' : 'Buscar mais';
  } else {
    infoEl.textContent = `Exibindo ${list.length} de ${total} conta(s)`;
    btnMore.textContent = adminUiState.isLoadingMoreUsers ? 'Carregando...' : 'Carregar mais (15)';
  }
  btnMore.classList.toggle('hidden', !hasMore);
  btnMore.disabled = !!adminUiState.isLoadingMoreUsers;
}

function updateAdminRoomsPaginationFooter() {
  const footer = document.getElementById('admin-rooms-footer');
  const infoEl = document.getElementById('admin-rooms-pagination-info');
  const btnMore = document.getElementById('btn-admin-load-more-rooms');
  if (!footer || !infoEl || !btnMore) return;

  const list = getAdminActiveRoomsList();
  const totalKeys = adminUiState.totalRoomKeysCount || 0;
  const hasMore = adminUiState.roomSearchMode ? !!adminUiState.roomSearchHasMore : !!adminUiState.hasMoreRooms;

  if (totalKeys === 0 && list.length === 0) {
    footer.classList.add('hidden');
    return;
  }

  footer.classList.remove('hidden');
  if (adminUiState.roomSearchMode) {
    infoEl.textContent = `Busca leve: ${list.length} sala(s) encontrada(s)${hasMore ? ' (há mais salas para verificar)' : ''}`;
    btnMore.textContent = adminUiState.isLoadingMoreRooms ? 'Buscando...' : 'Buscar mais salas';
  } else {
    const checked = Math.min(totalKeys, adminUiState.roomCursor || 0);
    infoEl.textContent = `Exibindo ${list.length} sala(s) (${checked}/${totalKeys} códigos verificados)`;
    btnMore.textContent = adminUiState.isLoadingMoreRooms ? 'Carregando...' : 'Carregar mais salas';
  }
  btnMore.classList.toggle('hidden', !hasMore);
  btnMore.disabled = !!adminUiState.isLoadingMoreRooms;
}

function renderAdminUsersList() {
  const listEl = document.getElementById('admin-users-list');
  if (!listEl) return;

  const query = (document.getElementById('input-admin-user-search')?.value || '').trim().toLowerCase();
  const filter = document.getElementById('select-admin-user-filter')?.value || 'all';
  const sourceList = getAdminActiveUsersList();

  const filtered = sourceList.filter((u) => {
    if (filter === 'online' && !u.online) return false;
    if (filter === 'errors' && !(u.errorLogsCount > 0 || u.logsCount > 0)) return false;
    if (filter === 'admins' && !u.isAdmin) return false;
    if (filter === 'banned' && !u.isBanned) return false;

    if (query) {
      const hay = `${u.username || ''} ${u.handle || ''} ${u.nickname || ''} ${u.email || ''} ${u.uid || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  updateAdminUsersPaginationFooter();

  if (!filtered.length) {
    const hint = (adminUiState.userSearchMode ? adminUiState.userSearchHasMore : adminUiState.hasMoreUsers)
      ? 'Nenhum usuário encontrado nos resultados carregados. Use "Buscar" ou "Carregar mais".'
      : 'Nenhum usuário encontrado para o filtro atual.';
    listEl.innerHTML = `<div class="lobby-rooms-empty">${escapeHtml(hint)}</div>`;
    return;
  }

  listEl.innerHTML = filtered.map((u) => {
    const isSelf = u.uid === state.authUser?.uid;
    const handleText = u.username ? `@${u.username}` : 'sem @usuário';
    const subParts = [handleText, u.email || 'sem e-mail', `UID: ${u.uid.slice(0, 10)}…`];
    const badges = [];
    if (u.isAdmin) badges.push('<span class="admin-badge is-admin">⭐ Admin</span>');
    if (u.isBanned) badges.push('<span class="admin-badge is-danger">🚫 Excluído/Banido</span>');
    if (u.inCall) badges.push(`<span class="admin-badge is-online">🎙️ ${u.inPrivateRoom ? 'Privada' : (u.roomId ? `Sala: ${escapeHtml(u.roomId)}` : 'Em chamada')}</span>`);
    else if (u.online) badges.push('<span class="admin-badge is-online">🟢 Online</span>');
    if (u.errorLogsCount > 0) badges.push(`<span class="admin-badge is-warn">⚠️ ${u.errorLogsCount} erro(s)/queda(s)</span>`);
    if (u.usage && (u.usage.monthDownloadBytes > 0 || u.usage.todayDownloadBytes > 0)) {
      const highDay = u.usage.todayDownloadBytes >= 50 * 1024 * 1024;
      badges.push(`<span class="admin-badge ${highDay ? 'is-warn' : 'is-cyan'}" title="Tráfego Firebase RTDB medido neste mês / hoje">📊 ${escapeHtml(formatBytesCompact(u.usage.monthDownloadBytes))}/mês (${escapeHtml(formatBytesCompact(u.usage.todayDownloadBytes))} hoje)</span>`);
    }

    return `
      <div class="admin-item-card" data-admin-uid="${escapeHtml(u.uid)}">
        <div class="admin-item-top">
          <div class="admin-item-identity">
            <div style="min-width: 0;">
              <div class="admin-item-title-row">
                <span class="admin-item-name">${escapeHtml(u.nickname || 'Sem apelido')}</span>
                ${badges.join('')}
              </div>
              <div class="admin-item-sub" title="${escapeHtml(u.uid)}">${escapeHtml(subParts.join(' • '))}</div>
            </div>
          </div>
          <div class="admin-item-actions">
            <button type="button" class="btn btn-secondary btn-admin-small" data-admin-action="logs" data-uid="${escapeHtml(u.uid)}">
              📋 Logs (${u.logsCount || 0})
            </button>
            <button type="button" class="btn btn-secondary btn-admin-small" data-admin-action="reset" data-uid="${escapeHtml(u.uid)}">
              🔄 Resetar
            </button>
            ${!isSelf ? `
              <button type="button" class="btn btn-secondary btn-admin-small" data-admin-action="toggle-admin" data-uid="${escapeHtml(u.uid)}">
                ${u.isAdmin ? 'Remover Admin' : '⭐ Tornar Admin'}
              </button>
              ${!u.isBanned ? `
                <button type="button" class="btn btn-secondary btn-admin-small btn-danger-action" data-admin-action="delete" data-uid="${escapeHtml(u.uid)}">
                  🗑️ Excluir Conta
                </button>
              ` : ''}
            ` : '<span class="admin-badge is-cyan">Você</span>'}
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function renderAdminRoomsList() {
  const listEl = document.getElementById('admin-rooms-list');
  if (!listEl) return;

  const query = (document.getElementById('input-admin-room-search')?.value || '').trim().toLowerCase();
  const sourceList = getAdminActiveRoomsList();
  const filtered = sourceList.filter((r) => {
    if (!query) return true;
    const peersText = (r.peers || []).map(p => `${p.name || ''} ${p.accountUsername || ''}`).join(' ');
    const hay = `${r.name || ''} ${r.roomId || ''} ${r.ownerName || ''} ${peersText}`.toLowerCase();
    return hay.includes(query);
  });

  updateAdminRoomsPaginationFooter();

  if (!filtered.length) {
    const hint = (adminUiState.roomSearchMode ? adminUiState.roomSearchHasMore : adminUiState.hasMoreRooms)
      ? 'Nenhuma sala encontrada nos resultados carregados. Clique em "Buscar" ou "Carregar mais salas".'
      : 'Nenhuma sala ativa ou permanente encontrada.';
    listEl.innerHTML = `<div class="lobby-rooms-empty">${escapeHtml(hint)}</div>`;
    return;
  }

  listEl.innerHTML = filtered.map((r) => {
    const modCount = Object.keys(r.moderators || {}).length;
    const peersHtml = (r.peers && r.peers.length > 0)
      ? `<div class="admin-peers-sublist">
          ${r.peers.map((p) => {
            const pIsOwner = !!(r.isPermanent && ((p.accountUid && r.ownerUid && p.accountUid === r.ownerUid) || (p.clientOwnerId && r.ownerClientId && p.clientOwnerId === r.ownerClientId)));
            const pIsMod = !!(r.isPermanent && p.accountUid && r.moderators && r.moderators[p.accountUid]);
            const tag = pIsOwner
              ? '<span class="admin-badge is-admin">👑 Dono</span>'
              : (p.isAdmin
                ? '<span class="admin-badge is-admin">⭐ Admin</span>'
                : (pIsMod ? '<span class="admin-badge is-cyan">🛡️ Mod</span>' : ''));
            return `
              <div class="admin-peer-row">
                <div style="display:flex; align-items:center; gap:6px; min-width:0; flex-wrap:wrap;">
                  <span style="font-size:12.5px; font-weight:700; color:var(--text-bright);">${escapeHtml(p.name || 'Participante')}</span>
                  ${p.accountUsername ? `<span style="font-size:11px; color:var(--text-muted);">@${escapeHtml(p.accountUsername)}</span>` : ''}
                  ${tag}
                </div>
                ${pIsOwner
                  ? '<span class="admin-badge" title="O dono da sala permanente nunca pode ser expulso">🔒 Protegido</span>'
                  : `<button type="button" class="btn btn-secondary btn-admin-small btn-danger-action" data-admin-action="kick-peer" data-room-id="${escapeHtml(r.roomId)}" data-peer-id="${escapeHtml(p.peerId)}">🚫 Expulsar</button>`
                }
              </div>
            `;
          }).join('')}
        </div>`
      : '<div style="font-size:11.5px; color:var(--text-muted);">Sem participantes conectados no momento.</div>';

    return `
      <div class="admin-item-card" data-admin-room="${escapeHtml(r.roomId)}">
        <div class="admin-item-top">
          <div style="min-width:0;">
            <div class="admin-item-title-row">
              <span class="admin-item-name">${escapeHtml(r.name || r.roomId)}</span>
              ${r.isPermanent ? '<span class="admin-badge is-admin">📌 Permanente</span>' : '<span class="admin-badge">Temporária</span>'}
              ${r.isPrivate ? '<span class="admin-badge">🔒 Privada</span>' : '<span class="admin-badge is-cyan">🌐 Aberta</span>'}
              <span class="admin-badge is-online">👥 ${r.peerCount || 0}</span>
              ${r.observerCount > 0 ? `<span class="admin-badge">👁️ ${r.observerCount}</span>` : ''}
              ${r.adminMonitorCount > 0 ? `<span class="room-tag-admin-monitor">🛡️ ${r.adminMonitorCount} admin(s)</span>` : ''}
            </div>
            <div class="admin-item-sub">
              Código: <code>${escapeHtml(r.roomId)}</code>
              ${r.ownerName ? ` • Dono: ${escapeHtml(r.ownerName)}` : ''}
              ${modCount > 0 ? ` • ${modCount} moderador(es)` : ''}
            </div>
          </div>
          <div class="admin-item-actions">
            <button type="button" class="btn btn-secondary btn-admin-small btn-admin-monitor-room" data-admin-action="monitor-room" data-room-id="${escapeHtml(r.roomId)}" title="Entrar oculto sem falar com jogadores nem observadores">🛡️ Modo Admin</button>
            <button type="button" class="btn btn-secondary btn-admin-small" data-admin-action="join-room" data-room-id="${escapeHtml(r.roomId)}">🚀 Entrar</button>
            <button type="button" class="btn btn-secondary btn-admin-small btn-danger-action" data-admin-action="delete-room" data-room-id="${escapeHtml(r.roomId)}">🗑️ Apagar Sala</button>
          </div>
        </div>
        ${peersHtml}
      </div>
    `;
  }).join('');
}

function getAdminLogKey(log, index) {
  return String(log?.id || `${log?.ts || 0}_${log?.category || 'runtime'}_${index}`);
}

function formatAdminLogFullText(log, userObj = null) {
  const levelLabel = log?.level === 'disconnect' ? 'DESCONEXÃO' : (log?.level === 'warn' ? 'AVISO' : 'ERRO');
  const lines = [
    `[${formatAdminTimestamp(log?.ts)}] [${levelLabel}] [${log?.category || 'runtime'}]`,
    userObj ? `Usuário: ${userObj.nickname || userObj.username || userObj.uid} (${userObj.handle ? `@${userObj.handle}` : userObj.uid})` : null,
    log?.roomId ? `Sala: ${log.roomId}` : null,
    (log?.platform || log?.appVersion) ? `Plataforma: ${[log.platform, log.appVersion ? `v${log.appVersion}` : ''].filter(Boolean).join(' ')}` : null,
    (log?.count && log.count > 1) ? `Ocorrências: x${Number(log.count)}` : null,
    `Mensagem: ${log?.message || 'Sem mensagem'}`,
    log?.details ? `Detalhes / Stack:\n${log.details}` : null
  ].filter(Boolean);
  return lines.join('\n');
}

async function copyTextSafely(text) {
  const str = String(text || '');
  if (!str) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch (e) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, str.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return !!ok;
  } catch (e) {
    return false;
  }
}

async function renderAdminLogsList({ fetchRemote = false } = {}) {
  const listEl = document.getElementById('admin-logs-list');
  const uid = document.getElementById('select-admin-log-user')?.value || adminUiState.selectedLogUid || '';
  const levelFilter = document.getElementById('select-admin-log-level')?.value || 'all';
  adminUiState.selectedLogUid = uid;
  if (!listEl) return;

  if (!uid) {
    adminUiState.renderedLogs = [];
    listEl.innerHTML = '<div class="lobby-rooms-empty">Selecione um usuário acima ou clique em "Logs" na aba Usuários.</div>';
    return;
  }

  let userObj = findAdminUserByUid(uid);
  let logs = userObj?.logs || [];

  if (fetchRemote && state.authUser) {
    listEl.innerHTML = '<div class="lobby-rooms-empty">Buscando últimos 20 logs...</div>';
    const fresh = await adminFetchUserLogs(state.authUser, uid).catch(() => null);
    if (Array.isArray(fresh)) {
      logs = fresh;
      if (userObj) {
        userObj.logs = fresh;
        userObj.logsCount = fresh.length;
        userObj.errorLogsCount = fresh.filter(l => l.level === 'error' || l.level === 'disconnect').length;
      }
    }
  }

  const filtered = logs.filter((l) => levelFilter === 'all' || l.level === levelFilter);
  adminUiState.renderedLogs = filtered;

  if (!filtered.length) {
    listEl.innerHTML = '<div class="lobby-rooms-empty">Nenhum log registrado para este usuário neste filtro.</div>';
    return;
  }

  listEl.innerHTML = filtered.map((l, idx) => {
    const logKey = getAdminLogKey(l, idx);
    const isExpanded = adminUiState.expandedLogIds.has(logKey);
    const levelClass = l.level === 'disconnect' ? 'level-disconnect' : (l.level === 'warn' ? 'level-warn' : 'level-error');
    const levelLabel = l.level === 'disconnect' ? 'DESCONEXÃO' : (l.level === 'warn' ? 'AVISO' : 'ERRO');
    const metaBadges = [
      `<span class="admin-badge">${escapeHtml(levelLabel)}</span>`,
      `<span class="admin-badge">${escapeHtml(l.category || 'runtime')}</span>`,
      l.roomId ? `<span class="admin-badge is-cyan">Sala: ${escapeHtml(l.roomId)}</span>` : '',
      l.platform ? `<span class="admin-badge">${escapeHtml(l.platform)}${l.appVersion ? ` v${escapeHtml(l.appVersion)}` : ''}</span>` : '',
      (l.count && l.count > 1) ? `<span class="admin-badge is-warn">x${Number(l.count)}</span>` : ''
    ].filter(Boolean).join('');

    const fullText = formatAdminLogFullText(l, userObj);

    return `
      <div class="admin-log-entry ${levelClass}${isExpanded ? ' is-expanded' : ''}" data-log-idx="${idx}" data-log-key="${escapeHtml(logKey)}">
        <div class="admin-log-head">
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">${metaBadges}</div>
          <div class="admin-log-head-right">
            <span>${escapeHtml(formatAdminTimestamp(l.ts))}</span>
            <div class="admin-log-actions">
              <button type="button" class="btn-admin-log-act" data-log-action="expand" title="${isExpanded ? 'Recolher detalhes do log' : 'Expandir detalhes completos do log'}">${isExpanded ? '▾ Recolher' : '▸ Expandir'}</button>
              <button type="button" class="btn-admin-log-act" data-log-action="copy" title="Copiar este log completo">📋 Copiar</button>
            </div>
          </div>
        </div>
        <div class="admin-log-msg">${escapeHtml(l.message || 'Sem mensagem')}</div>
        ${l.details ? `<div class="admin-log-details">${escapeHtml(l.details)}</div>` : ''}
        <div class="admin-log-expanded-box">
          <pre class="admin-log-full-pre">${escapeHtml(fullText)}</pre>
        </div>
      </div>
    `;
  }).join('');
}

async function enterAdminRoomMode(roomId, { adminMonitor = false, meta = {} } = {}) {
  const cleanId = String(roomId || '').trim();
  if (!cleanId) return;
  if (adminMonitor && (!state.isAdmin || !state.authUser)) {
    setAdminFeedback('Acesso restrito a administradores autenticados.', true);
    return;
  }

  if (isAdminStandaloneWindow() && window.electronAPI && typeof window.electronAPI.sendAdminJoinRoom === 'function') {
    window.electronAPI.sendAdminJoinRoom({
      roomId: cleanId,
      adminMonitor: !!adminMonitor,
      meta: {
        isPrivate: !!meta.isPrivate,
        isPermanent: !!meta.isPermanent,
        name: meta.name || cleanId,
        ownerClientId: meta.ownerClientId || null
      }
    });
    setAdminFeedback(`Abrindo sala "${meta.name || cleanId}" na janela principal...`, false);
    return;
  }

  closeAdminPanelModal();
  const options = {
    isPrivate: !!meta.isPrivate,
    isPermanent: !!meta.isPermanent,
    roomName: meta.name || cleanId,
    ownerClientId: meta.ownerClientId || null,
    adminMonitor: !!adminMonitor
  };

  if (state.isInCall) {
    leaveCall({ toLobby: false });
    clearTimeout(modeSwitchTimer);
    modeSwitchTimer = setTimeout(() => startCall(cleanId, options), 450);
  } else {
    startCall(cleanId, options);
  }
}

async function executeAdminUserSearch({ append = false } = {}) {
  if (!state.authUser || !state.isAdmin) return;
  const query = (document.getElementById('input-admin-user-search')?.value || '').trim();
  const filter = document.getElementById('select-admin-user-filter')?.value || 'all';

  if (!query && filter === 'all') {
    adminUiState.userSearchMode = false;
    adminUiState.userSearchResults = null;
    adminUiState.userSearchCursor = 0;
    adminUiState.userSearchHasMore = false;
    renderAdminUsersList();
    return;
  }

  if (adminUiState.isLoadingMoreUsers) return;
  adminUiState.isLoadingMoreUsers = true;
  if (!append) {
    adminUiState.userSearchCursor = 0;
    adminUiState.userSearchResults = [];
  }
  adminUiState.userSearchMode = true;
  adminUiState.userSearchQuery = query;
  adminUiState.userSearchFilter = filter;
  updateAdminUsersPaginationFooter();

  try {
    const res = await adminSearchUsers(state.authUser, {
      query,
      filter,
      orderedUserIds: adminUiState.orderedUserIds || [],
      adminsObj: adminUiState.admins || {},
      bansObj: adminUiState.bans || {},
      cursor: append ? adminUiState.userSearchCursor : 0,
      limit: 15
    });
    const prev = append && Array.isArray(adminUiState.userSearchResults) ? adminUiState.userSearchResults : [];
    const mergedMap = new Map();
    prev.forEach(u => { if (u?.uid) mergedMap.set(u.uid, u); });
    (res.users || []).forEach(u => { if (u?.uid) mergedMap.set(u.uid, u); });

    adminUiState.userSearchResults = [...mergedMap.values()];
    adminUiState.userSearchCursor = Number(res.nextCursor) || 0;
    adminUiState.userSearchHasMore = !!res.hasMore;
    populateAdminLogUserSelect();
    renderAdminUsersList();
  } catch (err) {
    setAdminFeedback(err?.message || 'Erro ao buscar usuários.', true);
  } finally {
    adminUiState.isLoadingMoreUsers = false;
    updateAdminUsersPaginationFooter();
  }
}

async function loadMoreAdminUsers() {
  if (!state.authUser || !state.isAdmin || adminUiState.isLoadingMoreUsers) return;
  if (adminUiState.userSearchMode) {
    await executeAdminUserSearch({ append: true });
    return;
  }
  if (!adminUiState.hasMoreUsers) return;

  adminUiState.isLoadingMoreUsers = true;
  updateAdminUsersPaginationFooter();
  try {
    const res = await adminLoadMoreUsers(state.authUser, {
      orderedUserIds: adminUiState.orderedUserIds || [],
      cursor: adminUiState.userCursor || 0,
      limit: 15,
      adminsObj: adminUiState.admins || {},
      bansObj: adminUiState.bans || {}
    });
    const map = new Map();
    (adminUiState.users || []).forEach(u => { if (u?.uid) map.set(u.uid, u); });
    (res.users || []).forEach(u => { if (u?.uid) map.set(u.uid, u); });
    adminUiState.users = [...map.values()];
    adminUiState.userCursor = Number(res.nextCursor) || adminUiState.userCursor;
    adminUiState.hasMoreUsers = !!res.hasMore;

    updateAdminStatsBar();
    populateAdminLogUserSelect();
    renderAdminUsersList();
  } catch (err) {
    setAdminFeedback(err?.message || 'Erro ao carregar mais usuários.', true);
  } finally {
    adminUiState.isLoadingMoreUsers = false;
    updateAdminUsersPaginationFooter();
  }
}

async function executeAdminRoomSearch({ append = false } = {}) {
  if (!state.authUser || !state.isAdmin) return;
  const query = (document.getElementById('input-admin-room-search')?.value || '').trim();

  if (!query) {
    adminUiState.roomSearchMode = false;
    adminUiState.roomSearchResults = null;
    adminUiState.roomSearchCursor = 0;
    adminUiState.roomSearchHasMore = false;
    renderAdminRoomsList();
    return;
  }

  if (adminUiState.isLoadingMoreRooms) return;
  adminUiState.isLoadingMoreRooms = true;
  if (!append) {
    adminUiState.roomSearchCursor = 0;
    adminUiState.roomSearchResults = [];
  }
  adminUiState.roomSearchMode = true;
  adminUiState.roomSearchQuery = query;
  updateAdminRoomsPaginationFooter();

  try {
    const res = await adminSearchRooms(state.authUser, {
      query,
      allRoomIds: adminUiState.allRoomIds || [],
      cursor: append ? adminUiState.roomSearchCursor : 0,
      limit: 15
    });
    const prev = append && Array.isArray(adminUiState.roomSearchResults) ? adminUiState.roomSearchResults : [];
    const map = new Map();
    prev.forEach(r => { if (r?.roomId) map.set(r.roomId, r); });
    (res.rooms || []).forEach(r => { if (r?.roomId) map.set(r.roomId, r); });

    adminUiState.roomSearchResults = [...map.values()];
    adminUiState.roomSearchCursor = Number(res.nextCursor) || 0;
    adminUiState.roomSearchHasMore = !!res.hasMore;
    renderAdminRoomsList();
  } catch (err) {
    setAdminFeedback(err?.message || 'Erro ao buscar salas.', true);
  } finally {
    adminUiState.isLoadingMoreRooms = false;
    updateAdminRoomsPaginationFooter();
  }
}

async function loadMoreAdminRooms() {
  if (!state.authUser || !state.isAdmin || adminUiState.isLoadingMoreRooms) return;
  if (adminUiState.roomSearchMode) {
    await executeAdminRoomSearch({ append: true });
    return;
  }
  if (!adminUiState.hasMoreRooms) return;

  adminUiState.isLoadingMoreRooms = true;
  updateAdminRoomsPaginationFooter();
  try {
    const res = await adminLoadMoreRooms(state.authUser, {
      allRoomIds: adminUiState.allRoomIds || [],
      cursor: adminUiState.roomCursor || 0,
      limit: 15
    });
    const map = new Map();
    (adminUiState.rooms || []).forEach(r => { if (r?.roomId) map.set(r.roomId, r); });
    (res.rooms || []).forEach(r => { if (r?.roomId) map.set(r.roomId, r); });
    adminUiState.rooms = [...map.values()];
    adminUiState.roomCursor = Number(res.nextCursor) || adminUiState.roomCursor;
    adminUiState.hasMoreRooms = !!res.hasMore;

    updateAdminStatsBar();
    renderAdminRoomsList();
  } catch (err) {
    setAdminFeedback(err?.message || 'Erro ao carregar mais salas.', true);
  } finally {
    adminUiState.isLoadingMoreRooms = false;
    updateAdminRoomsPaginationFooter();
  }
}

async function refreshAdminDashboard({ force = true } = {}) {
  if (!state.authUser || !state.isAdmin) {
    setAdminFeedback('Você não possui permissão de administrador.', true);
    return;
  }
  if (adminUiState.isLoading) return;
  if (!force && adminUiState.lastFetchedAt && (Date.now() - adminUiState.lastFetchedAt < 20000) && (adminUiState.users || []).length > 0) {
    updateAdminStatsBar();
    renderAdminUsageMonitor();
    renderAdminReadsMonitor();
    renderAdminSfuMonitor();
    populateAdminLogUserSelect();
    renderAdminUsersList();
    renderAdminRoomsList();
    return;
  }

  adminUiState.isLoading = true;
  setAdminFeedback('Carregando lote inicial leve (até 15 contas e salas)...', false);

  try {
    await syncCurrentUserUsage({ force: false }).catch(() => {});
    const [data, sfuCfg] = await Promise.all([
      adminFetchDashboardData(state.authUser, { userLimit: 15, roomLimit: 15 }),
      fetchSfuGlobalConfig({ force: true }).catch(() => ({ enabled: false, rawEnabled: true, workerUrl: '' }))
    ]);
    const pag = data.pagination || {};

    adminUiState.users = data.users || [];
    adminUiState.userSearchResults = null;
    adminUiState.userSearchMode = false;
    adminUiState.userSearchCursor = 0;
    adminUiState.userSearchHasMore = false;
    adminUiState.orderedUserIds = pag.orderedUserIds || adminUiState.users.map(u => u.uid);
    adminUiState.userCursor = Number(pag.userCursor) || adminUiState.users.length;
    adminUiState.totalUsersCount = Number(pag.totalUsersCount) || adminUiState.users.length;
    adminUiState.hasMoreUsers = !!pag.hasMoreUsers;

    adminUiState.rooms = data.rooms || [];
    adminUiState.roomSearchResults = null;
    adminUiState.roomSearchMode = false;
    adminUiState.roomSearchCursor = 0;
    adminUiState.roomSearchHasMore = false;
    adminUiState.allRoomIds = pag.allRoomIds || [];
    adminUiState.roomCursor = Number(pag.roomCursor) || 0;
    adminUiState.totalRoomKeysCount = Number(pag.totalRoomKeysCount) || 0;
    adminUiState.hasMoreRooms = !!pag.hasMoreRooms;

    adminUiState.bans = data.bans || {};
    adminUiState.admins = data.admins || {};
    adminUiState.usageSummary = data.usageSummary || null;
    adminUiState.sfuConfig = sfuCfg || { enabled: false, rawEnabled: true, workerUrl: '' };
    adminUiState.lastFetchedAt = Date.now();

    const sfuUrlEl = document.getElementById('input-admin-sfu-worker-url');
    if (sfuUrlEl) delete sfuUrlEl.dataset.dirty;

    // Consulta opcional ao Worker/Servidor SFU (status + GraphQL Analytics se configurado)
    Promise.all([
      sfuCfg?.workerUrl
        ? probeSfuEndpoint(sfuCfg.workerUrl, 2500)
        : (window.location?.protocol !== 'file:' ? probeSfuEndpoint('/api/cloudflare/sfu', 1800) : Promise.resolve(null)),
      adminFetchCloudflareGraphqlUsage(state.authUser, sfuCfg?.workerUrl || '').catch(() => null)
    ]).then(([probeRes, cfUsageRes]) => {
      if (probeRes) adminUiState.sfuProbeStatus = probeRes;
      if (cfUsageRes) adminUiState.sfuCloudflareUsage = cfUsageRes;
      renderAdminSfuMonitor();
    }).catch(() => {});

    updateAdminStatsBar();
    renderAdminUsageMonitor();
    renderAdminReadsMonitor();
    renderAdminSfuMonitor();
    populateAdminLogUserSelect();

    const curUserQuery = (document.getElementById('input-admin-user-search')?.value || '').trim();
    const curUserFilter = document.getElementById('select-admin-user-filter')?.value || 'all';
    if (curUserQuery || curUserFilter !== 'all') {
      await executeAdminUserSearch({ append: false });
    } else {
      renderAdminUsersList();
    }

    const curRoomQuery = (document.getElementById('input-admin-room-search')?.value || '').trim();
    if (curRoomQuery) {
      await executeAdminRoomSearch({ append: false });
    } else {
      renderAdminRoomsList();
    }

    await renderAdminLogsList({ fetchRemote: false });
    setAdminFeedback('');
  } catch (err) {
    setAdminFeedback(err?.message || 'Erro ao carregar Painel Administrativo.', true);
  } finally {
    adminUiState.isLoading = false;
  }
}

async function openAdminPanelModal(initialTab = null) {
  if (!state.authUser || !state.isAdmin) {
    showLayoutNotification('❌ Acesso restrito a contas registradas como Administrador.');
    return;
  }
  syncAdminDevToolsAccessWithDesktop(state.authUser).catch(() => {});
  const targetTab = (typeof initialTab === 'string' && initialTab) ? initialTab : (adminUiState.activeTab || 'users');
  if (!isAdminStandaloneWindow() && window.electronAPI && typeof window.electronAPI.openAdminWindow === 'function') {
    try {
      const res = await window.electronAPI.openAdminWindow({ initialTab: targetTab });
      if (res && res.ok) {
        document.getElementById('admin-panel-modal')?.classList.add('hidden');
        return;
      }
    } catch (e) {}
  }
  const modal = document.getElementById('admin-panel-modal');
  if (!modal) return;
  switchAdminTab(targetTab);
  modal.classList.remove('hidden');
  refreshAdminDashboard({ force: false });
}

function setupAdminPanelUI() {
  const btnOpen = document.getElementById('btn-user-home-admin');
  const modal = document.getElementById('admin-panel-modal');
  const btnClose = document.getElementById('btn-close-admin-panel');
  const btnRefresh = document.getElementById('btn-admin-refresh');
  const userSearch = document.getElementById('input-admin-user-search');
  const btnUserSearch = document.getElementById('btn-admin-user-search');
  const userFilter = document.getElementById('select-admin-user-filter');
  const btnLoadMoreUsers = document.getElementById('btn-admin-load-more-users');
  const roomSearch = document.getElementById('input-admin-room-search');
  const btnRoomSearch = document.getElementById('btn-admin-room-search');
  const btnLoadMoreRooms = document.getElementById('btn-admin-load-more-rooms');
  const inputDirectRoom = document.getElementById('input-admin-direct-room');
  const btnDirectMonitor = document.getElementById('btn-admin-direct-monitor');
  const logUserSelect = document.getElementById('select-admin-log-user');
  const logLevelSelect = document.getElementById('select-admin-log-level');
  const btnCopyAllLogs = document.getElementById('btn-admin-copy-all-logs');
  const btnClearLogs = document.getElementById('btn-admin-clear-user-logs');
  const usersList = document.getElementById('admin-users-list');
  const roomsList = document.getElementById('admin-rooms-list');
  const logsList = document.getElementById('admin-logs-list');

  const confirmModal = document.getElementById('confirm-admin-action-modal');
  const btnConfirmAction = document.getElementById('btn-confirm-admin-action');
  const btnCancelAction = document.getElementById('btn-cancel-admin-action');

  if (btnOpen) btnOpen.addEventListener('click', () => openAdminPanelModal());
  if (btnClose) btnClose.addEventListener('click', closeAdminPanelModal);
  if (modal && !isAdminStandaloneWindow()) bindBackdropClose(modal, closeAdminPanelModal);
  if (btnRefresh) btnRefresh.addEventListener('click', () => refreshAdminDashboard({ force: true }));
  if (isAdminStandaloneWindow()) {
    syncAdminStandaloneView();
  }

  const alertsListEl = document.getElementById('admin-usage-alerts-list');
  if (alertsListEl) {
    alertsListEl.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-dismiss-alert-id]');
      if (!btn || !state.authUser) return;
      const alertId = btn.getAttribute('data-dismiss-alert-id');
      if (!alertId) return;
      btn.disabled = true;
      const ok = await adminDismissUsageAlert(state.authUser, alertId).catch(() => false);
      if (ok && adminUiState.usageSummary && Array.isArray(adminUiState.usageSummary.alerts)) {
        adminUiState.usageSummary.alerts = adminUiState.usageSummary.alerts.filter(a => a.id !== alertId);
        renderAdminUsageMonitor();
      } else {
        btn.disabled = false;
      }
    });
  }

  // Controles do Cloudflare Realtime SFU no Painel Admin
  const chkSfuEnabled = document.getElementById('chk-admin-sfu-enabled');
  const inputSfuUrl = document.getElementById('input-admin-sfu-worker-url');
  const btnSfuSave = document.getElementById('btn-admin-sfu-save');
  const btnSfuTest = document.getElementById('btn-admin-sfu-test');
  const btnSfuGuide = document.getElementById('btn-admin-sfu-guide');
  const sfuGuideModal = document.getElementById('admin-sfu-guide-modal');
  const btnCloseSfuGuide = document.getElementById('btn-close-sfu-guide');
  const btnCloseSfuGuideBottom = document.getElementById('btn-close-sfu-guide-bottom');
  const btnCopySfuWorker = document.getElementById('btn-copy-sfu-worker-code');

  if (inputSfuUrl) {
    inputSfuUrl.addEventListener('input', () => {
      inputSfuUrl.dataset.dirty = '1';
    });
  }

  if (btnSfuSave) {
    btnSfuSave.addEventListener('click', async () => {
      if (!state.authUser || !state.isAdmin) return;
      const rawUrl = (inputSfuUrl?.value || '').trim();
      const wantEnabled = !!(chkSfuEnabled ? chkSfuEnabled.checked : true);
      btnSfuSave.disabled = true;
      try {
        const saved = await saveSfuGlobalConfig(state.authUser, { enabled: wantEnabled, workerUrl: rawUrl });
        adminUiState.sfuConfig = saved;
        if (inputSfuUrl) {
          delete inputSfuUrl.dataset.dirty;
          inputSfuUrl.value = saved.workerUrl || '';
        }
        if (chkSfuEnabled) {
          chkSfuEnabled.checked = saved.rawEnabled !== false && !!saved.workerUrl;
        }
        if (saved.workerUrl) {
          adminUiState.sfuProbeStatus = await probeSfuEndpoint(saved.workerUrl, 3000);
          adminUiState.sfuCloudflareUsage = await adminFetchCloudflareGraphqlUsage(state.authUser, saved.workerUrl).catch(() => null);
        } else {
          adminUiState.sfuProbeStatus = null;
          adminUiState.sfuCloudflareUsage = null;
        }
        renderAdminSfuMonitor();
        setAdminFeedback(
          saved.enabled
            ? 'Configuração Cloudflare SFU salva e ativada para novas chamadas!'
            : 'Configuração SFU salva (modo Mesh ativo).',
          false
        );
      } catch (err) {
        setAdminFeedback(err?.message || 'Erro ao salvar configuração do Cloudflare SFU.', true);
      } finally {
        btnSfuSave.disabled = false;
      }
    });
  }

  if (btnSfuTest) {
    btnSfuTest.addEventListener('click', async () => {
      const targetUrl = (inputSfuUrl?.value || '').trim() || (window.location?.protocol !== 'file:' ? '/api/cloudflare/sfu' : '');
      if (!targetUrl) {
        setAdminFeedback('Cole a URL do Cloudflare Worker primeiro (ex: https://sussurro-sfu.xxx.workers.dev).', true);
        return;
      }
      btnSfuTest.disabled = true;
      setAdminFeedback('Testando conexão com Cloudflare SFU...', false);
      try {
        const probe = await probeSfuEndpoint(targetUrl, 3500);
        adminUiState.sfuProbeStatus = probe;
        if (probe.ok && probe.configured) {
          const cfUsage = await adminFetchCloudflareGraphqlUsage(state.authUser, targetUrl).catch(() => null);
          if (cfUsage) adminUiState.sfuCloudflareUsage = cfUsage;
          const r2Note = probe.r2Configured
            ? 'Avatares R2: OK!'
            : 'Avatares R2: adicione o binding AVATARS_BUCKET no Worker (Passo 4 do guia).';
          setAdminFeedback(`Cloudflare Worker respondendo com CF_APP_ID e CF_APP_SECRET configurados! ${r2Note}`, false);
        } else if (probe.ok && !probe.configured) {
          setAdminFeedback('Worker encontrado, mas faltam os segredos CF_APP_ID e CF_APP_SECRET nas configurações do Worker.', true);
        } else {
          setAdminFeedback(`Não foi possível conectar no Worker (${probe.error || `HTTP ${probe.status || 'erro'}`}).`, true);
        }
        renderAdminSfuMonitor();
      } finally {
        btnSfuTest.disabled = false;
      }
    });
  }

  if (btnSfuGuide && sfuGuideModal) {
    btnSfuGuide.addEventListener('click', () => sfuGuideModal.classList.remove('hidden'));
  }
  const closeSfuGuide = () => sfuGuideModal?.classList.add('hidden');
  if (btnCloseSfuGuide) btnCloseSfuGuide.addEventListener('click', closeSfuGuide);
  if (btnCloseSfuGuideBottom) btnCloseSfuGuideBottom.addEventListener('click', closeSfuGuide);
  if (sfuGuideModal) bindBackdropClose(sfuGuideModal, closeSfuGuide);

  if (btnCopySfuWorker) {
    btnCopySfuWorker.addEventListener('click', async () => {
      try {
        const res = await fetch('./cloudflare-worker-sfu.js');
        if (!res.ok) throw new Error('Arquivo não encontrado');
        const code = await res.text();
        await navigator.clipboard.writeText(code);
        showLayoutNotification('✅ Código do Worker copiado para a área de transferência!', 4000);
      } catch (err) {
        showLayoutNotification('⚠️ Não foi possível copiar automaticamente. Abra o arquivo cloudflare-worker-sfu.js.', 5000);
      }
    });
  }

  document.querySelectorAll('.admin-tab-btn[data-admin-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchAdminTab(btn.dataset.adminTab));
  });

  if (userSearch) {
    userSearch.addEventListener('input', () => {
      renderAdminUsersList();
      clearTimeout(adminUserSearchTimer);
      const q = userSearch.value.trim();
      const f = userFilter?.value || 'all';
      if (!q && f === 'all') {
        executeAdminUserSearch({ append: false });
        return;
      }
      if (q.length >= 2) {
        adminUserSearchTimer = setTimeout(() => executeAdminUserSearch({ append: false }), 450);
      }
    });
    userSearch.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(adminUserSearchTimer);
        executeAdminUserSearch({ append: false });
      }
    });
  }
  if (btnUserSearch) {
    btnUserSearch.addEventListener('click', () => {
      clearTimeout(adminUserSearchTimer);
      executeAdminUserSearch({ append: false });
    });
  }
  if (userFilter) {
    userFilter.addEventListener('change', () => {
      clearTimeout(adminUserSearchTimer);
      executeAdminUserSearch({ append: false });
    });
  }
  if (btnLoadMoreUsers) {
    btnLoadMoreUsers.addEventListener('click', () => loadMoreAdminUsers());
  }

  if (roomSearch) {
    roomSearch.addEventListener('input', () => {
      renderAdminRoomsList();
      clearTimeout(adminRoomSearchTimer);
      const q = roomSearch.value.trim();
      if (!q) {
        executeAdminRoomSearch({ append: false });
        return;
      }
      if (q.length >= 2) {
        adminRoomSearchTimer = setTimeout(() => executeAdminRoomSearch({ append: false }), 450);
      }
    });
    roomSearch.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(adminRoomSearchTimer);
        executeAdminRoomSearch({ append: false });
      }
    });
  }
  if (btnRoomSearch) {
    btnRoomSearch.addEventListener('click', () => {
      clearTimeout(adminRoomSearchTimer);
      executeAdminRoomSearch({ append: false });
    });
  }
  if (btnLoadMoreRooms) {
    btnLoadMoreRooms.addEventListener('click', () => loadMoreAdminRooms());
  }

  const triggerDirectAdminMonitor = () => {
    const rawId = (inputDirectRoom?.value || '').trim();
    if (!rawId) {
      setAdminFeedback('Digite o código da sala para entrar em Modo Admin.', true);
      inputDirectRoom?.focus();
      return;
    }
    const existing = findAdminRoomById(rawId);
    enterAdminRoomMode(rawId, { adminMonitor: true, meta: existing || {} });
  };
  if (btnDirectMonitor) btnDirectMonitor.addEventListener('click', triggerDirectAdminMonitor);
  if (inputDirectRoom) {
    inputDirectRoom.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        triggerDirectAdminMonitor();
      }
    });
  }

  if (logUserSelect) {
    logUserSelect.addEventListener('change', () => {
      adminUiState.selectedLogUid = logUserSelect.value;
      renderAdminLogsList({ fetchRemote: true });
    });
  }
  if (logLevelSelect) {
    logLevelSelect.addEventListener('change', () => renderAdminLogsList({ fetchRemote: false }));
  }

  if (logsList) {
    logsList.addEventListener('click', async (e) => {
      const actBtn = e.target.closest('[data-log-action]');
      if (!actBtn) return;
      const entryEl = actBtn.closest('.admin-log-entry');
      if (!entryEl) return;
      const idx = parseInt(entryEl.dataset.logIdx || '-1', 10);
      const logKey = entryEl.dataset.logKey || '';
      const logObj = adminUiState.renderedLogs[idx];
      const action = actBtn.dataset.logAction;

      if (action === 'expand') {
        const nextExpanded = !entryEl.classList.contains('is-expanded');
        entryEl.classList.toggle('is-expanded', nextExpanded);
        if (logKey) {
          if (nextExpanded) adminUiState.expandedLogIds.add(logKey);
          else adminUiState.expandedLogIds.delete(logKey);
        }
        actBtn.textContent = nextExpanded ? '▾ Recolher' : '▸ Expandir';
        actBtn.title = nextExpanded ? 'Recolher detalhes do log' : 'Expandir detalhes completos do log';
      } else if (action === 'copy' && logObj) {
        const userObj = findAdminUserByUid(adminUiState.selectedLogUid);
        const text = formatAdminLogFullText(logObj, userObj);
        const copied = await copyTextSafely(text);
        if (copied) {
          actBtn.classList.add('is-copied');
          actBtn.textContent = '✓ Copiado';
          setAdminFeedback('Log copiado para a área de transferência.');
          setTimeout(() => {
            if (actBtn.isConnected) {
              actBtn.classList.remove('is-copied');
              actBtn.textContent = '📋 Copiar';
            }
          }, 1800);
        } else {
          setAdminFeedback('Não foi possível copiar automaticamente. Selecione o texto do log e pressione Ctrl+C.', true);
        }
      }
    });
  }

  if (btnCopyAllLogs) {
    btnCopyAllLogs.addEventListener('click', async () => {
      const logs = adminUiState.renderedLogs || [];
      if (!logs.length) {
        setAdminFeedback('Não há logs visíveis para copiar neste filtro.', true);
        return;
      }
      const userObj = findAdminUserByUid(adminUiState.selectedLogUid);
      const combined = logs.map((l, i) => `--- Log #${i + 1} ---\n${formatAdminLogFullText(l, userObj)}`).join('\n\n');
      const copied = await copyTextSafely(combined);
      if (copied) {
        const prevText = btnCopyAllLogs.textContent;
        btnCopyAllLogs.textContent = '✓ Copiados';
        setAdminFeedback(`${logs.length} log(s) copiado(s) para a área de transferência.`);
        setTimeout(() => {
          if (btnCopyAllLogs.isConnected) btnCopyAllLogs.textContent = prevText || '📋 Copiar Tudo';
        }, 1800);
      } else {
        setAdminFeedback('Não foi possível copiar automaticamente. Expanda o log e copie manualmente.', true);
      }
    });
  }

  if (btnClearLogs) {
    btnClearLogs.addEventListener('click', () => {
      const uid = adminUiState.selectedLogUid;
      const target = findAdminUserByUid(uid);
      if (!target) {
        setAdminFeedback('Selecione um usuário antes de limpar os logs.', true);
        return;
      }
      openConfirmAdminActionModal({
        title: 'Limpar Logs do Usuário',
        description: `Deseja apagar os últimos logs salvos de ${target.nickname || target.username || target.uid}?`,
        confirmLabel: 'Limpar Logs',
        danger: false,
        onConfirm: async () => {
          await adminClearUserLogs(state.authUser, target.uid);
          setAdminFeedback(`Logs de ${target.nickname || target.uid} apagados.`);
          await refreshAdminDashboard({ force: true });
        }
      });
    });
  }

  if (usersList) {
    usersList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-admin-action]');
      if (!btn) return;
      const uid = btn.dataset.uid;
      const action = btn.dataset.adminAction;
      const target = findAdminUserByUid(uid);
      if (!target) return;

      if (action === 'logs') {
        adminUiState.selectedLogUid = target.uid;
        const sel = document.getElementById('select-admin-log-user');
        if (sel) sel.value = target.uid;
        switchAdminTab('logs');
        renderAdminLogsList({ fetchRemote: true });
      } else if (action === 'reset') {
        openConfirmAdminActionModal({
          title: 'Resetar Conta',
          description: `Isso vai limpar o @usuário fixo, salas salvas, amigos e logs de ${target.nickname || target.uid}. Se estiver online, ele precisará escolher um novo @usuário.`,
          confirmLabel: 'Resetar Conta',
          danger: true,
          onConfirm: async () => {
            await adminResetUserAccount(state.authUser, target);
            setAdminFeedback(`Conta de ${target.nickname || target.uid} resetada com sucesso.`);
            await refreshAdminDashboard({ force: true });
          }
        });
      } else if (action === 'toggle-admin') {
        const makeAdmin = !target.isAdmin;
        openConfirmAdminActionModal({
          title: makeAdmin ? 'Promover a Administrador' : 'Remover Administrador',
          description: makeAdmin
            ? `Conceder acesso completo ao Painel Administrativo para ${target.nickname || target.username || target.uid}?`
            : `Revogar as permissões de administrador de ${target.nickname || target.username || target.uid}?`,
          confirmLabel: makeAdmin ? 'Promover a Admin' : 'Remover Admin',
          danger: !makeAdmin,
          onConfirm: async () => {
            await adminSetUserAdminRole(state.authUser, target, makeAdmin);
            setAdminFeedback(makeAdmin ? 'Usuário promovido a administrador.' : 'Permissão de administrador removida.');
            await refreshAdminDashboard({ force: true });
          }
        });
      } else if (action === 'delete') {
        openConfirmAdminActionModal({
          title: 'Excluir e Bloquear Conta',
          description: `Isso excluirá os dados da conta de ${target.nickname || target.username || target.uid}, liberará o @usuário e desconectará/bloqueará imediatamente o acesso dela ao app.`,
          confirmLabel: 'Excluir Conta',
          withReason: true,
          danger: true,
          onConfirm: async (reason) => {
            await adminDeleteUserAccount(state.authUser, target, reason);
            setAdminFeedback(`Conta de ${target.nickname || target.uid} excluída e bloqueada.`);
            await refreshAdminDashboard({ force: true });
          }
        });
      }
    });
  }

  if (roomsList) {
    roomsList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-admin-action]');
      if (!btn) return;
      const action = btn.dataset.adminAction;
      const roomId = btn.dataset.roomId;
      const room = findAdminRoomById(roomId);
      if (!room) return;

      if (action === 'monitor-room') {
        enterAdminRoomMode(room.roomId, { adminMonitor: true, meta: room });
      } else if (action === 'join-room') {
        enterAdminRoomMode(room.roomId, { adminMonitor: false, meta: room });
      } else if (action === 'delete-room') {
        openConfirmAdminActionModal({
          title: 'Apagar Sala',
          description: `Deseja apagar a sala "${room.name || room.roomId}" (${room.roomId}) do servidor?`,
          confirmLabel: 'Apagar Sala',
          danger: true,
          onConfirm: async () => {
            await adminDeleteRoom(state.authUser, room.roomId);
            if (state.isInCall && state.currentRoomId === room.roomId) {
              leaveCall();
            }
            setAdminFeedback(`Sala ${room.roomId} apagada.`);
            await refreshAdminDashboard({ force: true });
          }
        });
      } else if (action === 'kick-peer') {
        const peerId = btn.dataset.peerId;
        const peer = (room.peers || []).find(p => p.peerId === peerId);
        if (!peer) return;
        const peerIsOwner = !!(room.isPermanent && ((peer.accountUid && room.ownerUid && peer.accountUid === room.ownerUid) || (peer.clientOwnerId && room.ownerClientId && peer.clientOwnerId === room.ownerClientId)));
        if (peerIsOwner) {
          setAdminFeedback('O dono de uma sala permanente nunca pode ser expulso dela.', true);
          return;
        }
        openConfirmAdminActionModal({
          title: 'Expulsar da Chamada',
          description: `Expulsar ${peer.name || 'participante'} da sala "${room.name || room.roomId}"?`,
          confirmLabel: 'Expulsar',
          danger: true,
          onConfirm: async () => {
            await sendRoomKickToRtdb(
              room.roomId,
              {
                targetPeerId: peer.peerId,
                targetAccountUid: peer.accountUid || null,
                targetClientOwnerId: peer.clientOwnerId || null,
                targetName: peer.name || 'Participante',
                kickedByUid: state.authUser?.uid || null,
                kickedByName: 'Administração',
                kickedByRole: 'admin'
              },
              { removePeerNode: true }
            );
            setAdminFeedback(`${peer.name || 'Participante'} expulso da sala ${room.roomId}.`);
            await refreshAdminDashboard({ force: true });
          }
        });
      }
    });
  }

  if (confirmModal) bindBackdropClose(confirmModal, closeConfirmAdminActionModal);
  if (btnCancelAction) btnCancelAction.addEventListener('click', closeConfirmAdminActionModal);
  if (btnConfirmAction) {
    btnConfirmAction.addEventListener('click', async () => {
      const fn = adminUiState.pendingConfirmAction;
      if (typeof fn !== 'function') {
        closeConfirmAdminActionModal();
        return;
      }
      const reason = document.getElementById('input-admin-action-reason')?.value?.trim() || '';
      btnConfirmAction.disabled = true;
      try {
        await fn(reason);
        closeConfirmAdminActionModal();
      } catch (err) {
        closeConfirmAdminActionModal();
        setAdminFeedback(err?.message || 'Erro ao executar ação administrativa.', true);
      } finally {
        btnConfirmAction.disabled = false;
      }
    });
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', setupWelcomeScreen);
} else {
  setupWelcomeScreen();
}

// Garante limpeza de presença na chamada ao recarregar/fechar janela ou aba
const handleWindowExitCleanup = () => {
  if (telemetrySyncDirty && state.authUser?.uid) {
    flushUserLogsToRtdb().catch(() => {});
  }
  if (state.authUser?.uid) {
    syncCurrentUserUsage({ force: false }).catch(() => {});
  }
  if (state.isInCall && state.webrtc && typeof state.webrtc.sendUnloadCleanup === 'function') {
    state.webrtc.sendUnloadCleanup();
  }
};
window.addEventListener('pagehide', handleWindowExitCleanup);
window.addEventListener('beforeunload', handleWindowExitCleanup);
