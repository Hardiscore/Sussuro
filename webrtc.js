/**
 * TavernRTC - Módulo de Conexão WebRTC Mesh para RPG de Mesa
 * 
 * Gerencia captura de mídia, conexões P2P em malha (mesh) para até 15 participantes,
 * servidores STUN/TURN, troca de sinalização (Firebase RTDB ou BroadcastChannel fallback),
 * supressão de ruído e noise gate, detecção de voz ativa e troca de dispositivos em tempo real.
 */

import { 
  initFirebase, 
  ref, 
  set, 
  update,
  onValue, 
  onChildAdded, 
  onChildChanged,
  onChildRemoved, 
  remove, 
  get,
  serverTimestamp,
  onDisconnect,
  getStoredFirebaseConfig,
  BUILTIN_FIREBASE_CONFIG,
  resolveActiveSfuEndpoint,
  trackSfuTraffic
} from './firebase-config.js';

function compareAppVersions(v1, v2) {
  if (!v1 || !v2) return 0;
  const parts1 = String(v1).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const parts2 = String(v2).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const p1 = parts1[i] || 0;
    const p2 = parts2[i] || 0;
    if (p1 > p2) return 1;
    if (p1 < p2) return -1;
  }
  return 0;
}

let _rnnoiseLoadPromise = null;
export async function ensureRnnoiseLoaded() {
  if (!_rnnoiseLoadPromise) {
    _rnnoiseLoadPromise = (async () => {
      let mod = null;
      try {
        mod = await import('@shiguredo/rnnoise-wasm');
      } catch (primaryErr) {
        try {
          const fallbackPath = './node_modules/@shiguredo/rnnoise-wasm/dist/rnnoise.js';
          mod = await import(/* @vite-ignore */ fallbackPath);
        } catch (fallbackErr) {
          throw primaryErr || fallbackErr;
        }
      }
      if (!mod || !mod.Rnnoise) {
        throw new Error('Módulo Rnnoise indisponível');
      }
      return mod.Rnnoise.load();
    })().catch((err) => {
      _rnnoiseLoadPromise = null;
      throw err;
    });
  }
  return _rnnoiseLoadPromise;
}

/**
 * Cria um nó de processamento neural RNNoise + Portão VAD calibrável pela agressividade (10% a 100%).
 * Usa AudioWorklet com ring buffer em thread dedicada de áudio (com fallback automático para
 * ScriptProcessorNode de 2048 amostras) para eliminar estalos de interface e desvios de clock.
 */
export async function createRnnoiseAudioNode(audioContext, getConfig) {
  const rnnoise = await ensureRnnoiseLoaded();
  if (audioContext.state === 'closed') {
    throw new Error('AudioContext encerrado antes de iniciar RNNoise');
  }

  const frameSize = rnnoise.frameSize || 480;
  const primaryState = rnnoise.createDenoiseState();

  const srcRate = audioContext.sampleRate || 48000;
  const targetRate = 48000;
  const needsResample = Math.abs(srcRate - targetRate) > 1;
  const frameBuf = new Float32Array(frameSize);

  let vadEma = 0;
  let gateOpen = false;
  let hangoverCounter = 0;
  let currentGateGain = 0.0;
  let destroyed = false;
  let prevEnabled = null;

  // Envelope suave em 48kHz (~8ms de ataque, ~55ms de decaimento) para zerar estalos na abertura/fechamento do portão
  const gateAttackCoeff = 1 - Math.exp(-1 / (targetRate * 0.008));
  const gateReleaseCoeff = 1 - Math.exp(-1 / (targetRate * 0.055));

  const softLimitSample = (s) => {
    if (!Number.isFinite(s)) return 0;
    const abs = Math.abs(s);
    if (abs <= 0.88) return s;
    const excess = (abs - 0.88) / 0.12;
    const limited = 0.88 + 0.11 * Math.tanh(excess);
    return s < 0 ? -limited : limited;
  };

  const metrics = {
    vad: 0,
    vadEma: 0,
    gateOpen: true,
    denoisedRms: 0,
    updatedAt: 0
  };

  const resetDspState = () => {
    vadEma = 0;
    gateOpen = false;
    hangoverCounter = 0;
    currentGateGain = 0.0;
  };

  const processRnnoiseFrame = (inSamples, outSamples) => {
    const cfg = (typeof getConfig === 'function' ? getConfig() : null) || {};
    const enabled = !!cfg.enabled;
    const aggressiveness = Math.max(10, Math.min(100, Number(cfg.aggressiveness) || 40));
    const micGainFactor = Math.max(1.0, Math.min(3.0, (Number(cfg.micGain) || 160) / 100));

    if (enabled !== prevEnabled) {
      prevEnabled = enabled;
      if (!enabled) resetDspState();
    }

    if (!enabled) {
      outSamples.set(inSamples);
      metrics.gateOpen = true;
      metrics.updatedAt = Date.now();
      return;
    }

    for (let i = 0; i < frameSize; i++) {
      const s = inSamples[i];
      const clamped = Number.isFinite(s) ? (s > 1 ? 1 : s < -1 ? -1 : s) : 0;
      frameBuf[i] = clamped * 32767.0;
    }

    const effectiveVad = primaryState.processFrame(frameBuf);

    let sumSq = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = softLimitSample(frameBuf[i] / 32767.0);
      frameBuf[i] = s;
      sumSq += s * s;
    }
    const denoisedRms = Math.sqrt(sumSq / frameSize);

    const a = aggressiveness / 100; // 0.10 .. 1.00
    const openVadThreshold = 0.12 + a * 0.44; // 0.164 .. 0.560 (evita cortar consoantes/finais de frase)
    const closeVadThreshold = openVadThreshold * 0.55; // Histerese suave evita picotar sílabas baixas
    const rmsFloor = (0.00025 + a * 0.0022) / micGainFactor;
    const attackAlpha = 0.72 - a * 0.34;
    const hangoverFrames = Math.round(68 - a * 30); // ~650ms .. 380ms
    const closedFloor = a >= 0.55 ? 0.0 : (1 - a / 0.55) * 0.05;

    vadEma = vadEma * (1 - attackAlpha) + effectiveVad * attackAlpha;
    const activeThreshold = gateOpen ? closeVadThreshold : openVadThreshold;
    const isSpeechFrame =
      (vadEma >= activeThreshold && denoisedRms >= rmsFloor) ||
      (effectiveVad >= Math.min(0.88, openVadThreshold + 0.08) && denoisedRms >= rmsFloor * 1.25);

    if (isSpeechFrame) {
      gateOpen = true;
      hangoverCounter = hangoverFrames;
    } else if (hangoverCounter > 0) {
      hangoverCounter--;
      gateOpen = true;
    } else {
      gateOpen = false;
    }

    const targetGain = gateOpen ? 1.0 : closedFloor;
    const rampCoeff = targetGain > currentGateGain ? gateAttackCoeff : gateReleaseCoeff;

    for (let i = 0; i < frameSize; i++) {
      currentGateGain += (targetGain - currentGateGain) * rampCoeff;
      outSamples[i] = frameBuf[i] * currentGateGain;
    }

    metrics.vad = effectiveVad;
    metrics.vadEma = vadEma;
    metrics.gateOpen = gateOpen;
    metrics.denoisedRms = denoisedRms;
    metrics.updatedAt = Date.now();
  };

  // Caminho principal: AudioWorkletNode em thread dedicada de áudio + bridge de 480 amostras sem alocação contínua
  if (typeof AudioWorkletNode !== 'undefined' && audioContext.audioWorklet && typeof URL?.createObjectURL === 'function') {
    const workletCode = `
      class RnnoiseBridgeProcessor extends AudioWorkletProcessor {
        constructor(options) {
          super();
          const opts = (options && options.processorOptions) || {};
          this.frameSize = opts.frameSize || 480;
          this.targetRate = 48000;
          this.srcRate = sampleRate || 48000;
          this.needsResample = Math.abs(this.srcRate - this.targetRate) > 1;
          this.stepIn = this.srcRate / this.targetRate;
          this.stepOut = this.targetRate / this.srcRate;

          this.ringSize = 16384;
          this.ringMask = 16383;
          this.inRing = new Float32Array(this.ringSize);
          this.inWrite = 0;
          this.inRead = 0;
          this.inCount = 0;

          this.outRing = new Float32Array(this.ringSize);
          this.outWrite = 0;
          this.outRead = 0;
          this.outCount = 0;

          this.rawInBuf = new Float32Array(4096);
          this.rawInLen = 0;
          this.inPhase = 0;

          this.outPhase = 0;
          this.prebufferSamples = this.frameSize * 3; // ~30ms de folga anti-jitter contra micro-travas de UI
          this.maxOutSamples = this.frameSize * 20; // ~200ms teto tolerante antes de aparar fila
          this.primed = false;

          this.enabled = opts.enabled !== false;
          this.destroyed = false;
          this.wetMix = 0.0;
          this.fadeInGain = 0.0;
          this.lastOutSample = 0.0;
          this.inFlight = 0;
          this.underrunCount = 0;

          // Pool pré-alocado de buffers transferíveis (zero alocação/GC dentro de process())
          this.freeFrames = [];
          for (let i = 0; i < 28; i++) {
            this.freeFrames.push(new Float32Array(this.frameSize));
          }

          this.port.onmessage = (event) => {
            const msg = event.data;
            if (!msg) return;
            if (msg.type === 'destroy') {
              this.destroyed = true;
              return;
            }
            if (msg.type === 'config') {
              const nextEnabled = !!msg.enabled;
              if (nextEnabled !== this.enabled) {
                this.enabled = nextEnabled;
                if (!nextEnabled) {
                  this.inWrite = this.inRead = this.inCount = 0;
                  this.outWrite = this.outRead = this.outCount = 0;
                  this.rawInLen = 0;
                  this.inPhase = 0;
                  this.outPhase = 0;
                  this.primed = false;
                  this.fadeInGain = 0.0;
                  this.inFlight = 0;
                  this.underrunCount = 0;
                }
              }
              return;
            }
            if (msg instanceof Float32Array) {
              if (this.inFlight > 0) this.inFlight--;
              const len = msg.length;
              for (let i = 0; i < len; i++) {
                this.outRing[this.outWrite] = msg[i];
                this.outWrite = (this.outWrite + 1) & this.ringMask;
              }
              if (len === this.frameSize && this.freeFrames.length < 36) {
                this.freeFrames.push(msg);
              }
              this.outCount += len;
              if (this.outCount > this.maxOutSamples) {
                const targetCount = this.frameSize * 6;
                const trim = this.outCount - targetCount;
                this.outRead = (this.outRead + trim) & this.ringMask;
                this.outCount -= trim;
                this.outPhase = 0;
                this.fadeInGain = Math.max(0.65, this.fadeInGain);
              }
              if (!this.primed && this.outCount >= this.prebufferSamples) {
                this.primed = true;
              }
            }
          };
        }

        _pushIn48k(s) {
          if (this.inCount >= this.ringSize - 1) {
            this.inRead = (this.inRead + this.frameSize) & this.ringMask;
            this.inCount -= this.frameSize;
          }
          this.inRing[this.inWrite] = s;
          this.inWrite = (this.inWrite + 1) & this.ringMask;
          this.inCount++;
        }

        process(inputs, outputs) {
          const outCh = outputs[0] && outputs[0][0];
          if (!outCh) return true;
          const n = outCh.length;

          if (this.destroyed) {
            outCh.fill(0);
            return false;
          }

          const inCh = inputs[0] && inputs[0][0];
          if (this.enabled) {
            if (!this.needsResample) {
              if (inCh) {
                for (let i = 0; i < inCh.length; i++) {
                  this._pushIn48k(inCh[i]);
                }
              } else {
                for (let i = 0; i < n; i++) this._pushIn48k(0);
              }
            } else {
              const srcLen = inCh ? inCh.length : n;
              if (this.rawInLen + srcLen <= this.rawInBuf.length) {
                if (inCh) this.rawInBuf.set(inCh, this.rawInLen);
                else this.rawInBuf.fill(0, this.rawInLen, this.rawInLen + srcLen);
                this.rawInLen += srcLen;
              }
              while (this.inPhase + 1 < this.rawInLen) {
                const idx = this.inPhase | 0;
                const frac = this.inPhase - idx;
                const s0 = this.rawInBuf[idx];
                const s1 = this.rawInBuf[idx + 1];
                this._pushIn48k(s0 + (s1 - s0) * frac);
                this.inPhase += this.stepIn;
              }
              const consumedIn = Math.min(this.rawInLen, Math.floor(this.inPhase));
              if (consumedIn > 0) {
                this.rawInBuf.copyWithin(0, consumedIn, this.rawInLen);
                this.rawInLen -= consumedIn;
                this.inPhase -= consumedIn;
              }
            }

            while (this.inCount >= this.frameSize) {
              if (this.inFlight >= 16) {
                // Thread principal momentaneamente congestionada: descarta quadro antigo antes de acumular atraso
                this.inRead = (this.inRead + this.frameSize) & this.ringMask;
                this.inCount -= this.frameSize;
                continue;
              }
              const frame = this.freeFrames.length > 0 ? this.freeFrames.pop() : new Float32Array(this.frameSize);
              for (let i = 0; i < this.frameSize; i++) {
                frame[i] = this.inRing[this.inRead];
                this.inRead = (this.inRead + 1) & this.ringMask;
              }
              this.inCount -= this.frameSize;
              this.inFlight++;
              this.port.postMessage(frame, [frame.buffer]);
            }
          }

          const targetWet = this.enabled ? 1.0 : 0.0;
          const mixStep = 1.0 / 192.0; // ~4ms crossfade entre bypass e RNNoise

          for (let i = 0; i < n; i++) {
            if (this.wetMix < targetWet) {
              this.wetMix = Math.min(targetWet, this.wetMix + mixStep);
            } else if (this.wetMix > targetWet) {
              this.wetMix = Math.max(targetWet, this.wetMix - mixStep);
            }

            let wetSample = 0.0;
            if (this.primed) {
              if (!this.needsResample) {
                if (this.outCount > 0) {
                  this.underrunCount = 0;
                  wetSample = this.outRing[this.outRead];
                  this.outRead = (this.outRead + 1) & this.ringMask;
                  this.outCount--;
                  if (this.fadeInGain < 1.0) {
                    this.fadeInGain = Math.min(1.0, this.fadeInGain + 0.015);
                    wetSample = this.lastOutSample * (1.0 - this.fadeInGain) + wetSample * this.fadeInGain;
                  }
                  this.lastOutSample = wetSample;
                } else {
                  // Micro sub-fluxo: atenua suavemente sem zerar fadeInGain bruscamente
                  this.underrunCount++;
                  this.lastOutSample *= 0.992;
                  wetSample = this.lastOutSample;
                  if (this.underrunCount > 240) {
                    this.fadeInGain = Math.max(0.0, this.fadeInGain - 0.01);
                  }
                }
              } else {
                const idx0 = Math.floor(this.outPhase);
                if (idx0 + 1 < this.outCount) {
                  this.underrunCount = 0;
                  const frac = this.outPhase - idx0;
                  const s0 = this.outRing[(this.outRead + idx0) & this.ringMask];
                  const s1 = this.outRing[(this.outRead + idx0 + 1) & this.ringMask];
                  wetSample = s0 + (s1 - s0) * frac;
                  this.outPhase += this.stepOut;
                  if (this.fadeInGain < 1.0) {
                    this.fadeInGain = Math.min(1.0, this.fadeInGain + 0.015);
                    wetSample = this.lastOutSample * (1.0 - this.fadeInGain) + wetSample * this.fadeInGain;
                  }
                  this.lastOutSample = wetSample;
                } else {
                  this.underrunCount++;
                  this.lastOutSample *= 0.992;
                  wetSample = this.lastOutSample;
                  if (this.underrunCount > 240) {
                    this.fadeInGain = Math.max(0.0, this.fadeInGain - 0.01);
                  }
                }
              }
            }

            const drySample = inCh ? inCh[i] : 0.0;
            outCh[i] = drySample * (1.0 - this.wetMix) + wetSample * this.wetMix;
          }

          if (this.primed && this.needsResample) {
            const consumedOut = Math.min(Math.max(0, this.outCount - 1), Math.floor(this.outPhase));
            if (consumedOut > 0) {
              this.outRead = (this.outRead + consumedOut) & this.ringMask;
              this.outCount -= consumedOut;
              this.outPhase -= consumedOut;
            }
          }

          return true;
        }
      }
      registerProcessor('rnnoise-bridge-processor', RnnoiseBridgeProcessor);
    `;

    let blobUrl = null;
    try {
      blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await audioContext.audioWorklet.addModule(blobUrl);
      if (destroyed || audioContext.state === 'closed') {
        throw new Error('AudioContext fechado durante addModule');
      }
      const initialCfg = (typeof getConfig === 'function' ? getConfig() : null) || {};
      let lastPostedEnabled = !!initialCfg.enabled;
      const workletNode = new AudioWorkletNode(audioContext, 'rnnoise-bridge-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: {
          frameSize,
          enabled: lastPostedEnabled
        }
      });

      const cfgInterval = setInterval(() => {
        if (destroyed) {
          clearInterval(cfgInterval);
          return;
        }
        const cfg = (typeof getConfig === 'function' ? getConfig() : null) || {};
        const nextEnabled = !!cfg.enabled;
        if (nextEnabled !== lastPostedEnabled) {
          lastPostedEnabled = nextEnabled;
          try { workletNode.port.postMessage({ type: 'config', enabled: nextEnabled }); } catch (e) {}
        }
      }, 60);

      workletNode.port.onmessage = (event) => {
        if (destroyed) return;
        const inFrame = event.data;
        if (!(inFrame instanceof Float32Array) || inFrame.length !== frameSize) return;
        processRnnoiseFrame(inFrame, inFrame);
        try {
          workletNode.port.postMessage(inFrame, [inFrame.buffer]);
        } catch (e) {}
      };

      return {
        node: workletNode,
        getMetrics: () => metrics,
        destroy: () => {
          if (destroyed) return;
          destroyed = true;
          clearInterval(cfgInterval);
          try { workletNode.port.postMessage({ type: 'destroy' }); } catch (e) {}
          try { workletNode.port.onmessage = null; } catch (e) {}
          try { workletNode.disconnect(); } catch (e) {}
          try { primaryState.destroy(); } catch (e) {}
        }
      };
    } catch (workletErr) {
      console.warn('[WebRTC] AudioWorklet RNNoise indisponível, usando ScriptProcessor 2048:', workletErr);
    } finally {
      if (blobUrl) {
        try { URL.revokeObjectURL(blobUrl); } catch (e) {}
      }
    }
  }

  // Fallback resiliente: ScriptProcessorNode de 2048 amostras (~42ms) sem cortes abruptos em sub-fluxo
  const bufferSize = 2048;
  const scriptNode = audioContext.createScriptProcessor(bufferSize, 1, 1);

  const inQueue = new Float32Array(32768);
  let inLen = 0;
  const initialSeed = Math.max(frameSize, Math.ceil(bufferSize * (targetRate / srcRate)) + frameSize);
  const outQueue = new Float32Array(32768);
  let outLen = Math.min(outQueue.length - bufferSize, initialSeed);
  outQueue.fill(0, 0, outLen);

  const rawInQueue = new Float32Array(8192);
  let rawInLen = 0;
  const tmpInFrame = new Float32Array(frameSize);
  const tmpOutFrame = new Float32Array(frameSize);
  let inPhase = 0;
  let outPhase = 0;
  let lastOutSample = 0;

  const resetQueues = () => {
    inLen = 0;
    outLen = Math.min(outQueue.length - bufferSize, initialSeed);
    outQueue.fill(0, 0, outLen);
    rawInLen = 0;
    inPhase = 0;
    outPhase = 0;
    lastOutSample = 0;
    resetDspState();
  };

  scriptNode.onaudioprocess = (event) => {
    const input = event.inputBuffer.getChannelData(0);
    const output = event.outputBuffer.getChannelData(0);

    if (destroyed) {
      output.fill(0);
      return;
    }

    const cfg = (typeof getConfig === 'function' ? getConfig() : null) || {};
    const enabled = !!cfg.enabled;

    if (!enabled) {
      if (inLen > 0) resetQueues();
      output.set(input);
      metrics.gateOpen = true;
      return;
    }

    if (!needsResample) {
      const space = inQueue.length - inLen;
      const toCopy = Math.min(input.length, space);
      if (toCopy > 0) {
        inQueue.set(input.subarray(0, toCopy), inLen);
        inLen += toCopy;
      }
    } else {
      const stepIn = srcRate / targetRate;
      const spaceRaw = rawInQueue.length - rawInLen;
      const toCopyRaw = Math.min(input.length, spaceRaw);
      if (toCopyRaw > 0) {
        rawInQueue.set(input.subarray(0, toCopyRaw), rawInLen);
        rawInLen += toCopyRaw;
      }
      while (inPhase + 1 < rawInLen && inLen < inQueue.length) {
        const idx0 = Math.floor(inPhase);
        const frac = inPhase - idx0;
        inQueue[inLen++] = rawInQueue[idx0] + (rawInQueue[idx0 + 1] - rawInQueue[idx0]) * frac;
        inPhase += stepIn;
      }
      const consumedIn = Math.min(rawInLen, Math.floor(inPhase));
      if (consumedIn > 0) {
        rawInQueue.copyWithin(0, consumedIn, rawInLen);
        rawInLen -= consumedIn;
        inPhase -= consumedIn;
      }
    }

    while (inLen >= frameSize) {
      tmpInFrame.set(inQueue.subarray(0, frameSize));
      inQueue.copyWithin(0, frameSize, inLen);
      inLen -= frameSize;

      processRnnoiseFrame(tmpInFrame, tmpOutFrame);

      if (outLen + frameSize <= outQueue.length) {
        outQueue.set(tmpOutFrame, outLen);
        outLen += frameSize;
      }
    }

    if (!needsResample) {
      const available = Math.min(output.length, outLen);
      if (available > 0) {
        output.set(outQueue.subarray(0, available), 0);
        lastOutSample = output[available - 1];
        outQueue.copyWithin(0, available, outLen);
        outLen -= available;
      }
      for (let i = available; i < output.length; i++) {
        lastOutSample *= 0.985;
        output[i] = lastOutSample;
      }
    } else {
      const stepOut = targetRate / srcRate;
      for (let i = 0; i < output.length; i++) {
        const idx0 = Math.floor(outPhase);
        if (idx0 + 1 < outLen) {
          const frac = outPhase - idx0;
          output[i] = outQueue[idx0] + (outQueue[idx0 + 1] - outQueue[idx0]) * frac;
          lastOutSample = output[i];
          outPhase += stepOut;
        } else {
          lastOutSample *= 0.985;
          output[i] = lastOutSample;
        }
      }
      const consumed = Math.min(Math.max(0, outLen - 1), Math.floor(outPhase));
      if (consumed > 0) {
        outQueue.copyWithin(0, consumed, outLen);
        outLen -= consumed;
        outPhase -= consumed;
      }
    }
  };

  return {
    node: scriptNode,
    getMetrics: () => metrics,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      try { scriptNode.onaudioprocess = null; } catch (e) {}
      try { scriptNode.disconnect(); } catch (e) {}
      try { primaryState.destroy(); } catch (e) {}
    }
  };
}

const STORAGE_KEY_ICE = 'tavern_rtc_ice_servers';
const STORAGE_KEY_ACTIVE_TABS = 'sussurro_active_tabs';

function getLocalTabId() {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      let id = window.sessionStorage.getItem('tavern_tab_id');
      if (!id) {
        id = 'tab_' + Math.random().toString(36).substring(2, 10) + '_' + Date.now();
        window.sessionStorage.setItem('tavern_tab_id', id);
      }
      return id;
    }
  } catch (e) {}
  return 'tab_' + Math.random().toString(36).substring(2, 10);
}

function replaceStreamTrackByKind(stream, newTrack) {
  if (!stream || !newTrack) return false;
  let replaced = false;
  for (const existing of stream.getTracks()) {
    if (existing.kind === newTrack.kind && existing !== newTrack) {
      try { existing.onended = null; } catch (e) {}
      try { stream.removeTrack(existing); } catch (e) {}
      try { existing.stop(); } catch (e) {}
      replaced = true;
    }
  }
  if (!stream.getTracks().includes(newTrack)) {
    stream.addTrack(newTrack);
  }
  return replaced;
}

// Configuração padrão de ICE Servers (STUN gratuito do Google)
export const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
  { urls: 'stun:stun4.l.google.com:19302' }
];

/**
 * Obtém os servidores ICE configurados no localStorage ou os padrões
 */
export function getSavedIceServers() {
  try {
    if (typeof window !== 'undefined' && 'localStorage' in window && window.localStorage) {
      const saved = window.localStorage.getItem(STORAGE_KEY_ICE);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    }
  } catch (err) {
    console.warn('[WebRTC] Falha ao carregar ICE servers salvos:', err);
  }
  return DEFAULT_ICE_SERVERS;
}

/**
 * Salva a lista de servidores ICE personalizada
 */
export function saveIceServers(servers) {
  try {
    if (typeof window !== 'undefined' && 'localStorage' in window && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY_ICE, JSON.stringify(servers));
      return true;
    }
  } catch (err) {
    console.error('[WebRTC] Erro ao salvar ICE servers:', err);
  }
  return false;
}

/**
 * Remove recursivamente propriedades undefined de um objeto para compatibilidade com Firebase Realtime Database
 */
function removeUndefined(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(removeUndefined);
  const clean = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      clean[key] = (typeof value === 'object' && value !== null) ? removeUndefined(value) : value;
    }
  }
  return clean;
}

/**
 * Otimiza a descrição SDP para economizar banda e CPU:
 * Ativa Opus DTX (Discontinuous Transmission) e prioriza voz em conexões Mesh.
 */
function optimizeSdp(desc) {
  if (!desc || !desc.sdp) return desc;
  let sdp = desc.sdp;
  if (sdp.includes('a=fmtp:111') && !sdp.includes('usedtx=1')) {
    sdp = sdp.replace(/a=fmtp:111 ((?:(?!usedtx=).)*)$/m, 'a=fmtp:111 $1;usedtx=1;stereo=0');
  }
  return { type: desc.type, sdp };
}

/**
 * Classe controladora de chamada WebRTC Mesh
 */
export class TavernWebRTC {
  constructor(options = {}) {
    this.roomId = null;
    this.myPeerId = 'peer_' + Math.random().toString(36).substring(2, 9);
    this.userInfo = {
      name: options.name || 'Aventureiro',
      role: options.role || 'jogador', // 'mestre' ou 'jogador'
      classIcon: options.classIcon || '⚔️',
      customAvatar: options.customAvatar || null,
      accountUid: options.accountUid || null,
      accountHandle: options.accountHandle || null,
      accountUsername: options.accountUsername || null,
      clientOwnerId: options.clientOwnerId || null,
      sessionId: options.sessionId || ('sess_' + Math.random().toString(36).substring(2, 10)),
      isAdmin: !!options.isAdmin,
      audioMuted: false,
      videoOff: false,
      isScreenSharing: false,
      hasScreenAudio: false,
      // Observador: só assiste/ouve os jogadores; fala apenas com outros observadores
      observer: !!(options.observer && !options.adminMonitor),
      // Modo Admin: apenas administra e monitora em sigilo (sem mic/cam e isolado inclusive de observadores)
      adminMonitor: !!(options.adminMonitor && options.isAdmin),
      // Sala privada: ocultada da lista pública de salas online
      roomPrivate: !!options.isPrivate
    };
    this._takenOver = false;
    this.isAdminMonitor = !!(options.adminMonitor && options.isAdmin);
    this.isObserver = this.isAdminMonitor ? false : !!options.observer;
    if (this.isAdminMonitor) {
      this.userInfo.audioMuted = true;
      this.userInfo.videoOff = true;
      this.userInfo.observer = false;
      this.userInfo.adminMonitor = true;
    }
    this.isPrivate = !!options.isPrivate;
    this.isPermanent = !!options.isPermanent;
    // Todos os registros da sala no Firebase (inclui quem foi ignorado), usado no limite de 15 pessoas
    this.roomRoster = new Map();
    this.capacityCheckTimer = null;

    // Regulador adaptativo oculto de qualidade, rede e hardware
    this.adaptiveProfile = 'balanced'; // 'high', 'balanced', 'low', 'audio-priority'
    this.adaptiveMetrics = { rtt: 0, packetLoss: 0, audioLoss: 0, cpuLimited: false, profile: 'balanced', audioPriorityPausedVideo: false, lastCheck: 0 };
    this.adaptiveInterval = null;
    this._autoAudioOnlyPaused = false;
    this._severeNetStrikes = 0;
    this._healthyNetStrikes = 0;

    // Mídia local
    this.localStream = null;
    this.voiceSendStream = null;
    this.screenStream = null;
    this.screenStreamId = null;
    this.isScreenSharing = false;
    this.hasScreenAudio = false;
    this.selectedAudioDeviceId = options.audioDeviceId || null;
    this.selectedVideoDeviceId = options.videoDeviceId || null;
    this.hayfaPcMode = options.hayfaPcMode || false;
    this.audioOnlyDataSaver = !!options.audioOnlyDataSaver;
    this.audioPriorityMode = options.audioPriorityMode !== undefined ? !!options.audioPriorityMode : true;

    // Conexões Mesh / Virtual Peers SFU: peerId -> { connection, dataChannel, remoteStream, ... }
    this.peers = new Map();

    // Cloudflare Realtime SFU (ativado automaticamente quando Worker/Servidor estiver configurado)
    this.isSfuMode = false;
    this.sfuEndpoint = null;
    this.sfuSource = null;
    this.sfuPc = null;
    this.sfuSessionId = null;
    this._sfuOpQueue = Promise.resolve();
    this._sfuInitialOfferSent = false;
    this._sfuConnectedOnce = false;
    this._sfuConnectedWaiters = new Set();
    this._sfuDummyAudioCtx = null;
    this._sfuReconnecting = false;
    this._sfuSyncTimer = null;
    this._sfuSyncInFlight = false;
    this._sfuSyncPending = false;
    this._sfuDisconnectTimer = null;
    this._sfuStatsPrev = null;
    this.sfuPublishedTracks = {};
    this.sfuSubscriptions = new Map();
    this.sfuMidMap = new Map();
    this._sfuSubRetryCounts = new Map();
    this._screenRecoveryAttempts = new Map();
    this._appliedRoomCamScale = null;
    this.lastScreenShareError = null;
    this._startScreenSharePromise = null;
    this._stagedPeerId = null;
    this._lastVivobookCamSwapAt = 0;

    // Detecção de voz ativa (Local e Remota - loop único compartilhado)
    this.audioContext = null;
    this.analyser = null;
    this.audioMeterInterval = null;
    this.remoteAnalysers = new Map(); // peerId -> { source, analyser, wasSpeaking, lastSpokeTime }
    this.remoteAudioContext = null;
    this._remoteAnalyserTimer = null;
    this._remoteAnalyserBuf = new Uint8Array(256);
    this._remoteAnalyserTick = 0;

    // Mixagem de áudio para transmissão de tela (som do app/jogo + microfone)
    this.mixerCtx = null;
    this.mixerMicGain = null;
    this.mixerScreenGain = null;
    this.currentMixedAudioTrack = null;
    this.onScreenShareEnded = null;
    this.onCameraError = options.onCameraError || null;

    // Stream e faixa da câmera crua do hardware (isolada de filtros/canvas)
    this.rawVideoTrack = null;
    this.rawVideoStream = null;
    this._toggleVideoPromise = null;

    // Sinalização e ciclo de vida
    this.firebaseDb = null;
    this.isFirebaseMode = false;
    this.isServerSignalingMode = false;
    this.serverEventSource = null;
    this.broadcastChannel = null;
    this.signalingCleanups = [];
    this.hasAudioDevice = true;
    this._signalSeq = 0;
    this._hbSeq = 0;
    this._presencePublished = false;
    this._lastRtdbMetaWriteAt = 0;
    this._rtdbConnected = true;
    this._rtdbReconnectedAt = 0;
    this._lastSelfHealAt = 0;
    this._avatarTransferSeq = 0;
    this._incomingAvatarChunks = new Map();
    this._recentlyRemovedPeers = new Map();
    this._leftRoom = false;
    this._tabId = getLocalTabId();
    this.peerQueues = new Map();
    this.peerLocalHeartbeats = new Map();
    this.heartbeatInterval = null;
    this.pruneInterval = null;
    this.localTabInterval = null;
    this.versionCheckTimer = null;

    // Supressão de ruído (RNNoise / Noise Gate / Nenhum), agressividade e ganho de microfone
    this.noiseSuppressionMode = options.noiseSuppressionMode || 'rnnoise';
    this.noiseGateThreshold = options.noiseGateThreshold !== undefined ? options.noiseGateThreshold : 14;
    this.noiseSuppressionAggressiveness = options.noiseSuppressionAggressiveness !== undefined
      ? Math.max(10, Math.min(100, Number(options.noiseSuppressionAggressiveness) || 40))
      : 40;
    this.micGain = options.micGain !== undefined ? Math.max(50, Math.min(300, Number(options.micGain) || 160)) : 160;
    this.highpassFilter = null;
    this.micBoostGain = null;
    this.micCompressor = null;
    this.micLimiter = null;
    this.rnnoiseProcessor = null;
    this._rnnoiseAttachToken = 0;

    // Versão do Cliente e Compatibilidade Estrita
    this.appVersion = options.appVersion || '2.1.3';
    this.userInfo.appVersion = this.appVersion;

    // Callbacks do UI
    this.onLocalStreamReady = options.onLocalStreamReady || (() => {});
    this.onPeerStreamAdded = options.onPeerStreamAdded || (() => {});
    this.onLocalScreenStreamReady = options.onLocalScreenStreamReady || (() => {});
    this.onScreenShareEnded = options.onScreenShareEnded || (() => {});
    this.onRemoteScreenStreamAdded = options.onRemoteScreenStreamAdded || (() => {});
    this.onRemoteScreenStreamEnded = options.onRemoteScreenStreamEnded || (() => {});
    this.onPeerStreamRemoved = options.onPeerStreamRemoved || (() => {});
    this.onPeerInfoUpdated = options.onPeerInfoUpdated || (() => {});
    this.onSpeakingState = options.onSpeakingState || (() => {});
    this.onNoiseGateState = options.onNoiseGateState || (() => {});
    this.onDataMessage = options.onDataMessage || (() => {});
    this.onStatusChange = options.onStatusChange || (() => {});
    this.onNoAudioWarning = options.onNoAudioWarning || (() => {});
    this.onRoomPrivacyChanged = options.onRoomPrivacyChanged || (() => {});
    this.onRoomMetaLoaded = options.onRoomMetaLoaded || (() => {});
    this.onFirebaseRoomReady = options.onFirebaseRoomReady || null;
    this.onVersionMismatch = options.onVersionMismatch || (() => {});
    this.onDiceBlockedStateChange = options.onDiceBlockedStateChange || (() => {});
    this.onObserverVoiceAdded = options.onObserverVoiceAdded || (() => {});
    this.onObserversChanged = options.onObserversChanged || (() => {});
    this.onObserverCapacityExceeded = options.onObserverCapacityExceeded || (() => {});
    // Sussurro: observador fala com um ou mais jogadores (ver setWhisperTargets)
    this.whisperTargets = new Set();
    this.onWhisperState = options.onWhisperState || (() => {});
    this.onWhisperTargetChanged = options.onWhisperTargetChanged || (() => {});
    // Chamado quando o áudio de um peer parou de chegar (passo 1 do reparo: reanexar na tela)
    this.onPeerMediaStalled = options.onPeerMediaStalled || (() => {});
    this.onNetworkAudioPriorityChange = options.onNetworkAudioPriorityChange || (() => {});
    this.onLocalNetworkAlert = options.onLocalNetworkAlert || (() => {});
    this.onTelemetryLog = options.onTelemetryLog || (() => {});
    this._actionSeq = 0;
    this._seenActionIds = new Set();
  }

  _emitTelemetry(level, category, message, details = null, immediate = null) {
    try {
      const lvl = level || 'error';
      const cat = category || 'webrtc';
      const shouldFlushNow = immediate !== null
        ? !!immediate
        : (lvl === 'error' || cat === 'camera' || cat === 'media' || cat === 'sfu');
      this.onTelemetryLog({
        level: lvl,
        category: cat,
        message: String(message || '').slice(0, 220),
        details: details ? String(details).slice(0, 400) : null,
        roomId: this.roomId || null,
        immediate: shouldFlushNow
      });
    } catch (e) {}
  }

  _setCameraBreadcrumb(phase, deviceId = null) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem('sussurro_camera_pending_breadcrumb_v1', JSON.stringify({
          ts: Date.now(),
          phase: String(phase || 'open'),
          deviceId: deviceId || 'default',
          roomId: this.roomId || null,
          appVersion: this.appVersion || null
        }));
      }
    } catch (e) {}
  }

  _clearCameraBreadcrumb() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem('sussurro_camera_pending_breadcrumb_v1');
      }
    } catch (e) {}
  }

  /**
   * Mantém uma MediaStream exclusiva para voz (desacoplada do vídeo da câmera)
   * para que atrasos de frames de vídeo em PCs fracos ou rede lenta NUNCA atrasem nem travem o áudio por lip-sync.
   */
  getVoiceSendStream(audioTrack = null) {
    if (!this.voiceSendStream) {
      this.voiceSendStream = new MediaStream();
    }
    const targetTrack = audioTrack || this.getActiveOutgoingAudioTrack();
    if (targetTrack && targetTrack.kind === 'audio') {
      for (const existing of this.voiceSendStream.getAudioTracks()) {
        if (existing !== targetTrack) {
          try { this.voiceSendStream.removeTrack(existing); } catch (e) {}
        }
      }
      if (!this.voiceSendStream.getTracks().includes(targetTrack)) {
        try { this.voiceSendStream.addTrack(targetTrack); } catch (e) {}
      }
    }
    if (this.userInfo) {
      this.userInfo.voiceStreamId = this.voiceSendStream.id;
      if (this.localStream) {
        this.userInfo.cameraStreamId = this.localStream.id;
      }
    }
    return this.voiceSendStream;
  }

  /**
   * Retorna a MediaStream contendo exclusivamente a trilha crua da webcam física,
   * completamente isolada de filtros de tela e capturas de canvas para prevenir loops de zoom.
   */
  getRawVideoStream() {
    if (!this.rawVideoStream) {
      this.rawVideoStream = new MediaStream();
    }
    if (this.rawVideoTrack) {
      const currentTracks = this.rawVideoStream.getVideoTracks();
      if (!currentTracks.includes(this.rawVideoTrack)) {
        currentTracks.forEach(t => this.rawVideoStream.removeTrack(t));
        this.rawVideoStream.addTrack(this.rawVideoTrack);
      }
    }
    return this.rawVideoStream;
  }

  /**
   * Wrapper com timeout para navigator.mediaDevices.getUserMedia que evita travamento eterno em drivers de câmera no Windows/Electron
   */
  async getUserMediaWithTimeout(constraints, timeoutMs = 8500, label = 'getUserMedia') {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      const err = new Error('navigator.mediaDevices.getUserMedia indisponível');
      err.name = 'NotSupportedError';
      throw err;
    }
    let timedOut = false;
    let timer = null;
    const reqPromise = navigator.mediaDevices.getUserMedia(constraints).then((stream) => {
      if (timedOut && stream) {
        try { stream.getTracks().forEach(t => t.stop()); } catch (e) {}
      }
      return stream;
    });
    try {
      return await Promise.race([
        reqPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            const timeoutErr = new Error(`${label} demorou mais de ${Math.round(timeoutMs / 1000)}s para responder (hardware/permissão travada).`);
            timeoutErr.name = 'MediaTimeoutError';
            timeoutErr.code = 'MEDIA_TIMEOUT';
            reject(timeoutErr);
          }, timeoutMs);
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  updateLocalUserName(newName) {
    const clean = String(newName || '').trim().slice(0, 32) || 'Aventureiro';
    if (!this.userInfo) this.userInfo = {};
    this.userInfo.name = clean;
    this.broadcastMetadata();
    return clean;
  }

  /**
   * Resolve 'default', 'communications' ou null para o deviceId físico real correspondente,
   * garantindo o mesmo ganho/volume de captura que ao selecionar o microfone manualmente.
   */
  async resolveAudioDeviceId(requestedId) {
    try {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
        return requestedId || null;
      }
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = devices.filter(d => d.kind === 'audioinput' && d.deviceId);
      if (audioInputs.length === 0) return requestedId || null;

      if (requestedId && requestedId !== 'default' && requestedId !== 'communications') {
        if (audioInputs.some(d => d.deviceId === requestedId)) {
          return requestedId;
        }
      }

      const aliasKey = (requestedId === 'communications') ? 'communications' : 'default';
      const aliasEntry = audioInputs.find(d => d.deviceId === aliasKey) || audioInputs.find(d => d.deviceId === 'default');
      if (aliasEntry && aliasEntry.groupId) {
        const physicalMatch = audioInputs.find(
          d => d.groupId === aliasEntry.groupId && d.deviceId !== 'default' && d.deviceId !== 'communications'
        );
        if (physicalMatch) return physicalMatch.deviceId;
      }

      if (aliasEntry && aliasEntry.label) {
        const cleanAliasLabel = aliasEntry.label.replace(/^(Padr[aã]o|Default|Comunica[cç][oõ]es|Communications)\s*-\s*/i, '').trim();
        if (cleanAliasLabel) {
          const labelMatch = audioInputs.find(
            d => d.deviceId !== 'default' && d.deviceId !== 'communications' && d.label && d.label.trim() === cleanAliasLabel
          );
          if (labelMatch) return labelMatch.deviceId;
        }
      }

      return requestedId || null;
    } catch (e) {
      return requestedId || null;
    }
  }

  /**
   * Captura a mídia do usuário (Microfone por padrão; câmera desativada ao entrar)
   */
  async startLocalMedia(audioDeviceId = null, videoDeviceId = null, requestVideo = false) {
    if (audioDeviceId) this.selectedAudioDeviceId = audioDeviceId;
    if (videoDeviceId) this.selectedVideoDeviceId = videoDeviceId;

    // Se já houver stream ativa, encerra faixas antigas
    if (this.localStream) {
      this.localStream.getTracks().forEach(t => t.stop());
      this.localStream = null;
    }

    // Modo Admin isolado nunca solicita microfone/câmera nem transmite mídia
    if (this.isAdminMonitor) {
      this.hasAudioDevice = false;
      this.userInfo.audioMuted = true;
      this.userInfo.videoOff = true;
      this.userInfo.noAudioDevice = true;
      this.localStream = new MediaStream();
      this.voiceSendStream = null;
      this.userInfo.voiceStreamId = null;
      this.userInfo.cameraStreamId = null;
      this.onLocalStreamReady(this.localStream, this.getRawVideoStream());
      return this.localStream;
    }

    const isExplicitAudioId = !!(this.selectedAudioDeviceId && this.selectedAudioDeviceId !== 'default' && this.selectedAudioDeviceId !== 'communications');
    const effectiveAudioDeviceId = isExplicitAudioId ? await this.resolveAudioDeviceId(this.selectedAudioDeviceId) : null;
    const isRnnoise = this.noiseSuppressionMode === 'rnnoise';
    const isGate = this.noiseSuppressionMode === 'noisegate';
    const useEcho = this.noiseSuppressionMode !== 'none';
    // Em RNNoise neural, desligamos AGC e NS nativo do navegador para não amplificar chuva/trânsito nem distorcer o espectro antes da IA
    const useBrowserAgc = isGate;
    const useBrowserNs = false;
    const audioConstraints = {
      ...(effectiveAudioDeviceId ? { deviceId: { exact: effectiveAudioDeviceId } } : {}),
      echoCancellation: useEcho,
      noiseSuppression: useBrowserNs,
      autoGainControl: useBrowserAgc,
      googEchoCancellation: useEcho,
      googAutoGainControl: useBrowserAgc,
      googNoiseSuppression: useBrowserNs,
      googHighpassFilter: isRnnoise || isGate,
      googTypingNoiseDetection: false
    };

    let audioStream = null;
    this.hasAudioDevice = true;

    try {
      audioStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false
      });
    } catch (err) {
      console.warn('[WebRTC] Falha com restrições exatas de áudio. Tentando fallback sem deviceId:', err);
      try {
        audioStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: useEcho,
            noiseSuppression: useBrowserNs,
            autoGainControl: useBrowserAgc,
            googTypingNoiseDetection: false
          },
          video: false
        });
      } catch (audioSimpleErr) {
        try {
          audioStream = await navigator.mediaDevices.getUserMedia({
            audio: true,
            video: false
          });
        } catch (audioFallbackErr) {
          console.warn('[WebRTC] Microfone não detectado ou permissão negada:', audioFallbackErr);
          this.hasAudioDevice = false;
          this.userInfo.audioMuted = true;
          this.userInfo.noAudioDevice = true;
          if (typeof this.onNoAudioWarning === 'function') {
            this.onNoAudioWarning('Aviso: Microfone não liberado ou não detectado. Toque no ícone de microfone para solicitar permissão.');
          }
        }
      }
    }

    // Se o usuário não possui microfone, cria uma faixa de áudio silenciosa
    // para que a negociação WebRTC P2P (SDP) continue funcionando com perfeição
    if (!audioStream) {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
          if (AudioCtx) {
            const dummyCtx = new AudioCtx();
            this._dummyAudioCtx = dummyCtx;
            const dest = dummyCtx.createMediaStreamDestination();
            const silentTrack = dest.stream.getAudioTracks()[0];
            if (silentTrack) {
              silentTrack.enabled = false;
              audioStream = new MediaStream([silentTrack]);
            }
          }
        } catch (dummyErr) {}
        if (!audioStream) {
          audioStream = new MediaStream();
        }
      }

      this.localStream = audioStream;
      this.getVoiceSendStream(this.localStream.getAudioTracks()[0] || null);

      // Câmera: Ao entrar na chamada, NÃO ligar a câmera automaticamente (fica desligada por padrão)
      if (requestVideo) {
        let camStream = null;
        this._setCameraBreadcrumb('init', this.selectedVideoDeviceId);
        try {
          const videoConstraints = this.selectedVideoDeviceId
            ? { deviceId: { ideal: this.selectedVideoDeviceId }, width: { ideal: 640 }, height: { ideal: 480 } }
            : { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } };

          camStream = await this.getUserMediaWithTimeout({ video: videoConstraints, audio: false }, 8500, 'Captura inicial de câmera');
        } catch (camErr) {
          this._emitTelemetry(
            'warn',
            'camera',
            `Falha ao abrir câmera inicial (tentando fallback): ${camErr?.name || ''} ${camErr?.message || camErr}`,
            `code=${camErr?.code || camErr?.name || ''}; device=${this.selectedVideoDeviceId || 'default'}`
          );
          try {
            camStream = await this.getUserMediaWithTimeout({ video: true, audio: false }, 7500, 'Fallback inicial de câmera');
          } catch (camFallbackErr) {
            console.warn('[WebRTC] Câmera não encontrada ou acesso recusado:', camFallbackErr);
            this._emitTelemetry(
              'error',
              'camera',
              `Câmera inicial indisponível: ${camFallbackErr?.name || ''} ${camFallbackErr?.message || camFallbackErr}`,
              `code=${camFallbackErr?.code || camFallbackErr?.name || ''}; device=${this.selectedVideoDeviceId || 'default'}`
            );
            this.userInfo.videoOff = true;
            if (typeof this.onCameraError === 'function') {
              try { this.onCameraError(camFallbackErr, 'init'); } catch (e) {}
            }
          }
        } finally {
          this._clearCameraBreadcrumb();
        }

        if (camStream) {
          const camTrack = camStream.getVideoTracks()[0];
          if (camTrack) {
            this.rawVideoTrack = camTrack;
            this.getRawVideoStream();
            this.localStream.addTrack(camTrack);
            camTrack.enabled = !this.userInfo.videoOff;
          }
        }
      } else {
        this.userInfo.videoOff = true;
      }

      // Aplica estado inicial de áudio
      const audioTrack = this.localStream.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.enabled = !this.userInfo.audioMuted;
      }

      if (this.hasAudioDevice) {
        this.setupAudioAnalyser(this.localStream);
      }
      this.onLocalStreamReady(this.localStream, this.getRawVideoStream());

      return this.localStream;
    }

  /**
   * Solicita/reativa apenas o microfone em uma chamada já ativa (sem derrubar a câmera ou conexão)
   */
  async requestMicrophoneAccess() {
    if (this.isAdminMonitor) {
      return { ok: false, error: new Error('Modo Admin não utiliza microfone') };
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      return { ok: false, error: new Error('getUserMedia indisponível') };
    }
    const isGate = this.noiseSuppressionMode === 'noisegate';
    const useEcho = this.noiseSuppressionMode !== 'none';
    const useBrowserAgc = isGate;
    const useBrowserNs = false;
    const isExplicitAudioId = !!(this.selectedAudioDeviceId && this.selectedAudioDeviceId !== 'default' && this.selectedAudioDeviceId !== 'communications');

    let newStream = null;
    let lastError = null;
    try {
      newStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(isExplicitAudioId ? { deviceId: { ideal: this.selectedAudioDeviceId } } : {}),
          echoCancellation: useEcho,
          noiseSuppression: useBrowserNs,
          autoGainControl: useBrowserAgc,
          googTypingNoiseDetection: false
        },
        video: false
      });
    } catch (err) {
      lastError = err;
      try {
        newStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      } catch (fallbackErr) {
        lastError = fallbackErr;
      }
    }

    if (!newStream) {
      return { ok: false, error: lastError };
    }

    const newTrack = newStream.getAudioTracks()[0];
    if (!newTrack) {
      return { ok: false, error: new Error('Nenhuma trilha de áudio retornada') };
    }

    if (this._dummyAudioCtx) {
      try { this._dummyAudioCtx.close().catch(() => {}); } catch (e) {}
      this._dummyAudioCtx = null;
    }

    this.hasAudioDevice = true;
    this.userInfo.noAudioDevice = false;
    newTrack.enabled = !this.userInfo.audioMuted;

    if (!this.localStream) {
      this.localStream = new MediaStream();
    }

    const oldTracks = this.localStream.getAudioTracks();
    oldTracks.forEach(t => {
      this.localStream.removeTrack(t);
      try { t.stop(); } catch (e) {}
    });
    if (this.rawAudioTrack && !oldTracks.includes(this.rawAudioTrack)) {
      try { this.rawAudioTrack.stop(); } catch (e) {}
    }

    this.localStream.addTrack(newTrack);
    this.processedAudioTrack = null;
    const voiceStream = this.getVoiceSendStream(newTrack);
    this.setupAudioAnalyser(this.localStream);

    if (!this.processedAudioTrack) {
      for (const [, peer] of this.peers.entries()) {
        if (!peer.connection || peer.connection.connectionState === 'closed') continue;
        const senders = peer.connection.getSenders();
        let audioSender = senders.find(s => s.track && s.track.kind === 'audio');
        if (!audioSender) {
          const audioTr = this.findAudioTransceiver(peer.connection);
          if (audioTr) audioSender = audioTr.sender;
        }
        if (audioSender) {
          await audioSender.replaceTrack(newTrack).catch(() => {});
          try { if (voiceStream && typeof audioSender.setStreams === 'function') audioSender.setStreams(voiceStream); } catch (e) {}
        }
      }
      if (this.isSfuMode) {
        this.syncSfuLocalAudioTrack(newTrack).catch(() => {});
      }
    }

    this.broadcastMetadata();
    return { ok: true };
  }

  getActiveOutgoingAudioTrack() {
    if (
      this.isBackgroundAudioMode &&
      this.rawAudioTrack &&
      this.rawAudioTrack.readyState === 'live' &&
      !this.isScreenSharing
    ) {
      return this.rawAudioTrack;
    }
    return this.processedAudioTrack || this.rawAudioTrack || this.localStream?.getAudioTracks()[0] || null;
  }

  /**
   * Em celulares (ex: Samsung S23 / One UI), minimizar o navegador pode suspender o AudioContext
   * e congelar o Noise Gate após alguns segundos. Em segundo plano, troca o sender WebRTC para
   * a trilha nativa do microfone (rawAudioTrack) sem renegociação, e restaura ao voltar.
   */
  setBackgroundAudioMode(isHidden) {
    const nextHidden = !!isHidden;
    this.isBackgroundAudioMode = nextHidden;

    if (this.audioContext && (this.audioContext.state === 'suspended' || this.audioContext.state === 'interrupted')) {
      this.audioContext.resume().catch(() => {});
    }

    if (nextHidden && this.noiseGateGain && this.audioContext) {
      try {
        this.noiseGateGain.gain.setTargetAtTime(1.0, this.audioContext.currentTime, 0.01);
      } catch (e) {}
    }

    if (this.isScreenSharing) return;

    const targetTrack = this.getActiveOutgoingAudioTrack();
    if (!targetTrack || targetTrack.readyState !== 'live') return;
    targetTrack.enabled = !this.userInfo.audioMuted;

    if (this.localStream) {
      const currentTracks = this.localStream.getAudioTracks();
      if (!currentTracks.includes(targetTrack)) {
        currentTracks.forEach(t => this.localStream.removeTrack(t));
        this.localStream.addTrack(targetTrack);
      }
    }
    const voiceStream = this.getVoiceSendStream(targetTrack);

    for (const [, peer] of this.peers.entries()) {
      if (!peer.connection || peer.connection.connectionState === 'closed') continue;
      const senders = peer.connection.getSenders();
      let audioSender = senders.find(s => s.track && s.track.kind === 'audio');
      if (!audioSender) {
        const audioTr = this.findAudioTransceiver(peer.connection);
        if (audioTr) audioSender = audioTr.sender;
      }
      if (audioSender && audioSender.track !== targetTrack) {
        audioSender.replaceTrack(targetTrack).catch(() => {});
        try { if (voiceStream && typeof audioSender.setStreams === 'function') audioSender.setStreams(voiceStream); } catch (e) {}
      }
      if (peer.whisperSender && peer.whisperSender.track !== targetTrack) {
        peer.whisperSender.replaceTrack(targetTrack).catch(() => {});
      }
    }
    if (this.isSfuMode) {
      this.syncSfuLocalAudioTrack(targetTrack).catch(() => {});
    }
  }

  _getEffectiveHighpassFreq() {
    if (this.noiseSuppressionMode === 'none') return 10;
    if (this.noiseSuppressionMode === 'noisegate') return 80;
    const a = (this.noiseSuppressionAggressiveness || 40) / 100;
    return Math.round(70 + a * 90); // 79Hz (10%) -> 106Hz (40%) -> 160Hz (100%)
  }

  _rewireAudioChain() {
    if (!this.highpassFilter || !this.micBoostGain) return;
    try { this.highpassFilter.disconnect(); } catch (e) {}
    if (this.rnnoiseProcessor?.node) {
      try { this.rnnoiseProcessor.node.disconnect(); } catch (e) {}
    }

    if (this.noiseSuppressionMode === 'rnnoise' && this.rnnoiseProcessor?.node) {
      this.highpassFilter.connect(this.rnnoiseProcessor.node);
      this.rnnoiseProcessor.node.connect(this.micBoostGain);
    } else {
      this.highpassFilter.connect(this.micBoostGain);
    }
  }

  async _attachRnnoiseProcessorIfNeeded() {
    const ctx = this.audioContext;
    if (!ctx || this.noiseSuppressionMode !== 'rnnoise') return;
    if (this.rnnoiseProcessor?.node) {
      this._rewireAudioChain();
      return;
    }

    const token = ++this._rnnoiseAttachToken;
    try {
      const proc = await createRnnoiseAudioNode(ctx, () => ({
        enabled: this.noiseSuppressionMode === 'rnnoise' && !this.isBackgroundAudioMode,
        aggressiveness: this.noiseSuppressionAggressiveness,
        micGain: this.micGain
      }));
      if (token !== this._rnnoiseAttachToken || this.audioContext !== ctx || this._leftRoom) {
        proc.destroy();
        return;
      }
      this.rnnoiseProcessor = proc;
      this._rewireAudioChain();
      console.log('[WebRTC] Supressor Neural RNNoise ativado (agressividade: ' + this.noiseSuppressionAggressiveness + '%, sampleRate: ' + ctx.sampleRate + 'Hz)');
    } catch (err) {
      console.warn('[WebRTC] Falha ao iniciar RNNoise WASM, mantendo filtro calibrado de reserva:', err);
      const hardwareTrack = this.rawAudioTrack || this.localStream?.getAudioTracks()[0];
      if (hardwareTrack && typeof hardwareTrack.applyConstraints === 'function') {
        hardwareTrack.applyConstraints({ noiseSuppression: true }).catch(() => {});
      }
    }
  }

  /**
   * Monitora amplitude de áudio para acender o anel verde de voz ativa (estilo Discord)
   * e processa o Supressor Neural RNNoise / Noise Gate.
   */
  setupAudioAnalyser(stream) {
    try {
      this._rnnoiseAttachToken++;
      if (this.rnnoiseProcessor) {
        this.rnnoiseProcessor.destroy();
        this.rnnoiseProcessor = null;
      }
      if (this.audioContext) {
        this.audioContext.close().catch(() => {});
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      try {
        this.audioContext = new AudioCtx({ sampleRate: 48000, latencyHint: 'balanced' });
      } catch (rateErr) {
        this.audioContext = new AudioCtx();
      }
      this.audioContext.onstatechange = () => {
        if (this.audioContext && (this.audioContext.state === 'suspended' || this.audioContext.state === 'interrupted') && this.localStream) {
          this.audioContext.resume().catch(() => {});
        }
      };
      if (this.audioContext.state === 'suspended' || this.audioContext.state === 'interrupted') {
        this.audioContext.resume().catch(() => {});
      }
      this.rawAudioTrack = stream.getAudioTracks()[0] || null;
      this.rawAudioStream = this.rawAudioTrack ? new MediaStream([this.rawAudioTrack]) : stream;

      const source = this.audioContext.createMediaStreamSource(this.rawAudioStream);

      // Filtro passa-altas dinâmico para cortar ronco de trânsito, vento, mesa e chuva grave
      this.highpassFilter = this.audioContext.createBiquadFilter();
      this.highpassFilter.type = 'highpass';
      this.highpassFilter.frequency.setValueAtTime(this._getEffectiveHighpassFreq(), this.audioContext.currentTime);

      // Pré-amplificador de microfone (aplicado DEPOIS da IA RNNoise para não amplificar ruído bruto)
      this.micBoostGain = this.audioContext.createGain();
      this.micBoostGain.gain.setValueAtTime(Math.max(0.5, Math.min(3.0, (Number(this.micGain) || 160) / 100)), this.audioContext.currentTime);

      // GainNode para Noise Gate e silenciamento imediato quando mutado
      this.noiseGateGain = this.audioContext.createGain();
      this.noiseGateGain.gain.setValueAtTime(1.0, this.audioContext.currentTime);

      // Compressor / Limitador suave para encorpar voz limpa sem deixar picos estourarem
      this.micCompressor = this.audioContext.createDynamicsCompressor();
      this.micCompressor.threshold.setValueAtTime(-14, this.audioContext.currentTime);
      this.micCompressor.knee.setValueAtTime(12, this.audioContext.currentTime);
      this.micCompressor.ratio.setValueAtTime(4, this.audioContext.currentTime);
      this.micCompressor.attack.setValueAtTime(0.003, this.audioContext.currentTime);
      this.micCompressor.release.setValueAtTime(0.16, this.audioContext.currentTime);

      // Limitador macio final (soft-clipper) para impedir estalos digitais no encoder Opus com ganho alto
      this.micLimiter = this.audioContext.createWaveShaper();
      const limiterSamples = 2048;
      const limiterCurve = new Float32Array(limiterSamples);
      for (let i = 0; i < limiterSamples; i++) {
        const x = (i * 2) / (limiterSamples - 1) - 1;
        const abs = Math.abs(x);
        if (abs <= 0.85) {
          limiterCurve[i] = x;
        } else {
          const shaped = 0.85 + 0.135 * Math.tanh((abs - 0.85) / 0.15);
          limiterCurve[i] = x < 0 ? -shaped : shaped;
        }
      }
      this.micLimiter.curve = limiterCurve;
      this.micLimiter.oversample = '2x';

      // Analisador após RNNoise + ganho para refletir somente voz limpa
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 1024;
      const timeData = new Float32Array(this.analyser.fftSize);

      // Destino Web Audio: gera o track de áudio processado transmitido via WebRTC
      this.audioDestination = this.audioContext.createMediaStreamDestination();

      // CONEXÃO DE ÁUDIO:
      // source -> highpass -> [rnnoiseNode (se ativo)] -> micBoostGain -> analyser & noiseGateGain -> compressor -> limiter -> destino
      source.connect(this.highpassFilter);
      this._rewireAudioChain();
      this.micBoostGain.connect(this.analyser);
      this.micBoostGain.connect(this.noiseGateGain);
      this.noiseGateGain.connect(this.micCompressor);
      this.micCompressor.connect(this.micLimiter);
      this.micLimiter.connect(this.audioDestination);

      // Mantém o grafo ativo em 100% dos navegadores (mesmo sem peers conectados) sem vazar som local
      const silentPull = this.audioContext.createGain();
      silentPull.gain.setValueAtTime(0, this.audioContext.currentTime);
      this.analyser.connect(silentPull);
      silentPull.connect(this.audioContext.destination);

      if (this.noiseSuppressionMode === 'rnnoise') {
        this._attachRnnoiseProcessorIfNeeded();
      }

      const processedTrack = this.audioDestination.stream.getAudioTracks()[0];
      if (processedTrack) {
        this.processedAudioTrack = processedTrack;
        this.processedAudioTrack.enabled = !this.userInfo.audioMuted;

        const activeTrack = this.getActiveOutgoingAudioTrack();
        if (this.localStream && activeTrack) {
          const oldTrack = this.localStream.getAudioTracks()[0];
          if (oldTrack && oldTrack !== activeTrack) {
            this.localStream.removeTrack(oldTrack);
          }
          if (!this.localStream.getAudioTracks().includes(activeTrack)) {
            this.localStream.addTrack(activeTrack);
          }
        }
        const voiceStream = activeTrack ? this.getVoiceSendStream(activeTrack) : null;

        // Atualiza a faixa nos peer senders WebRTC já conectados (Mesh e SFU)
        if (activeTrack) {
          if (this.isSfuMode) {
            this.syncSfuLocalAudioTrack(activeTrack).catch(() => {});
          }
          for (const [, peer] of this.peers.entries()) {
            if (peer.connection && peer.connection.connectionState !== 'closed') {
              const senders = peer.connection.getSenders();
              let audioSender = senders.find(s => s.track && s.track.kind === 'audio');
              if (!audioSender) {
                const audioTr = this.findAudioTransceiver(peer.connection);
                if (audioTr) audioSender = audioTr.sender;
              }
              if (audioSender) {
                audioSender.replaceTrack(activeTrack).catch(e => console.warn('[WebRTC] Erro ao substituir track no sender:', e));
                try { if (voiceStream && typeof audioSender.setStreams === 'function') audioSender.setStreams(voiceStream); } catch (e) {}
              }
            }
          }
        }
      }

      let wasSpeaking = false;
      let gateIsOpen = false;
      let lastSpokeTime = 0;
      let lastGateGainTarget = 1.0;
      let meterTick = 0;

      if (this.audioMeterInterval) clearInterval(this.audioMeterInterval);

      this.audioMeterInterval = setInterval(() => {
        meterTick++;
        if (this.hayfaPcMode && (meterTick % 2 !== 0)) return;
        const now = Date.now();

        if (!this.localStream || this.userInfo.audioMuted || !this.hasAudioDevice || this.userInfo.noAudioDevice) {
          gateIsOpen = false;
          if (wasSpeaking) {
            wasSpeaking = false;
            this.userInfo.isSpeaking = false;
            this.broadcastMetadata(false, { skipFirebase: true });
            this.onSpeakingState('local', false, 0);
            this.onNoiseGateState(false, 0, this.noiseGateThreshold);
          }
          if (this.noiseGateGain && this.audioContext && lastGateGainTarget !== 0.0) {
            lastGateGainTarget = 0.0;
            this.noiseGateGain.gain.setTargetAtTime(0.0, this.audioContext.currentTime, 0.02);
          }
          return;
        }

        this.analyser.getFloatTimeDomainData(timeData);
        let sumSquares = 0;
        for (let i = 0; i < timeData.length; i++) {
          const val = timeData[i];
          sumSquares += val * val;
        }
        const rms = Math.sqrt(sumSquares / timeData.length);
        const level = rms * 100; // Precisão contínua em ponto flutuante (0 a 100+)

        const isGateMode = this.noiseSuppressionMode === 'noisegate';
        const isRnnoise = this.noiseSuppressionMode === 'rnnoise';
        const isNone = this.noiseSuppressionMode === 'none';

        let openThreshold = 1.0;
        let closeThreshold = 0.45;
        let hangoverMs = 600;
        let voiceActive = false;

        if (isRnnoise && this.rnnoiseProcessor && !this.isBackgroundAudioMode) {
          const rnMetrics = this.rnnoiseProcessor.getMetrics();
          const rnRecentlyUpdated = (now - rnMetrics.updatedAt) < 400;
          if (rnRecentlyUpdated) {
            gateIsOpen = !!rnMetrics.gateOpen;
            voiceActive = gateIsOpen && level >= 0.35;
          } else {
            openThreshold = 1.2 + (this.noiseSuppressionAggressiveness / 100) * 3.0;
            closeThreshold = Math.max(0.4, openThreshold * 0.45);
            hangoverMs = Math.round(520 - (this.noiseSuppressionAggressiveness / 100) * 300);
            const activeThreshold = gateIsOpen ? closeThreshold : openThreshold;
            if (level >= activeThreshold) {
              lastSpokeTime = now;
              gateIsOpen = true;
            } else if (now - lastSpokeTime >= hangoverMs) {
              gateIsOpen = false;
            }
            voiceActive = gateIsOpen;
          }
        } else {
          if (isRnnoise) {
            // Fallback enquanto WASM inicializa ou em segundo plano
            const a = (this.noiseSuppressionAggressiveness || 40) / 100;
            openThreshold = 1.0 + a * 2.8;
            closeThreshold = Math.max(0.4, openThreshold * 0.45);
            hangoverMs = Math.round(520 - a * 300);
          } else if (isGateMode) {
            openThreshold = 0.6 + (this.noiseGateThreshold * 0.12);
            closeThreshold = Math.max(0.35, openThreshold * 0.42);
            hangoverMs = 850;
          }

          const activeThreshold = gateIsOpen ? closeThreshold : openThreshold;
          if (level >= activeThreshold) {
            lastSpokeTime = now;
            gateIsOpen = true;
          } else if (now - lastSpokeTime >= hangoverMs) {
            gateIsOpen = false;
          }
          voiceActive = isNone ? (level >= openThreshold || now - lastSpokeTime < 500) : gateIsOpen;
        }

        if (this.audioContext && this.noiseGateGain) {
          let nextGainTarget = 1.0;
          let nextTau = 0.012;
          if (isNone || this.isBackgroundAudioMode) {
            nextGainTarget = 1.0;
            nextTau = 0.012;
          } else if (isRnnoise && this.rnnoiseProcessor) {
            // Em RNNoise neural ativo, o próprio processador já aplica o portão VAD com envelope suave sem cliques
            nextGainTarget = 1.0;
            nextTau = 0.012;
          } else if (gateIsOpen) {
            nextGainTarget = 1.0;
            nextTau = 0.008;
          } else {
            nextGainTarget = isRnnoise && this.noiseSuppressionAggressiveness >= 45 ? 0.0 : 0.03;
            nextTau = 0.085;
          }
          if (nextGainTarget !== lastGateGainTarget) {
            lastGateGainTarget = nextGainTarget;
            this.noiseGateGain.gain.setTargetAtTime(nextGainTarget, this.audioContext.currentTime, nextTau);
          }
        }

        if (this.processedAudioTrack) {
          this.processedAudioTrack.enabled = !this.userInfo.audioMuted;
        }

        this.onNoiseGateState((isGateMode || isRnnoise) ? gateIsOpen : true, Math.round(level), openThreshold);

        if (voiceActive !== wasSpeaking) {
          wasSpeaking = voiceActive;
          this.userInfo.isSpeaking = voiceActive;
          this.broadcastMetadata(false, { skipFirebase: true });
          this.onSpeakingState('local', voiceActive, Math.round(level));
        }
      }, 50);
    } catch (err) {
      console.warn('[WebRTC] Não foi possível iniciar analisador de áudio:', err);
    }
  }

  /**
   * Altera o modo de supressão de ruído ('noisegate', 'none', 'rnnoise')
   */
  setNoiseSuppressionMode(mode) {
    this.noiseSuppressionMode = mode;
    const isRnnoise = mode === 'rnnoise';
    const isGate = mode === 'noisegate';
    const useEcho = mode !== 'none';
    const useBrowserAgc = isGate;
    const useBrowserNs = false;

    if (this.highpassFilter && this.audioContext) {
      this.highpassFilter.frequency.setTargetAtTime(this._getEffectiveHighpassFreq(), this.audioContext.currentTime, 0.02);
    }

    if (isRnnoise) {
      if (this.rnnoiseProcessor?.node) {
        this._rewireAudioChain();
      } else {
        this._attachRnnoiseProcessorIfNeeded();
      }
    } else {
      this._rewireAudioChain();
    }

    // Aplica constraints na trilha crua do hardware (rawAudioTrack), nunca na trilha processada do Web Audio
    const hardwareTrack = this.rawAudioTrack || this.localStream?.getAudioTracks()[0];
    if (hardwareTrack && typeof hardwareTrack.applyConstraints === 'function') {
      hardwareTrack.applyConstraints({
        noiseSuppression: useBrowserNs,
        echoCancellation: useEcho,
        autoGainControl: useBrowserAgc,
        googNoiseSuppression: useBrowserNs,
        googEchoCancellation: useEcho,
        googAutoGainControl: useBrowserAgc,
        googHighpassFilter: isRnnoise || isGate,
        googTypingNoiseDetection: false
      }).catch(() => {});
    }
    if (this.noiseWorkletNode) {
      try {
        this.noiseWorkletNode.port.postMessage({ mode });
      } catch (e) {}
    }
    return mode;
  }

  /**
   * Define o nível de agressividade do supressor neural RNNoise (10% a 100%)
   */
  setNoiseSuppressionAggressiveness(aggressiveness) {
    this.noiseSuppressionAggressiveness = Math.max(10, Math.min(100, Number(aggressiveness) || 40));
    if (this.highpassFilter && this.audioContext) {
      this.highpassFilter.frequency.setTargetAtTime(this._getEffectiveHighpassFreq(), this.audioContext.currentTime, 0.02);
    }
    return this.noiseSuppressionAggressiveness;
  }

  /**
   * Define o limiar de sensibilidade do Portão de Ruído (Noise Gate)
   */
  setNoiseGateThreshold(threshold) {
    this.noiseGateThreshold = Math.max(2, Math.min(50, Number(threshold) || 14));
    return this.noiseGateThreshold;
  }

  /**
   * Ajusta o ganho/amplificação do microfone em tempo real (50% a 300%)
   */
  setMicGain(gainPercent) {
    this.micGain = Math.max(50, Math.min(300, Number(gainPercent) || 160));
    if (this.micBoostGain && this.audioContext) {
      this.micBoostGain.gain.setTargetAtTime(this.micGain / 100, this.audioContext.currentTime, 0.02);
    }
    return this.micGain;
  }

  /**
   * Alterna dispositivo de áudio sem desconectar a chamada
   */
  async switchAudioDevice(deviceId) {
    this.selectedAudioDeviceId = deviceId;
    const effectiveDeviceId = await this.resolveAudioDeviceId(deviceId);
    const isRnnoise = this.noiseSuppressionMode === 'rnnoise';
    const isGate = this.noiseSuppressionMode === 'noisegate';
    const useEcho = this.noiseSuppressionMode !== 'none';
    const useBrowserAgc = isGate;
    const useBrowserNs = false;
    try {
      const newStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(effectiveDeviceId ? { deviceId: { exact: effectiveDeviceId } } : {}),
          echoCancellation: useEcho,
          noiseSuppression: useBrowserNs,
          autoGainControl: useBrowserAgc,
          googEchoCancellation: useEcho,
          googAutoGainControl: useBrowserAgc,
          googNoiseSuppression: useBrowserNs,
          googHighpassFilter: isRnnoise || isGate,
          googTypingNoiseDetection: false
        }
      });
      const newTrack = newStream.getAudioTracks()[0];
      newTrack.enabled = !this.userInfo.audioMuted;
      this.hasAudioDevice = true;
      this.userInfo.noAudioDevice = false;

      if (!this.localStream) {
        this.localStream = new MediaStream();
      }

      // Substitui na stream local e inicia analisador (que já atualiza os senders com processedAudioTrack)
      const oldTrack = this.localStream.getAudioTracks()[0];
      if (oldTrack) {
        this.localStream.removeTrack(oldTrack);
        try { oldTrack.stop(); } catch (e) {}
      }
      if (this.rawAudioTrack && this.rawAudioTrack !== oldTrack) {
        try { this.rawAudioTrack.stop(); } catch (e) {}
      }
      this.localStream.addTrack(newTrack);
      this.processedAudioTrack = null;
      const voiceStream = this.getVoiceSendStream(newTrack);
      this.setupAudioAnalyser(this.localStream);

      // Fallback se Web Audio API não criou processedAudioTrack
      if (!this.processedAudioTrack) {
        if (this.isSfuMode) {
          this.syncSfuLocalAudioTrack(newTrack).catch(() => {});
        }
        for (const [, peer] of this.peers.entries()) {
          if (!peer.connection || peer.connection.connectionState === 'closed') continue;
          const senders = peer.connection.getSenders();
          let audioSender = senders.find(s => s.track && s.track.kind === 'audio');
          if (!audioSender) {
            const audioTr = this.findAudioTransceiver(peer.connection);
            if (audioTr) audioSender = audioTr.sender;
          }
          if (audioSender) {
            await audioSender.replaceTrack(newTrack).catch(() => {});
            try { if (voiceStream && typeof audioSender.setStreams === 'function') audioSender.setStreams(voiceStream); } catch (e) {}
          }
        }
      }
      console.log('[WebRTC] Microfone alterado com sucesso:', deviceId);
      return true;
    } catch (err) {
      console.error('[WebRTC] Erro ao trocar microfone:', err);
      this._emitTelemetry('error', 'media', 'Erro ao trocar microfone', err?.message || String(err));
      return false;
    }
  }

  /**
   * Alterna dispositivo de vídeo (ex: Webcam normal para Câmera Virtual do OBS)
   */
  async switchVideoDevice(deviceId) {
    this.selectedVideoDeviceId = deviceId;
    try {
      const newStream = await this.getUserMediaWithTimeout({
        video: {
          ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'user' }),
          width: { ideal: 640, max: 1280 },
          height: { ideal: 480, max: 720 },
          frameRate: { ideal: 24, max: 30 }
        }
      }, 11000, 'Troca de câmera');
      const newTrack = newStream.getVideoTracks()[0];
      newTrack.enabled = !this.userInfo.videoOff;
      this.rawVideoTrack = newTrack;
      this.getRawVideoStream();

      if (this.isSfuMode && this.sfuPublishedTracks?.camera?.transceiver?.sender && this.userInfo.videoOff !== true) {
        await this.sfuPublishedTracks.camera.transceiver.sender.replaceTrack(newTrack).catch(() => {});
        try { if (this.localStream && typeof this.sfuPublishedTracks.camera.transceiver.sender.setStreams === 'function') this.sfuPublishedTracks.camera.transceiver.sender.setStreams(this.localStream); } catch (e) {}
      }

      const screenTracks = this.screenStream ? this.screenStream.getTracks() : [];
      for (const [peerId, peer] of this.peers.entries()) {
        if (!peer.connection || peer.connection.connectionState === 'closed') continue;
        const senders = peer.connection.getSenders();
        let videoSender = peer.cameraTransceiver?.sender || null;
        if (!videoSender || screenTracks.includes(videoSender.track)) {
          videoSender = senders.find(s => s.track && s.track.kind === 'video' && !screenTracks.includes(s.track));
        }
        if (videoSender) {
          await videoSender.replaceTrack(newTrack);
          try { if (this.localStream && typeof videoSender.setStreams === 'function') videoSender.setStreams(this.localStream); } catch (e) {}
        }
      }

      if (!this.localStream) this.localStream = new MediaStream();
      const oldTrack = this.localStream.getVideoTracks()[0];
      if (oldTrack && oldTrack !== newTrack) {
        this.localStream.removeTrack(oldTrack);
        try { oldTrack.stop(); } catch (e) {}
      }
      if (!this.localStream.getVideoTracks().includes(newTrack)) {
        this.localStream.addTrack(newTrack);
      }
      this.onLocalStreamReady(this.localStream, this.getRawVideoStream());
      console.log('[WebRTC] Câmera alterada com sucesso (suporte OBS):', deviceId);
      return true;
    } catch (err) {
      console.error('[WebRTC] Erro ao trocar câmera:', err);
      this._emitTelemetry('error', 'camera', 'Erro ao trocar câmera', `${err?.name || 'Error'}: ${err?.message || String(err)} (device=${deviceId || 'default'})`);
      if (typeof this.onCameraError === 'function') {
        try { this.onCameraError(err, 'switch'); } catch (e) {}
      }
      return false;
    }
  }

  /**
   * Define explicitamente o estado de áudio (ativado ou desativado)
   */
  setAudioEnabled(enabled) {
    if (this.isAdminMonitor) {
      this.userInfo.audioMuted = true;
      return true;
    }
    this.userInfo.audioMuted = !enabled;
    if (enabled && this.audioContext && this.audioContext.state === 'suspended') {
      this.audioContext.resume().catch(() => {});
    }
    const audioTrack = this.localStream?.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.enabled = !!enabled;
    }
    if (this.rawAudioTrack) {
      this.rawAudioTrack.enabled = !!enabled;
    }
    if (this.processedAudioTrack) {
      this.processedAudioTrack.enabled = !!enabled;
    }
    // Se estiver transmitindo tela com mixagem de áudio, controla ganho do microfone no mixer
    if (this.mixerMicGain) {
      this.mixerMicGain.gain.value = enabled ? 1.0 : 0.0;
    }
    this.broadcastMetadata();
    return this.userInfo.audioMuted;
  }

  /**
   * Muta ou desmuta microfone
   */
  toggleAudio(forceState = null) {
    if (this.isAdminMonitor) return true;
    const nextMuted = forceState !== null ? forceState : !this.userInfo.audioMuted;
    return this.setAudioEnabled(!nextMuted);
  }

  /**
   * Modo "Vivobook": reduz resolução/FPS da câmera e limita câmeras simultâneas em salas cheias
   * para economizar CPU/GPU em notebooks antigos e aplica limites imediatamente no WebRTC.
   */
  setHayfaPcMode(enabled) {
    this.hayfaPcMode = !!enabled;
    if (this.rawVideoTrack && typeof this.rawVideoTrack.applyConstraints === 'function') {
      const isVivobook = this.hayfaPcMode;
      const constraints = isVivobook
        ? { width: { ideal: 480, max: 480 }, height: { ideal: 360, max: 360 }, frameRate: { ideal: 15, max: 15 } }
        : { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } };
      this.rawVideoTrack.applyConstraints(constraints).catch(() => {});
    }
    this.applyQualityProfileToAllSenders(this.hayfaPcMode ? 'low' : (this.adaptiveProfile || 'balanced'));
    if (this.isSfuMode) {
      this.scheduleSfuSubscriptionSync(50);
    }
  }

  setStagedPeerId(peerId) {
    const next = peerId ? String(peerId) : null;
    if (this._stagedPeerId === next) return;
    this._stagedPeerId = next;
    if (this.isSfuMode && this.hayfaPcMode) {
      this.scheduleSfuSubscriptionSync(40);
    }
  }

  /**
   * Ativa/desativa a proteção automática de prioridade de áudio para internet lenta / PC fraco.
   */
  setAudioPriorityMode(enabled) {
    const next = !!enabled;
    this.audioPriorityMode = next;
    if (!next && this._autoAudioOnlyPaused) {
      this._autoAudioOnlyPaused = false;
      this._severeNetStrikes = 0;
      this._healthyNetStrikes = 0;
      if (this.isSfuMode) {
        this.scheduleSfuSubscriptionSync();
      } else if (this.peers) {
        for (const [peerId, peer] of this.peers.entries()) {
          if (!peer || !peer.connection || peer.connection.connectionState === 'closed') continue;
          this.applyVideoReceivePreference(peer.connection, peer);
          this.retryNegotiation(peerId, 'audio-priority-restored', false);
        }
      }
      try {
        this.onNetworkAudioPriorityChange({
          active: false,
          reason: 'disabled',
          metrics: this.adaptiveMetrics
        });
      } catch (e) {}
    }
    this.applyQualityProfileToAllSenders();
  }

  /**
   * Liga ou desliga câmera (adquire dispositivo sob demanda se estava desligada ao entrar)
   */
  async toggleVideo(forceState = null) {
    if (this.isAdminMonitor) {
      this.userInfo.videoOff = true;
      return true;
    }
    if (this._toggleVideoPromise) {
      try {
        return await this._toggleVideoPromise;
      } catch (e) {
        return this.userInfo.videoOff;
      }
    }
    const task = this._toggleVideoImpl(forceState);
    this._toggleVideoPromise = task;
    try {
      return await task;
    } finally {
      if (this._toggleVideoPromise === task) {
        this._toggleVideoPromise = null;
      }
    }
  }

  async _toggleVideoImpl(forceState = null) {
    let videoTrack = this.localStream?.getVideoTracks()[0];
    const wantVideoOn = forceState !== null ? !forceState : this.userInfo.videoOff;

    if (wantVideoOn) {
      if (!videoTrack || videoTrack.readyState === 'ended') {
        let camStream = null;
        let primaryErr = null;
        this._setCameraBreadcrumb('toggle', this.selectedVideoDeviceId);
        try {
          const tier = this.getRoomVideoAudienceTier();
          const crowdScale = tier.totalParticipants >= 8;
          const isHayfa = !!this.hayfaPcMode || crowdScale;
          const videoConstraints = this.selectedVideoDeviceId
            ? {
                deviceId: { ideal: this.selectedVideoDeviceId },
                width: isHayfa ? { ideal: 480, max: 480 } : { ideal: 640 },
                height: isHayfa ? { ideal: 360, max: 360 } : { ideal: 480 },
                frameRate: isHayfa ? { ideal: 15, max: 20 } : { ideal: 24 }
              }
            : {
                facingMode: 'user',
                width: isHayfa ? { ideal: 480, max: 480 } : { ideal: 640 },
                height: isHayfa ? { ideal: 360, max: 360 } : { ideal: 480 },
                frameRate: isHayfa ? { ideal: 15, max: 20 } : { ideal: 24 }
              };

          camStream = await this.getUserMediaWithTimeout({ video: videoConstraints, audio: false }, 8500, 'Captura de câmera');
        } catch (err) {
          primaryErr = err;
          console.warn('[WebRTC] Tentando fallback simples de câmera (video: true):', err);
          this._emitTelemetry(
            'warn',
            'camera',
            'Fallback de câmera acionado após falha nas restrições primárias',
            `${err?.name || 'Error'}: ${err?.message || String(err)} (device=${this.selectedVideoDeviceId || 'default'})`
          );
          try {
            camStream = await this.getUserMediaWithTimeout({ video: true, audio: false }, 7500, 'Fallback simples de câmera');
          } catch (fallbackErr) {
            console.warn('[WebRTC] Não foi possível ativar câmera sob demanda:', fallbackErr);
            this._emitTelemetry(
              'error',
              'camera',
              'Falha ao abrir câmera na chamada',
              `primário=${primaryErr?.name || ''}:${primaryErr?.message || ''}; fallback=${fallbackErr?.name || ''}:${fallbackErr?.message || fallbackErr} (device=${this.selectedVideoDeviceId || 'default'})`
            );
            this.userInfo.videoOff = true;
            this.broadcastMetadata();
            this.onLocalStreamReady(this.localStream, this.getRawVideoStream());
            if (typeof this.onCameraError === 'function') {
              try { this.onCameraError(fallbackErr, 'open'); } catch (e) {}
            }
            return true;
          }
        } finally {
          this._clearCameraBreadcrumb();
        }

        if (camStream) {
          videoTrack = camStream.getVideoTracks()[0];
          if (videoTrack) {
            const prevRaw = this.rawVideoTrack;
            this.rawVideoTrack = videoTrack;
            this.getRawVideoStream();
            if (!this.localStream) this.localStream = new MediaStream();
            const oldV = this.localStream.getVideoTracks()[0];
            if (oldV && oldV !== videoTrack) {
              this.localStream.removeTrack(oldV);
              try { oldV.stop(); } catch (e) {}
            }
            if (prevRaw && prevRaw !== videoTrack && prevRaw !== oldV) {
              try { prevRaw.stop(); } catch (e) {}
            }
            if (!this.localStream.getVideoTracks().includes(videoTrack)) {
              this.localStream.addTrack(videoTrack);
            }
          }
        }
      }

      if (videoTrack) {
        videoTrack.enabled = true;
        if (this.rawVideoTrack) this.rawVideoTrack.enabled = true;
        this.userInfo.videoOff = false;

        // Mostra o vídeo local imediatamente sem travar a interface aguardando resposta do SFU/rede
        this.onLocalStreamReady(this.localStream, this.getRawVideoStream());
        this.broadcastMetadata();

        if (this.isSfuMode) {
          try {
            await this.publishOrReplaceSfuTrack('camera', videoTrack, 'camera', this.localStream);
          } catch (sfuCamErr) {
            console.warn('[WebRTC][SFU] Erro ao publicar câmera no SFU:', sfuCamErr);
            this._emitTelemetry(
              'error',
              'camera',
              'Câmera abriu localmente, mas falhou ao publicar no SFU',
              `${sfuCamErr?.name || 'Error'}: ${sfuCamErr?.message || String(sfuCamErr)}`
            );
            if (typeof this.onCameraError === 'function') {
              try { this.onCameraError(sfuCamErr, 'publish'); } catch (e) {}
            }
          }
        } else {
          // Anexa ou substitui a faixa de câmera sem nunca tocar nos transceivers de transmissão de tela
          const screenTracks = this.screenStream ? this.screenStream.getTracks() : [];
          await Promise.allSettled(Array.from(this.peers.keys()).map(peerId =>
            this.enqueuePeerSignaling(peerId, async () => {
              const peer = this.peers.get(peerId);
              if (!peer || !peer.connection || peer.connection.connectionState === 'closed' || this._leftRoom) return;
              const pc = peer.connection;
              const senders = pc.getSenders();
              let videoSender = peer.cameraTransceiver?.sender || null;
              if (!videoSender || screenTracks.includes(videoSender.track)) {
                videoSender = senders.find(s => s.track && s.track.kind === 'video' && !screenTracks.includes(s.track));
              }

              if (!videoSender) {
                const transceivers = pc.getTransceivers();
                const vt = transceivers.find(t =>
                  t !== peer.screenVideoTransceiver &&
                  (!t.sender?.track || (t.sender.track.kind === 'video' && !screenTracks.includes(t.sender.track))) &&
                  (t.receiver?.track?.kind === 'video' || !t.receiver?.track)
                );
                if (vt && vt.sender) {
                  await vt.sender.replaceTrack(videoTrack);
                  try { if (this.localStream && typeof vt.sender.setStreams === 'function') vt.sender.setStreams(this.localStream); } catch (e) {}
                  vt.direction = this.audioOnlyDataSaver ? 'sendonly' : 'sendrecv';
                  peer.cameraTransceiver = vt;
                  videoSender = vt.sender;
                } else {
                  try {
                    videoSender = pc.addTrack(videoTrack, this.localStream);
                    const foundTr = pc.getTransceivers().find(t => t.sender === videoSender);
                    if (foundTr) peer.cameraTransceiver = foundTr;
                  } catch (e) {
                    console.warn('[WebRTC] Erro ao adicionar faixa de vídeo à conexão:', e);
                  }
                }
              } else {
                await videoSender.replaceTrack(videoTrack);
                try { if (this.localStream && typeof videoSender.setStreams === 'function') videoSender.setStreams(this.localStream); } catch (e) {}
                const targetCamDir = this.audioOnlyDataSaver ? 'sendonly' : 'sendrecv';
                if (peer.cameraTransceiver && peer.cameraTransceiver.direction !== targetCamDir) {
                  peer.cameraTransceiver.direction = targetCamDir;
                }
              }

              if (pc.signalingState !== 'stable') {
                setTimeout(() => this.retryNegotiation(peerId, 'cam-toggle', false), 600);
                return;
              }
              peer.makingOffer = true;
              try {
                const offer = await pc.createOffer();
                await pc.setLocalDescription(offer);
                await this.sendSignal(peerId, {
                  type: 'offer',
                  isCamToggle: true,
                  videoOff: false,
                  sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }
                });
              } catch (renegErr) {
                console.warn('[WebRTC] Erro ao renegociar offer de vídeo:', renegErr);
              } finally {
                peer.makingOffer = false;
              }
            })
          ));
        }
      }
    } else {
      // Desligar câmera
      this.userInfo.videoOff = true;
      if (videoTrack) {
        videoTrack.enabled = false;
      }
      if (this.rawVideoTrack) {
        this.rawVideoTrack.enabled = false;
      }
      if (this.isSfuMode && this.sfuPublishedTracks?.camera?.transceiver?.sender) {
        this.sfuPublishedTracks.camera.transceiver.sender.replaceTrack(null).catch(() => {});
      }
      for (const peerId of this.peers.keys()) {
        this.sendSignal(peerId, {
          type: 'cam-state',
          videoOff: true
        });
      }
    }

    this.broadcastMetadata();
    this.onLocalStreamReady(this.localStream, this.getRawVideoStream());
    return this.userInfo.videoOff;
  }

  /**
   * Substitui dinamicamente a faixa de vídeo transmitida aos peers (filtros, desfoque de fundo, cenários de RPG)
   */
  async updateFilteredVideoTrack(newTrack) {
    if (!this.localStream || !newTrack) return;
    const currentVideoTrack = this.localStream.getVideoTracks()[0];
    if (currentVideoTrack === newTrack) return;

    if (currentVideoTrack) {
      this.localStream.removeTrack(currentVideoTrack);
    }
    this.localStream.addTrack(newTrack);

    if (this.isSfuMode && this.sfuPublishedTracks?.camera?.transceiver?.sender && this.userInfo.videoOff !== true) {
      try {
        await this.sfuPublishedTracks.camera.transceiver.sender.replaceTrack(newTrack);
        if (this.localStream && typeof this.sfuPublishedTracks.camera.transceiver.sender.setStreams === 'function') {
          this.sfuPublishedTracks.camera.transceiver.sender.setStreams(this.localStream);
        }
      } catch (e) {}
    }

    const screenTracks = this.screenStream ? this.screenStream.getTracks() : [];
    for (const peer of this.peers.values()) {
      const pc = peer.connection;
      if (!pc) continue;
      const senders = pc.getSenders();
      let videoSender = peer.cameraTransceiver?.sender || null;
      if (!videoSender || screenTracks.includes(videoSender.track)) {
        videoSender = senders.find(s => s.track && s.track.kind === 'video' && !screenTracks.includes(s.track));
      }
      if (videoSender) {
        try {
          await videoSender.replaceTrack(newTrack);
          try { if (this.localStream && typeof videoSender.setStreams === 'function') videoSender.setStreams(this.localStream); } catch (e) {}
        } catch (e) {
          console.warn('[WebRTC] Erro ao substituir track no sender:', e);
        }
      }
    }
  }

  /**
   * Garante que as faixas da transmissão de tela sejam anexadas em transceivers sendonly dedicados,
   * nunca reutilizando o slot reservado da câmera (evita tela preta ao abrir câmera/transmissão).
   */
  ensureScreenTracksAttached(peerObj) {
    if (this.isAdminMonitor || this.isObserver) return false;
    if (!this.isScreenSharing || !this.screenStream || !peerObj || !peerObj.connection) return false;
    const pc = peerObj.connection;
    if (pc.connectionState === 'closed') return false;
    const senders = pc.getSenders();
    let changed = false;
    for (const track of this.screenStream.getTracks()) {
      if (!senders.some(s => s.track && s.track.id === track.id)) {
        try {
          const tr = pc.addTransceiver(track, { direction: 'sendonly', streams: [this.screenStream] });
          if (track.kind === 'video') peerObj.screenVideoTransceiver = tr;
          if (track.kind === 'audio') peerObj.screenAudioTransceiver = tr;
          changed = true;
        } catch (err) {
          try {
            pc.addTrack(track, this.screenStream);
            changed = true;
          } catch (err2) {
            console.warn('[WebRTC] Erro ao anexar faixa de tela ao peer:', err2);
          }
        }
      }
    }
    return changed;
  }

  /**
   * Inicia compartilhamento de tela ou janela de aplicativo com opções completas de áudio e resolução
   */
  async startScreenShare(options = {}) {
    if (this.isAdminMonitor || this.isObserver) return false;
    if (this._startScreenSharePromise) {
      return this._startScreenSharePromise;
    }

    const withCaptureTimeout = (promise, ms, label) => {
      let timer = null;
      let timedOut = false;
      return Promise.race([
        promise.then((res) => {
          if (timer) clearTimeout(timer);
          if (timedOut && res && typeof res.getTracks === 'function') {
            try { res.getTracks().forEach(t => t.stop()); } catch (e) {}
          }
          return res;
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`Tempo esgotado ao capturar ${label}. Tente escolher a tela inteira.`));
          }, ms);
        })
      ]);
    };

    this._startScreenSharePromise = (async () => {
    this.lastScreenShareError = null;
    const {
      sourceId = null,
      sourceType = 'screen', // 'screen' (tela inteira) ou 'window' (janela de aplicativo)
      includeAudio = true,   // transmitir áudio do sistema/aplicativo
      includeMic = true,     // manter microfone ativo junto com a transmissão
      frameRate = 30,
      width = 1920,
      height = 1080,
      title = ''
    } = options;

    let stream = null;
    try {
      let appAudioOk = false;

      // Se executando no Electron e o usuário escolheu uma fonte específica pelo ID do desktopCapturer
      if (sourceId && window.electronAPI) {
        const isScreen = String(sourceId).startsWith('screen:') || sourceType === 'screen';
        const hasNativeAppAudio = typeof window.electronAPI.startAppAudio === 'function';

        // Comunica ao processo principal do Electron qual fonte foi selecionada no modal
        if (typeof window.electronAPI.setSelectedSourceId === 'function') {
          window.electronAPI.setSelectedSourceId(sourceId);
        }

        // 1. Captura o VÍDEO primeiro via getDisplayMedia (com timeout anti-travamento, evitando rodar WASAPI/PowerShell em paralelo)
        try {
          const displayOpts = {
            video: {
              width: { ideal: width, max: 1920 },
              height: { ideal: height, max: 1080 },
              frameRate: { ideal: frameRate, max: 60 }
            },
            audio: (includeAudio && !hasNativeAppAudio && isScreen) ? { suppressLocalAudioPlayback: true } : false
          };
          stream = await withCaptureTimeout(navigator.mediaDevices.getDisplayMedia(displayOpts), 9000, 'tela (getDisplayMedia)');
        } catch (displayMediaErr) {
          console.warn('[WebRTC] getDisplayMedia via Electron falhou, tentando método getUserMedia:', displayMediaErr);
          if (!stream) {
            try {
              stream = await withCaptureTimeout(navigator.mediaDevices.getDisplayMedia({
                video: {
                  width: { ideal: width, max: 1920 },
                  height: { ideal: height, max: 1080 },
                  frameRate: { ideal: frameRate, max: 60 }
                },
                audio: false
              }), 8000, 'vídeo da tela');
            } catch (videoOnlyDisplayErr) {}
          }
        }

        // 2. Se getDisplayMedia não retornou stream, tenta o método getUserMedia clássico do desktopCapturer (com timeout)
        if (!stream) {
          try {
            stream = await withCaptureTimeout(navigator.mediaDevices.getUserMedia({
              audio: false,
              video: {
                mandatory: {
                  chromeMediaSource: 'desktop',
                  chromeMediaSourceId: sourceId
                },
                optional: [
                  { maxWidth: width },
                  { maxHeight: height },
                  { maxFrameRate: frameRate }
                ]
              }
            }), 8000, 'fonte selecionada');
          } catch (winErr) {
            console.warn('[WebRTC] getUserMedia falhou para fonte, tentando seletor padrão:', winErr);
            stream = await withCaptureTimeout(navigator.mediaDevices.getDisplayMedia({
              video: true,
              audio: false
            }), 8000, 'seletor de tela');
          }
        }

        // 3. Somente APÓS o vídeo estar garantido, inicia o áudio isolado via loopback-capture (no Windows, nunca cai no loopback do desktop sem exclusão do Sussurro)
        const isWindowsPlatform = !!(window.electronAPI.platform === 'win32' || (typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent || '')));
        if (includeAudio && stream) {
          if (hasNativeAppAudio) {
            appAudioOk = await this.startAppAudio(sourceId).catch(() => false);
          }
          if (!appAudioOk && isScreen && stream.getAudioTracks().length === 0) {
            if (isWindowsPlatform && hasNativeAppAudio) {
              console.warn('[WebRTC] Captura isolada de áudio de janela/tela indisponível; omitindo áudio para evitar eco do Sussurro.');
              try {
                if (typeof showLayoutNotification === 'function') {
                  showLayoutNotification('⚠️ Áudio da transmissão desativado neste momento para evitar capturar o som do Sussurro.', 5000);
                }
              } catch (e) {}
            } else {
              try {
                const audioFallbackStream = await withCaptureTimeout(navigator.mediaDevices.getUserMedia({
                  audio: {
                    mandatory: {
                      chromeMediaSource: 'desktop'
                    }
                  },
                  video: false
                }), 4000, 'áudio do sistema');
                const fallbackTrack = audioFallbackStream?.getAudioTracks?.()[0];
                if (fallbackTrack) {
                  stream.addTrack(fallbackTrack);
                }
              } catch (audioErr) {
                console.warn('[WebRTC] Captura de áudio fallback no Electron indisponível:', audioErr);
              }
            }
          }
        }
      } else {
        // Padrão navegador WebRTC (getDisplayMedia)
        const displayMediaConstraints = {
          video: {
            width: { ideal: width, max: 1920 },
            height: { ideal: height, max: 1080 },
            frameRate: { ideal: frameRate, max: 60 }
          },
          audio: includeAudio ? {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 2,
            suppressLocalAudioPlayback: false
          } : false,
          systemAudio: includeAudio ? 'include' : 'exclude',
          selfBrowserSurface: 'exclude',
          surfaceSwitching: 'include'
        };

        try {
          stream = await navigator.mediaDevices.getDisplayMedia(displayMediaConstraints);
        } catch (firstErr) {
          if (firstErr.name === 'NotAllowedError') {
            throw firstErr;
          }
          console.warn('[WebRTC] Tentando getDisplayMedia com constraints padrão:', firstErr);
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: includeAudio ? true : false
          });
        }
      }

      // Junta a faixa de áudio do aplicativo (se capturamos por app) ao stream de tela
      if (appAudioOk && this.appAudio && this.appAudio.track && stream.getAudioTracks().length === 0) {
        try { stream.addTrack(this.appAudio.track); } catch (e) {}
      }

      this.screenStream = stream;
      this.screenStreamId = stream.id;
      const screenVideoTrack = stream.getVideoTracks()[0];
      let screenAudioTrack = stream.getAudioTracks()[0] || null;

      if (!screenVideoTrack) {
        throw new Error('Nenhuma faixa de vídeo encontrada na transmissão de tela.');
      }
      try {
        screenVideoTrack.contentHint = 'detail';
      } catch (e) {}

      if (screenAudioTrack) {
        screenAudioTrack.enabled = true;
        try {
          screenAudioTrack.contentHint = 'music';
        } catch (e) {}
        console.log('[WebRTC] Áudio de tela capturado com sucesso:', screenAudioTrack.label);
      } else {
        console.warn('[WebRTC] Nenhuma faixa de áudio de sistema/guia fornecida.');
      }

      if (this.isSfuMode) {
        const sfuPubRes = await this.syncSfuScreenTracks(screenVideoTrack, screenAudioTrack);
        if (sfuPubRes && sfuPubRes.audioDropped && screenAudioTrack) {
          try { stream.removeTrack(screenAudioTrack); screenAudioTrack.stop(); } catch (e) {}
          screenAudioTrack = null;
        }
      }

      this.hasScreenAudio = !!screenAudioTrack;
      this.isScreenSharing = true;
      this.userInfo.isScreenSharing = true;
      this.userInfo.hasScreenAudio = !!screenAudioTrack;
      this.userInfo.screenStreamId = stream.id;
      this.userInfo.screenShareTitle = title || (sourceType === 'window' ? 'Janela de Aplicativo' : 'Tela Inteira');

      if (this.isSfuMode) {
        this.broadcastMetadata();
      } else {
        // 1. Notifica todos os participantes imediatamente antes de enviar as ofertas
        this.broadcastMetadata();

        // 2. Adiciona faixas de tela aos peers conectados em transceivers próprios e renegocia com identificação explícita
        await Promise.allSettled(Array.from(this.peers.keys()).map(peerId =>
          this.enqueuePeerSignaling(peerId, async () => {
            const peer = this.peers.get(peerId);
            if (!peer || !peer.connection || peer.connection.connectionState === 'closed' || this._leftRoom) return;
            const pc = peer.connection;
            try {
              this.ensureScreenTracksAttached(peer);
              this.applyQualityProfileToConnection(pc, peer.adaptiveProfile || 'balanced');
              if (pc.signalingState !== 'stable') {
                setTimeout(() => this.retryNegotiation(peerId, 'screen-start', false), 600);
                return;
              }
              peer.makingOffer = true;
              try {
                const offer = await pc.createOffer();
                await pc.setLocalDescription(offer);
                await this.sendSignal(peerId, {
                  type: 'offer',
                  isScreenShareOffer: true,
                  screenStreamId: stream.id,
                  screenTrackId: screenVideoTrack.id,
                  hasScreenAudio: !!screenAudioTrack,
                  sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }
                });
              } finally {
                peer.makingOffer = false;
              }
            } catch (renegErr) {
              console.warn('[WebRTC] Erro ao adicionar faixas/renegociar tela:', renegErr);
            }
          })
        ));
      }

      if (typeof this.onLocalScreenStreamReady === 'function') {
        this.onLocalScreenStreamReady(this.screenStream);
      }

      // Tratamento quando o usuário encerra o compartilhamento pela barra flutuante do sistema/navegador
      screenVideoTrack.onended = () => {
        if (this.isScreenSharing) {
          this.stopScreenShare();
        }
      };

      return true;
    } catch (err) {
      this.lastScreenShareError = err || new Error('Falha ao compartilhar tela');
      console.error('[WebRTC] Erro ao iniciar compartilhamento de tela:', err);
      this._emitTelemetry('error', 'media', 'Erro ao compartilhar tela', `${err?.name || 'Error'}: ${err?.message || String(err)}`, true);
      if (stream) {
        try { stream.getTracks().forEach(t => t.stop()); } catch (e) {}
      }
      if (this.screenStream && this.screenStream !== stream) {
        try { this.screenStream.getTracks().forEach(t => t.stop()); } catch (e) {}
      }
      this.screenStream = null;
      this.screenStreamId = null;
      this.isScreenSharing = false;
      this.hasScreenAudio = false;
      if (this.userInfo) {
        this.userInfo.isScreenSharing = false;
        this.userInfo.hasScreenAudio = false;
        this.userInfo.screenShareTitle = '';
        this.userInfo.screenStreamId = null;
      }
      this.teardownAppAudio();
      if (typeof showLayoutNotification === 'function') {
        showLayoutNotification('Erro ao iniciar transmissão: ' + (err.message || 'Permissão negada ou não suportada'), 5500);
      }
      return false;
    } finally {
      this._startScreenSharePromise = null;
    }
    })();

    return this._startScreenSharePromise;
  }

  /**
   * Encerra a transmissão de tela e restaura a webcam e o microfone originais
   */
  /**
   * Captura o áudio de UM aplicativo (Windows) via processo principal do Electron e o transforma
   * numa faixa de áudio (MediaStreamTrack) pronta para enviar na chamada.
   */
  async startAppAudio(sourceId) {
    this.teardownAppAudio();
    const api = window.electronAPI;
    if (!api || typeof api.startAppAudio !== 'function' || typeof api.onAppAudioChunk !== 'function') return false;
    try {
      let timedOut = false;
      const res = await Promise.race([
        api.startAppAudio(sourceId),
        new Promise((resolve) => setTimeout(() => {
          timedOut = true;
          try { if (typeof api.stopAppAudio === 'function') api.stopAppAudio(); } catch (e) {}
          resolve({ ok: false, reason: 'timeout' });
        }, 5000))
      ]);
      if (timedOut || !res || !res.ok) {
        console.log('[WebRTC] Áudio por aplicativo indisponível:', res && res.reason);
        return false;
      }
      const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }
      const workletCode = `
        class AppAudioProcessor extends AudioWorkletProcessor {
          constructor() {
            super();
            this.queue = [];
            this.offset = 0;
            this.queued = 0;
            this.port.onmessage = (e) => {
              this.queue.push(e.data);
              this.queued += e.data.length / 2;
              // Mantém no máximo ~1s de áudio acumulado (descarta o mais antigo)
              while (this.queued > 48000 && this.queue.length > 1) {
                const d = this.queue.shift();
                this.queued -= (d.length / 2) - (this.offset / 2);
                this.offset = 0;
              }
            };
          }
          process(inputs, outputs) {
            const out = outputs[0];
            const L = out[0], R = out[1] || out[0];
            for (let i = 0; i < L.length; i++) {
              if (!this.queue.length) { L[i] = 0; R[i] = 0; continue; }
              const cur = this.queue[0];
              L[i] = cur[this.offset];
              R[i] = cur[this.offset + 1];
              this.offset += 2;
              this.queued -= 1;
              if (this.offset >= cur.length) { this.queue.shift(); this.offset = 0; }
            }
            return true;
          }
        }
        registerProcessor('app-audio-processor', AppAudioProcessor);
      `;
      const url = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      const node = new AudioWorkletNode(ctx, 'app-audio-processor', { numberOfInputs: 0, outputChannelCount: [2] });
      const dest = ctx.createMediaStreamDestination();
      node.connect(dest);
      const unsubscribe = api.onAppAudioChunk((chunk) => {
        try {
          const bytes = new Uint8Array(chunk);          // cópia alinhada
          const ints = new Int16Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 2));
          const floats = new Float32Array(ints.length);
          for (let i = 0; i < ints.length; i++) floats[i] = ints[i] / 32768;
          node.port.postMessage(floats, [floats.buffer]);
        } catch (e) {}
      });
      const track = dest.stream.getAudioTracks()[0];
      if (track) {
        try { track.contentHint = 'music'; } catch (e) {}
      }
      this.appAudio = { ctx, node, unsubscribe, track };
      console.log(`[WebRTC] Áudio de captura nativo ativo (${res.mode || 'app'}, PID ${res.pid})`);
      return !!track;
    } catch (err) {
      console.warn('[WebRTC] Falha no áudio por aplicativo, usando áudio do sistema:', err);
      this.teardownAppAudio();
      return false;
    }
  }

  teardownAppAudio() {
    const a = this.appAudio;
    this.appAudio = null;
    try { if (window.electronAPI && window.electronAPI.stopAppAudio) window.electronAPI.stopAppAudio(); } catch (e) {}
    if (!a) return;
    try { a.unsubscribe && a.unsubscribe(); } catch (e) {}
    try { a.track && a.track.stop(); } catch (e) {}
    try { a.node && a.node.disconnect(); } catch (e) {}
    try { a.ctx && a.ctx.close(); } catch (e) {}
  }

  async stopScreenShare() {
    if (!this.isScreenSharing) return false;
    this.teardownAppAudio();

    this.isScreenSharing = false;
    this.hasScreenAudio = false;
    this.userInfo.isScreenSharing = false;
    this.userInfo.hasScreenAudio = false;
    this.userInfo.screenShareTitle = '';
    this.userInfo.screenStreamId = null;

    // 1. Envia sinal explícito para TODOS os peers encerrarem a visualização da tela imediatamente (sem congelar)
    for (const [peerId, peer] of this.peers.entries()) {
      this.sendSignal(peerId, { type: 'screen-share-ended' });
      if (peer.dataChannel && peer.dataChannel.readyState === 'open') {
        try {
          peer.dataChannel.send(JSON.stringify({ type: 'screen-share-ended', fromPeerId: this.myPeerId }));
        } catch (e) {}
      }
    }

    // 2. Encerra faixas da tela local e remove do SFU ou dos RTCPeerConnections Mesh
    if (this.screenStream) {
      const screenTracks = this.screenStream.getTracks();
      if (this.isSfuMode) {
        await this.sfuUnpublishTracks(['screenVideo', 'screenAudio']).catch(() => {});
      } else {
        await Promise.allSettled(Array.from(this.peers.keys()).map(peerId =>
          this.enqueuePeerSignaling(peerId, async () => {
            const peer = this.peers.get(peerId);
            if (!peer || !peer.connection || peer.connection.connectionState === 'closed' || this._leftRoom) return;
            const pc = peer.connection;
            const senders = pc.getSenders();
            const transceivers = pc.getTransceivers();
            let removedAny = false;
            for (const track of screenTracks) {
              const sender = senders.find(s => s.track === track);
              if (sender) {
                try {
                  const tr = transceivers.find(t => t.sender === sender);
                  pc.removeTrack(sender);
                  if (tr && tr !== peer.cameraTransceiver && tr !== peer.voiceTransceiver) {
                    try { tr.direction = 'inactive'; } catch (e) {}
                  }
                  removedAny = true;
                } catch (e) {}
              }
            }
            peer.screenVideoTransceiver = null;
            peer.screenAudioTransceiver = null;
            if (removedAny) {
              if (pc.signalingState !== 'stable') {
                setTimeout(() => this.retryNegotiation(peerId, 'screen-stop', false), 600);
                return;
              }
              peer.makingOffer = true;
              try {
                const offer = await pc.createOffer();
                await pc.setLocalDescription(offer);
                await this.sendSignal(peerId, {
                  type: 'offer',
                  sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }
                });
              } catch (renegErr) {
                console.warn('[WebRTC] Erro ao renegociar offer após parar tela:', renegErr);
              } finally {
                peer.makingOffer = false;
              }
            }
          })
        ));
      }
      screenTracks.forEach(t => t.stop());
      this.screenStream = null;
    }

    this.broadcastMetadata();

    if (typeof this.onScreenShareEnded === 'function') {
      this.onScreenShareEnded();
    }
    return true;
  }

  /**
   * Alterna estado de compartilhamento de tela
   */
  async toggleScreenShare(options = null) {
    if (this.isScreenSharing) {
      await this.stopScreenShare();
      return false;
    } else {
      return await this.startScreenShare(options || {});
    }
  }

  /**
   * Conecta a uma sala de RPG (inicia sinalização)
   */
  async joinRoom(roomId, userInfo = {}) {
    this._leftRoom = false;
    this.roomId = roomId.trim().toLowerCase().replace(/[\.#$\[\]\/]/g, '-').replace(/\s+/g, '-');
    this.userInfo = { ...this.userInfo, ...userInfo };

    // Garante captura local antes de conectar (sem câmera por padrão)
    if (!this.localStream) {
      await this.startLocalMedia(null, null, false);
    }
    this.getVoiceSendStream(this.getActiveOutgoingAudioTrack());

    // Tenta ativar Cloudflare Realtime SFU se configurado no Admin Panel / Servidor; senão segue Mesh normalmente
    this.isSfuMode = false;
    this.sfuEndpoint = null;
    this.sfuSource = null;
    try {
      const sfuRes = await resolveActiveSfuEndpoint();
      if (sfuRes && sfuRes.enabled && sfuRes.endpoint && !this._leftRoom) {
        this.isSfuMode = true;
        this.sfuEndpoint = sfuRes.endpoint;
        this.sfuSource = sfuRes.source || 'worker';
        await this.initSfuConnection();
        console.log(`[WebRTC][SFU] Conectado ao Cloudflare Realtime SFU (${this.sfuSource}, session=${this.sfuSessionId}).`);
      }
    } catch (sfuErr) {
      console.warn('[WebRTC][SFU] Falha ao iniciar Cloudflare SFU; revertendo para WebRTC Mesh:', sfuErr?.message || sfuErr);
      this._emitTelemetry('warn', 'sfu', 'Falha ao conectar ao Cloudflare SFU (fallback Mesh)', sfuErr?.message || String(sfuErr));
      await this.closeSfuConnection(true).catch(() => {});
      this.isSfuMode = false;
      this.sfuEndpoint = null;
      this.sfuSource = null;
    }

    // Inicia monitoramento adaptativo de rede e hardware em segundo plano
    this.startAdaptiveNetworkMonitor();

    // 1. Tenta Firebase Realtime Database primeiro (com 1 retentativa automática caso a rede/CDN esteja iniciando)
    let firebaseFallbackReason = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { db, isConfigured, error } = await initFirebase();
        if (isConfigured && db !== null) {
          this.isFirebaseMode = true;
          this.firebaseDb = db;
          console.log(`[WebRTC] Entrando na sala '${this.roomId}' via Firebase Realtime Database${this.isSfuMode ? ' + Cloudflare SFU' : ''}.`);
          this.onStatusChange({
            type: 'signaling',
            mode: 'firebase',
            sfu: this.isSfuMode,
            status: this.isSfuMode ? 'Cloudflare SFU Conectado' : 'Firebase Conectado'
          });
          await this.setupFirebaseSignaling();
          this.setupBroadcastSignaling(true);
          return;
        }
        firebaseFallbackReason = error || 'Firebase não carregado';
      } catch (err) {
        firebaseFallbackReason = err?.message || 'Erro de rede no Firebase';
        console.warn(`[WebRTC] Falha ao conectar no Firebase (tentativa ${attempt + 1}/2):`, err);
      }
      if (attempt === 0 && !this._leftRoom) {
        await new Promise(r => setTimeout(r, 600));
      }
    }

    // 2. Verifica se o Servidor Central de Sinalização está disponível (porta 3000 / mesma origem)
    let isServerAvailable = false;
    if (window.location.protocol !== 'file:') {
      try {
        const resp = await fetch('/api/health');
        if (resp.ok) {
          isServerAvailable = true;
        }
      } catch (e) {
        isServerAvailable = false;
      }
    }

    if (isServerAvailable) {
      this.isServerSignalingMode = true;
      console.log(`[WebRTC] Entrando na sala '${this.roomId}' via Servidor Central de Sinalização${this.isSfuMode ? ' + Cloudflare SFU' : ''}.`);
      this.onStatusChange({ 
        type: 'signaling', 
        mode: 'server',
        sfu: this.isSfuMode,
        status: this.isSfuMode ? 'Cloudflare SFU Conectado' : 'Servidor Conectado' 
      });
      await this.setupServerSignaling();
      // Inicia BroadcastChannel simultaneamente para sincronização ultra-rápida entre abas locais
      this.setupBroadcastSignaling(true);
      return;
    }

    // 3. Fallback para BroadcastChannel local
    console.warn(`[WebRTC] Usando BroadcastChannel local isolado (${firebaseFallbackReason || 'sem servidor'}).`);
    this._emitTelemetry('warn', 'network', 'Sem sinalização Firebase/Servidor (Modo Local Mesh)', firebaseFallbackReason || 'fallback');
    this.onStatusChange({ 
      type: 'signaling', 
      mode: 'local_broadcast',
      sfu: this.isSfuMode,
      status: 'Modo Local Mesh',
      fallbackReason: firebaseFallbackReason
    });
    this.setupBroadcastSignaling(false);
  }

  /**
   * Configuração de Sinalização via Servidor Central de Sinalização (Express + SSE)
   */
  async setupServerSignaling() {
    try {
      // 1. Registra entrada na sala e obtém participantes já conectados
      const joinResp = await fetch(`/api/rooms/${this.roomId}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          peerId: this.myPeerId,
          userInfo: this.userInfo,
          isPrivate: !!this.isPrivate
        })
      });

      if (!joinResp.ok) {
        const errData = await joinResp.json().catch(() => ({}));
        if (errData.error === 'VERSION_MISMATCH') {
          console.warn('[WebRTC] Erro de versão incompatível:', errData);
          if (typeof this.onVersionMismatch === 'function') {
            this.onVersionMismatch({
              yourVersion: errData.yourVersion || this.appVersion,
              requiredVersion: errData.requiredVersion || 'Outra Versão'
            });
          }
          throw new Error(`VERSION_MISMATCH:${errData.yourVersion}:${errData.requiredVersion}`);
        }
      }

      if (joinResp.ok) {
        const joinData = await joinResp.json();
        if (typeof joinData.isPrivate === 'boolean') {
          this.isPrivate = joinData.isPrivate;
          this.userInfo.roomPrivate = this.isPrivate;
          this.onRoomPrivacyChanged(this.isPrivate);
        }
        if (joinData.diceBlockedForAll && typeof this.onDiceBlockedStateChange === 'function') {
          this.onDiceBlockedStateChange(true);
        }
        if (Array.isArray(joinData.peers)) {
          for (const peer of joinData.peers) {
            if (peer && peer.peerId && peer.peerId !== this.myPeerId) {
              this.handlePeerDiscovered(peer.peerId, peer.userInfo);
            }
          }
        }
      }

      // 2. Conecta ao fluxo contínuo de eventos Server-Sent Events (SSE)
      const sse = new EventSource(`/api/rooms/${this.roomId}/events?peerId=${this.myPeerId}`);
      this.serverEventSource = sse;

      sse.onmessage = async (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (!msg) return;

          switch (msg.type) {
            case 'peer-joined':
              if (msg.peerId !== this.myPeerId) {
                this.handlePeerDiscovered(msg.peerId, msg.userInfo);
              }
              break;

            case 'peer-left':
              if (msg.peerId !== this.myPeerId) {
                this.closePeer(msg.peerId);
              }
              break;

            case 'signal':
              if (msg.from !== this.myPeerId && msg.signal) {
                await this.handleIncomingSignal({ from: msg.from, ...msg.signal });
              }
              break;

            case 'peer-meta':
              if (msg.from !== this.myPeerId && msg.userInfo) {
                this.handlePeerMetaReceived(msg.from, msg.userInfo);
              }
              break;

            case 'rpg-action':
              if (msg.from !== this.myPeerId && msg.data) {
                this.handleIncomingRpgAction(msg.from, msg.data);
              }
              break;
          }
        } catch (e) {
          console.warn('[WebRTC] Erro ao processar evento SSE:', e);
        }
      };

      sse.onerror = (e) => {
        console.warn('[WebRTC] Canal SSE reconectando...');
      };

      // 3. Fallback Polling a cada 2 segundos para garantir entrega de sinais se SSE sofrer proxy buffering
      const pollInterval = setInterval(async () => {
        if (!this.roomId || !this.isServerSignalingMode) return;
        try {
          const pResp = await fetch(`/api/rooms/${this.roomId}/poll?peerId=${this.myPeerId}`);
          if (pResp.ok) {
            const pData = await pResp.json();
            if (Array.isArray(pData.signals)) {
              for (const sig of pData.signals) {
                if (sig.type === 'signal' && sig.from !== this.myPeerId && sig.signal) {
                  await this.handleIncomingSignal({ from: sig.from, ...sig.signal });
                } else if (sig.type === 'peer-joined' && sig.peerId !== this.myPeerId) {
                  this.handlePeerDiscovered(sig.peerId, sig.userInfo);
                } else if (sig.type === 'peer-left' && sig.peerId !== this.myPeerId) {
                  this.closePeer(sig.peerId);
                } else if (sig.type === 'peer-meta' && sig.from !== this.myPeerId) {
                  this.handlePeerMetaReceived(sig.from, sig.userInfo);
                } else if (sig.type === 'rpg-action' && sig.from !== this.myPeerId && sig.data) {
                  this.handleIncomingRpgAction(sig.from, sig.data);
                }
              }
            }
          }
        } catch (err) {}
      }, 2000);

      this.signalingCleanups.push(() => {
        clearInterval(pollInterval);
        if (this.serverEventSource) {
          this.serverEventSource.close();
          this.serverEventSource = null;
        }
        fetch(`/api/rooms/${this.roomId}/leave`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ peerId: this.myPeerId })
        }).catch(() => {});
      });

    } catch (err) {
      console.error('[WebRTC] Erro na inicialização do servidor de sinalização:', err);
    }
  }

  /**
   * Configuração de Sinalização via Firebase Realtime Database
   */
  async setupFirebaseSignaling() {
    const myPeerRef = ref(this.firebaseDb, `rooms/${this.roomId}/peers/${this.myPeerId}`);

    // Limpa imediatamente registros fantasmas de abas/janelas anteriores deste mesmo dispositivo que travaram/fecharam
    await this.cleanupCrashedLocalTabs();

    // Se a sala está vazia, limpa restos antigos e grava privacidade/permanência (meta) ANTES de registrar o peer.
    // Se já existem participantes, herda o estado privado/permanente da sala.
    const metaRef = ref(this.firebaseDb, `rooms/${this.roomId}/meta`);
    try {
      const [existingPeers, existingMeta] = await Promise.all([
        get(ref(this.firebaseDb, `rooms/${this.roomId}/peers`)),
        get(metaRef).catch(() => null)
      ]);
      const metaVal = existingMeta && existingMeta.exists() ? existingMeta.val() : null;
      const isPerm = !!(metaVal?.isPermanent || this.isPermanent);
      this.isPermanent = isPerm;
      if (metaVal && typeof metaVal === 'object') {
        try { this.onRoomMetaLoaded(metaVal); } catch (e) {}
      }

      if (!existingPeers.exists()) {
        if (this.isAdminMonitor) {
          // Admin entrando em sala vazia ou em transição não apaga chats nem altera meta da sala
          this.isPrivate = !!(metaVal && metaVal.isPrivate);
        } else {
          await remove(ref(this.firebaseDb, `rooms/${this.roomId}/chat`));
          await remove(ref(this.firebaseDb, `rooms/${this.roomId}/observerChat`));
          if (isPerm) {
            const preservedMeta = {
              ...(metaVal && typeof metaVal === 'object' ? metaVal : {}),
              isPermanent: true,
              isPrivate: metaVal && typeof metaVal.isPrivate === 'boolean' ? metaVal.isPrivate : !!this.isPrivate,
              updatedAt: Date.now()
            };
            this.isPrivate = !!preservedMeta.isPrivate;
            await set(metaRef, removeUndefined(preservedMeta)).catch(() => {});
            try { this.onRoomMetaLoaded(preservedMeta); } catch (e) {}
          } else {
            const nowTs = Date.now();
            const tempMeta = {
              isPrivate: !!this.isPrivate,
              ownerUid: this.userInfo.accountUid || null,
              ownerClientId: this.userInfo.clientOwnerId || null,
              createdAt: nowTs,
              updatedAt: nowTs
            };
            await set(metaRef, removeUndefined(tempMeta)).catch(() => {});
            try { this.onRoomMetaLoaded(tempMeta); } catch (e) {}
          }
        }
      } else {
        const peersObj = existingPeers.val() || {};
        const hasNonAdminPeers = Object.values(peersObj).some(p => p && !p.adminMonitor);
        const anyPrivatePeer = Object.values(peersObj).some(p => p && p.roomPrivate === true && !p.adminMonitor);
        if (metaVal?.isPrivate === true || anyPrivatePeer) {
          this.isPrivate = true;
          if (!this.isAdminMonitor && metaVal?.isPrivate !== true) {
            const nextMeta = {
              ...(metaVal && typeof metaVal === 'object' ? metaVal : {}),
              isPrivate: true,
              updatedAt: Date.now()
            };
            await set(metaRef, removeUndefined(nextMeta)).catch(() => {});
          }
        } else {
          this.isPrivate = false;
        }
        if (!this.isAdminMonitor && !isPerm && !hasNonAdminPeers && (!metaVal || (!metaVal.ownerUid && !metaVal.ownerClientId))) {
          const nowTs = Date.now();
          const claimedTempMeta = {
            ...(metaVal && typeof metaVal === 'object' ? metaVal : {}),
            isPrivate: !!this.isPrivate,
            ownerUid: this.userInfo.accountUid || null,
            ownerClientId: this.userInfo.clientOwnerId || null,
            createdAt: metaVal?.createdAt || nowTs,
            updatedAt: nowTs
          };
          await set(metaRef, removeUndefined(claimedTempMeta)).catch(() => {});
          try { this.onRoomMetaLoaded(claimedTempMeta); } catch (e) {}
        }
      }
    } catch (e) {}

    this.userInfo.roomPrivate = !!this.isPrivate;
    this.onRoomPrivacyChanged(!!this.isPrivate);

    // Registra presença local
    const now = Date.now();
    this.userInfo.joinedAt = now;
    this._hbSeq = 1;
    this._lastRtdbMetaWriteAt = now;
    const mySignalsRef = ref(this.firebaseDb, `rooms/${this.roomId}/signals/${this.myPeerId}`);
    const buildPresencePayload = () => {
      this._hbSeq = (this._hbSeq || 0) + 1;
      const ts = Date.now();
      this._lastRtdbMetaWriteAt = ts;
      return removeUndefined({
        id: this.myPeerId,
        ...this.getRtdbSafeUserInfo(),
        hb: this._hbSeq,
        updatedAt: ts,
        serverUpdatedAt: serverTimestamp()
      });
    };

    await set(myPeerRef, removeUndefined({
      id: this.myPeerId,
      ...this.getRtdbSafeUserInfo(),
      hb: this._hbSeq,
      updatedAt: now,
      serverUpdatedAt: serverTimestamp()
    }));
    this._presencePublished = true;

    const armOnDisconnect = () => {
      if (this._leftRoom) return;
      try { onDisconnect(myPeerRef).remove(); } catch (e) {}
      try { onDisconnect(mySignalsRef).remove(); } catch (e) {}
      if (!this.isObserver && !this.isAdminMonitor) {
        try { onDisconnect(ref(this.firebaseDb, `rooms/${this.roomId}/avatars/${this.myPeerId}`)).remove(); } catch (e) {}
      }
    };

    // Sincroniza avatar customizado legado (data:image/) no nó da sala; URLs HTTPS do R2 já trafegam direto no peerInfo
    const avatarsRef = ref(this.firebaseDb, `rooms/${this.roomId}/avatars`);
    const applyAvatarSnapshot = (snapshot) => {
      const peerId = snapshot.key;
      const val = snapshot.val();
      if (!peerId || peerId === this.myPeerId) return;
      const avatarData = val && typeof val.avatar === 'string' && val.avatar.startsWith('data:image/')
        ? val.avatar
        : null;
      if (avatarData) {
        this.handlePeerMetaReceived(peerId, { customAvatar: avatarData });
      }
    };
    const unsubscribeAvatarsAdd = onChildAdded(avatarsRef, applyAvatarSnapshot);
    const unsubscribeAvatarsChange = onChildChanged(avatarsRef, applyAvatarSnapshot);
    this.syncLocalRoomAvatar().catch(() => {});

    // Remove do banco ao desconectar e re-arma automaticamente em qualquer reconexão do RTDB
    armOnDisconnect();
    let initialConnectedHandled = false;
    let sawRtdbDisconnect = false;
    const connectedRef = ref(this.firebaseDb, '.info/connected');
    const unsubscribeConnected = onValue(connectedRef, (snap) => {
      if (this._leftRoom) return;
      const isConnected = snap.val() === true;
      this._rtdbConnected = isConnected;
      if (!isConnected) {
        if (initialConnectedHandled) {
          sawRtdbDisconnect = true;
          this._emitTelemetry('disconnect', 'network', 'Queda de conexão com o Firebase RTDB durante a chamada');
        }
        return;
      }
      armOnDisconnect();
      if (!initialConnectedHandled) {
        initialConnectedHandled = true;
        return;
      }
      if (sawRtdbDisconnect) {
        sawRtdbDisconnect = false;
        const reconnectedNow = Date.now();
        this._rtdbReconnectedAt = reconnectedNow;
        // Reseta relógios locais dos heartbeats para não punir outros peers por queda nossa do RTDB
        for (const [pid, rec] of this.peerLocalHeartbeats.entries()) {
          this.peerLocalHeartbeats.set(pid, { ...rec, localAt: reconnectedNow });
        }
        this._emitTelemetry('warn', 'network', 'Conexão com o Firebase RTDB restaurada');
        set(myPeerRef, buildPresencePayload()).then(() => { this._presencePublished = true; }).catch(() => {});
      }
    });

    if (typeof this.onFirebaseRoomReady === 'function') { try { this.onFirebaseRoomReady(this.firebaseDb, this.roomId); } catch (e) {} }

    // Mantém presença local e heartbeat no Firebase para detectar quedas/travamentos rapidamente
    this.startFirebasePresenceMaintenance();

    // Escuta novos peers na sala
    const peersRef = ref(this.firebaseDb, `rooms/${this.roomId}/peers`);
    const unsubscribePeers = onChildAdded(peersRef, (snapshot) => {
      const peerData = snapshot.val();
      const peerId = (peerData && peerData.id) || snapshot.key;
      if (!peerId || peerId === this.myPeerId) return;
      // Ignora nós parciais sem identificação completa (evita criar chave undefined ou falso aviso de versão)
      if (!peerData || !peerData.id || !peerData.name) return;

      this._recentlyRemovedPeers.delete(peerId);
      this.roomRoster.set(peerId, peerData);
      this.peerLocalHeartbeats.set(peerId, { hb: peerData.hb, updatedAt: peerData.updatedAt, localAt: Date.now() });
      this.scheduleObserverCapacityCheck();
      this.handlePeerDiscovered(peerId, peerData);
    });

    const unsubscribePeerChanged = onChildChanged(peersRef, (snapshot) => {
      const peerData = snapshot.val();
      const peerId = (peerData && peerData.id) || snapshot.key;
      if (!peerId || peerId === this.myPeerId) return;
      if (!peerData || !peerData.id || !peerData.name) return;

      this._recentlyRemovedPeers.delete(peerId);
      this.roomRoster.set(peerId, peerData);
      const prev = this.peerLocalHeartbeats.get(peerId);
      if (!prev || peerData.hb !== prev.hb || peerData.updatedAt !== prev.updatedAt) {
        this.peerLocalHeartbeats.set(peerId, {
          hb: peerData.hb,
          updatedAt: peerData.updatedAt,
          localAt: Date.now()
        });
      }
      if (!this.peers.has(peerId)) {
        this.scheduleObserverCapacityCheck();
        this.handlePeerDiscovered(peerId, peerData);
      } else {
        this.handlePeerMetaReceived(peerId, peerData);
      }
    });

    const unsubscribePeerRemoved = onChildRemoved(peersRef, (snapshot) => {
      const peerData = snapshot.val();
      const removedId = (peerData && peerData.id) || snapshot.key;
      if (!removedId) return;
      // Autoproteção: se outro cliente com lag removeu nossa própria presença enquanto ainda estamos na sala, re-publica
      if (removedId === this.myPeerId) {
        if (!this._leftRoom && !this._takenOver) {
          const nowTs = Date.now();
          if (!this._lastSelfHealAt || nowTs - this._lastSelfHealAt > 2500) {
            this._lastSelfHealAt = nowTs;
            console.warn('[WebRTC] Presença própria removida inesperadamente do RTDB; restaurando...');
            armOnDisconnect();
            set(myPeerRef, buildPresencePayload()).then(() => { this._presencePublished = true; }).catch(() => {});
          }
        }
        return;
      }
      this.roomRoster.delete(removedId);
      this.peerLocalHeartbeats.delete(removedId);
      this._recentlyRemovedPeers.set(removedId, Date.now());
      this.closePeer(removedId);
    });

    // Escuta caixa de entrada de sinais destinados a este peer
    const signalsRef = ref(this.firebaseDb, `rooms/${this.roomId}/signals/${this.myPeerId}`);
    const unsubscribeSignals = onChildAdded(signalsRef, async (snapshot) => {
      const signal = snapshot.val();
      const signalKey = snapshot.key;
      if (signal) {
        const signalItemRef = ref(this.firebaseDb, `rooms/${this.roomId}/signals/${this.myPeerId}/${signalKey}`);
        try {
          await this.handleIncomingSignal(signal);
        } finally {
          // Remove sinal processado mesmo se houver erro para não acumular lixo
          remove(signalItemRef).catch(() => {});
        }
      }
    });

    const roomIdSnapshot = this.roomId;
    const dbSnapshot = this.firebaseDb;
    const myPeerIdSnapshot = this.myPeerId;

    this.signalingCleanups.push(() => {
      this.stopFirebasePresenceMaintenance();
      this.clearLocalActiveTab();
      unsubscribeConnected();
      unsubscribeAvatarsAdd();
      unsubscribeAvatarsChange();
      unsubscribePeers();
      unsubscribePeerChanged();
      unsubscribePeerRemoved();
      unsubscribeSignals();
      Promise.resolve(remove(myPeerRef))
        .then(() => remove(ref(dbSnapshot, `rooms/${roomIdSnapshot}/avatars/${myPeerIdSnapshot}`)))
        .then(() => remove(ref(dbSnapshot, `rooms/${roomIdSnapshot}/signals/${myPeerIdSnapshot}`)))
        .then(async () => {
          try {
            const stageSnap = await get(ref(dbSnapshot, `rooms/${roomIdSnapshot}/meta/stage`)).catch(() => null);
            if (stageSnap && stageSnap.exists() && stageSnap.val()?.peerId === myPeerIdSnapshot) {
              await remove(ref(dbSnapshot, `rooms/${roomIdSnapshot}/meta/stage`)).catch(() => {});
            }
          } catch (e) {}
          if (this._takenOver) return null;
          return get(ref(dbSnapshot, `rooms/${roomIdSnapshot}/peers`));
        })
        .then(async (snap) => {
          if (!snap) return;
          const peersVal = snap.exists() ? snap.val() : null;
          const remainingNonAdmin = (peersVal && typeof peersVal === 'object')
            ? Object.values(peersVal).filter(p => p && !p.adminMonitor)
            : [];
          // Se ninguém sobrou, preserva salas permanentes e apaga apenas salas temporárias confirmadas
          if (remainingNonAdmin.length === 0) {
            const metaSnap = await get(ref(dbSnapshot, `rooms/${roomIdSnapshot}/meta`)).catch(() => null);
            const metaVal = (metaSnap && metaSnap.exists()) ? metaSnap.val() : null;
            if (this.isPermanent || metaVal?.isPermanent === true) {
              await remove(ref(dbSnapshot, `rooms/${roomIdSnapshot}/meta/stage`)).catch(() => {});
              await remove(ref(dbSnapshot, `rooms/${roomIdSnapshot}/meta/audienceMuted`)).catch(() => {});
              await remove(ref(dbSnapshot, `rooms/${roomIdSnapshot}/avatars`)).catch(() => {});
              return remove(ref(dbSnapshot, `rooms/${roomIdSnapshot}/signals`)).catch(() => {});
            }
            // Só remove o nó da sala se a leitura de meta teve sucesso e confirmou sala temporária vazia
            if (metaSnap !== null && !snap.exists()) {
              return remove(ref(dbSnapshot, `rooms/${roomIdSnapshot}`));
            }
          }
        })
        .catch(() => {});
    });
  }

  /**
   * Envia sinal para um peer específico via Firebase em ordem monotônica estrita
   */
  async sendFirebaseSignal(toPeerId, data) {
    if (!this.firebaseDb || this._leftRoom || !this.roomId) return;
    try {
      const sanitized = removeUndefined({
        from: this.myPeerId,
        ...data
      });
      const seq = String(++this._signalSeq).padStart(6, '0');
      const sigKey = `${Date.now()}_${seq}_${this.myPeerId}`;
      const newSignalRef = ref(this.firebaseDb, `rooms/${this.roomId}/signals/${toPeerId}/${sigKey}`);
      await Promise.race([
        set(newSignalRef, sanitized),
        new Promise((resolve) => setTimeout(resolve, 6000))
      ]);
    } catch (err) {
      console.warn('[WebRTC] Erro ao gravar sinal no Firebase:', err);
    }
  }

  /**
   * Configuração de Sinalização Fallback via BroadcastChannel (permite testar 2+ abas sem Firebase)
   */
  setupBroadcastSignaling() {
    this.broadcastChannel = new BroadcastChannel(`tavern_mesh_${this.roomId}`);

    this.broadcastChannel.onmessage = async (event) => {
      const message = event.data;
      if (!message || message.from === this.myPeerId) return;

      switch (message.type) {
        case 'peer-announce':
          this.handlePeerDiscovered(message.from, message.userInfo);
          // Responde com anúncio próprio se ainda não for conhecido
          this.broadcastChannel.postMessage({
            type: 'peer-reply',
            from: this.myPeerId,
            to: message.from,
            userInfo: this.userInfo
          });
          break;

        case 'peer-reply':
          if (message.to === this.myPeerId) {
            this.handlePeerDiscovered(message.from, message.userInfo);
          }
          break;

        case 'signal':
          if (message.to === this.myPeerId) {
            await this.handleIncomingSignal(message.signal);
          }
          break;

        case 'peer-leave':
          this.closePeer(message.from);
          break;

        case 'peer-meta':
          this.handlePeerMetaReceived(message.from, message.userInfo);
          break;

        case 'rpg-action':
          if (message.from !== this.myPeerId && message.data) {
            this.handleIncomingRpgAction(message.from, message.data);
          }
          break;
      }
    };

    // Anuncia entrada na sala
    this.broadcastChannel.postMessage({
      type: 'peer-announce',
      from: this.myPeerId,
      userInfo: this.userInfo
    });

    this.signalingCleanups.push(() => {
      if (this.broadcastChannel) {
        this.broadcastChannel.postMessage({
          type: 'peer-leave',
          from: this.myPeerId
        });
        this.broadcastChannel.close();
        this.broadcastChannel = null;
      }
    });
  }

  /**
   * Processa atualizações de metadados de um peer e sincroniza o estado da tela
   */
  handlePeerMetaReceived(fromPeerId, userInfo) {
    if (!userInfo) return;
    const p = this.peers.get(fromPeerId);
    let prevSfuSnapshot = null;
    let observerNameChanged = false;
    if (p) {
      prevSfuSnapshot = {
        sfuSessionId: p.peerInfo?.sfuSessionId || null,
        sfuTracksJson: JSON.stringify(p.peerInfo?.sfuTracks || {}),
        videoOff: p.peerInfo?.videoOff,
        isScreenSharing: !!p.peerInfo?.isScreenSharing,
        hasScreenAudio: !!p.peerInfo?.hasScreenAudio,
        observer: !!p.peerInfo?.observer,
        adminMonitor: !!p.peerInfo?.adminMonitor
      };
      observerNameChanged = !!(p.peerInfo?.observer && !p.peerInfo?.adminMonitor && userInfo.name && userInfo.name !== p.peerInfo?.name);
      const wasMuted = !!p.peerInfo?.audioMuted;
      const prevVideoOff = p.peerInfo?.videoOff;
      const nextInfo = { ...p.peerInfo, ...userInfo };
      if (Object.prototype.hasOwnProperty.call(userInfo, 'netAlert')) {
        nextInfo.netAlert = userInfo.netAlert || null;
      } else if (userInfo.name !== undefined) {
        nextInfo.netAlert = null;
      }
      if (userInfo.hasCustomAvatar === false && !Object.prototype.hasOwnProperty.call(userInfo, 'customAvatar')) {
        nextInfo.customAvatar = null;
      } else if (!Object.prototype.hasOwnProperty.call(userInfo, 'customAvatar') || userInfo.customAvatar === undefined) {
        if (p.peerInfo && p.peerInfo.customAvatar !== undefined) {
          nextInfo.customAvatar = p.peerInfo.customAvatar;
        }
      }

      // Evita desligar câmera por pacote desatualizado/oscilação se ainda houver vídeo ativo ou ICE recuperando
      if (userInfo.videoOff === true && prevVideoOff !== true) {
        const hasLiveCamTrack = !!(p.remoteStream && p.remoteStream.getVideoTracks().some(t => t.readyState === 'live' && !t.muted));
        const isRecovering = !!(p.iceDisconnectTimer || p.connection?.iceConnectionState === 'disconnected' || p.connection?.iceConnectionState === 'checking');
        if (hasLiveCamTrack || isRecovering) {
          nextInfo.videoOff = prevVideoOff;
          this.scheduleRemoteCameraEnd(fromPeerId, p, 'meta-video-off', 3500);
        } else {
          this.clearRemoteCameraEndGrace(p);
        }
      } else if (userInfo.videoOff === false) {
        this.clearRemoteCameraEndGrace(p);
      }

      p.peerInfo = nextInfo;
      if (wasMuted && userInfo.audioMuted === false && p.health) {
        p.health.gaveUp = false;
        p.health.cycles = 0;
        p.health.next = 0;
        p.health.lastProgress = Date.now();
      }
      if (userInfo.voiceStreamId) p.voiceStreamId = userInfo.voiceStreamId;
      if (userInfo.cameraStreamId) p.cameraStreamId = userInfo.cameraStreamId;
      if (userInfo.screenStreamId) p.screenStreamId = userInfo.screenStreamId;
      if (userInfo.isScreenSharing) {
        p.isExpectingScreenShare = true;
      }
    }

    if (typeof this.onPeerInfoUpdated === 'function') {
      this.onPeerInfoUpdated(fromPeerId, p ? p.peerInfo : userInfo);
    }
    if (observerNameChanged) {
      this.notifyObserversChanged();
    }

    if (userInfo.isScreenSharing) {
      if (p) this.clearRemoteScreenEndGrace(p);
    }

    if (this.isSfuMode) {
      if (userInfo.isScreenSharing === false && p) {
        this.finalizeRemoteScreenEnd(fromPeerId, p);
      }
      if (p && prevSfuSnapshot) {
        const nextTracksJson = JSON.stringify(p.peerInfo?.sfuTracks || {});
        const sfuChanged = (
          prevSfuSnapshot.sfuSessionId !== (p.peerInfo?.sfuSessionId || null) ||
          prevSfuSnapshot.sfuTracksJson !== nextTracksJson ||
          prevSfuSnapshot.videoOff !== p.peerInfo?.videoOff ||
          prevSfuSnapshot.isScreenSharing !== !!p.peerInfo?.isScreenSharing ||
          prevSfuSnapshot.hasScreenAudio !== !!p.peerInfo?.hasScreenAudio ||
          prevSfuSnapshot.observer !== !!p.peerInfo?.observer ||
          prevSfuSnapshot.adminMonitor !== !!p.peerInfo?.adminMonitor
        );
        if (sfuChanged) {
          this.scheduleSfuSubscriptionSync();
        }
      }
      return;
    }

    // Se o peer parou de transmitir tela: se ainda houver vídeo ativo ou oscilação de rede em andamento,
    // aplica tolerância curta antes de fechar (paradas intencionais chegam instantaneamente via 'screen-share-ended')
    if (userInfo.isScreenSharing === false) {
      if (p) {
        const hasLiveScreenTrack = !!(p.remoteScreenStream && p.remoteScreenStream.getVideoTracks().some(t => t.readyState === 'live' && !t.muted));
        const isRecovering = !!(p.iceDisconnectTimer || p.connection?.iceConnectionState === 'disconnected' || p.connection?.iceConnectionState === 'checking');
        if (hasLiveScreenTrack || isRecovering) {
          this.scheduleRemoteScreenEnd(fromPeerId, p, 'meta-false', 3500);
        } else {
          this.finalizeRemoteScreenEnd(fromPeerId, p);
        }
      } else if (typeof this.onRemoteScreenStreamEnded === 'function') {
        this.onRemoteScreenStreamEnded(fromPeerId);
      }
    } else if (userInfo.isScreenSharing === true) {
      // Se o peer está transmitindo e o espectador ainda não tem o vídeo de tela, solicita renegociação (com throttle para não repetir a cada heartbeat)
      if (p && (!p.remoteScreenStream || p.remoteScreenStream.getVideoTracks().length === 0)) {
        const now = Date.now();
        if (!p._lastScreenReqAt || now - p._lastScreenReqAt > 6000) {
          p._lastScreenReqAt = now;
          setTimeout(() => {
            if (!this._leftRoom && this.peers.has(fromPeerId)) {
              this.sendSignal(fromPeerId, { type: 'request-screen-renegotiation' });
            }
          }, 300);
        }
      }
    }
  }

  /**
   * Despacha um sinal para outro peer (Servidor Central, Firebase ou BroadcastChannel)
   */
  async sendSignal(toPeerId, signal) {
    const rawSignal = {
      ...signal,
      type: signal.type,
      isScreenShareOffer: !!signal.isScreenShareOffer,
      hasScreenAudio: !!signal.hasScreenAudio,
      ...(signal.type === 'offer' && (signal.voiceStreamId || this.voiceSendStream?.id || this.localStream?.id) ? { voiceStreamId: signal.voiceStreamId || this.voiceSendStream?.id || this.localStream.id } : {}),
      ...(signal.type === 'offer' && (signal.cameraStreamId || this.localStream?.id) ? { cameraStreamId: signal.cameraStreamId || this.localStream.id } : {}),
      ...(signal.screenStreamId ? { screenStreamId: signal.screenStreamId } : {}),
      ...(signal.screenTrackId ? { screenTrackId: signal.screenTrackId } : {}),
      ...(signal.sdp ? { sdp: { type: signal.sdp.type, sdp: signal.sdp.sdp } } : {}),
      ...(signal.candidate ? { candidate: signal.candidate } : {})
    };

    const cleanSignal = removeUndefined(rawSignal);

    if (this.isServerSignalingMode) {
      try {
        await fetch(`/api/rooms/${this.roomId}/signal`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: this.myPeerId,
            to: toPeerId,
            signal: cleanSignal
          })
        });
      } catch (err) {
        console.warn('[WebRTC] Erro ao enviar sinal para o servidor:', err);
      }
    } else if (this.isFirebaseMode) {
      await this.sendFirebaseSignal(toPeerId, cleanSignal);
    }
    
    if (this.broadcastChannel) {
      this.broadcastChannel.postMessage({
        type: 'signal',
        from: this.myPeerId,
        to: toPeerId,
        signal: { from: this.myPeerId, ...cleanSignal }
      });
    }
  }

  /**
   * Chamado quando um novo participante é detectado
   */
  /**
   * Serializa operações de sinalização/SDP por peer para impedir glare e erros de estado concorrentes
   */
  enqueuePeerSignaling(peerId, fn) {
    const prev = this.peerQueues.get(peerId) || Promise.resolve();
    const next = prev.then(() => fn()).catch((err) => {
      console.warn(`[WebRTC][fila ${peerId}] Erro na tarefa de sinalização:`, err);
    });
    this.peerQueues.set(peerId, next);
    return next;
  }

  /**
   * Chamado quando um novo participante é detectado
   */
  async handlePeerDiscovered(peerId, peerInfo) {
    if (!peerId || peerId === this.myPeerId || this._leftRoom) return;

    // Verificação estrita de versão entre peers (mesmo se um sinal chegou antes da presença)
    const peerVersion = peerInfo && peerInfo.appVersion;
    if (this.appVersion && peerVersion !== this.appVersion) {
      console.warn(`[WebRTC] Incompatibilidade de versão detectada para ${peerId}: v${peerVersion} (sua versão: v${this.appVersion})`);
      if (this.peers.has(peerId)) {
        this.closePeer(peerId);
      }
      if (peerInfo?.adminMonitor || this.isAdminMonitor) {
        return;
      }
      if (typeof this.onVersionMismatch === 'function') {
        const peerIsNewer = !!(peerVersion && compareAppVersions(peerVersion, this.appVersion) > 0);
        this.onVersionMismatch({
          peerId,
          peerName: peerInfo?.name || 'Aventureiro',
          peerVersion: peerVersion || 'antiga (sem verificação)',
          yourVersion: this.appVersion,
          peerIsNewer
        });
        // Nunca derruba o participante/dono atualizado quando alguém com versão mais antiga entra na sala.
        // Só agenda o aviso bloqueante se houver participante na sala com versão estritamente MAIS NOVA que a minha.
        if (peerIsNewer && this.peers.size === 0 && !this.versionCheckTimer) {
          this.versionCheckTimer = setTimeout(() => {
            this.versionCheckTimer = null;
            if (this._leftRoom || this.peers.size > 0 || this.roomRoster.size === 0) return;
            const rosterPeers = [...this.roomRoster.values()].filter(
              r => r && r.id !== this.myPeerId && !r.adminMonitor
            );
            const hasCompatiblePeer = rosterPeers.some(r => r.appVersion === this.appVersion);
            if (hasCompatiblePeer) return;

            let highestNewerVer = null;
            for (const r of rosterPeers) {
              if (r.appVersion && compareAppVersions(r.appVersion, this.appVersion) > 0) {
                if (!highestNewerVer || compareAppVersions(r.appVersion, highestNewerVer) > 0) {
                  highestNewerVer = r.appVersion;
                }
              }
            }
            if (highestNewerVer && typeof this.onVersionMismatch === 'function') {
              this.onVersionMismatch({
                yourVersion: this.appVersion,
                requiredVersion: highestNewerVer,
                allIncompatible: true
              });
            }
          }, 1500);
        }
      }
      return;
    }

    // Se já criamos uma entrada antecipada (ex.: oferta chegou antes de peersRef), promove os metadados reais
    if (this.peers.has(peerId)) {
      const existing = this.peers.get(peerId);
      const wasObserver = !!(existing.peerInfo?.observer && !existing.peerInfo?.adminMonitor);
      const wasAdminMonitor = !!existing.peerInfo?.adminMonitor;
      const nowObserver = !!(peerInfo && peerInfo.observer && !peerInfo.adminMonitor);
      const nowAdminMonitor = !!(peerInfo && peerInfo.adminMonitor);
      const mergedPeerInfo = { ...existing.peerInfo, ...peerInfo, _isPlaceholder: false };
      if (peerInfo && peerInfo.hasCustomAvatar === false && peerInfo.customAvatar === undefined) {
        mergedPeerInfo.customAvatar = null;
      } else if (peerInfo && peerInfo.customAvatar === undefined && existing.peerInfo?.customAvatar !== undefined) {
        mergedPeerInfo.customAvatar = existing.peerInfo.customAvatar;
      }
      existing.peerInfo = mergedPeerInfo;
      if (nowObserver !== wasObserver || nowAdminMonitor !== wasAdminMonitor) {
        // Tipo de participante mudou em relação ao placeholder: recria com trilhas corretas
        this.closePeer(peerId);
      } else {
        if (!nowObserver && !nowAdminMonitor && existing.remoteStream) {
          this.onPeerStreamAdded(peerId, existing.peerInfo, existing.remoteStream);
        }
        if (typeof this.onPeerInfoUpdated === 'function') {
          this.onPeerInfoUpdated(peerId, existing.peerInfo);
        }
        if (nowObserver) this.notifyObserversChanged();
        if (this.isSfuMode) this.scheduleSfuSubscriptionSync();
        return;
      }
    }

    // Se a MESMA conta/dispositivo travou e reentrou rapidamente enquanto a sessão antiga falhou, substitui o fantasma antigo
    const peerIsAdminMonitor = !!(peerInfo && peerInfo.adminMonitor);
    const peerIsObserver = !!(peerInfo && peerInfo.observer && !peerIsAdminMonitor);
    const newUid = peerInfo?.accountUid || null;
    const newOwnerId = peerInfo?.clientOwnerId || null;
    if (newUid || newOwnerId) {
      for (const [oldId, oldPeer] of Array.from(this.peers.entries())) {
        if (oldId === peerId) continue;
        const oldUid = oldPeer.peerInfo?.accountUid || null;
        const oldOwnerId = oldPeer.peerInfo?.clientOwnerId || null;
        const sameAccount = !!(newUid && oldUid && newUid === oldUid);
        const sameOwner = !!(newOwnerId && oldOwnerId && newOwnerId === oldOwnerId);
        const oldIsObserver = !!(oldPeer.peerInfo?.observer && !oldPeer.peerInfo?.adminMonitor);
        const oldIsAdminMonitor = !!oldPeer.peerInfo?.adminMonitor;
        if ((sameAccount || sameOwner) && oldIsObserver === peerIsObserver && oldIsAdminMonitor === peerIsAdminMonitor) {
          const pc = oldPeer.connection;
          const hbRec = this.peerLocalHeartbeats.get(oldId);
          const hbSilentMs = hbRec ? (Date.now() - hbRec.localAt) : 0;
          const isOldConnected = !!(pc && pc.connectionState === 'connected' && (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed'));
          const sameSessionId = !!(peerInfo?.sessionId && oldPeer.peerInfo?.sessionId && peerInfo.sessionId === oldPeer.peerInfo.sessionId);
          const isOldDead = !sameSessionId && (
            this.isSfuMode
              ? (hbSilentMs > 135000)
              : (!pc ||
                pc.connectionState === 'failed' ||
                pc.connectionState === 'closed' ||
                pc.iceConnectionState === 'failed' ||
                (!isOldConnected && hbSilentMs > 90000))
          );
          if (isOldDead) {
            console.warn(`[WebRTC] Substituindo sessão fantasma anterior de ${peerInfo.name} (${oldId} -> ${peerId}).`);
            this.removeGhostPeerEverywhere(oldId);
          }
        }
      }
    }

    const playerPeers = [...this.peers.values()].filter(p => !p.peerInfo?.observer && !p.peerInfo?.adminMonitor).length;
    // Jogadores: até 15 na mesa. Observadores e Modo Admin não tiram vaga de jogador
    if ((!peerIsObserver && !peerIsAdminMonitor && playerPeers >= ((this.isObserver || this.isAdminMonitor) ? 15 : 14)) || this.peers.size >= 25) {
      console.warn(`[WebRTC] Limite da malha de 15 participantes atingido. Ignorando ${peerId}`);
      return;
    }

    if (this.isSfuMode) {
      console.log(`[WebRTC][SFU] Novo peer descoberto: ${peerId} (${peerInfo.name} - v${peerVersion || this.appVersion})`);
      const virtualPeer = this.createSfuVirtualPeer(peerId, peerInfo);
      this.peers.set(peerId, virtualPeer);
      if (peerIsObserver) this.notifyObserversChanged();
      if (!peerIsObserver && !peerIsAdminMonitor) {
        virtualPeer._tileNotified = true;
        this.onPeerStreamAdded(peerId, virtualPeer.peerInfo, virtualPeer.remoteStream);
        if (typeof this.onPeerInfoUpdated === 'function') {
          this.onPeerInfoUpdated(peerId, virtualPeer.peerInfo);
        }
      }
      this.scheduleSfuSubscriptionSync();
      return;
    }

    console.log(`[WebRTC] Novo peer descoberto: ${peerId} (${peerInfo.name} - v${peerVersion || this.appVersion})`);
    
    // Padrão Perfect Negotiation (RFC): o peer com ID "menor" atua como polite
    const isPolite = this.myPeerId < peerId;
    const peerObj = this.createPeerConnection(peerId, peerInfo, isPolite);
    this.peers.set(peerId, peerObj);
    if (peerIsObserver) this.notifyObserversChanged();

    // Se estivermos transmitindo tela quando o novo participante entrar:
    // Garante que as faixas de tela sejam adicionadas imediatamente à conexão deste novo peer
    if (this.isScreenSharing && this.screenStream && !this.isAdminMonitor && !this.isObserver) {
      this.broadcastMetadata();
      this.ensureScreenTracksAttached(peerObj);
    }

    // Se formos o peer impolítico (ou quem detectou primeiro), iniciamos a oferta serializada
    if (!isPolite) {
      await this.enqueuePeerSignaling(peerId, async () => {
        const current = this.peers.get(peerId);
        if (!current || current !== peerObj || !peerObj.connection || peerObj.connection.connectionState === 'closed' || this._leftRoom) return;
        if (peerObj.connection.signalingState !== 'stable') {
          setTimeout(() => this.retryNegotiation(peerId, 'initial-offer-retry', false), 600);
          return;
        }
        peerObj.makingOffer = true;
        try {
          const offer = await peerObj.connection.createOffer();
          await peerObj.connection.setLocalDescription(offer);
          await this.sendSignal(peerId, {
            type: 'offer',
            isScreenShareOffer: !!this.isScreenSharing,
            screenStreamId: this.screenStream ? this.screenStream.id : null,
            hasScreenAudio: !!this.hasScreenAudio,
            sdp: {
              type: peerObj.connection.localDescription.type,
              sdp: peerObj.connection.localDescription.sdp
            }
          });
        } catch (err) {
          console.error(`[WebRTC] Erro ao criar oferta para ${peerId}:`, err);
        } finally {
          peerObj.makingOffer = false;
        }
      });
    }

    // Se o participante que acabou de ser detectado já estiver transmitindo tela,
    // envia um pedido de renegociação para garantir que receberemos os fluxos de vídeo/áudio de tela
    if (peerInfo && peerInfo.isScreenSharing && !peerIsObserver && !peerIsAdminMonitor) {
      setTimeout(() => {
        if (!this._leftRoom && this.peers.has(peerId)) {
          this.sendSignal(peerId, { type: 'request-screen-renegotiation' });
        }
      }, 500);
    }
  }

  /**
   * Cria e configura a RTCPeerConnection para um participante
   */
  createPeerConnection(peerId, peerInfo, isPolite) {
    const iceServers = getSavedIceServers();
    const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 2 });

    const peerData = {
      peerId,
      peerInfo,
      connection: pc,
      remoteStream: new MediaStream(),
      remoteAudioStream: new MediaStream(),
      remoteScreenStream: new MediaStream(),
      voiceStreamId: peerInfo?.voiceStreamId || null,
      cameraStreamId: peerInfo?.cameraStreamId || null,
      screenStreamId: peerInfo?.screenStreamId || null,
      _tileNotified: false,
      voiceTransceiver: null,
      cameraTransceiver: null,
      screenVideoTransceiver: null,
      screenAudioTransceiver: null,
      dataChannel: null,
      _dcWaiters: new Set(),
      pendingCandidates: [],
      isPolite,
      makingOffer: false,
      ignoreOffer: false,
      iceDisconnectTimer: null,
      iceDisconnectedAt: 0,
      lastIceRestartAt: 0,
      _connFailCount: 0,
      _lastConnFailedRetryAt: 0,
      _avatarSending: false,
      screenEndGraceTimer: null,
      screenEndGraceExtends: 0,
      cameraEndGraceTimer: null,
      cameraEndGraceExtends: 0,
      audioEndGraceTimer: null,
      audioEndGraceExtends: 0,
      adaptiveProfile: this.hayfaPcMode ? 'low' : 'balanced',
      _adaptiveStats: {
        prevPacketsSent: 0,
        prevPacketsLost: 0,
        prevInVideoRecv: 0,
        prevInVideoLost: 0,
        prevInAudioRecv: 0,
        prevInAudioLost: 0,
        prevFramesDropped: 0,
        prevFreezeCount: 0,
        prevEncodeTime: 0,
        prevFramesEncoded: 0
      },
      // Estado do vigia de áudio e das tentativas de reparo (ver checkPeerMedia)
      health: { lastBytes: 0, lastProgress: Date.now(), lastAction: 0, next: 0, cycles: 0, waits: 0, gaveUp: false, checking: false }
    };

    // Adiciona faixas locais de microfone e câmera em MediaStreams SEPARADAS (voiceSendStream vs localStream).
    // Isso desacopla o relógio de sincronização A/V do WebRTC, impedindo que vídeo travado atrase o áudio.
    // Observador: nada vai para os jogadores; para outros observadores vai só a voz.
    // Modo Admin: nunca envia áudio nem vídeo para ninguém.
    const peerIsAdminMonitor = !!(peerInfo && peerInfo.adminMonitor);
    const peerIsObserver = !!(peerInfo && peerInfo.observer && !peerIsAdminMonitor);
    const peerIsPassiveOnly = peerIsObserver || peerIsAdminMonitor;
    const voiceStream = this.getVoiceSendStream();
    if (this.localStream && !this.isAdminMonitor && (!this.isObserver || peerIsObserver)) {
      const tracks = this.isObserver ? this.localStream.getAudioTracks() : this.localStream.getTracks();
      tracks.forEach(track => {
        const targetStream = track.kind === 'audio' ? voiceStream : this.localStream;
        const sender = pc.addTrack(track, targetStream);
        const tr = pc.getTransceivers().find(t => t.sender === sender);
        if (tr) {
          if (track.kind === 'audio') peerData.voiceTransceiver = tr;
          if (track.kind === 'video') peerData.cameraTransceiver = tr;
        }
      });
    }

    // Garante transceivers dedicados para voz e câmera ANTES de anexar a transmissão de tela,
    // evitando que addTrack da tela roube o slot reservado para a câmera
    try {
      const transceivers = pc.getTransceivers();
      const screenTracks = this.screenStream ? this.screenStream.getTracks() : [];
      const hasAudioTr = transceivers.some(t => t.sender && t.sender.track && t.sender.track.kind === 'audio' && !screenTracks.includes(t.sender.track));
      const hasVideoTr = transceivers.some(t => t.sender && t.sender.track && t.sender.track.kind === 'video' && !screenTracks.includes(t.sender.track));
      const audioStreams = (!this.isAdminMonitor && voiceStream) ? [voiceStream] : [];
      const videoStreams = (this.localStream && !this.isAdminMonitor) ? [this.localStream] : [];
      const pauseRemoteVideo = !!(this.audioOnlyDataSaver || this._autoAudioOnlyPaused);
      const defaultAudioDir = this.isAdminMonitor
        ? (peerIsPassiveOnly ? 'inactive' : 'recvonly')
        : 'sendrecv';
      const defaultVideoDir = this.isAdminMonitor
        ? ((peerIsPassiveOnly || pauseRemoteVideo) ? 'inactive' : 'recvonly')
        : 'sendrecv';

      if (!hasAudioTr) {
        peerData.voiceTransceiver = pc.addTransceiver('audio', { direction: defaultAudioDir, streams: audioStreams });
      }
      if (!hasVideoTr) {
        peerData.cameraTransceiver = pc.addTransceiver('video', { direction: defaultVideoDir, streams: videoStreams });
      }
      this.applyVideoReceivePreference(pc, peerData);
    } catch (e) {}

    // Se estiver transmitindo tela ao conectar novo participante, anexa faixas da tela em transceivers sendonly próprios
    if (this.isScreenSharing && this.screenStream && !this.isAdminMonitor && !this.isObserver) {
      this.ensureScreenTracksAttached(peerData);
    }

    // Configura canal de dados para chat e rolagem de dados de RPG
    pc.ondatachannel = (e) => {
      if (!e || !e.channel) return;
      this.setupDataChannel(e.channel, peerId);
      if (!peerData.dataChannel || peerData.dataChannel.readyState !== 'open') {
        peerData.dataChannel = e.channel;
      }
      if (e.channel.readyState === 'open') {
        peerData.dataChannel = e.channel;
        this.notifyDcWaiters(peerData, e.channel);
      }
    };
    if (!isPolite) {
      const dc = pc.createDataChannel('tavern-rpg-channel', { ordered: true });
      this.setupDataChannel(dc, peerId);
      peerData.dataChannel = dc;
    }

    // Coleta e envio de ICE Candidates
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal(peerId, {
          type: 'candidate',
          candidate: event.candidate.toJSON()
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      console.log(`[WebRTC] ICE com ${peerId}: ${pc.iceConnectionState}`);
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        if (peerData.iceDisconnectTimer) {
          clearTimeout(peerData.iceDisconnectTimer);
          peerData.iceDisconnectTimer = null;
        }
        peerData.iceDisconnectedAt = 0;
        peerData._connFailCount = 0;
        peerData.health.gaveUp = false;
        peerData.health.cycles = 0;
        peerData.health.next = 0;
        peerData.health.lastProgress = Date.now();
        this._touchPeerLiveness(peerId);
      } else if (pc.iceConnectionState === 'failed') {
        if (peerData.iceDisconnectTimer) {
          clearTimeout(peerData.iceDisconnectTimer);
          peerData.iceDisconnectTimer = null;
        }
        console.warn(`[WebRTC][ICE] Conexão com ${peerId} falhou.`);
        this._emitTelemetry('error', 'webrtc', `Falha ICE com ${peerData.peerInfo?.name || peerId}`, `peerId=${peerId}`);
        this._handlePeerConnectionFailure(peerId, peerData, 'ice-failed');
      } else if (pc.iceConnectionState === 'disconnected') {
        // Oscilações curtas (ex.: abrir um jogo em tela cheia) costumam voltar sozinhas em poucos segundos.
        // Evita disparo precoce/duplicado que interrompe a reconexão natural do próprio ICE.
        if (!peerData.iceDisconnectedAt) {
          peerData.iceDisconnectedAt = Date.now();
        }
        if (!peerData.iceDisconnectTimer) {
          peerData.iceDisconnectTimer = setTimeout(() => {
            peerData.iceDisconnectTimer = null;
            const p = this.peers.get(peerId);
            if (p && p.connection === pc && pc.iceConnectionState === 'disconnected') {
              console.warn(`[WebRTC][ICE] ${peerId} continua desconectado após 10s. Renegociando.`);
              this._emitTelemetry('disconnect', 'webrtc', `ICE desconectado (>10s) com ${peerData.peerInfo?.name || peerId}`, `peerId=${peerId}`);
              this.retryNegotiation(peerId, 'ice-disconnected');
            }
          }, 10000);
        }
      }
    };

    pc.onconnectionstatechange = () => {
      console.log(`[WebRTC] Estado de conexão com ${peerId}: ${pc.connectionState}`);
      if (pc.connectionState === 'connected') {
        peerData._connFailCount = 0;
        peerData.health.gaveUp = false;
        peerData.health.cycles = 0;
        peerData.health.lastProgress = Date.now();
        this._touchPeerLiveness(peerId);
        this.applyQualityProfileToConnection(pc, peerData.adaptiveProfile || 'balanced');
        if (!peerData._tileNotified && !peerData.peerInfo?.observer && !peerData.peerInfo?.adminMonitor) {
          peerData._tileNotified = true;
          this.onPeerStreamAdded(peerId, peerData.peerInfo || peerInfo, peerData.remoteStream);
        }
      } else if (pc.connectionState === 'failed') {
        console.warn(`[WebRTC][conexão] Conexão com ${peerId} falhou.`);
        this._emitTelemetry('error', 'webrtc', `Conexão WebRTC falhou com ${peerData.peerInfo?.name || peerId}`, `peerId=${peerId}`);
        this._handlePeerConnectionFailure(peerId, peerData, 'conn-failed');
      }
    };

    // Recebimento de faixas de mídia remotas
    pc.ontrack = (event) => {
      console.log(`[WebRTC] Faixa remota recebida de ${peerId}:`, event.track.kind, event.streams);
      const track = event.track;
      let stream = event.streams && event.streams[0] ? event.streams[0] : null;
      const latestInfo = peerData.peerInfo || peerInfo;

      // Modo Admin remoto: nunca emite nem recebe mídia útil
      if (latestInfo?.adminMonitor) return;

      // Mídia vinda de observador:
      // - Modo Admin local ignora completamente observadores (não conversa nem ouve observadores)
      // - Jogadores só recebem quando há sussurro explícito
      // - Observadores recebem apenas a voz entre observadores (sem tile no grid)
      if (latestInfo?.observer) {
        if (this.isAdminMonitor) return;
        if (track.kind !== 'audio') return;
        if (!this.isObserver) {
          // Sussurro: o observador manda a voz só para este jogador (sem tile e sem repassar)
          peerData.whisperStream = new MediaStream([track]);
          console.log(`[Sussurro] Voz de observador recebida de ${latestInfo?.name || peerId}.`);
          if (peerData.whisperActive) this.onWhisperState(peerId, latestInfo, true, peerData.whisperStream);
          return;
        }
        replaceStreamTrackByKind(peerData.remoteStream, track);
        this.setupRemoteAudioAnalyser(peerId, peerData.remoteStream);
        track.onunmute = () => this.onObserverVoiceAdded(peerId, latestInfo, peerData.remoteStream);
        track.onended = () => this.cleanupRemoteAudioAnalyser(peerId);
        this.onObserverVoiceAdded(peerId, latestInfo, peerData.remoteStream);
        return;
      }

      if (track.kind === 'video') {
        const matchesVoiceStream = !!(stream && ((peerData.voiceStreamId && stream.id === peerData.voiceStreamId) || (peerData.cameraStreamId && stream.id === peerData.cameraStreamId)));
        const matchesScreenStream = !!(stream && peerData.screenStreamId && stream.id === peerData.screenStreamId);
        const alreadyHasCameraTrack = !!(peerData.remoteStream && peerData.remoteStream.getVideoTracks().some(t => t !== track));
        const isScreen = !matchesVoiceStream && (
          matchesScreenStream ||
          (peerData.isExpectingScreenShare && stream && stream.id !== peerData.cameraStreamId) ||
          (!stream && (peerData.isExpectingScreenShare || latestInfo?.isScreenSharing) && alreadyHasCameraTrack) ||
          (stream && stream.id.toLowerCase().includes('screen')) ||
          track.contentHint === 'detail'
        );

        if (isScreen) {
          console.log(`[WebRTC] Renderizando vídeo de tela remota de ${peerId}`);
          this.clearRemoteScreenEndGrace(peerData);
          if (stream && stream.id) {
            peerData.screenStreamId = stream.id;
          }
          if (!peerData.remoteScreenStream) {
            peerData.remoteScreenStream = new MediaStream();
          }
          replaceStreamTrackByKind(peerData.remoteScreenStream, track);
          if (!peerData._tileNotified) {
            peerData._tileNotified = true;
            this.onPeerStreamAdded(peerId, peerData.peerInfo || latestInfo, peerData.remoteStream);
          }
          if (typeof this.onRemoteScreenStreamAdded === 'function') {
            this.onRemoteScreenStreamAdded(peerId, latestInfo, peerData.remoteScreenStream);
          }

          track.onunmute = () => {
            console.log(`[WebRTC] Vídeo de tela remota de ${peerId} desmutado (frames ativos).`);
            if (this.peers.get(peerId) !== peerData) return;
            this.clearRemoteScreenEndGrace(peerData);
            if (!peerData.remoteScreenStream) peerData.remoteScreenStream = new MediaStream();
            replaceStreamTrackByKind(peerData.remoteScreenStream, track);
            if (typeof this.onRemoteScreenStreamAdded === 'function') {
              this.onRemoteScreenStreamAdded(peerId, peerData.peerInfo || latestInfo, peerData.remoteScreenStream);
            }
          };
        } else {
          console.log(`[WebRTC] Renderizando câmera remota de ${peerId}`);
          this.clearRemoteCameraEndGrace(peerData);
          if (stream && stream.id) {
            peerData.cameraStreamId = stream.id;
            if (!peerData.voiceStreamId) peerData.voiceStreamId = stream.id;
          }
          if (!peerData.remoteStream) {
            peerData.remoteStream = new MediaStream();
          }
          try {
            if (event.receiver && 'playoutDelayHint' in event.receiver) {
              event.receiver.playoutDelayHint = 0;
            }
            if (event.receiver && 'jitterBufferTarget' in event.receiver) {
              event.receiver.jitterBufferTarget = 0;
            }
          } catch (e) {}
          replaceStreamTrackByKind(peerData.remoteStream, track);
          // Só marca vídeo como ligado se for faixa real ativa e não mutada (não transceiver vazio com câmera desligada)
          const hasRealVideoStream = !!(stream && stream.getVideoTracks().length > 0);
          if (hasRealVideoStream && track.enabled && track.readyState === 'live' && !track.muted && peerData.peerInfo && peerData.peerInfo.videoOff !== true) {
            peerData.peerInfo.videoOff = false;
          }
          peerData._tileNotified = true;
          this.onPeerStreamAdded(peerId, peerData.peerInfo || peerInfo, peerData.remoteStream);
          if (typeof this.onPeerInfoUpdated === 'function') {
            this.onPeerInfoUpdated(peerId, peerData.peerInfo || peerInfo);
          }

          track.onunmute = () => {
            console.log(`[WebRTC] Câmera remota de ${peerId} desmutada (frames ativos).`);
            if (this.peers.get(peerId) !== peerData) return;
            this.clearRemoteCameraEndGrace(peerData);
            if (!peerData.remoteStream) peerData.remoteStream = new MediaStream();
            replaceStreamTrackByKind(peerData.remoteStream, track);
            if (peerData.peerInfo && peerData.peerInfo.videoOff === undefined) {
              peerData.peerInfo.videoOff = false;
            }
            peerData._tileNotified = true;
            this.onPeerStreamAdded(peerId, peerData.peerInfo || peerInfo, peerData.remoteStream);
            if (typeof this.onPeerInfoUpdated === 'function') {
              this.onPeerInfoUpdated(peerId, peerData.peerInfo || peerInfo);
            }
          };
        }

        const handleTrackEnded = () => {
          if (this.peers.get(peerId) !== peerData) return;
          console.log(`[WebRTC] Faixa de vídeo encerrada de ${peerId}:`, track.kind);
          if (isScreen) {
            if (peerData.remoteScreenStream) {
              peerData.remoteScreenStream.removeTrack(track);
            }
            const hasReplacementLiveVideo = peerData.remoteScreenStream &&
              peerData.remoteScreenStream.getVideoTracks().some(t => t !== track && t.readyState === 'live');
            if (!hasReplacementLiveVideo) {
              // Tolerância para picos de lag/renegociação: não fecha a live imediatamente
              this.scheduleRemoteScreenEnd(peerId, peerData, 'track-ended', 5000);
            }
          } else {
            if (peerData.remoteStream) {
              try { peerData.remoteStream.removeTrack(track); } catch (e) {}
            }
            const hasReplacementLiveCam = peerData.remoteStream &&
              peerData.remoteStream.getVideoTracks().some(t => t !== track && t.readyState === 'live');
            if (!hasReplacementLiveCam) {
              this.scheduleRemoteCameraEnd(peerId, peerData, 'camera-track-ended', 5000);
            }
          }
        };

        track.onended = handleTrackEnded;

      } else if (track.kind === 'audio') {
        // ÁUDIO: Diferenciar áudio de tela vs áudio de microfone/voz sem nunca sequestrar a voz
        const matchesVoiceStream = !!(stream && ((peerData.voiceStreamId && stream.id === peerData.voiceStreamId) || (peerData.cameraStreamId && stream.id === peerData.cameraStreamId)));
        const matchesScreenStream = !!(
          (stream && peerData.screenStreamId && stream.id === peerData.screenStreamId) ||
          (peerData.remoteScreenStream && stream && stream.id === peerData.remoteScreenStream.id)
        );
        const hasVoiceAudio = !!(peerData.remoteStream && peerData.remoteStream.getAudioTracks().some(t => t !== track && t.readyState === 'live'));
        const hasScreenLabelHint = track.contentHint === 'music' || /screen|display|sistema|system|tab|guia/i.test(track.label || '');
        const isScreenAudio = !matchesVoiceStream && (
          matchesScreenStream ||
          hasScreenLabelHint ||
          (!peerData.screenStreamId && !!latestInfo?.isScreenSharing && hasVoiceAudio)
        );

        if (isScreenAudio) {
          console.log(`[WebRTC] Faixa de áudio de TELA recebida de ${peerId}:`, track);
          if (stream && stream.id && !peerData.screenStreamId) {
            peerData.screenStreamId = stream.id;
          }
          if (!peerData.remoteScreenStream) {
            peerData.remoteScreenStream = new MediaStream();
          }
          replaceStreamTrackByKind(peerData.remoteScreenStream, track);
          if (!peerData._tileNotified) {
            peerData._tileNotified = true;
            this.onPeerStreamAdded(peerId, peerData.peerInfo || latestInfo, peerData.remoteStream);
          }
          if (typeof this.onRemoteScreenStreamAdded === 'function') {
            this.onRemoteScreenStreamAdded(peerId, latestInfo, peerData.remoteScreenStream);
          }

          const handleScreenAudioEnded = () => {
            if (peerData.remoteScreenStream) {
              peerData.remoteScreenStream.removeTrack(track);
            }
          };
          track.onended = handleScreenAudioEnded;
        } else {
          console.log(`[WebRTC] Faixa de áudio de VOZ recebida de ${peerId}:`, track);
          this.clearRemoteAudioEndGrace(peerData);
          if (stream && stream.id && !peerData.voiceStreamId) {
            peerData.voiceStreamId = stream.id;
          }
          if (!peerData.remoteStream) {
            peerData.remoteStream = new MediaStream();
          }
          if (!peerData.remoteAudioStream) {
            peerData.remoteAudioStream = new MediaStream();
          }
          // Mantém o jitter buffer adaptativo padrão do WebRTC na voz para evitar picotes por variação de rede
          try {
            if (event.receiver && 'playoutDelayHint' in event.receiver && event.receiver.playoutDelayHint !== null) {
              event.receiver.playoutDelayHint = null;
            }
          } catch (e) {}
          const replacedOldAudio = replaceStreamTrackByKind(peerData.remoteStream, track);
          // Atualiza stream exclusiva de áudio (sem substituir/parar a mesma faixa já adicionada ao remoteStream)
          for (const existingAudio of peerData.remoteAudioStream.getAudioTracks()) {
            if (existingAudio !== track) {
              try { peerData.remoteAudioStream.removeTrack(existingAudio); } catch (e) {}
            }
          }
          if (!peerData.remoteAudioStream.getTracks().includes(track)) {
            peerData.remoteAudioStream.addTrack(track);
          }

          // Inicia analisador em tempo real para detectar quando o participante fala (mesmo baixo)
          this.setupRemoteAudioAnalyser(peerId, peerData.remoteAudioStream);

          // Quando os primeiros pacotes RTP chegam e o track desmuta, garante reprodução e analisador ativos
          track.onunmute = () => {
            console.log(`[WebRTC] Faixa de áudio de ${peerId} desmutada (RTP ativo). Sincronizando saída de áudio...`);
            if (peerData.remoteStream && this.peers.get(peerId) === peerData) {
              this.clearRemoteAudioEndGrace(peerData);
              if (peerData.health) {
                peerData.health.lastProgress = Date.now();
                peerData.health.next = 0;
                peerData.health.cycles = 0;
                peerData.health.gaveUp = false;
              }
              peerData._tileNotified = true;
              this.setupRemoteAudioAnalyser(peerId, peerData.remoteAudioStream || peerData.remoteStream);
              this.onPeerStreamAdded(peerId, peerData.peerInfo || peerInfo, peerData.remoteStream);
            }
          };

          track.onended = () => {
            if (this.peers.get(peerId) !== peerData) return;
            if (peerData.remoteAudioStream) {
              try { peerData.remoteAudioStream.removeTrack(track); } catch (e) {}
            }
            if (peerData.remoteStream) {
              try { peerData.remoteStream.removeTrack(track); } catch (e) {}
            }
            const hasReplacementLiveAudio = peerData.remoteStream &&
              peerData.remoteStream.getAudioTracks().some(t => t !== track && t.readyState === 'live');
            if (!hasReplacementLiveAudio) {
              // Tolerância para picos de lag/renegociação antes de limpar analisador ou renegociar áudio
              this.scheduleRemoteAudioEnd(peerId, peerData, 'audio-track-ended', 5000);
            }
          };

          peerData._tileNotified = true;
          this.onPeerStreamAdded(peerId, peerData.peerInfo || peerInfo, peerData.remoteStream);
          if (replacedOldAudio && peerData.health) {
            peerData.health.lastProgress = Date.now();
          }
        }
      }
    };

    this.startPeerWatchdog(peerId, peerData);
    return peerData;
  }

  isRemoteAvatarUrl(avatar) {
    return typeof avatar === 'string' && (
      /^https:\/\//i.test(avatar) ||
      /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(avatar)
    ) && avatar.length <= 512;
  }

  /**
   * Retorna metadados leves para o Firebase RTDB (inclui URL curta do R2 se houver; remove blobs Base64 grandes)
   */
  getRtdbSafeUserInfo() {
    const safe = { ...this.userInfo };
    if (this.isRemoteAvatarUrl(safe.customAvatar)) {
      safe.customAvatar = safe.customAvatar.slice(0, 512);
      safe.hasCustomAvatar = true;
    } else {
      const isLegacyDataUrl = typeof safe.customAvatar === 'string' && safe.customAvatar.startsWith('data:image/');
      safe.hasCustomAvatar = isLegacyDataUrl;
      delete safe.customAvatar;
    }
    if (!safe.screenShareTitle) delete safe.screenShareTitle;
    if (!safe.screenStreamId) delete safe.screenStreamId;
    if (!safe.accountUid) delete safe.accountUid;
    if (!safe.accountHandle) delete safe.accountHandle;
    if (!safe.accountUsername) delete safe.accountUsername;
    if (!safe.voiceStreamId) delete safe.voiceStreamId;
    if (!safe.cameraStreamId) delete safe.cameraStreamId;
    if (!safe.sfuSessionId) delete safe.sfuSessionId;
    if (!safe.netAlert) delete safe.netAlert;
    return safe;
  }

  /**
   * Envia avatar customizado exclusivamente via WebRTC DataChannel com controle de fluxo (evita OperationError SCTP)
   */
  async sendAvatarToChannel(channel) {
    if (!channel || channel.readyState !== 'open' || this.isObserver || this.isAdminMonitor || this._leftRoom) return;
    if (channel._sendingAvatar) return;
    channel._sendingAvatar = true;
    const avatar = this.userInfo?.customAvatar || null;
    const waitForBufferDrain = (maxBytes = 32768) => {
      if (channel.readyState !== 'open' || (channel.bufferedAmount || 0) <= maxBytes) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          try { channel.removeEventListener('bufferedamountlow', onLow); } catch (e) {}
          clearTimeout(timer);
          resolve();
        };
        const onLow = () => finish();
        try {
          channel.bufferedAmountLowThreshold = 16384;
          channel.addEventListener('bufferedamountlow', onLow, { once: true });
        } catch (e) {}
        const timer = setTimeout(finish, 180);
      });
    };

    try {
      if (!avatar || this.isRemoteAvatarUrl(avatar) || avatar.length <= 8000) {
        await waitForBufferDrain(48000);
        if (channel.readyState === 'open') {
          channel.send(JSON.stringify({
            type: 'peer-meta',
            userInfo: { customAvatar: avatar || null, hasCustomAvatar: !!avatar }
          }));
        }
        return;
      }
      const chunkSize = 8192;
      const total = Math.ceil(avatar.length / chunkSize);
      const transferId = ++this._avatarTransferSeq;
      for (let idx = 0; idx < total; idx++) {
        if (channel.readyState !== 'open' || this._leftRoom) break;
        if ((channel.bufferedAmount || 0) > 32768) {
          await waitForBufferDrain(32768);
          if (channel.readyState !== 'open' || this._leftRoom) break;
        }
        channel.send(JSON.stringify({
          type: 'peer-avatar-chunk',
          transferId,
          idx,
          total,
          data: avatar.slice(idx * chunkSize, (idx + 1) * chunkSize)
        }));
        if (idx % 4 === 3) {
          await new Promise((r) => setTimeout(r, 12));
        }
      }
    } catch (e) {
      // Canal fechando/saturado durante transição de ICE; ignorado sem travar chamada
    } finally {
      channel._sendingAvatar = false;
    }
  }

  async syncLocalRoomAvatar() {
    if (this.isObserver || this.isAdminMonitor || this._leftRoom) return;
    if (!this.isFirebaseMode || !this.firebaseDb || !this.roomId) return;
    const rawAvatar = this.userInfo?.customAvatar || null;
    const legacyDataAvatar = (typeof rawAvatar === 'string' && rawAvatar.startsWith('data:image/'))
      ? rawAvatar
      : null;
    const prevWasLegacy = !!(typeof this._lastSyncedRoomAvatar === 'string' && this._lastSyncedRoomAvatar.startsWith('data:image/'));
    if (this._lastSyncedRoomAvatar === legacyDataAvatar) return;
    this._lastSyncedRoomAvatar = legacyDataAvatar;
    if (!legacyDataAvatar && !prevWasLegacy) return;
    const avatarRef = ref(this.firebaseDb, `rooms/${this.roomId}/avatars/${this.myPeerId}`);
    try {
      if (legacyDataAvatar) {
        await set(avatarRef, { avatar: legacyDataAvatar, updatedAt: Date.now() });
      } else {
        await remove(avatarRef);
      }
    } catch (e) {}
  }

  broadcastAvatarViaDataChannel() {
    if (this.isObserver || this.isAdminMonitor || this._leftRoom) return;
    this.syncLocalRoomAvatar().catch(() => {});
    const rawAvatar = this.userInfo?.customAvatar || null;
    if (!rawAvatar || this.isRemoteAvatarUrl(rawAvatar)) {
      this.broadcastMetadata(false);
    }
    for (const peer of this.peers.values()) {
      if (peer?.dataChannel && peer.dataChannel.readyState === 'open') {
        this.sendAvatarToChannel(peer.dataChannel);
      }
    }
    if (!this.isFirebaseMode && (this.isServerSignalingMode || this.broadcastChannel)) {
      this.broadcastRpgAction({
        type: 'peer-avatar-update',
        customAvatar: rawAvatar
      });
    }
  }

  handleIncomingAvatarChunk(peerId, msg) {
    if (!peerId || !msg || typeof msg.data !== 'string') return;
    const total = Number(msg.total) || 0;
    const idx = Number(msg.idx);
    if (total <= 0 || total > 1200 || !Number.isInteger(idx) || idx < 0 || idx >= total) return;
    let entry = this._incomingAvatarChunks.get(peerId);
    if (!entry || entry.transferId !== msg.transferId || entry.total !== total) {
      entry = { transferId: msg.transferId, total, parts: new Array(total), received: 0 };
      this._incomingAvatarChunks.set(peerId, entry);
    }
    if (entry.parts[idx] === undefined) {
      entry.parts[idx] = msg.data;
      entry.received++;
    }
    if (entry.received >= total) {
      this._incomingAvatarChunks.delete(peerId);
      const fullAvatar = entry.parts.join('');
      if (fullAvatar.startsWith('data:image/')) {
        this.handlePeerMetaReceived(peerId, { customAvatar: fullAvatar });
      }
    }
  }

  /**
   * Configura eventos do DataChannel (mensagens, rolagens de dados de RPG)
   */
  setupDataChannel(channel, peerId) {
    channel.onopen = () => {
      console.log(`[WebRTC] DataChannel aberto com ${peerId}`);
      this._touchPeerLiveness(peerId);
      const peerData = this.peers.get(peerId);
      if (peerData) {
        if (!peerData.dataChannel || peerData.dataChannel.readyState !== 'open') {
          peerData.dataChannel = channel;
        }
        this.notifyDcWaiters(peerData, peerData.dataChannel);
      }
      if (this.userInfo?.customAvatar) {
        // Pequeno atraso após abertura para o SCTP estabilizar em conexões com múltiplos peers
        setTimeout(() => {
          if (channel.readyState === 'open' && !this._leftRoom) {
            this.sendAvatarToChannel(channel);
          }
        }, 120);
      }
    };
    channel.onclose = () => {
      const peerData = this.peers.get(peerId);
      if (peerData && peerData.dataChannel === channel) {
        peerData.dataChannel = null;
      }
    };
    channel.onerror = (err) => {
      console.warn(`[WebRTC] Erro no DataChannel com ${peerId}:`, err?.error || err);
    };
    channel.onmessage = (event) => {
      this._touchPeerLiveness(peerId);
      try {
        const data = JSON.parse(event.data);
        if (data && data.type === 'screen-share-ended') {
          console.log(`[WebRTC] Sinal de tela encerrada via DataChannel de ${peerId}`);
          const peerData = this.peers.get(peerId);
          this.finalizeRemoteScreenEnd(peerId, peerData);
          return;
        }
        if (data && (data.type === 'peer-meta' || data.type === 'meta') && data.userInfo) {
          this.handlePeerMetaReceived(peerId, data.userInfo);
          return;
        }
        if (data && data.type === 'peer-avatar-chunk') {
          this.handleIncomingAvatarChunk(peerId, data);
          return;
        }

        this.handleIncomingRpgAction(peerId, data);
      } catch (e) {
        this.onDataMessage(peerId, { text: event.data });
      }
    };
  }

  notifyDcWaiters(peerData, channel = null) {
    if (!peerData || !peerData._dcWaiters || peerData._dcWaiters.size === 0) return;
    for (const resolve of Array.from(peerData._dcWaiters)) {
      try { resolve(channel); } catch (e) {}
    }
    peerData._dcWaiters.clear();
  }

  resolveActivePeerId(peerId, fallbackName = null) {
    if (peerId && this.peers.has(peerId)) return peerId;
    const norm = (fallbackName || '').trim().toLowerCase();
    if (!norm) {
      return (peerId && this.roomRoster.has(peerId)) ? peerId : null;
    }
    let bestId = null;
    let bestScore = -1;
    for (const [id, peer] of this.peers.entries()) {
      const name = (peer.peerInfo?.name || '').trim().toLowerCase();
      if (name !== norm) continue;
      let score = 1;
      if (!peer.peerInfo?.observer) score += 10;
      if (peer.dataChannel && peer.dataChannel.readyState === 'open') score += 5;
      if (peer.connection && peer.connection.connectionState === 'connected') score += 2;
      if (score > bestScore) {
        bestScore = score;
        bestId = id;
      }
    }
    if (bestId) return bestId;
    if (peerId && this.roomRoster.has(peerId)) return peerId;
    for (const [id, info] of this.roomRoster.entries()) {
      if (!id || id === this.myPeerId) continue;
      const name = (info?.name || '').trim().toLowerCase();
      if (name === norm && !info?.observer) return id;
    }
    return null;
  }

  waitForDataChannelOpen(peerData, timeoutMs = 2000) {
    if (!peerData) return Promise.resolve(null);
    if (peerData.dataChannel && peerData.dataChannel.readyState === 'open') {
      return Promise.resolve(peerData.dataChannel);
    }
    return new Promise((resolve) => {
      let timer = null;
      const done = (ch) => {
        if (timer) clearTimeout(timer);
        peerData._dcWaiters?.delete(done);
        resolve(ch && ch.readyState === 'open' ? ch : (peerData.dataChannel?.readyState === 'open' ? peerData.dataChannel : null));
      };
      if (!peerData._dcWaiters) peerData._dcWaiters = new Set();
      peerData._dcWaiters.add(done);
      timer = setTimeout(() => done(null), timeoutMs);
    });
  }

  async ensurePeerDataChannel(peerId, timeoutMs = 4000) {
    const peer = this.peers.get(peerId);
    if (!peer || !peer.connection || peer.connection.connectionState === 'closed' || this._leftRoom) return null;
    if (peer.dataChannel && peer.dataChannel.readyState === 'open') return peer.dataChannel;

    const startAt = Date.now();
    if (peer.dataChannel && peer.dataChannel.readyState === 'connecting') {
      const opened = await this.waitForDataChannelOpen(peer, Math.min(1800, timeoutMs));
      if (opened) return opened;
    }

    const cur = this.peers.get(peerId);
    if (!cur || !cur.connection || cur.connection.connectionState === 'closed' || this._leftRoom) return null;
    if (cur.dataChannel && cur.dataChannel.readyState === 'open') return cur.dataChannel;

    const pc = cur.connection;
    if (!cur.dataChannel || cur.dataChannel.readyState === 'closed' || cur.dataChannel.readyState === 'closing') {
      try {
        const dc = pc.createDataChannel('tavern-rpg-channel', { ordered: true });
        this.setupDataChannel(dc, peerId);
        cur.dataChannel = dc;
      } catch (e) {
        return null;
      }
    }

    const needsIceRestart = pc.iceConnectionState === 'failed' || pc.connectionState === 'failed';
    this.retryNegotiation(peerId, 'ensure-datachannel', needsIceRestart).catch(() => {});

    const remaining = Math.max(800, timeoutMs - (Date.now() - startAt));
    return await this.waitForDataChannelOpen(cur, remaining);
  }

  async sendDirectSignalAction(toPeerId, actionData) {
    if (!toPeerId || toPeerId === this.myPeerId || this._leftRoom) return false;
    const actionId = `${this.myPeerId}_${Date.now()}_${++this._actionSeq}`;
    const rawObj = removeUndefined({
      actionId,
      from: this.myPeerId,
      senderName: this.userInfo.name,
      senderRole: this.userInfo.role,
      timestamp: Date.now(),
      ...actionData
    });
    const canSignal = (
      (this.isFirebaseMode && this.firebaseDb && this.roomId) ||
      (this.isServerSignalingMode && this.roomId) ||
      !!this.broadcastChannel
    );
    if (!canSignal) return false;
    try {
      await this.sendSignal(toPeerId, {
        type: 'rpg-action',
        data: rawObj
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  clearRemoteScreenEndGrace(peerData) {
    if (!peerData) return;
    if (peerData.screenEndGraceTimer) {
      clearTimeout(peerData.screenEndGraceTimer);
      peerData.screenEndGraceTimer = null;
    }
    peerData.screenEndGraceExtends = 0;
  }

  finalizeRemoteScreenEnd(peerId, peerData) {
    if (peerData) {
      this.clearRemoteScreenEndGrace(peerData);
      if (peerData.remoteScreenStream) {
        peerData.remoteScreenStream.getTracks().forEach(t => {
          try { t.onended = null; } catch (e) {}
          try { t.stop(); } catch (e) {}
        });
        peerData.remoteScreenStream = new MediaStream();
      }
      peerData.isExpectingScreenShare = false;
      if (peerData.peerInfo) {
        peerData.peerInfo.isScreenSharing = false;
        peerData.peerInfo.hasScreenAudio = false;
      }
    }
    if (typeof this.onRemoteScreenStreamEnded === 'function') {
      this.onRemoteScreenStreamEnded(peerId);
    }
  }

  scheduleRemoteScreenEnd(peerId, peerData, reason, delayMs = 5000) {
    if (!peerData || this._leftRoom || this.peers.get(peerId) !== peerData) return;
    if (peerData.screenEndGraceTimer) return;

    // Se o remetente ainda consta como transmitindo, pede renegociação silenciosa durante a tolerância
    if (peerData.peerInfo?.isScreenSharing) {
      const now = Date.now();
      if (!peerData._lastScreenReqAt || now - peerData._lastScreenReqAt > 4000) {
        peerData._lastScreenReqAt = now;
        setTimeout(() => {
          const cur = this.peers.get(peerId);
          if (!this._leftRoom && cur === peerData && cur.peerInfo?.isScreenSharing) {
            this.sendSignal(peerId, { type: 'request-screen-renegotiation' }).catch(() => {});
          }
        }, 500);
      }
    }

    peerData.screenEndGraceTimer = setTimeout(() => {
      peerData.screenEndGraceTimer = null;
      const cur = this.peers.get(peerId);
      if (!cur || cur !== peerData || this._leftRoom) return;

      const hasLiveScreenVideo = !!(
        peerData.remoteScreenStream &&
        peerData.remoteScreenStream.getVideoTracks().some(t => t.readyState === 'live')
      );
      if (hasLiveScreenVideo && peerData.peerInfo?.isScreenSharing !== false) {
        peerData.screenEndGraceExtends = 0;
        return;
      }

      const pc = peerData.connection;
      const isIceRecovering = !!(
        peerData.iceDisconnectTimer ||
        (pc && (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'checking'))
      );
      if (isIceRecovering && reason !== 'meta-false' && (peerData.screenEndGraceExtends || 0) < 2) {
        peerData.screenEndGraceExtends = (peerData.screenEndGraceExtends || 0) + 1;
        this.scheduleRemoteScreenEnd(peerId, peerData, reason, 4000);
        return;
      }

      console.log(`[WebRTC] Encerrando tela remota de ${peerId} após tolerância (${reason}).`);
      this.finalizeRemoteScreenEnd(peerId, peerData);
    }, delayMs);
  }

  clearRemoteCameraEndGrace(peerData) {
    if (!peerData) return;
    if (peerData.cameraEndGraceTimer) {
      clearTimeout(peerData.cameraEndGraceTimer);
      peerData.cameraEndGraceTimer = null;
    }
    peerData.cameraEndGraceExtends = 0;
  }

  scheduleRemoteCameraEnd(peerId, peerData, reason, delayMs = 5000) {
    if (!peerData || this._leftRoom || this.peers.get(peerId) !== peerData) return;
    if (peerData.cameraEndGraceTimer) return;

    peerData.cameraEndGraceTimer = setTimeout(() => {
      peerData.cameraEndGraceTimer = null;
      const cur = this.peers.get(peerId);
      if (!cur || cur !== peerData || this._leftRoom) return;

      const hasLiveCam = !!(
        peerData.remoteStream &&
        peerData.remoteStream.getVideoTracks().some(t => t.readyState === 'live' && !t.muted)
      );
      if (hasLiveCam && reason !== 'meta-video-off') {
        peerData.cameraEndGraceExtends = 0;
        return;
      }

      const pc = peerData.connection;
      const isIceRecovering = !!(
        peerData.iceDisconnectTimer ||
        (pc && (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'checking'))
      );
      if (isIceRecovering && reason !== 'meta-video-off' && (peerData.cameraEndGraceExtends || 0) < 2) {
        peerData.cameraEndGraceExtends = (peerData.cameraEndGraceExtends || 0) + 1;
        this.scheduleRemoteCameraEnd(peerId, peerData, reason, 4000);
        return;
      }

      if (reason === 'meta-video-off' && peerData.peerInfo) {
        peerData.peerInfo.videoOff = true;
      }
      if (typeof this.onPeerInfoUpdated === 'function' && peerData.peerInfo) {
        this.onPeerInfoUpdated(peerId, peerData.peerInfo);
      }
    }, delayMs);
  }

  clearRemoteAudioEndGrace(peerData) {
    if (!peerData) return;
    if (peerData.audioEndGraceTimer) {
      clearTimeout(peerData.audioEndGraceTimer);
      peerData.audioEndGraceTimer = null;
    }
    peerData.audioEndGraceExtends = 0;
  }

  scheduleRemoteAudioEnd(peerId, peerData, reason, delayMs = 5000) {
    if (!peerData || this._leftRoom || this.peers.get(peerId) !== peerData) return;
    if (peerData.audioEndGraceTimer) return;

    peerData.audioEndGraceTimer = setTimeout(() => {
      peerData.audioEndGraceTimer = null;
      const cur = this.peers.get(peerId);
      if (!cur || cur !== peerData || this._leftRoom) return;

      const hasLiveAudio = !!(
        peerData.remoteStream &&
        peerData.remoteStream.getAudioTracks().some(t => t.readyState === 'live')
      );
      if (hasLiveAudio) {
        peerData.audioEndGraceExtends = 0;
        this.setupRemoteAudioAnalyser(peerId, peerData.remoteStream);
        return;
      }

      const pc = peerData.connection;
      const isIceRecovering = !!(
        peerData.iceDisconnectTimer ||
        (pc && (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'checking'))
      );
      if (isIceRecovering && (peerData.audioEndGraceExtends || 0) < 2) {
        peerData.audioEndGraceExtends = (peerData.audioEndGraceExtends || 0) + 1;
        this.scheduleRemoteAudioEnd(peerId, peerData, reason, 4000);
        return;
      }

      this.cleanupRemoteAudioAnalyser(peerId);
      const audioExpected = !(
        peerData.peerInfo?.adminMonitor ||
        (peerData.peerInfo?.observer && (!this.isObserver || this.isAdminMonitor) && !peerData.whisperActive)
      );
      if (audioExpected && pc && pc.connectionState !== 'closed' && !peerData.isPolite) {
        console.warn(`[WebRTC][áudio] Áudio remoto de ${peerId} sem faixa ativa após tolerância (${reason}). Renegociando.`);
        this.retryNegotiation(peerId, 'audio-track-ended');
      }
    }, delayMs);
  }

  /**
   * Processa ações de RPG/chat recebidas por DataChannel ou sinalização Firebase/SSE com deduplicação
   */
  handleIncomingRpgAction(peerId, data) {
    if (!data || typeof data !== 'object') return;
    const actionId = data.actionId;
    if (actionId) {
      if (this._seenActionIds.has(actionId)) return;
      this._seenActionIds.add(actionId);
      if (this._seenActionIds.size > 300) {
        const oldest = this._seenActionIds.values().next().value;
        this._seenActionIds.delete(oldest);
      }
    }

    if (data.type === 'peer-avatar-update') {
      this.handlePeerMetaReceived(peerId, { customAvatar: data.customAvatar || null });
      return;
    }

    if (data.type === 'gm-toggle-dice-rolling') {
      if (typeof this.onDiceBlockedStateChange === 'function') {
        this.onDiceBlockedStateChange(!!data.blocked, data.gmName);
      }
    }

    this.onDataMessage(peerId, data);
  }

  /**
   * Processa sinais recebidos (Offer, Answer, ICE Candidate, Screen Share Events)
   */
  async handleIncomingSignal(signal) {
    const fromPeerId = signal.from;
    if (!fromPeerId || fromPeerId === this.myPeerId || this._leftRoom) return;

    // Tratamento de encerramento imediato de tela remota
    if (signal.type === 'screen-share-ended') {
      console.log(`[WebRTC] Sinal explícito de tela encerrada de ${fromPeerId}`);
      const peerData = this.peers.get(fromPeerId);
      this.finalizeRemoteScreenEnd(fromPeerId, peerData);
      if (this.isSfuMode) this.scheduleSfuSubscriptionSync();
      return;
    }

    // Sussurro: o observador avisa que está falando só comigo (não cria peer novo por isso)
    if (signal.type === 'whisper-state') {
      const whisperPeer = this.peers.get(fromPeerId);
      if (whisperPeer && whisperPeer.peerInfo?.observer && !this.isObserver && !this.isAdminMonitor) {
        whisperPeer.whisperActive = !!signal.active;
        if (this.isSfuMode) {
          if (!whisperPeer.whisperActive) {
            whisperPeer.whisperStream = null;
          }
          this.onWhisperState(fromPeerId, whisperPeer.peerInfo, whisperPeer.whisperActive, whisperPeer.whisperStream || null);
          this.scheduleSfuSubscriptionSync();
        } else {
          this.onWhisperState(fromPeerId, whisperPeer.peerInfo, whisperPeer.whisperActive, whisperPeer.whisperStream || null);
        }
      }
      return;
    }

    if (signal.type === 'cam-state') {
      const peerObj = this.peers.get(fromPeerId);
      if (peerObj && peerObj.peerInfo) {
        this.clearRemoteCameraEndGrace(peerObj);
        peerObj.peerInfo.videoOff = !!signal.videoOff;
        if (typeof this.onPeerInfoUpdated === 'function') {
          this.onPeerInfoUpdated(fromPeerId, peerObj.peerInfo);
        }
        if (this.isSfuMode) this.scheduleSfuSubscriptionSync();
      }
      return;
    }

    if (signal.type === 'rpg-action' && signal.data) {
      this.handleIncomingRpgAction(fromPeerId, signal.data);
      return;
    }

    // No modo Cloudflare Realtime SFU, não abrimos conexões P2P Mesh entre participantes
    if (this.isSfuMode) {
      return;
    }

    // Passo 3 do reparo: o outro lado pediu para renegociar/recriar
    if (signal.type === 'renegotiate') {
      const p = this.peers.get(fromPeerId);
      if (p) {
        const pc = p.connection;
        if (!pc || pc.connectionState === 'failed' || pc.iceConnectionState === 'failed' || pc.connectionState === 'new') {
          console.warn(`[WebRTC][negociação] ${fromPeerId} pediu reparo e conexão está ${pc?.connectionState}. Recriando conexão.`);
          await this.rebuildPeerConnection(fromPeerId);
        } else {
          console.warn(`[WebRTC][negociação] ${fromPeerId} pediu renegociação.`);
          await this.retryNegotiation(fromPeerId, 'pedido-do-outro-lado');
        }
      }
      return;
    }

    // Toda operação SDP/ICE para um mesmo peer passa pela fila serializada para eliminar corrida/glare
    await this.enqueuePeerSignaling(fromPeerId, async () => {
      if (this._leftRoom) return;

      // Pedido de renegociação de tela para quem acabou de entrar na sala
      if (signal.type === 'request-screen-renegotiation') {
        if (this.isScreenSharing && this.screenStream) {
          console.log(`[WebRTC] Pedido de renegociação de tela recebido de ${fromPeerId}. Enviando oferta...`);
          const peerObj = this.peers.get(fromPeerId);
          if (peerObj && peerObj.connection && peerObj.connection.connectionState !== 'closed') {
            const pc = peerObj.connection;
            this.ensureScreenTracksAttached(peerObj);
            if (pc.signalingState !== 'stable') {
              setTimeout(() => this.retryNegotiation(fromPeerId, 'screen-req', false), 600);
              return;
            }
            peerObj.makingOffer = true;
            try {
              const offer = await pc.createOffer();
              await pc.setLocalDescription(offer);
              await this.sendSignal(fromPeerId, {
                type: 'offer',
                isScreenShareOffer: true,
                screenStreamId: this.screenStream.id,
                hasScreenAudio: this.hasScreenAudio,
                sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }
              });
              console.log(`[WebRTC] Oferta de tela enviada com sucesso para ${fromPeerId}`);
            } catch (err) {
              console.warn('[WebRTC] Erro ao enviar oferta de renegociação:', err);
            } finally {
              peerObj.makingOffer = false;
            }
          }
        }
        return;
      }

      // O outro lado recriou a RTCPeerConnection do zero: recria aqui também sem remover o tile da tela
      if (signal.type === 'peer-rebuild') {
        const old = this.peers.get(fromPeerId);
        if (old) {
          console.warn(`[WebRTC][reparo] Recriando conexão local acompanhando ${fromPeerId}.`);
          if (old.watchdog) clearInterval(old.watchdog);
          if (old.iceDisconnectTimer) clearTimeout(old.iceDisconnectTimer);
          if (old.screenEndGraceTimer) clearTimeout(old.screenEndGraceTimer);
          if (old.cameraEndGraceTimer) clearTimeout(old.cameraEndGraceTimer);
          if (old.audioEndGraceTimer) clearTimeout(old.audioEndGraceTimer);
          if (old.remoteScreenStream) {
            old.remoteScreenStream.getTracks().forEach(t => { try { t.onended = null; } catch (e) {} });
          }
          if (old.remoteStream) {
            old.remoteStream.getTracks().forEach(t => { try { t.onended = null; } catch (e) {} });
          }
          this.cleanupRemoteAudioAnalyser(fromPeerId);
          try { old.connection.close(); } catch (e) {}
          const fresh = this.createPeerConnection(fromPeerId, old.peerInfo, old.isPolite);
          fresh.isExpectingScreenShare = old.isExpectingScreenShare;
          fresh.voiceStreamId = old.voiceStreamId || fresh.voiceStreamId;
          fresh.cameraStreamId = old.cameraStreamId || fresh.cameraStreamId;
          fresh.screenStreamId = old.screenStreamId;
          fresh.health = {
            lastBytes: 0,
            lastProgress: Date.now(),
            lastAction: Date.now(),
            next: 0,
            cycles: 0,
            waits: 0,
            gaveUp: false,
            checking: false
          };
          this.peers.set(fromPeerId, fresh);
          if (fresh.peerInfo?.isScreenSharing) {
            this.scheduleRemoteScreenEnd(fromPeerId, fresh, 'peer-rebuild', 6000);
          }
          if (fresh.peerInfo?.videoOff === false) {
            this.scheduleRemoteCameraEnd(fromPeerId, fresh, 'peer-rebuild', 6000);
          }
        }
        return;
      }

      let peerObj = this.peers.get(fromPeerId);
      if (!peerObj) {
        const rosterInfo = this.roomRoster.get(fromPeerId);
        // Evita ressuscitar peer recém-removido por sinais atrasados quando ele não está mais no roster da sala
        if (!rosterInfo) {
          const removedAt = this._recentlyRemovedPeers.get(fromPeerId);
          if (removedAt && Date.now() - removedAt < 20000) {
            return;
          }
          if (signal.type !== 'offer') {
            return;
          }
        }
        this._touchPeerLiveness(fromPeerId);
        const initialInfo = rosterInfo ? { ...rosterInfo } : { name: 'Aventureiro', role: 'jogador', _isPlaceholder: true };
        const isPolite = this.myPeerId < fromPeerId;
        peerObj = this.createPeerConnection(fromPeerId, initialInfo, isPolite);
        this.peers.set(fromPeerId, peerObj);
      } else {
        this._touchPeerLiveness(fromPeerId);
      }

      const pc = peerObj.connection;
      if (!pc || pc.connectionState === 'closed') return;

      try {
        if (signal.type === 'offer') {
          if (signal.voiceStreamId) {
            peerObj.voiceStreamId = signal.voiceStreamId;
          }
          if (signal.cameraStreamId) {
            peerObj.cameraStreamId = signal.cameraStreamId;
          }
          if (signal.isScreenShareOffer || signal.screenStreamId) {
            peerObj.isExpectingScreenShare = true;
            peerObj.screenStreamId = signal.screenStreamId || peerObj.screenStreamId;
            if (peerObj.peerInfo) {
              peerObj.peerInfo.isScreenSharing = true;
              peerObj.peerInfo.hasScreenAudio = !!signal.hasScreenAudio;
            }
          } else if (signal.isCamToggle) {
            peerObj.isExpectingScreenShare = false;
          }

          if (signal.videoOff !== undefined && peerObj.peerInfo) {
            peerObj.peerInfo.videoOff = !!signal.videoOff;
            if (typeof this.onPeerInfoUpdated === 'function') {
              this.onPeerInfoUpdated(fromPeerId, peerObj.peerInfo);
            }
          }

          const offerCollision = (peerObj.makingOffer || pc.signalingState !== 'stable');
          peerObj.ignoreOffer = !peerObj.isPolite && offerCollision;

          if (peerObj.ignoreOffer) {
            console.warn(`[WebRTC] Glare detectado. Ignorando oferta do peer ${fromPeerId}`);
            return;
          }

          if (offerCollision) {
            try {
              await pc.setLocalDescription({ type: 'rollback' });
            } catch (e) {}
          }

          const sdpInit = signal.sdp ? { type: signal.sdp.type, sdp: signal.sdp.sdp } : null;
          if (!sdpInit) return;

          await pc.setRemoteDescription(new RTCSessionDescription(sdpInit));

          // Esvazia ICE Candidates pendentes
          while (peerObj.pendingCandidates.length > 0) {
            const candidate = peerObj.pendingCandidates.shift();
            try {
              await pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch (candErr) {
              console.warn('[WebRTC] Aviso ao aplicar candidate pendente no offer:', candErr);
            }
          }

          this.applyVideoReceivePreference(pc, peerObj);

          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);

          await this.sendSignal(fromPeerId, {
            type: 'answer',
            sdp: {
              type: pc.localDescription.type,
              sdp: pc.localDescription.sdp
            }
          });

          // Se estamos transmitindo tela, verifica se o recém-chegado já recebeu nossas faixas
          if (this.isScreenSharing && this.screenStream) {
            setTimeout(() => {
              this.enqueuePeerSignaling(fromPeerId, async () => {
                const p = this.peers.get(fromPeerId);
                if (!p || !p.connection || p.connection.connectionState === 'closed' || this._leftRoom) return;
                if (p.connection.signalingState === 'stable' && this.isScreenSharing && this.screenStream) {
                  const senders = p.connection.getSenders();
                  const hasScreenTrack = this.screenStream.getVideoTracks().some(vTrack =>
                    senders.some(s => s.track && s.track.id === vTrack.id)
                  );
                  if (!hasScreenTrack) {
                    console.log(`[WebRTC] Enviando oferta subsequente de tela para ${fromPeerId}...`);
                    this.ensureScreenTracksAttached(p);
                    p.makingOffer = true;
                    try {
                      const renegOffer = await p.connection.createOffer();
                      await p.connection.setLocalDescription(renegOffer);
                      await this.sendSignal(fromPeerId, {
                        type: 'offer',
                        isScreenShareOffer: true,
                        screenStreamId: this.screenStream.id,
                        hasScreenAudio: this.hasScreenAudio,
                        sdp: { type: p.connection.localDescription.type, sdp: p.connection.localDescription.sdp }
                      });
                    } catch (e) {} finally {
                      p.makingOffer = false;
                    }
                  }
                }
              });
            }, 600);
          }

        } else if (signal.type === 'answer') {
          const sdpInit = signal.sdp ? { type: signal.sdp.type, sdp: signal.sdp.sdp } : null;
          if (!sdpInit) return;

          if (pc.signalingState !== 'have-local-offer') {
            console.warn(`[WebRTC] Ignorando answer duplicado pois signalingState é ${pc.signalingState}`);
            return;
          }

          await pc.setRemoteDescription(new RTCSessionDescription(sdpInit));

          while (peerObj.pendingCandidates.length > 0) {
            const candidate = peerObj.pendingCandidates.shift();
            try {
              await pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch (candErr) {
              console.warn('[WebRTC] Aviso ao aplicar candidate pendente no answer:', candErr);
            }
          }

          // Se estamos compartilhando tela e a conexão estabilizou, garante que as faixas de tela sejam negociadas
          if (this.isScreenSharing && this.screenStream) {
            setTimeout(() => {
              this.enqueuePeerSignaling(fromPeerId, async () => {
                const p = this.peers.get(fromPeerId);
                if (!p || !p.connection || p.connection.connectionState === 'closed' || this._leftRoom) return;
                if (p.connection.signalingState === 'stable' && this.isScreenSharing && this.screenStream) {
                  const senders = p.connection.getSenders();
                  const hasScreenTrack = this.screenStream.getVideoTracks().some(vTrack =>
                    senders.some(s => s.track && s.track.id === vTrack.id)
                  );
                  if (!hasScreenTrack) {
                    console.log(`[WebRTC] Renegociando tela pendente com ${fromPeerId}...`);
                    this.ensureScreenTracksAttached(p);
                    p.makingOffer = true;
                    try {
                      const offer = await p.connection.createOffer();
                      await p.connection.setLocalDescription(offer);
                      await this.sendSignal(fromPeerId, {
                        type: 'offer',
                        isScreenShareOffer: true,
                        screenStreamId: this.screenStream.id,
                        hasScreenAudio: this.hasScreenAudio,
                        sdp: { type: p.connection.localDescription.type, sdp: p.connection.localDescription.sdp }
                      });
                    } catch (renegErr) {
                      console.warn('[WebRTC] Erro ao renegociar tela após answer:', renegErr);
                    } finally {
                      p.makingOffer = false;
                    }
                  }
                }
              });
            }, 500);
          }

        } else if (signal.type === 'candidate') {
          if (signal.candidate) {
            if (pc.remoteDescription && pc.remoteDescription.type) {
              try {
                await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
              } catch (candErr) {
                console.warn('[WebRTC] Aviso ao adicionar candidate recebido:', candErr);
              }
            } else {
              peerObj.pendingCandidates.push(signal.candidate);
            }
          }
        }
      } catch (err) {
        // Antes isso era só um console.error e a conversa ficava parada. Agora tenta de novo.
        console.error(`[WebRTC][negociação] Falha ao processar "${signal.type}" de ${fromPeerId}:`, err);
        setTimeout(() => this.retryNegotiation(fromPeerId, 'erro-' + signal.type), 500);
      }
    });
  }

  /**
   * Notifica peers sobre alteração de metadata local (mute, nome, etc)
   */
  broadcastMetadata(isHeartbeat = false, options = {}) {
    if (this._leftRoom) return;
    const skipFirebase = !!(options && options.skipFirebase);
    const safeMeta = {
      type: 'peer-meta',
      userInfo: this.getRtdbSafeUserInfo()
    };

    // Via DataChannel para baixa latência (sem customAvatar para não estourar maxMessageSize SCTP)
    if (!isHeartbeat) {
      const payload = JSON.stringify(safeMeta);
      for (const peer of this.peers.values()) {
        if (peer.dataChannel && peer.dataChannel.readyState === 'open' && (peer.dataChannel.bufferedAmount || 0) < 65536) {
          try { peer.dataChannel.send(payload); } catch (e) {}
        }
      }
    }

    // Se estiver em modo Servidor Central
    if (this.isServerSignalingMode && this.roomId) {
      fetch(`/api/rooms/${this.roomId}/meta`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          peerId: this.myPeerId,
          userInfo: this.userInfo
        })
      }).catch(() => {});
    }

    // Se estiver em modo BroadcastChannel
    if (this.broadcastChannel && !isHeartbeat) {
      this.broadcastChannel.postMessage({
        type: 'peer-meta',
        from: this.myPeerId,
        userInfo: this.userInfo
      });
    }

    // Se estiver no Firebase (customAvatar fica apenas no P2P DataChannel e isSpeaking não grava no RTDB para economizar banda)
    if (!skipFirebase && this.isFirebaseMode && this.firebaseDb && this.roomId && !this._leftRoom) {
      const myPeerRef = ref(this.firebaseDb, `rooms/${this.roomId}/peers/${this.myPeerId}`);
      const now = Date.now();
      if (isHeartbeat) {
        // Se acabou de atualizar metadados recentemente, pula o heartbeat redundante
        if (this._lastRtdbMetaWriteAt && (now - this._lastRtdbMetaWriteAt < 20000)) return;
      }
      this._hbSeq = (this._hbSeq || 0) + 1;
      this._lastRtdbMetaWriteAt = now;
      if (isHeartbeat && this._presencePublished) {
        update(myPeerRef, {
          hb: this._hbSeq,
          updatedAt: now,
          serverUpdatedAt: serverTimestamp()
        }).catch(err => console.warn('[WebRTC] Erro ao enviar heartbeat no Firebase:', err));
      } else {
        set(myPeerRef, removeUndefined({
          id: this.myPeerId,
          ...this.getRtdbSafeUserInfo(),
          hb: this._hbSeq,
          updatedAt: now,
          serverUpdatedAt: serverTimestamp()
        })).then(() => {
          this._presencePublished = true;
        }).catch(err => console.warn('[WebRTC] Erro ao atualizar presença no Firebase:', err));
      }
    }
  }

  /**
   * Envia uma mensagem ou rolagem de dados RPG para todos os participantes
   */
  broadcastRpgAction(actionData) {
    if (this.isAdminMonitor) return;
    const actionId = `${this.myPeerId}_${Date.now()}_${++this._actionSeq}`;
    const rawObj = removeUndefined({
      actionId,
      from: this.myPeerId,
      senderName: this.userInfo.name,
      senderRole: this.userInfo.role,
      timestamp: Date.now(),
      ...actionData
    });
    const payload = JSON.stringify(rawObj);
    const openChannelPeers = new Set();

    for (const [peerId, peer] of this.peers.entries()) {
      if (peer.dataChannel && peer.dataChannel.readyState === 'open') {
        try {
          peer.dataChannel.send(payload);
          openChannelPeers.add(peerId);
        } catch (e) {
          console.warn('[WebRTC] Falha ao enviar via DataChannel:', e);
        }
      }
    }

    if (this.isFirebaseMode && this.firebaseDb && this.roomId && !this._leftRoom) {
      // Só usa sinalização Firebase para quem ainda não está com DataChannel P2P aberto
      const targetPeerIds = new Set([...this.peers.keys(), ...this.roomRoster.keys()]);
      for (const peerId of targetPeerIds) {
        if (!peerId || peerId === this.myPeerId) continue;
        if (!openChannelPeers.has(peerId)) {
          this.sendFirebaseSignal(peerId, {
            type: 'rpg-action',
            data: rawObj
          }).catch(() => {});
        }
      }
    }

    if (this.isServerSignalingMode && this.roomId) {
      fetch(`/api/rooms/${this.roomId}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: this.myPeerId,
          data: rawObj
        })
      }).catch(() => {});
    }

    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.postMessage({
          type: 'rpg-action',
          from: this.myPeerId,
          data: rawObj
        });
      } catch (e) {
        console.warn('[WebRTC] Falha ao enviar via BroadcastChannel:', e);
      }
    }
  }

  /**
   * Lista de observadores conectados (para o aviso "👁 N observando" e o painel dos observadores)
   */
  notifyObserversChanged() {
    const observers = [...this.peers.values()]
      .filter(p => p.peerInfo?.observer && !p.peerInfo?.adminMonitor)
      .map(p => ({ peerId: p.peerId, name: p.peerInfo.name || 'Observador' }));
    this.onObserversChanged(observers);
  }

  /**
   * Limite de 15 pessoas (jogadores + observadores): se passar, o observador que entrou
   * por último libera a vaga. Cada observador checa só a si mesmo.
   */
  scheduleObserverCapacityCheck() {
    if (!this.isObserver || this.isAdminMonitor) return;
    if (this.capacityCheckTimer) clearTimeout(this.capacityCheckTimer);
    this.capacityCheckTimer = setTimeout(() => {
      this.capacityCheckTimer = null;
      const everyone = [...this.roomRoster.values(), { id: this.myPeerId, ...this.userInfo }]
        .filter(p => !p?.adminMonitor);
      const excess = everyone.length - 15;
      if (excess <= 0) return;
      const newestObservers = everyone
        .filter(p => p.observer)
        .sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0) || String(b.id).localeCompare(String(a.id)))
        .slice(0, excess);
      if (newestObservers.some(p => p.id === this.myPeerId)) {
        this.onObserverCapacityExceeded();
      }
    }, 1200);
  }

  /**
   * Sussurro (só observador): manda a voz para um ou mais jogadores, sem os outros ouvirem.
   * Reaproveita o transceiver de áudio que já existe em cada conexão, então não precisa
   * renegociar: só os jogadores escolhidos recebem a faixa.
   * @param {string[]} ids jogadores escolhidos (lista vazia para parar)
   * @returns {string[]} jogadores que estão recebendo o sussurro agora
   */
  setWhisperTargets(ids) {
    if (!this.isObserver || this.isAdminMonitor) return [];
    const wanted = new Set((ids || []).filter(id => {
      const p = this.peers.get(id);
      return !!(p && (p.connection || this.isSfuMode) && !p.peerInfo?.observer && !p.peerInfo?.adminMonitor);
    }));
    for (const id of [...this.whisperTargets]) {
      if (!wanted.has(id)) this.stopWhisperTo(id);
    }
    for (const id of wanted) {
      if (!this.whisperTargets.has(id)) this.startWhisperTo(id);
    }
    if (this.isSfuMode) {
      this.syncSfuWhisperTrack(this.whisperTargets.size > 0).catch(() => {});
    }
    return [...this.whisperTargets];
  }

  startWhisperTo(peerId) {
    if (!this.isObserver || this.isAdminMonitor) return false;
    const peer = this.peers.get(peerId);
    if (!peer || (!peer.connection && !this.isSfuMode) || peer.peerInfo?.observer || peer.peerInfo?.adminMonitor) return false;
    const track = this.getActiveOutgoingAudioTrack();
    if (!track) return false;
    this.whisperTargets.add(peerId);
    if (this.isSfuMode) {
      console.log(`[Sussurro][SFU] Enviando voz só para ${peer.peerInfo?.name || peerId}.`);
      this.syncSfuWhisperTrack(true)
        .then(() => this.sendSignal(peerId, { type: 'whisper-state', active: true }))
        .catch(() => {});
      return true;
    }
    if (!peer.whisperSender) {
      // Adiciona a faixa na conexão e renegocia (mesmo caminho da câmera e da tela, que já funcionam)
      peer.whisperSender = peer.connection.addTrack(track, this.localStream || new MediaStream([track]));
    }
    console.log(`[Sussurro] Enviando voz só para ${peer.peerInfo?.name || peerId}.`);
    this.sendSignal(peerId, { type: 'whisper-state', active: true }).catch(() => {});
    this.retryNegotiation(peerId, 'sussurro', false);
    return true;
  }

  stopWhisperTo(peerId) {
    const peer = this.peers.get(peerId);
    if (!this.isSfuMode && peer && peer.whisperSender && peer.connection) {
      try { peer.connection.removeTrack(peer.whisperSender); } catch (e) {}
      peer.whisperSender = null;
      this.retryNegotiation(peerId, 'fim-do-sussurro', false);
    }
    this.whisperTargets.delete(peerId);
    this.sendSignal(peerId, { type: 'whisper-state', active: false }).catch(() => {});
    if (this.isSfuMode && this.whisperTargets.size === 0) {
      this.syncSfuWhisperTrack(false).catch(() => {});
    }
  }

  findAudioTransceiver(pc) {
    return pc.getTransceivers().find(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio') || null;
  }

  /**
   * Vigia se o áudio de cada peer continua chegando. Se parar (e o outro não estiver mutado),
   * tenta em ordem, cada passo depois de mais 8 s sem progresso:
   * 1) reanexa o áudio na tela; 2) renegocia com ICE restart; 3) recria a conexão
   * (o lado impolite recria; o polite pede para o outro renegociar); 4) renegocia de novo.
   * Depois de 3 ciclos completos desiste até o áudio voltar a chegar.
   */
  startPeerWatchdog(peerId, peerData) {
    peerData.watchdog = setInterval(() => {
      if (this.peers.get(peerId) !== peerData) {
        clearInterval(peerData.watchdog);
        return;
      }
      this.checkPeerMedia(peerId, peerData);
    }, 2000);
  }

  async checkPeerMedia(peerId, peerData) {
    const h = peerData.health;
    const pc = peerData.connection;
    if (!h || !pc || pc.connectionState === 'closed' || h.checking) return;
    h.checking = true;
    try {
      let bytes = 0;
      try {
        const stats = await pc.getStats();
        stats.forEach(r => {
          if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) bytes += r.bytesReceived || 0;
        });
      } catch (e) {}

      const now = Date.now();
      const name = peerData.peerInfo?.name || peerId;
      const remoteMuted = !!peerData.peerInfo?.audioMuted;
      // Observador não manda áudio para jogador/Modo Admin; Modo Admin nunca manda áudio: não é falha
      const audioExpected = !(
        peerData.peerInfo?.adminMonitor ||
        (peerData.peerInfo?.observer && (!this.isObserver || this.isAdminMonitor) && !peerData.whisperActive)
      );

      if (bytes < h.lastBytes) {
        h.lastBytes = bytes;
        h.lastProgress = now;
        h.next = 0;
        return;
      }

      if (bytes > h.lastBytes || remoteMuted || !audioExpected) {
        h.lastBytes = bytes;
        h.lastProgress = now;
        h.next = 0;
        h.cycles = 0;
        h.gaveUp = false;
        return;
      }

      if (h.gaveUp) return;
      if (peerData.iceDisconnectTimer || pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'checking') {
        return;
      }
      const isConnHealthy = (
        pc.connectionState === 'connected' &&
        (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed')
      );
      const isDcOpen = !!(peerData.dataChannel && peerData.dataChannel.readyState === 'open');
      const hasLiveAudioTrack = !!(
        peerData.remoteStream &&
        peerData.remoteStream.getAudioTracks().some(t => t.readyState === 'live')
      );

      const waitWindowMs = isConnHealthy ? 12000 : 16000;
      if (now - Math.max(h.lastProgress, h.lastAction || 0) < waitWindowMs) return;

      const step = h.next;
      h.lastAction = now;
      h.next++;
      if (h.next > 3) {
        h.next = 0;
        h.cycles++;
      }
      if (h.cycles >= 2) {
        h.gaveUp = true;
        console.warn(`[WebRTC][áudio] Desisti de reconectar o áudio de ${name} (${pc.connectionState}). Vou tentar de novo se o estado mudar.`);
        return;
      }

      if (step === 0) {
        console.warn(`[WebRTC][áudio] Sem áudio chegando de ${name} (conexão ${pc.connectionState}). Passo 1: reanexando o áudio na tela.`);
        this.onPeerMediaStalled(peerId, peerData.peerInfo, peerData.remoteStream, 1);
      } else if (step === 1) {
        if (isConnHealthy && isDcOpen && hasLiveAudioTrack) {
          // Conexão e DataChannel saudáveis (ex.: microfone físico mudo/silencioso): não reinicia ICE
          console.log(`[WebRTC][áudio] Conexão com ${name} saudável mas sem áudio (possível mic físico mudo). Mantendo chamada estável.`);
          h.gaveUp = true;
          return;
        }
        console.warn(`[WebRTC][áudio] Continua sem áudio de ${name}. Passo 2: renegociando a conexão.`);
        this.retryNegotiation(peerId, 'sem-audio', !isConnHealthy);
      } else if (step === 2) {
        if (isConnHealthy && isDcOpen) {
          h.gaveUp = true;
          return;
        }
        if (!peerData.isPolite) {
          console.warn(`[WebRTC][áudio] Continua sem áudio de ${name}. Passo 3: recriando a conexão.`);
          await this.rebuildPeerConnection(peerId);
        } else {
          console.warn(`[WebRTC][áudio] Continua sem áudio de ${name}. Passo 3: pedindo para o outro lado recriar/renegociar.`);
          this.sendSignal(peerId, { type: 'renegotiate' }).catch(() => {});
        }
      } else {
        if (isConnHealthy && isDcOpen) {
          h.gaveUp = true;
          return;
        }
        console.warn(`[WebRTC][áudio] Continua sem áudio de ${name}. Passo 4: nova renegociação.`);
        this.retryNegotiation(peerId, 'sem-audio-2', !isConnHealthy);
      }
    } finally {
      h.checking = false;
    }
  }

  /**
   * Cria uma nova RTCPeerConnection com o mesmo jogador, sem tirar o tile da tela
   * (não dispara "saiu da sala"), avisa o outro lado via 'peer-rebuild' e manda nova oferta.
   */
  async rebuildPeerConnection(peerId) {
    return this.enqueuePeerSignaling(peerId, async () => {
      const old = this.peers.get(peerId);
      if (!old || this._leftRoom) return;
      const wasWhisperTarget = this.whisperTargets.has(peerId);
      if (old.watchdog) clearInterval(old.watchdog);
      if (old.iceDisconnectTimer) clearTimeout(old.iceDisconnectTimer);
      if (old.screenEndGraceTimer) clearTimeout(old.screenEndGraceTimer);
      if (old.cameraEndGraceTimer) clearTimeout(old.cameraEndGraceTimer);
      if (old.audioEndGraceTimer) clearTimeout(old.audioEndGraceTimer);
      if (old.remoteScreenStream) {
        old.remoteScreenStream.getTracks().forEach(t => { try { t.onended = null; } catch (e) {} });
      }
      if (old.remoteStream) {
        old.remoteStream.getTracks().forEach(t => { try { t.onended = null; } catch (e) {} });
      }
      this.cleanupRemoteAudioAnalyser(peerId);
      try { old.connection.close(); } catch (e) {}
      this.peers.delete(peerId);

      const fresh = this.createPeerConnection(peerId, old.peerInfo, old.isPolite);
      fresh.isExpectingScreenShare = old.isExpectingScreenShare;
      fresh.voiceStreamId = old.voiceStreamId || fresh.voiceStreamId;
      fresh.cameraStreamId = old.cameraStreamId || fresh.cameraStreamId;
      fresh.screenStreamId = old.screenStreamId;
      fresh.health = {
        lastBytes: 0,
        lastProgress: Date.now(),
        lastAction: Date.now(),
        next: 0,
        cycles: 0,
        waits: 0,
        gaveUp: false,
        checking: false
      };
      this.peers.set(peerId, fresh);
      if (fresh.peerInfo?.isScreenSharing) {
        this.scheduleRemoteScreenEnd(peerId, fresh, 'rebuild', 6000);
      }
      if (fresh.peerInfo?.videoOff === false) {
        this.scheduleRemoteCameraEnd(peerId, fresh, 'rebuild', 6000);
      }

      if (!fresh.isPolite) {
        fresh.makingOffer = true;
        try {
          await this.sendSignal(peerId, { type: 'peer-rebuild' });
          const offer = await fresh.connection.createOffer();
          await fresh.connection.setLocalDescription(offer);
          await this.sendSignal(peerId, {
            type: 'offer',
            isScreenShareOffer: !!this.isScreenSharing,
            screenStreamId: this.screenStream ? this.screenStream.id : null,
            hasScreenAudio: !!this.hasScreenAudio,
            sdp: { type: fresh.connection.localDescription.type, sdp: fresh.connection.localDescription.sdp }
          });
        } catch (err) {
          console.warn(`[WebRTC][negociação] Falha ao enviar oferta nova para ${peerId}:`, err);
        } finally {
          fresh.makingOffer = false;
        }
      }
      if (wasWhisperTarget) {
        this.whisperTargets.delete(peerId);
        this.startWhisperTo(peerId);
      }
    });
  }

  /**
   * Coordena recuperação progressiva quando ICE/conexão WebRTC entra em 'failed':
   * 1ª falha -> ICE restart; 2ª+ falha consecutiva -> recria a conexão do zero (ou pede para o peer impolítico recriar).
   */
  _handlePeerConnectionFailure(peerId, peerData, source) {
    if (!peerData || this._leftRoom) return;
    const now = Date.now();
    if (peerData._lastConnFailedRetryAt && now - peerData._lastConnFailedRetryAt < 4000) {
      return;
    }
    peerData._lastConnFailedRetryAt = now;
    peerData._connFailCount = (peerData._connFailCount || 0) + 1;

    if (peerData._connFailCount >= 2) {
      peerData._connFailCount = 0;
      if (!peerData.isPolite) {
        console.warn(`[WebRTC][conexão] Falhas persistentes com ${peerId} (${source}). Recriando conexão.`);
        this.rebuildPeerConnection(peerId);
      } else {
        console.warn(`[WebRTC][conexão] Falhas persistentes com ${peerId} (${source}). Solicitando recriação ao peer.`);
        this.sendSignal(peerId, { type: 'renegotiate' }).catch(() => {});
      }
      return;
    }

    this.retryNegotiation(peerId, source, true);
  }

  /**
   * Renegocia com ICE restart. Se o outro lado está no meio de outra negociação, espera e tenta de novo.
   */
  async retryNegotiation(peerId, reason, iceRestart = true) {
    return this.enqueuePeerSignaling(peerId, async () => {
      const peer = this.peers.get(peerId);
      if (!peer || !peer.connection || peer.connection.connectionState === 'closed' || this._leftRoom) return false;
      const pc = peer.connection;

      // Se o motivo era queda de ICE/conexão, mas o ICE já se recuperou enquanto aguardava na fila,
      // aborta o ICE restart para não derrubar uma conexão já estabilizada.
      const isConnectivityReason = reason === 'ice-disconnected' || reason === 'ice-failed' || reason === 'conn-failed';
      if (
        isConnectivityReason &&
        (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') &&
        pc.connectionState !== 'failed'
      ) {
        console.log(`[WebRTC][negociação] ${peerId} já recuperou (${pc.iceConnectionState}). Ignorando ${reason}.`);
        return false;
      }

      // Evita múltiplos ICE restarts em rajada para oscilações momentâneas
      const now = Date.now();
      if (
        iceRestart &&
        peer.lastIceRestartAt &&
        now - peer.lastIceRestartAt < ((reason === 'ice-failed' || reason === 'conn-failed') ? 4000 : 8000)
      ) {
        console.log(`[WebRTC][negociação] Aguardando cooldown de ICE restart para ${peerId} (${reason}).`);
        return false;
      }

      if (pc.signalingState !== 'stable') {
        if (peer.health.waits < 10) {
          peer.health.waits++;
          setTimeout(() => this.retryNegotiation(peerId, reason, iceRestart), 1500);
        }
        return false;
      }
      peer.health.waits = 0;
      peer.makingOffer = true;
      try {
        if (iceRestart) peer.lastIceRestartAt = Date.now();
        const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
        await pc.setLocalDescription(offer);
        await this.sendSignal(peerId, {
          type: 'offer',
          isScreenShareOffer: !!this.isScreenSharing,
          screenStreamId: this.screenStream ? this.screenStream.id : null,
          hasScreenAudio: !!this.hasScreenAudio,
          sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }
        });
        console.log(`[WebRTC][negociação] Nova oferta enviada para ${peerId} (${reason}).`);
        return true;
      } catch (err) {
        console.warn(`[WebRTC][negociação] Falha ao renegociar com ${peerId} (${reason}):`, err);
        return false;
      } finally {
        peer.makingOffer = false;
      }
    });
  }

  closePeer(peerId) {
    this.cleanupRemoteAudioAnalyser(peerId);
    this.peerQueues.delete(peerId);
    if (this._incomingAvatarChunks) this._incomingAvatarChunks.delete(peerId);
    const peerObj = this.peers.get(peerId);
    if (peerObj) {
      this.notifyDcWaiters(peerObj, null);
      if (peerObj.watchdog) clearInterval(peerObj.watchdog);
      if (peerObj.iceDisconnectTimer) clearTimeout(peerObj.iceDisconnectTimer);
      if (peerObj.screenEndGraceTimer) clearTimeout(peerObj.screenEndGraceTimer);
      if (peerObj.screenWatchdogTimer) clearTimeout(peerObj.screenWatchdogTimer);
      if (peerObj.cameraEndGraceTimer) clearTimeout(peerObj.cameraEndGraceTimer);
      if (peerObj.audioEndGraceTimer) clearTimeout(peerObj.audioEndGraceTimer);
      if (peerObj.connection) {
        try { peerObj.connection.close(); } catch (e) {}
      }
      this.peers.delete(peerId);
      if (this.whisperTargets.delete(peerId)) {
        this.onWhisperTargetChanged([...this.whisperTargets]);
        if (this.isSfuMode && this.whisperTargets.size === 0) {
          this.syncSfuWhisperTrack(false).catch(() => {});
        }
      }
      if (this.isSfuMode) {
        this.scheduleSfuSubscriptionSync();
      }
      this.onPeerStreamRemoved(peerId, peerObj.peerInfo);
      if (peerObj.peerInfo?.observer) this.notifyObserversChanged();
      console.log(`[WebRTC] Peer removido: ${peerId}`);
    }
  }

  /**
   * Monitor de Voz Ativa de Participante Remoto (Borda Verde em tempo real)
   * Usa um ÚNICO timer compartilhado para toda a sala (evita dezenas de timers/FFTs simultâneos em chamadas cheias).
   */
  setupRemoteAudioAnalyser(peerId, stream) {
    if (!stream || stream.getAudioTracks().length === 0) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      if (!this.remoteAudioContext) {
        this.remoteAudioContext = new AudioCtx();
      }
      if (this.remoteAudioContext.state === 'suspended') {
        this.remoteAudioContext.resume().catch(() => {});
      }

      this.cleanupRemoteAudioAnalyser(peerId);

      const source = this.remoteAudioContext.createMediaStreamSource(stream);
      const analyser = this.remoteAudioContext.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.2;
      source.connect(analyser);

      this.remoteAnalysers.set(peerId, {
        source,
        analyser,
        wasSpeaking: false,
        lastSpokeTime: 0
      });
      this._ensureRemoteAnalyserLoop();
    } catch (err) {
      console.warn(`[WebRTC] Não foi possível iniciar analisador de áudio para ${peerId}:`, err);
    }
  }

  _ensureRemoteAnalyserLoop() {
    if (this._remoteAnalyserTimer || this.remoteAnalysers.size === 0) return;
    this._remoteAnalyserTimer = setInterval(() => {
      if (this._leftRoom || this.remoteAnalysers.size === 0) {
        this._stopRemoteAnalyserLoop();
        return;
      }
      this._remoteAnalyserTick++;
      if (this.hayfaPcMode && (this._remoteAnalyserTick % 2 !== 0)) return;

      const now = Date.now();
      const timeData = this._remoteAnalyserBuf;
      for (const [peerId, entry] of this.remoteAnalysers.entries()) {
        const peerObj = this.peers.get(peerId);
        if (!peerObj) {
          this.cleanupRemoteAudioAnalyser(peerId);
          continue;
        }
        const hasLiveEnabledAudio = !peerObj.peerInfo?.audioMuted &&
          !!peerObj.remoteStream?.getAudioTracks().some(t => t.readyState === 'live' && t.enabled);
        if (!hasLiveEnabledAudio) {
          if (entry.wasSpeaking) {
            entry.wasSpeaking = false;
            this.onSpeakingState(peerId, false, 0);
          }
          continue;
        }
        entry.analyser.getByteTimeDomainData(timeData);
        let sumSquares = 0;
        for (let i = 0; i < timeData.length; i++) {
          const val = (timeData[i] - 128) / 128;
          sumSquares += val * val;
        }
        const rms = Math.sqrt(sumSquares / timeData.length);
        const level = Math.round(rms * 100);
        const isSpeaking = level >= 2;
        if (isSpeaking) {
          entry.lastSpokeTime = now;
          const peerObj = this.peers.get(peerId);
          if (peerObj) peerObj.lastSpokeAt = now;
          if (
            this.isSfuMode &&
            !this._sfuTracksUpdateUnsupported &&
            (this.hayfaPcMode || this.peers.size >= 8) &&
            (now - (this._lastVivobookCamSwapAt || 0)) >= 6000
          ) {
            const camSub = this.sfuSubscriptions?.get(`${peerId}:camera`);
            if (camSub && camSub.preferredRid === 'l') {
              this.scheduleSfuSubscriptionSync(250);
            }
          }
        }

        const speakingNow = isSpeaking || (now - entry.lastSpokeTime < 380);
        if (speakingNow !== entry.wasSpeaking) {
          entry.wasSpeaking = speakingNow;
          this.onSpeakingState(peerId, speakingNow, level);
        }
      }
    }, 110);
  }

  _stopRemoteAnalyserLoop() {
    if (this._remoteAnalyserTimer) {
      clearInterval(this._remoteAnalyserTimer);
      this._remoteAnalyserTimer = null;
    }
  }

  cleanupRemoteAudioAnalyser(peerId) {
    const data = this.remoteAnalysers.get(peerId);
    if (data) {
      try { data.source.disconnect(); } catch (e) {}
      this.remoteAnalysers.delete(peerId);
      this.onSpeakingState(peerId, false, 0);
    }
    if (this.remoteAnalysers.size === 0) {
      this._stopRemoteAnalyserLoop();
    }
  }

  /**
   * Gerenciamento de heartbeat no Firebase e limpeza imediata de abas/janelas que travaram
   */
  readActiveTabsRegistry() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const raw = window.localStorage.getItem(STORAGE_KEY_ACTIVE_TABS);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') return parsed;
        }
      }
    } catch (e) {}
    return {};
  }

  writeActiveTabsRegistry(registry) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(STORAGE_KEY_ACTIVE_TABS, JSON.stringify(registry));
      }
    } catch (e) {}
  }

  touchLocalActiveTab(closed = false) {
    if (!this.roomId || !this.myPeerId) return;
    const reg = this.readActiveTabsRegistry();
    reg[this._tabId] = {
      roomId: this.roomId,
      peerId: this.myPeerId,
      name: this.userInfo?.name || 'Aventureiro',
      updatedAt: Date.now(),
      closed: !!closed
    };
    this.writeActiveTabsRegistry(reg);
  }

  clearLocalActiveTab() {
    const reg = this.readActiveTabsRegistry();
    if (reg[this._tabId]) {
      delete reg[this._tabId];
      this.writeActiveTabsRegistry(reg);
    }
  }

  async cleanupCrashedLocalTabs() {
    if (!this.firebaseDb || !this.roomId) return;
    const reg = this.readActiveTabsRegistry();
    const now = Date.now();
    const staleDeletes = [];
    let changed = false;

    for (const [tid, entry] of Object.entries(reg)) {
      if (tid === this._tabId) continue;
      if (!entry || !entry.peerId) {
        delete reg[tid];
        changed = true;
        continue;
      }
      const isStale = !!entry.closed || (now - (entry.updatedAt || 0) > 6000);
      if (isStale) {
        if (entry.roomId === this.roomId && entry.peerId !== this.myPeerId) {
          console.log(`[WebRTC] Removendo registro fantasma da sessão anterior neste PC (${entry.peerId}).`);
          staleDeletes.push(
            remove(ref(this.firebaseDb, `rooms/${this.roomId}/peers/${entry.peerId}`)).catch(() => {}),
            remove(ref(this.firebaseDb, `rooms/${this.roomId}/signals/${entry.peerId}`)).catch(() => {})
          );
        }
        delete reg[tid];
        changed = true;
      }
    }

    if (changed) this.writeActiveTabsRegistry(reg);
    if (staleDeletes.length > 0) {
      await Promise.allSettled(staleDeletes);
    }
  }

  startFirebasePresenceMaintenance() {
    this.stopFirebasePresenceMaintenance();
    this.touchLocalActiveTab(false);

    this.localTabInterval = setInterval(() => {
      if (this._leftRoom) return;
      this.touchLocalActiveTab(false);
    }, 2000);

    this.heartbeatInterval = setInterval(() => {
      if (this._leftRoom || !this.isFirebaseMode || !this.firebaseDb || !this.roomId) return;
      if (this._rtdbConnected === false) return;
      this.broadcastMetadata(true);
    }, 60000);

    this.pruneInterval = setInterval(() => {
      if (this._leftRoom || !this.isFirebaseMode || !this.firebaseDb || !this.roomId) return;
      this.pruneStalePeers();
    }, 20000);
  }

  stopFirebasePresenceMaintenance() {
    if (this.localTabInterval) {
      clearInterval(this.localTabInterval);
      this.localTabInterval = null;
    }
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.pruneInterval) {
      clearInterval(this.pruneInterval);
      this.pruneInterval = null;
    }
  }

  _touchPeerLiveness(peerId) {
    if (!peerId) return;
    const prev = this.peerLocalHeartbeats.get(peerId);
    if (prev) {
      prev.localAt = Date.now();
    } else {
      const rosterData = this.roomRoster.get(peerId);
      if (rosterData && typeof rosterData.hb === 'number') {
        this.peerLocalHeartbeats.set(peerId, {
          hb: rosterData.hb,
          updatedAt: rosterData.updatedAt,
          localAt: Date.now()
        });
      }
    }
  }

  removeGhostPeerEverywhere(peerId) {
    if (!peerId || peerId === this.myPeerId) return;
    this.roomRoster.delete(peerId);
    this.peerLocalHeartbeats.delete(peerId);
    this._recentlyRemovedPeers.set(peerId, Date.now());
    this.closePeer(peerId);
    if (this.isFirebaseMode && this.firebaseDb && this.roomId) {
      remove(ref(this.firebaseDb, `rooms/${this.roomId}/peers/${peerId}`)).catch(() => {});
      remove(ref(this.firebaseDb, `rooms/${this.roomId}/signals/${peerId}`)).catch(() => {});
    }
  }

  pruneStalePeers() {
    const now = Date.now();
    // Limpa cache antigo de peers removidos
    for (const [rid, ts] of Array.from(this._recentlyRemovedPeers.entries())) {
      if (now - ts > 60000) this._recentlyRemovedPeers.delete(rid);
    }

    // Se a própria conexão RTDB caiu ou acabou de voltar, nunca remove outros participantes da sala
    if (this._rtdbConnected === false) return;
    if (this._rtdbReconnectedAt && (now - this._rtdbReconnectedAt < 45000)) return;

    for (const [peerId, rosterData] of Array.from(this.roomRoster.entries())) {
      if (!peerId || peerId === this.myPeerId) continue;
      // Só aplica expiração rápida a peers que emitem heartbeat (hb numérico)
      if (!rosterData || typeof rosterData.hb !== 'number') continue;

      const rec = this.peerLocalHeartbeats.get(peerId);
      if (!rec) {
        this.peerLocalHeartbeats.set(peerId, { hb: rosterData.hb, updatedAt: rosterData.updatedAt, localAt: now });
        continue;
      }

      const silentMs = now - rec.localAt;
      if (this.isSfuMode) {
        // Tolerância alta (heartbeat=60s + onDisconnect): evita falsas expulsões com 1s de loop em salas grandes
        let lowestPeerId = this.myPeerId;
        for (const activeId of this.roomRoster.keys()) {
          if (activeId && activeId < lowestPeerId) lowestPeerId = activeId;
        }
        const isPruneLeader = (lowestPeerId === this.myPeerId);
        if ((isPruneLeader && silentMs > 240000) || silentMs > 300000) {
          console.warn(`[WebRTC][SFU] Participante fantasma detectado sem heartbeat há ${Math.round(silentMs / 1000)}s: ${rosterData.name || peerId}. Removendo da sala.`);
          this.removeGhostPeerEverywhere(peerId);
        }
        continue;
      }

      const p = this.peers.get(peerId);
      const pc = p && p.connection;
      const dcOpen = !!(p && p.dataChannel && p.dataChannel.readyState === 'open');
      const isActivelyConnected = !!(
        pc &&
        pc.connectionState === 'connected' &&
        (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed')
      );

      // Nunca expulsa um participante com conexão P2P/DataChannel ativa por atraso de RTDB
      if (isActivelyConnected || dcOpen) {
        continue;
      }

      const connDead = !!(pc && (
        pc.connectionState === 'failed' ||
        pc.connectionState === 'closed' ||
        pc.connectionState === 'disconnected' ||
        pc.iceConnectionState === 'failed' ||
        pc.iceConnectionState === 'disconnected'
      ));

      // Margem segura (heartbeat=20s): exige múltiplos ciclos ausentes E conexão P2P inativa antes de remover do RTDB
      if ((connDead && silentMs > 105000) || silentMs > 180000) {
        console.warn(`[WebRTC] Participante fantasma detectado sem atividade há ${Math.round(silentMs / 1000)}s: ${rosterData.name || peerId}. Removendo da sala.`);
        this.removeGhostPeerEverywhere(peerId);
      }
    }
  }

  /**
   * Limpeza de emergência ao recarregar/fechar janela (pagehide / beforeunload) usando keepalive
   */
  sendUnloadCleanup() {
    const roomId = this.roomId;
    const peerId = this.myPeerId;
    if (!roomId || !peerId || this._leftRoom) return;
    this._leftRoom = true;
    this.stopFirebasePresenceMaintenance();
    this.touchLocalActiveTab(true);
    this.closeSfuConnection(false).catch(() => {});

    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.postMessage({ type: 'peer-leave', from: peerId });
      } catch (e) {}
    }

    if (this.isServerSignalingMode && typeof navigator !== 'undefined' && navigator.sendBeacon) {
      try {
        const blob = new Blob([JSON.stringify({ peerId })], { type: 'application/json' });
        navigator.sendBeacon(`/api/rooms/${encodeURIComponent(roomId)}/leave`, blob);
      } catch (e) {}
    }

    if (this.isFirebaseMode) {
      try {
        const cfg = getStoredFirebaseConfig();
        const dbUrl = (cfg?.databaseURL || BUILTIN_FIREBASE_CONFIG.databaseURL || '').replace(/\/$/, '');
        if (dbUrl) {
          fetch(`${dbUrl}/rooms/${encodeURIComponent(roomId)}/peers/${encodeURIComponent(peerId)}.json`, {
            method: 'DELETE',
            keepalive: true
          }).catch(() => {});
          fetch(`${dbUrl}/rooms/${encodeURIComponent(roomId)}/avatars/${encodeURIComponent(peerId)}.json`, {
            method: 'DELETE',
            keepalive: true
          }).catch(() => {});
          fetch(`${dbUrl}/rooms/${encodeURIComponent(roomId)}/signals/${encodeURIComponent(peerId)}.json`, {
            method: 'DELETE',
            keepalive: true
          }).catch(() => {});
          if (this.isLocalOnStage) {
            fetch(`${dbUrl}/rooms/${encodeURIComponent(roomId)}/meta/stage.json`, {
              method: 'DELETE',
              keepalive: true
            }).catch(() => {});
          }
        }
      } catch (e) {}
      if (this.firebaseDb) {
        try { remove(ref(this.firebaseDb, `rooms/${roomId}/peers/${peerId}`)).catch(() => {}); } catch (e) {}
        try { remove(ref(this.firebaseDb, `rooms/${roomId}/avatars/${peerId}`)).catch(() => {}); } catch (e) {}
        if (this.isLocalOnStage) {
          try { remove(ref(this.firebaseDb, `rooms/${roomId}/meta/stage`)).catch(() => {}); } catch (e) {}
        }
      }
    }
  }

  /**
   * Sai da sala e encerra todas as conexões
   */
  leaveRoom() {
    this._leftRoom = true;
    if (this.versionCheckTimer) {
      clearTimeout(this.versionCheckTimer);
      this.versionCheckTimer = null;
    }
    this.stopFirebasePresenceMaintenance();
    this.clearLocalActiveTab();

    // Executa cancelamentos de sinalização
    this.signalingCleanups.forEach(fn => {
      try { fn(); } catch(e) {}
    });
    this.signalingCleanups = [];

    // Limpa todos os analisadores de áudio remotos e loop compartilhado
    this._stopRemoteAnalyserLoop();
    for (const peerId of Array.from(this.remoteAnalysers.keys())) {
      this.cleanupRemoteAudioAnalyser(peerId);
    }
    if (this.remoteAudioContext) {
      try { this.remoteAudioContext.close(); } catch (e) {}
      this.remoteAudioContext = null;
    }

    // Notifica saída no broadcastChannel se ativo
    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.postMessage({
          type: 'peer-leave',
          from: this.myPeerId
        });
        this.broadcastChannel.close();
      } catch (e) {}
      this.broadcastChannel = null;
    }

    // Encerra todos os peers e seus watchdogs
    for (const [peerId, peer] of this.peers.entries()) {
      if (peer.watchdog) clearInterval(peer.watchdog);
      if (peer.iceDisconnectTimer) clearTimeout(peer.iceDisconnectTimer);
      if (peer.screenEndGraceTimer) clearTimeout(peer.screenEndGraceTimer);
      if (peer.screenWatchdogTimer) clearTimeout(peer.screenWatchdogTimer);
      if (peer.cameraEndGraceTimer) clearTimeout(peer.cameraEndGraceTimer);
      if (peer.audioEndGraceTimer) clearTimeout(peer.audioEndGraceTimer);
      if (peer.connection) {
        try { peer.connection.close(); } catch (e) {}
      }
      this.onPeerStreamRemoved(peerId, peer.peerInfo);
    }
    this.peers.clear();
    this.peerQueues.clear();
    this.roomRoster.clear();
    this.peerLocalHeartbeats.clear();
    if (this._recentlyRemovedPeers) this._recentlyRemovedPeers.clear();
    if (this._incomingAvatarChunks) this._incomingAvatarChunks.clear();
    this._lastRtdbMetaWriteAt = 0;
    this._rtdbConnected = true;
    this._rtdbReconnectedAt = 0;
    this._lastSelfHealAt = 0;
    if (this._seenActionIds) this._seenActionIds.clear();
    if (this.capacityCheckTimer) {
      clearTimeout(this.capacityCheckTimer);
      this.capacityCheckTimer = null;
    }

    if (this.audioMeterInterval) {
      clearInterval(this.audioMeterInterval);
      this.audioMeterInterval = null;
    }

    this._rnnoiseAttachToken++;
    if (this.rnnoiseProcessor) {
      this.rnnoiseProcessor.destroy();
      this.rnnoiseProcessor = null;
    }

    this.stopAdaptiveNetworkMonitor();
    this.closeSfuConnection(true).catch(() => {});
    this._lastSyncedRoomAvatar = undefined;

    if (this.audioContext) {
      try { this.audioContext.close(); } catch(e) {}
      this.audioContext = null;
    }
    this.micCompressor = null;
    this.micLimiter = null;

    this.teardownAppAudio();

    if (this.screenStream) {
      this.screenStream.getTracks().forEach(t => t.stop());
      this.screenStream = null;
      this.isScreenSharing = false;
    }

    if (this.rawVideoStream) {
      this.rawVideoStream.getTracks().forEach(t => t.stop());
      this.rawVideoStream = null;
    }
    this.rawVideoTrack = null;

    if (this.localStream) {
      this.localStream.getTracks().forEach(t => t.stop());
      this.localStream = null;
    }
    this.voiceSendStream = null;
    this._autoAudioOnlyPaused = false;
    this._severeNetStrikes = 0;
    this._healthyNetStrikes = 0;

    this.roomId = null;
    console.log('[WebRTC] Desconectado da sala com sucesso.');
  }

  getRoomVideoAudienceTier() {
    let totalParticipants = this.isAdminMonitor ? 0 : 1;
    let activeRemoteCameras = 0;
    if (this.peers) {
      for (const peer of this.peers.values()) {
        const info = peer?.peerInfo;
        if (!info || info.adminMonitor) continue;
        totalParticipants += 1;
        if (!info.observer && info.videoOff === false) {
          activeRemoteCameras += 1;
        }
      }
    }
    const isLargeCrowd = totalParticipants >= 9 || activeRemoteCameras >= 5;
    const isMediumCrowd = !isLargeCrowd && (totalParticipants >= 5 || activeRemoteCameras >= 3);
    return {
      totalParticipants,
      activeRemoteCameras,
      isLargeCrowd,
      isMediumCrowd,
      key: isLargeCrowd ? 'large' : (isMediumCrowd ? 'medium' : 'small')
    };
  }

  async applyRoomCrowdCameraScale(tier = null) {
    if (this._leftRoom || !this.rawVideoTrack || this.rawVideoTrack.readyState !== 'live' || this.userInfo?.videoOff !== false) {
      return;
    }
    const resolved = tier || this.getRoomVideoAudienceTier();
    const targetScale = (this.hayfaPcMode || resolved.isLargeCrowd) ? 'low' : (resolved.isMediumCrowd ? 'medium' : 'normal');
    if (this._appliedRoomCamScale === targetScale) return;
    this._appliedRoomCamScale = targetScale;
    try {
      if (typeof this.rawVideoTrack.applyConstraints === 'function') {
        const nextConstraints = targetScale === 'low'
          ? { width: { ideal: 424, max: 480 }, height: { ideal: 240, max: 360 }, frameRate: { ideal: 15, max: 18 } }
          : (targetScale === 'medium'
              ? { width: { ideal: 560, max: 640 }, height: { ideal: 360, max: 480 }, frameRate: { ideal: 20, max: 24 } }
              : { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } });
        await this.rawVideoTrack.applyConstraints(nextConstraints).catch(() => {});
      }
    } catch (e) {}
  }

  /**
   * Monitor Adaptativo de Rede, CPU e Prioridade de Áudio (a cada 3.5s)
   * Detecta internet lenta (RTT, perda de pacotes, banda de upload, navigator.connection)
   * e gargalo de CPU / PC fraco (qualityLimitationReason === 'cpu', tempo de encode, frames derrubados).
   * Garante prioridade máxima de pacotes para a voz e reduz/pausa vídeo automaticamente quando necessário.
   */
  startAdaptiveNetworkMonitor() {
    this.stopAdaptiveNetworkMonitor();
    this.adaptiveProfile = this.hayfaPcMode ? 'low' : 'balanced';
    this._lastCrowdTierKey = null;
    this._autoAudioOnlyPaused = false;
    this._severeNetStrikes = 0;
    this._healthyNetStrikes = 0;
    this._netAlertBadStrikes = 0;
    this._netAlertGoodStrikes = 0;
    this._lastNetAlertWriteAt = 0;
    this._lastNetAlertBroadcastAt = 0;
    this.adaptiveMetrics = { rtt: 0, packetLoss: 0, audioLoss: 0, cpuLimited: false, profile: this.adaptiveProfile, audioPriorityPausedVideo: false, lastCheck: Date.now() };
    let lastTickAt = Date.now();

    this.adaptiveInterval = setInterval(async () => {
      const nowTick = Date.now();
      const loopLagMs = Math.max(0, (nowTick - lastTickAt) - 3500);
      lastTickAt = nowTick;
      if (this._leftRoom) return;
      if (!this.isSfuMode && (!this.peers || this.peers.size === 0)) return;
      if (this.isSfuMode && (!this.sfuPc || this.sfuPc.connectionState === 'closed')) return;

      const conn = (typeof navigator !== 'undefined') ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null;
      const effType = conn?.effectiveType || '';
      const downlinkMbps = typeof conn?.downlink === 'number' ? conn.downlink : 0;
      const navRtt = typeof conn?.rtt === 'number' ? conn.rtt : 0;
      const netInfoSlow = !!(
        conn && (
          conn.saveData === true ||
          effType === 'slow-2g' ||
          effType === '2g' ||
          effType === '3g' ||
          (downlinkMbps > 0 && downlinkMbps < 1.5) ||
          navRtt > 300
        )
      );
      const netInfoCritical = !!(
        conn && (
          effType === 'slow-2g' ||
          effType === '2g' ||
          (downlinkMbps > 0 && downlinkMbps < 0.65) ||
          navRtt > 520
        )
      );

      let summaryRttSum = 0;
      let summaryRttCount = 0;
      let summaryDeltaLost = 0;
      let summaryDeltaSent = 0;
      let summaryAudioLost = 0;
      let summaryAudioTotal = 0;
      let minAvailOutBitrate = 0;
      let hasRealCpuLag = false;
      let anyCpuLimited = !!this.hayfaPcMode;
      let totalInboundFreezeDelta = 0;
      let hasRemoteVideoActive = false;
      let worstProfile = this.hayfaPcMode ? 'low' : 'high';
      const profileRank = { 'high': 0, 'balanced': 1, 'low': 2, 'audio-priority': 3 };

      if (this.isSfuMode && this.sfuPc && this.sfuPc.connectionState === 'connected') {
        for (const peer of this.peers.values()) {
          if (
            peer.remoteStream?.getVideoTracks().some(t => t.readyState === 'live' && !t.muted) ||
            peer.remoteScreenStream?.getVideoTracks().some(t => t.readyState === 'live' && !t.muted)
          ) {
            hasRemoteVideoActive = true;
          }
        }

        let peerRttSum = 0;
        let peerRttCount = 0;
        let availOutBitrate = 0;
        let peerOutPacketsLost = 0;
        let peerPacketsSent = 0;
        let qualityLimit = 'none';
        let totalEncodeTime = 0;
        let framesEncoded = 0;
        let inVideoRecv = 0;
        let inVideoLost = 0;
        let inAudioRecv = 0;
        let inAudioLost = 0;
        let framesDropped = 0;
        let freezeCount = 0;
        let sfuTotalBytesRecv = 0;
        let sfuTotalBytesSent = 0;

        try {
          const stats = await this.sfuPc.getStats();
          stats.forEach(report => {
            if (report.type === 'candidate-pair' && (report.state === 'succeeded' || report.nominated)) {
              if (typeof report.currentRoundTripTime === 'number') {
                peerRttSum += report.currentRoundTripTime * 1000;
                peerRttCount++;
              }
              if (typeof report.availableOutgoingBitrate === 'number' && report.availableOutgoingBitrate > 0) {
                availOutBitrate = availOutBitrate > 0
                  ? Math.min(availOutBitrate, report.availableOutgoingBitrate)
                  : report.availableOutgoingBitrate;
              }
            }
            if (report.type === 'outbound-rtp') {
              if (typeof report.bytesSent === 'number') sfuTotalBytesSent += report.bytesSent;
              if (report.kind === 'video') {
                if (typeof report.packetsSent === 'number') peerPacketsSent += report.packetsSent;
                if (report.qualityLimitationReason === 'cpu') qualityLimit = 'cpu';
                else if (report.qualityLimitationReason === 'bandwidth' && qualityLimit !== 'cpu') qualityLimit = 'bandwidth';
                if (typeof report.totalEncodeTime === 'number') totalEncodeTime += report.totalEncodeTime;
                if (typeof report.framesEncoded === 'number') framesEncoded += report.framesEncoded;
              }
            }
            if (report.type === 'remote-inbound-rtp' && report.kind === 'video') {
              if (typeof report.packetsLost === 'number') peerOutPacketsLost += report.packetsLost;
            }
            if (report.type === 'inbound-rtp') {
              if (typeof report.bytesReceived === 'number') sfuTotalBytesRecv += report.bytesReceived;
              if (report.kind === 'video') {
                if (typeof report.packetsReceived === 'number') inVideoRecv += report.packetsReceived;
                if (typeof report.packetsLost === 'number') inVideoLost += report.packetsLost;
                if (typeof report.framesDropped === 'number') framesDropped += report.framesDropped;
                if (typeof report.freezeCount === 'number') freezeCount += report.freezeCount;
              }
              if (report.kind === 'audio') {
                if (typeof report.packetsReceived === 'number') inAudioRecv += report.packetsReceived;
                if (typeof report.packetsLost === 'number') inAudioLost += report.packetsLost;
              }
            }
          });
        } catch (err) {}

        if (!this._sfuStatsPrev) {
          this._sfuStatsPrev = {
            prevPacketsSent: peerPacketsSent,
            prevPacketsLost: peerOutPacketsLost,
            prevInVideoRecv: inVideoRecv,
            prevInVideoLost: inVideoLost,
            prevInAudioRecv: inAudioRecv,
            prevInAudioLost: inAudioLost,
            prevFramesDropped: framesDropped,
            prevFreezeCount: freezeCount,
            prevEncodeTime: totalEncodeTime,
            prevFramesEncoded: framesEncoded,
            prevBytesRecv: sfuTotalBytesRecv,
            prevBytesSent: sfuTotalBytesSent
          };
        }
        const prev = this._sfuStatsPrev;
        const deltaEgress = Math.max(0, sfuTotalBytesRecv >= prev.prevBytesRecv ? sfuTotalBytesRecv - prev.prevBytesRecv : sfuTotalBytesRecv);
        const deltaIngress = Math.max(0, sfuTotalBytesSent >= prev.prevBytesSent ? sfuTotalBytesSent - prev.prevBytesSent : sfuTotalBytesSent);
        prev.prevBytesRecv = sfuTotalBytesRecv;
        prev.prevBytesSent = sfuTotalBytesSent;
        if (deltaEgress > 0 || deltaIngress > 0) {
          trackSfuTraffic({ egressBytes: deltaEgress, ingressBytes: deltaIngress });
        }

        const deltaSent = Math.max(0, peerPacketsSent >= prev.prevPacketsSent ? peerPacketsSent - prev.prevPacketsSent : peerPacketsSent);
        const deltaOutLost = Math.max(0, peerOutPacketsLost >= prev.prevPacketsLost ? peerOutPacketsLost - prev.prevPacketsLost : peerOutPacketsLost);
        const deltaInVidRecv = Math.max(0, inVideoRecv >= prev.prevInVideoRecv ? inVideoRecv - prev.prevInVideoRecv : inVideoRecv);
        const deltaInVidLost = Math.max(0, inVideoLost >= prev.prevInVideoLost ? inVideoLost - prev.prevInVideoLost : inVideoLost);
        const deltaInAudRecv = Math.max(0, inAudioRecv >= prev.prevInAudioRecv ? inAudioRecv - prev.prevInAudioRecv : inAudioRecv);
        const deltaInAudLost = Math.max(0, inAudioLost >= prev.prevInAudioLost ? inAudioLost - prev.prevInAudioLost : inAudioLost);
        const deltaFramesDropped = Math.max(0, framesDropped >= (prev.prevFramesDropped || 0) ? framesDropped - (prev.prevFramesDropped || 0) : 0);
        const deltaFreeze = Math.max(0, freezeCount >= prev.prevFreezeCount ? freezeCount - prev.prevFreezeCount : 0);
        const deltaEncTime = Math.max(0, totalEncodeTime >= prev.prevEncodeTime ? totalEncodeTime - prev.prevEncodeTime : 0);
        const deltaFramesEnc = Math.max(0, framesEncoded >= prev.prevFramesEncoded ? framesEncoded - prev.prevFramesEncoded : 0);

        prev.prevPacketsSent = peerPacketsSent;
        prev.prevPacketsLost = peerOutPacketsLost;
        prev.prevInVideoRecv = inVideoRecv;
        prev.prevInVideoLost = inVideoLost;
        prev.prevInAudioRecv = inAudioRecv;
        prev.prevInAudioLost = inAudioLost;
        prev.prevFramesDropped = framesDropped;
        prev.prevFreezeCount = freezeCount;
        prev.prevEncodeTime = totalEncodeTime;
        prev.prevFramesEncoded = framesEncoded;

        const peerRtt = peerRttCount > 0 ? (peerRttSum / peerRttCount) : 0;
        const outLossRatio = (deltaSent + deltaOutLost) > 15 ? (deltaOutLost / (deltaSent + deltaOutLost)) : 0;
        const inVidLossRatio = (deltaInVidRecv + deltaInVidLost) > 15 ? (deltaInVidLost / (deltaInVidRecv + deltaInVidLost)) : 0;
        const peerLossRatio = Math.max(outLossRatio, inVidLossRatio);
        const peerAudioLossRatio = (deltaInAudRecv + deltaInAudLost) > 12 ? (deltaInAudLost / (deltaInAudRecv + deltaInAudLost)) : 0;
        const avgEncodeMs = deltaFramesEnc > 5 ? ((deltaEncTime / deltaFramesEnc) * 1000) : 0;
        const cpuStruggling = (qualityLimit === 'cpu' || avgEncodeMs > 42 || deltaFreeze >= 2 || loopLagMs > 650 || deltaFramesDropped >= 25);
        if (cpuStruggling) {
          anyCpuLimited = true;
          hasRealCpuLag = true;
        }
        if (availOutBitrate > 0) {
          minAvailOutBitrate = minAvailOutBitrate > 0 ? Math.min(minAvailOutBitrate, availOutBitrate) : availOutBitrate;
        }
        totalInboundFreezeDelta += deltaFreeze;

        if (peerRttCount > 0) {
          summaryRttSum += peerRtt;
          summaryRttCount++;
        }
        summaryDeltaSent += deltaSent + deltaInVidRecv;
        summaryDeltaLost += deltaOutLost + deltaInVidLost;
        summaryAudioTotal += deltaInAudRecv + deltaInAudLost;
        summaryAudioLost += deltaInAudLost;

        const isCritical = (
          peerRtt > 420 ||
          peerLossRatio > 0.09 ||
          peerAudioLossRatio > 0.04 ||
          (availOutBitrate > 0 && availOutBitrate < 220000) ||
          netInfoCritical ||
          (this.hayfaPcMode && (cpuStruggling || peerRtt > 260))
        );
        const isSlowOrWeak = (
          peerRtt > 240 ||
          peerLossRatio > 0.04 ||
          peerAudioLossRatio > 0.015 ||
          qualityLimit === 'cpu' ||
          qualityLimit === 'bandwidth' ||
          cpuStruggling ||
          (availOutBitrate > 0 && availOutBitrate < 420000) ||
          netInfoSlow ||
          this.hayfaPcMode
        );

        const audienceTier = this.getRoomVideoAudienceTier();
        if (audienceTier.key !== this._lastCrowdTierKey) {
          this._lastCrowdTierKey = audienceTier.key;
          this.applyRoomCrowdCameraScale(audienceTier).catch(() => {});
          this.applyQualityProfileToConnection(this.sfuPc, this.adaptiveProfile || 'balanced');
        }

        let sfuTargetProfile = 'balanced';
        if (isCritical && this.audioPriorityMode) {
          sfuTargetProfile = 'audio-priority';
        } else if (isCritical || isSlowOrWeak || audienceTier.isLargeCrowd) {
          sfuTargetProfile = 'low';
        } else if (
          !audienceTier.isMediumCrowd &&
          peerRtt > 0 &&
          peerRtt < 120 &&
          peerLossRatio < 0.015 &&
          qualityLimit === 'none' &&
          !this.hayfaPcMode &&
          !netInfoSlow
        ) {
          sfuTargetProfile = 'high';
        }
        worstProfile = sfuTargetProfile;
        if (sfuTargetProfile !== this.adaptiveProfile) {
          this.applyQualityProfileToConnection(this.sfuPc, sfuTargetProfile);
        }
      } else {
        for (const peer of this.peers.values()) {
          const pc = peer.connection;
          if (!pc || pc.connectionState !== 'connected') continue;

          if (
            peer.remoteStream?.getVideoTracks().some(t => t.readyState === 'live' && !t.muted) ||
            peer.remoteScreenStream?.getVideoTracks().some(t => t.readyState === 'live' && !t.muted)
          ) {
            hasRemoteVideoActive = true;
          }

          let peerRttSum = 0;
          let peerRttCount = 0;
          let availOutBitrate = 0;
          let peerOutPacketsLost = 0;
          let peerPacketsSent = 0;
          let qualityLimit = 'none';
          let totalEncodeTime = 0;
          let framesEncoded = 0;
          let inVideoRecv = 0;
          let inVideoLost = 0;
          let inAudioRecv = 0;
          let inAudioLost = 0;
          let framesDropped = 0;
          let freezeCount = 0;

          try {
            const stats = await pc.getStats();
            stats.forEach(report => {
              if (report.type === 'candidate-pair' && (report.state === 'succeeded' || report.nominated)) {
                if (typeof report.currentRoundTripTime === 'number') {
                  peerRttSum += report.currentRoundTripTime * 1000;
                  peerRttCount++;
                }
                if (typeof report.availableOutgoingBitrate === 'number' && report.availableOutgoingBitrate > 0) {
                  availOutBitrate = availOutBitrate > 0
                    ? Math.min(availOutBitrate, report.availableOutgoingBitrate)
                    : report.availableOutgoingBitrate;
                }
              }
              if (report.type === 'outbound-rtp' && report.kind === 'video') {
                if (typeof report.packetsSent === 'number') peerPacketsSent += report.packetsSent;
                if (report.qualityLimitationReason === 'cpu') qualityLimit = 'cpu';
                else if (report.qualityLimitationReason === 'bandwidth' && qualityLimit !== 'cpu') qualityLimit = 'bandwidth';
                if (typeof report.totalEncodeTime === 'number') totalEncodeTime += report.totalEncodeTime;
                if (typeof report.framesEncoded === 'number') framesEncoded += report.framesEncoded;
              }
              if (report.type === 'remote-inbound-rtp' && report.kind === 'video') {
                if (typeof report.packetsLost === 'number') peerOutPacketsLost += report.packetsLost;
              }
              if (report.type === 'inbound-rtp' && report.kind === 'video') {
                if (typeof report.packetsReceived === 'number') inVideoRecv += report.packetsReceived;
                if (typeof report.packetsLost === 'number') inVideoLost += report.packetsLost;
                if (typeof report.framesDropped === 'number') framesDropped += report.framesDropped;
                if (typeof report.freezeCount === 'number') freezeCount += report.freezeCount;
              }
              if (report.type === 'inbound-rtp' && report.kind === 'audio') {
                if (typeof report.packetsReceived === 'number') inAudioRecv += report.packetsReceived;
                if (typeof report.packetsLost === 'number') inAudioLost += report.packetsLost;
              }
            });
          } catch (err) {
            continue;
          }

          if (!peer._adaptiveStats) {
            peer._adaptiveStats = {
              prevPacketsSent: peerPacketsSent,
              prevPacketsLost: peerOutPacketsLost,
              prevInVideoRecv: inVideoRecv,
              prevInVideoLost: inVideoLost,
              prevInAudioRecv: inAudioRecv,
              prevInAudioLost: inAudioLost,
              prevFramesDropped: framesDropped,
              prevFreezeCount: freezeCount,
              prevEncodeTime: totalEncodeTime,
              prevFramesEncoded: framesEncoded
            };
          }
          const prev = peer._adaptiveStats;
          const deltaSent = Math.max(0, peerPacketsSent >= prev.prevPacketsSent ? peerPacketsSent - prev.prevPacketsSent : peerPacketsSent);
          const deltaOutLost = Math.max(0, peerOutPacketsLost >= prev.prevPacketsLost ? peerOutPacketsLost - prev.prevPacketsLost : peerOutPacketsLost);
          const deltaInVidRecv = Math.max(0, inVideoRecv >= (prev.prevInVideoRecv || 0) ? inVideoRecv - (prev.prevInVideoRecv || 0) : inVideoRecv);
          const deltaInVidLost = Math.max(0, inVideoLost >= (prev.prevInVideoLost || 0) ? inVideoLost - (prev.prevInVideoLost || 0) : inVideoLost);
          const deltaInAudRecv = Math.max(0, inAudioRecv >= (prev.prevInAudioRecv || 0) ? inAudioRecv - (prev.prevInAudioRecv || 0) : inAudioRecv);
          const deltaInAudLost = Math.max(0, inAudioLost >= (prev.prevInAudioLost || 0) ? inAudioLost - (prev.prevInAudioLost || 0) : inAudioLost);
          const deltaFramesDropped = Math.max(0, framesDropped >= (prev.prevFramesDropped || 0) ? framesDropped - (prev.prevFramesDropped || 0) : 0);
          const deltaFreeze = Math.max(0, freezeCount >= (prev.prevFreezeCount || 0) ? freezeCount - (prev.prevFreezeCount || 0) : 0);
          const deltaEncTime = Math.max(0, totalEncodeTime >= (prev.prevEncodeTime || 0) ? totalEncodeTime - (prev.prevEncodeTime || 0) : 0);
          const deltaFramesEnc = Math.max(0, framesEncoded >= (prev.prevFramesEncoded || 0) ? framesEncoded - (prev.prevFramesEncoded || 0) : 0);

          prev.prevPacketsSent = peerPacketsSent;
          prev.prevPacketsLost = peerOutPacketsLost;
          prev.prevInVideoRecv = inVideoRecv;
          prev.prevInVideoLost = inVideoLost;
          prev.prevInAudioRecv = inAudioRecv;
          prev.prevInAudioLost = inAudioLost;
          prev.prevFramesDropped = framesDropped;
          prev.prevFreezeCount = freezeCount;
          prev.prevEncodeTime = totalEncodeTime;
          prev.prevFramesEncoded = framesEncoded;

          const peerRtt = peerRttCount > 0 ? (peerRttSum / peerRttCount) : 0;
          const outLossRatio = (deltaSent + deltaOutLost) > 15 ? (deltaOutLost / (deltaSent + deltaOutLost)) : 0;
          const inVidLossRatio = (deltaInVidRecv + deltaInVidLost) > 15 ? (deltaInVidLost / (deltaInVidRecv + deltaInVidLost)) : 0;
          const peerLossRatio = Math.max(outLossRatio, inVidLossRatio);
          const peerAudioLossRatio = (deltaInAudRecv + deltaInAudLost) > 12 ? (deltaInAudLost / (deltaInAudRecv + deltaInAudLost)) : 0;
          const avgEncodeMs = deltaFramesEnc > 5 ? ((deltaEncTime / deltaFramesEnc) * 1000) : 0;
          const cpuStruggling = (qualityLimit === 'cpu' || avgEncodeMs > 42 || deltaFreeze >= 2 || loopLagMs > 650 || deltaFramesDropped >= 25);
          if (cpuStruggling) {
            anyCpuLimited = true;
            hasRealCpuLag = true;
          }
          if (availOutBitrate > 0) {
            minAvailOutBitrate = minAvailOutBitrate > 0 ? Math.min(minAvailOutBitrate, availOutBitrate) : availOutBitrate;
          }
          totalInboundFreezeDelta += deltaFreeze;

          if (peerRttCount > 0) {
            summaryRttSum += peerRtt;
            summaryRttCount++;
          }
          summaryDeltaSent += deltaSent + deltaInVidRecv;
          summaryDeltaLost += deltaOutLost + deltaInVidLost;
          summaryAudioTotal += deltaInAudRecv + deltaInAudLost;
          summaryAudioLost += deltaInAudLost;

          // Regula qualidade INDIVIDUALMENTE por conexão e protege o áudio quando rede ou CPU apertam
          const isCritical = (
            peerRtt > 420 ||
            peerLossRatio > 0.09 ||
            peerAudioLossRatio > 0.04 ||
            (availOutBitrate > 0 && availOutBitrate < 220000) ||
            netInfoCritical ||
            (this.hayfaPcMode && (cpuStruggling || peerRtt > 260))
          );
          const isSlowOrWeak = (
            peerRtt > 240 ||
            peerLossRatio > 0.04 ||
            peerAudioLossRatio > 0.015 ||
            qualityLimit === 'cpu' ||
            qualityLimit === 'bandwidth' ||
            cpuStruggling ||
            (availOutBitrate > 0 && availOutBitrate < 420000) ||
            netInfoSlow ||
            this.hayfaPcMode
          );

          let peerTargetProfile = 'balanced';
          if (isCritical && this.audioPriorityMode) {
            peerTargetProfile = 'audio-priority';
          } else if (isCritical || isSlowOrWeak) {
            peerTargetProfile = 'low';
          } else if (peerRtt > 0 && peerRtt < 120 && peerLossRatio < 0.015 && qualityLimit === 'none' && !this.hayfaPcMode && !netInfoSlow) {
            peerTargetProfile = 'high';
          }

          if ((profileRank[peerTargetProfile] || 0) > (profileRank[worstProfile] || 0)) {
            worstProfile = peerTargetProfile;
          }

          if (peerTargetProfile !== peer.adaptiveProfile) {
            peer.adaptiveProfile = peerTargetProfile;
            this.applyQualityProfileToConnection(pc, peerTargetProfile);
          }
        }
      }

      const avgRtt = summaryRttCount > 0 ? (summaryRttSum / summaryRttCount) : navRtt;
      const avgLoss = summaryDeltaSent > 15 ? (summaryDeltaLost / (summaryDeltaSent + summaryDeltaLost)) : 0;
      const avgAudioLoss = summaryAudioTotal > 15 ? (summaryAudioLost / summaryAudioTotal) : 0;
      const summaryProfile = (summaryRttCount === 0 && !netInfoSlow && !this.hayfaPcMode)
        ? (this.adaptiveProfile || 'balanced')
        : worstProfile;

      this.adaptiveProfile = summaryProfile;
      this.adaptiveMetrics = {
        rtt: Math.round(avgRtt),
        packetLoss: +(avgLoss * 100).toFixed(1),
        audioLoss: +(avgAudioLoss * 100).toFixed(1),
        cpuLimited: anyCpuLimited,
        profile: summaryProfile,
        audioPriorityPausedVideo: !!this._autoAudioOnlyPaused,
        lastCheck: Date.now()
      };

      // Proteção automática contra travamento severo: pausa apenas câmeras remotas se o ÁUDIO ou CPU/decode começarem a engasgar
      if (this.audioPriorityMode && !this.audioOnlyDataSaver && !this.isAdminMonitor) {
        const criticalAudioThreat = (
          avgAudioLoss > 0.04 ||
          avgRtt > 540 ||
          avgLoss > 0.12 ||
          netInfoCritical ||
          loopLagMs > 1100 ||
          (this.hayfaPcMode && (totalInboundFreezeDelta >= 5 || loopLagMs > 950))
        );
        const recoveredHealthy = (
          avgAudioLoss < 0.01 &&
          avgRtt < 260 &&
          avgLoss < 0.03 &&
          !netInfoCritical &&
          totalInboundFreezeDelta === 0 &&
          loopLagMs < 250
        );

        if (!this._autoAudioOnlyPaused) {
          if (criticalAudioThreat && hasRemoteVideoActive) {
            this._severeNetStrikes++;
            const strikeLimit = this.hayfaPcMode ? 3 : 3;
            if (this._severeNetStrikes >= strikeLimit) {
              this._severeNetStrikes = 0;
              this._healthyNetStrikes = 0;
              this._autoAudioOnlyPaused = true;
              this.adaptiveMetrics.audioPriorityPausedVideo = true;
              const reason = netInfoCritical ? 'rede-critica' : (avgAudioLoss > 0.04 ? 'perda-audio' : ((anyCpuLimited || loopLagMs > 950) ? 'pc-lento' : 'internet-lenta'));
              console.warn(`[WebRTC][ÁudioPrioridade] Sobrecarga detectada (${reason}). Pausando vídeo recebido para proteger a voz.`);
              if (this.isSfuMode) {
                this.scheduleSfuSubscriptionSync();
              } else {
                for (const [peerId, peer] of this.peers.entries()) {
                  if (!peer || !peer.connection || peer.connection.connectionState === 'closed') continue;
                  this.applyVideoReceivePreference(peer.connection, peer);
                  this.retryNegotiation(peerId, 'audio-priority-pause', false);
                }
              }
              try {
                this.onNetworkAudioPriorityChange({
                  active: true,
                  reason,
                  metrics: this.adaptiveMetrics
                });
              } catch (e) {}
            }
          } else {
            this._severeNetStrikes = Math.max(0, this._severeNetStrikes - 1);
          }
        } else {
          if (recoveredHealthy) {
            this._healthyNetStrikes++;
            if (this._healthyNetStrikes >= 5) {
              this._healthyNetStrikes = 0;
              this._severeNetStrikes = 0;
              this._autoAudioOnlyPaused = false;
              this.adaptiveMetrics.audioPriorityPausedVideo = false;
              console.log('[WebRTC][ÁudioPrioridade] Rede/desempenho estabilizados. Restaurando vídeo remoto.');
              if (this.isSfuMode) {
                this.scheduleSfuSubscriptionSync();
              } else {
                for (const [peerId, peer] of this.peers.entries()) {
                  if (!peer || !peer.connection || peer.connection.connectionState === 'closed') continue;
                  this.applyVideoReceivePreference(peer.connection, peer);
                  this.retryNegotiation(peerId, 'audio-priority-resume', false);
                }
              }
              try {
                this.onNetworkAudioPriorityChange({
                  active: false,
                  reason: 'recovered',
                  metrics: this.adaptiveMetrics
                });
              } catch (e) {}
            }
          } else {
            this._healthyNetStrikes = Math.max(0, this._healthyNetStrikes - 1);
          }
        }
      }

      // Alerta visual discreto de rede/ping alto para este participante (e sincronizado com os demais)
      if (!this.isAdminMonitor) {
        const roundedRtt = Math.round(avgRtt || 0);
        const lossPct = +(avgLoss * 100).toFixed(1);
        const audioLossPct = +(avgAudioLoss * 100).toFixed(1);
        const reasons = [];
        if (roundedRtt >= 180) reasons.push(`Ping alto: ${roundedRtt} ms`);
        if (audioLossPct >= 1.5) reasons.push(`Perda de áudio: ${audioLossPct}%`);
        if (lossPct >= 3.0) reasons.push(`Perda de pacotes: ${lossPct}%`);
        if (minAvailOutBitrate > 0 && minAvailOutBitrate < 280000) reasons.push(`Internet lenta (${Math.round(minAvailOutBitrate / 1000)} kbps)`);
        if (netInfoCritical || (netInfoSlow && roundedRtt >= 120)) reasons.push(`Rede instável (${effType || 'sinal fraco'})`);
        if (this._autoAudioOnlyPaused) reasons.push('Áudio priorizado (rede/PC instável)');
        else if (hasRealCpuLag) reasons.push('PC sobrecarregado');

        const isCriticalAlert = (
          roundedRtt >= 320 ||
          audioLossPct >= 3.5 ||
          lossPct >= 7.0 ||
          netInfoCritical ||
          !!this._autoAudioOnlyPaused
        );
        const hasIssueNow = reasons.length > 0;

        if (hasIssueNow) {
          this._netAlertGoodStrikes = 0;
          if (isCriticalAlert || roundedRtt >= 220 || lossPct >= 4.0) {
            this._netAlertBadStrikes = 2;
          } else {
            this._netAlertBadStrikes = Math.min(2, (this._netAlertBadStrikes || 0) + 1);
          }
        } else {
          this._netAlertBadStrikes = 0;
          this._netAlertGoodStrikes = Math.min(2, (this._netAlertGoodStrikes || 0) + 1);
        }

        let nextNetAlert = null;
        if (this._netAlertBadStrikes >= 2 || (this.userInfo?.netAlert && this._netAlertGoodStrikes < 2)) {
          let msgText = reasons.length > 0
            ? reasons.join(' • ').slice(0, 140)
            : (this.userInfo?.netAlert?.msg || 'Conexão instável');
          if (roundedRtt > 0 && !/Ping/i.test(msgText)) {
            msgText = `${msgText} • Ping atual: ${roundedRtt} ms`.slice(0, 140);
          }
          nextNetAlert = {
            rtt: roundedRtt,
            loss: lossPct,
            aLoss: audioLossPct,
            lv: isCriticalAlert ? 2 : 1,
            msg: msgText
          };
        }

        const prevNetAlert = this.userInfo?.netAlert || null;
        const flippedState = !!nextNetAlert !== !!prevNetAlert;
        const lvChanged = !!(nextNetAlert && prevNetAlert && nextNetAlert.lv !== prevNetAlert.lv);
        const rttShifted = !!(nextNetAlert && prevNetAlert && Math.abs((nextNetAlert.rtt || 0) - (prevNetAlert.rtt || 0)) >= 45);
        const msgChanged = !!(nextNetAlert && prevNetAlert && nextNetAlert.msg !== prevNetAlert.msg);

        this.userInfo.netAlert = nextNetAlert;
        try {
          this.onLocalNetworkAlert(nextNetAlert);
        } catch (e) {}

        const nowAlertTs = Date.now();
        const shouldSendDc = flippedState || lvChanged || ((rttShifted || msgChanged) && (nowAlertTs - (this._lastNetAlertBroadcastAt || 0) >= 6000));
        const shouldWriteRtdb = (flippedState || lvChanged)
          ? (nowAlertTs - (this._lastNetAlertWriteAt || 0) >= 12000)
          : (!!nextNetAlert && (rttShifted || msgChanged) && (nowAlertTs - (this._lastNetAlertWriteAt || 0) >= 22000));

        if (shouldSendDc || shouldWriteRtdb) {
          this._lastNetAlertBroadcastAt = nowAlertTs;
          if (shouldWriteRtdb) {
            this._lastNetAlertWriteAt = nowAlertTs;
            this.broadcastMetadata(false);
          } else {
            this.broadcastMetadata(false, { skipFirebase: true });
          }
        }
      }
    }, 3500);
  }

  stopAdaptiveNetworkMonitor() {
    if (this.adaptiveInterval) {
      clearInterval(this.adaptiveInterval);
      this.adaptiveInterval = null;
    }
    if (this.userInfo && this.userInfo.netAlert) {
      this.userInfo.netAlert = null;
    }
    try { this.onLocalNetworkAlert(null); } catch (e) {}
  }

  applyQualityProfileToConnection(pc, profile = null) {
    if (!pc) return;
    let resolvedProfile = profile;
    if (!resolvedProfile && this.peers) {
      for (const peer of this.peers.values()) {
        if (peer.connection === pc) {
          resolvedProfile = peer.adaptiveProfile;
          break;
        }
      }
    }
    resolvedProfile = resolvedProfile || this.adaptiveProfile || (this.hayfaPcMode ? 'low' : 'balanced');
    try {
      const senders = pc.getSenders();
      senders.forEach(sender => {
        this.applySenderQualityParameters(sender, resolvedProfile);
      });
    } catch (e) {}
  }

  applyQualityProfileToAllSenders(profile = null) {
    if (this.isSfuMode && this.sfuPc) {
      this.applyQualityProfileToConnection(this.sfuPc, profile || this.adaptiveProfile || (this.hayfaPcMode ? 'low' : 'balanced'));
    }
    if (!this.peers) return;
    for (const peer of this.peers.values()) {
      if (peer.connection) {
        this.applyQualityProfileToConnection(peer.connection, profile || peer.adaptiveProfile || (this.hayfaPcMode ? 'low' : 'balanced'));
      }
    }
  }

  applyVideoReceivePreference(pc, peerData = null) {
    if (!pc) return;
    try {
      const screenTracks = this.screenStream ? this.screenStream.getTracks() : [];
      const transceivers = pc.getTransceivers();
      const isPassive = this.isObserver || this.isAdminMonitor;
      const peerIsPassiveOnly = !!(peerData?.peerInfo?.observer || peerData?.peerInfo?.adminMonitor);
      const pauseRemoteVideo = !!(this.audioOnlyDataSaver || this._autoAudioOnlyPaused);
      for (const tr of transceivers) {
        if (!tr || tr.direction === 'stopped') continue;
        const senderKind = tr.sender?.track?.kind;
        const receiverKind = tr.receiver?.track?.kind;
        if (senderKind !== 'video' && receiverKind !== 'video') continue;

        // Transmissao de tela enviada por este aparelho continua sendonly
        if (tr.sender?.track && screenTracks.includes(tr.sender.track)) {
          continue;
        }

        const isCameraTr = (peerData && tr === peerData.cameraTransceiver) || !!(tr.sender?.track && tr.sender.track.kind === 'video');
        if (this.isAdminMonitor && peerIsPassiveOnly) {
          if (tr.direction !== 'inactive') tr.direction = 'inactive';
        } else if (pauseRemoteVideo) {
          if (isCameraTr && !isPassive && !this.userInfo.videoOff && tr.sender?.track) {
            if (tr.direction !== 'sendonly') tr.direction = 'sendonly';
          } else {
            if (tr.direction !== 'inactive') tr.direction = 'inactive';
          }
        } else {
          if (isCameraTr) {
            const desired = isPassive ? 'recvonly' : 'sendrecv';
            if (tr.direction !== desired) tr.direction = desired;
          } else {
            // Transceiver de tela remota recebida
            if (tr.direction === 'inactive') tr.direction = 'recvonly';
          }
        }
      }
    } catch (e) {}
  }

  setAudioOnlyDataSaver(enabled) {
    const next = !!enabled;
    const changed = (this.audioOnlyDataSaver !== next);
    this.audioOnlyDataSaver = next;
    if (this.isSfuMode) {
      if (changed) this.scheduleSfuSubscriptionSync();
      return;
    }
    if (!this.peers) return;
    for (const [peerId, peer] of this.peers.entries()) {
      if (!peer || !peer.connection || peer.connection.connectionState === 'closed') continue;
      this.applyVideoReceivePreference(peer.connection, peer);
      if (changed) {
        this.retryNegotiation(peerId, next ? 'data-saver-on' : 'data-saver-off', false);
      }
    }
  }

  async applySenderQualityParameters(sender, profile = 'balanced') {
    if (!sender || !sender.track) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }

      if (sender.track.kind === 'video') {
        const isScreen = this.screenStream && this.screenStream.getVideoTracks().some(t => t.id === sender.track.id);
        const lowPriority = (profile === 'audio-priority' || profile === 'low' || this.hayfaPcMode) ? 'very-low' : 'low';
        params.encodings[0].priority = lowPriority;
        params.encodings[0].networkPriority = lowPriority;

        if (isScreen) {
          // Transmissão de tela continua nítida mesmo em salas grandes (apenas 1 por vez), reduzindo só se a rede/CPU realmente exigir
          if (profile === 'audio-priority') {
            params.encodings[0].maxBitrate = 320000;
            params.encodings[0].maxFramerate = 12;
            params.encodings[0].scaleResolutionDownBy = 1.5;
          } else if (this.hayfaPcMode) {
            params.encodings[0].maxBitrate = 450000;
            params.encodings[0].maxFramerate = 15;
            params.encodings[0].scaleResolutionDownBy = 1.33;
          } else if (profile === 'low') {
            params.encodings[0].maxBitrate = 750000;
            params.encodings[0].maxFramerate = 20;
            params.encodings[0].scaleResolutionDownBy = 1.0;
          } else if (profile === 'high') {
            params.encodings[0].maxBitrate = 1800000;
            params.encodings[0].maxFramerate = 30;
            params.encodings[0].scaleResolutionDownBy = 1.0;
          } else {
            params.encodings[0].maxBitrate = 1050000;
            params.encodings[0].maxFramerate = 24;
            params.encodings[0].scaleResolutionDownBy = 1.0;
          }
        } else if (params.encodings.length >= 2) {
          // Câmera publicada com Simulcast (camada 'h' normal + camada 'l' ultra-leve para Vivobook / salas cheias)
          const highEnc = params.encodings.find((e) => e.rid === 'h') || params.encodings[0];
          const lowEnc = params.encodings.find((e) => e.rid === 'l') || params.encodings[1];
          const tier = this.getRoomVideoAudienceTier();

          highEnc.active = true;
          highEnc.priority = lowPriority;
          highEnc.networkPriority = lowPriority;
          if (profile === 'audio-priority') {
            highEnc.maxBitrate = 95000;
            highEnc.maxFramerate = 12;
            highEnc.scaleResolutionDownBy = 2.0;
          } else if (this.hayfaPcMode) {
            highEnc.maxBitrate = 125000;
            highEnc.maxFramerate = 12;
            highEnc.scaleResolutionDownBy = 1.5;
          } else if (tier.isLargeCrowd || profile === 'low') {
            highEnc.maxBitrate = tier.isLargeCrowd ? 170000 : 190000;
            highEnc.maxFramerate = 15;
            highEnc.scaleResolutionDownBy = tier.isLargeCrowd ? 1.5 : 1.33;
          } else if (tier.isMediumCrowd || profile !== 'high') {
            highEnc.maxBitrate = tier.isMediumCrowd ? 300000 : 420000;
            highEnc.maxFramerate = tier.isMediumCrowd ? 20 : 24;
            highEnc.scaleResolutionDownBy = tier.isMediumCrowd ? 1.2 : 1.0;
          } else {
            highEnc.maxBitrate = 850000;
            highEnc.maxFramerate = 30;
            highEnc.scaleResolutionDownBy = 1.0;
          }

          lowEnc.active = !this.hayfaPcMode && profile !== 'audio-priority';
          lowEnc.priority = 'very-low';
          lowEnc.networkPriority = 'very-low';
          lowEnc.maxBitrate = 90000;
          lowEnc.maxFramerate = 12;
          lowEnc.scaleResolutionDownBy = 2.0;
        } else {
          const tier = this.getRoomVideoAudienceTier();
          if (profile === 'audio-priority') {
            params.encodings[0].maxBitrate = 80000;
            params.encodings[0].maxFramerate = 10;
            params.encodings[0].scaleResolutionDownBy = 2.5;
          } else if (this.hayfaPcMode) {
            params.encodings[0].maxBitrate = 125000;
            params.encodings[0].maxFramerate = 12;
            params.encodings[0].scaleResolutionDownBy = 1.5;
          } else if (tier.isLargeCrowd || profile === 'low') {
            params.encodings[0].maxBitrate = tier.isLargeCrowd ? 145000 : 170000;
            params.encodings[0].maxFramerate = 15;
            params.encodings[0].scaleResolutionDownBy = tier.isLargeCrowd ? 1.75 : 1.5;
          } else if (tier.isMediumCrowd || profile !== 'high') {
            params.encodings[0].maxBitrate = tier.isMediumCrowd ? 280000 : 420000;
            params.encodings[0].maxFramerate = tier.isMediumCrowd ? 20 : 24;
            params.encodings[0].scaleResolutionDownBy = tier.isMediumCrowd ? 1.33 : 1.0;
          } else {
            params.encodings[0].maxBitrate = 950000;
            params.encodings[0].maxFramerate = 30;
            params.encodings[0].scaleResolutionDownBy = 1.0;
          }
        }
        params.degradationPreference = 'balanced';
      } else if (sender.track.kind === 'audio') {
        const targetBitrate = (profile === 'low' || profile === 'audio-priority' || this.hayfaPcMode) ? 48000 : 64000;
        const enc = params.encodings[0];
        if (
          enc.priority === 'high' &&
          enc.networkPriority === 'high' &&
          enc.maxBitrate === targetBitrate
        ) {
          return;
        }
        enc.priority = 'high';
        enc.networkPriority = 'high';
        enc.maxBitrate = targetBitrate;
      }

      await sender.setParameters(params);
    } catch (err) {}
  }

  // ============================================================================
  // CLOUDFLARE REALTIME SFU ENGINE (1 conexão WebRTC única por participante)
  // ============================================================================

  enqueueSfuOp(fn) {
    const next = this._sfuOpQueue.then(() => fn()).catch((err) => {
      console.warn('[WebRTC][SFU] Erro na fila de operação SFU:', err?.message || err);
      throw err;
    });
    this._sfuOpQueue = next.catch(() => {});
    return next;
  }

  async sfuApiFetch(path, method = 'GET', bodyObj = undefined, { keepalive = false, timeoutMs = 12000 } = {}) {
    if (!this.sfuEndpoint) {
      throw new Error('Endpoint Cloudflare SFU não configurado.');
    }
    const url = `${this.sfuEndpoint}${path}`;
    const controller = (!keepalive && typeof AbortController !== 'undefined') ? new AbortController() : null;
    const timer = controller ? setTimeout(() => {
      try { controller.abort(); } catch (e) {}
    }, timeoutMs) : null;
    const init = {
      method,
      headers: {},
      ...(keepalive ? { keepalive: true } : {}),
      ...(controller ? { signal: controller.signal } : {})
    };
    if (bodyObj !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(bodyObj);
    }
    let res;
    try {
      res = await fetch(url, init);
    } catch (fetchErr) {
      if (fetchErr && fetchErr.name === 'AbortError') {
        const err = new Error(`SFU Timeout (${timeoutMs}ms) em ${method} ${path}`);
        err.status = 408;
        throw err;
      }
      throw fetchErr;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = data?.errorDescription || data?.message || data?.error || `HTTP ${res.status}`;
      const err = new Error(`SFU HTTP ${res.status}: ${msg}`);
      err.status = res.status;
      throw err;
    }
    if (data && data.errorCode) {
      const err = new Error(`SFU ${data.errorCode}: ${data.errorDescription || 'Erro na sessão Cloudflare Calls'}`);
      err.errorCode = data.errorCode;
      throw err;
    }
    return data || {};
  }

  isSfuPeerConnected(pc = this.sfuPc) {
    if (!pc || pc.connectionState === 'closed') return false;
    if (this._sfuConnectedOnce) return true;
    if (typeof pc.connectionState === 'string') {
      return pc.connectionState === 'connected';
    }
    return pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
  }

  notifySfuConnectedWaiters() {
    if (!this._sfuConnectedWaiters || this._sfuConnectedWaiters.size === 0) return;
    for (const resolve of Array.from(this._sfuConnectedWaiters)) {
      try { resolve(true); } catch (e) {}
    }
    this._sfuConnectedWaiters.clear();
  }

  waitForSfuConnected(pc = this.sfuPc, timeoutMs = 12000) {
    if (!pc || pc.connectionState === 'closed' || this._leftRoom || this.sfuPc !== pc) {
      return Promise.resolve(false);
    }
    if (this.isSfuPeerConnected(pc)) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._sfuConnectedWaiters?.delete(onConnected);
        try { pc.removeEventListener('connectionstatechange', onState); } catch (e) {}
        try { pc.removeEventListener('iceconnectionstatechange', onState); } catch (e) {}
        resolve(!!ok);
      };
      const onConnected = () => finish(true);
      const onState = () => {
        if (this._leftRoom || this.sfuPc !== pc || pc.connectionState === 'closed' || pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
          finish(false);
          return;
        }
        if (this.isSfuPeerConnected(pc)) {
          finish(true);
        }
      };
      const timer = setTimeout(() => finish(this.isSfuPeerConnected(pc)), timeoutMs);
      this._sfuConnectedWaiters?.add(onConnected);
      pc.addEventListener('connectionstatechange', onState);
      pc.addEventListener('iceconnectionstatechange', onState);
    });
  }

  async sfuApiFetchWith425Retry(path, method = 'GET', bodyObj = undefined, maxRetries = 3) {
    let attempt = 0;
    while (true) {
      try {
        return await this.sfuApiFetch(path, method, bodyObj);
      } catch (err) {
        const is425 = err?.status === 425 || String(err?.message || '').includes('HTTP 425');
        if (!is425 || attempt >= maxRetries || this._leftRoom) {
          throw err;
        }
        attempt += 1;
        const delayMs = 280 * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  waitForIceGatheringComplete(pc, timeoutMs = 950) {
    if (!pc || pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { pc.removeEventListener('icegatheringstatechange', onState); } catch (e) {}
        try { pc.removeEventListener('icecandidate', onCand); } catch (e) {}
        resolve();
      };
      const onState = () => {
        if (pc.iceGatheringState === 'complete') done();
      };
      const onCand = (ev) => {
        if (!ev || !ev.candidate) done();
      };
      const timer = setTimeout(done, timeoutMs);
      pc.addEventListener('icegatheringstatechange', onState);
      pc.addEventListener('icecandidate', onCand);
    });
  }

  syncSfuTracksUserInfo() {
    if (!this.userInfo) return;
    this.userInfo.sfuSessionId = this.isSfuMode ? (this.sfuSessionId || null) : null;
    const activeTracks = {};
    for (const [k, entry] of Object.entries(this.sfuPublishedTracks || {})) {
      if (entry && entry.trackName) {
        activeTracks[entry.trackName] = k;
        if (k === 'camera' && entry.hasSimulcast) {
          activeTracks.cameraSimulcast = true;
        }
      }
    }
    this.userInfo.sfuTracks = this.isSfuMode ? activeTracks : null;
  }

  createSfuVirtualPeer(peerId, peerInfo) {
    return {
      isSfuVirtual: true,
      peerId,
      peerInfo: { ...(peerInfo || {}) },
      connection: null,
      remoteStream: new MediaStream(),
      remoteAudioStream: new MediaStream(),
      remoteScreenStream: new MediaStream(),
      whisperStream: null,
      whisperActive: false,
      dataChannel: null,
      _dcWaiters: new Set(),
      _tileNotified: false,
      screenEndGraceTimer: null,
      screenEndGraceExtends: 0,
      cameraEndGraceTimer: null,
      cameraEndGraceExtends: 0,
      audioEndGraceTimer: null,
      audioEndGraceExtends: 0,
      adaptiveProfile: this.hayfaPcMode ? 'low' : 'balanced'
    };
  }

  async initSfuConnection() {
    const baseIce = getSavedIceServers();
    const customTurnServers = baseIce.filter((s) => {
      const u = Array.isArray(s?.urls) ? s.urls.join(',') : String(s?.urls || '');
      return u.includes('turn:') || u.includes('turns:');
    });
    const iceServers = [
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'stun:stun.l.google.com:19302' },
      ...customTurnServers
    ];
    this._sfuSubRetryCount = 0;

    const sessionResp = await this.sfuApiFetch('/sessions/new', 'POST');
    if (!sessionResp || !sessionResp.sessionId) {
      throw new Error('Cloudflare SFU não retornou sessionId.');
    }

    this.sfuSessionId = sessionResp.sessionId;
    this._sfuInitialOfferSent = false;
    this._sfuConnectedOnce = false;
    this.notifySfuConnectedWaiters();
    this._sfuStatsPrev = null;
    this.sfuPublishedTracks = {};
    this.sfuSubscriptions.clear();
    this.sfuMidMap.clear();

    const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 2 });
    this.sfuPc = pc;

    pc.ontrack = (event) => this.handleSfuTrack(event);

    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      console.log(`[WebRTC][SFU] ICE: ${state}`);
      if (state === 'connected' || state === 'completed') {
        if (typeof pc.connectionState !== 'string') {
          this._sfuConnectedOnce = true;
          this.notifySfuConnectedWaiters();
          this.scheduleSfuSubscriptionSync(40);
        }
        if (this._sfuDisconnectTimer) {
          clearTimeout(this._sfuDisconnectTimer);
          this._sfuDisconnectTimer = null;
        }
        this.applyQualityProfileToConnection(pc, this.adaptiveProfile || 'balanced');
      } else if (state === 'disconnected') {
        if (!this._sfuDisconnectTimer) {
          this._sfuDisconnectTimer = setTimeout(() => {
            this._sfuDisconnectTimer = null;
            if (!this._leftRoom && this.isSfuMode && this.sfuPc === pc && pc.iceConnectionState === 'disconnected') {
              this.reconnectSfuSession('ice-disconnected').catch(() => {});
            }
          }, 8000);
        }
      } else if (state === 'failed') {
        if (this._sfuDisconnectTimer) {
          clearTimeout(this._sfuDisconnectTimer);
          this._sfuDisconnectTimer = null;
        }
        this.notifySfuConnectedWaiters();
        this._emitTelemetry('error', 'sfu', 'Conexão ICE com Cloudflare SFU falhou', `session=${this.sfuSessionId}`);
        this.reconnectSfuSession('ice-failed').catch(() => {});
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      console.log(`[WebRTC][SFU] Estado: ${state}`);
      if (state === 'connected') {
        this._sfuConnectedOnce = true;
        this.notifySfuConnectedWaiters();
        this.applyQualityProfileToConnection(pc, this.adaptiveProfile || 'balanced');
        if (this.peers && this.peers.size > 0) {
          this.scheduleSfuSubscriptionSync(40);
        }
      } else if (state === 'failed') {
        this.notifySfuConnectedWaiters();
        this._emitTelemetry('error', 'sfu', 'Conexão WebRTC com Cloudflare SFU falhou', `session=${this.sfuSessionId}`);
        this.reconnectSfuSession('conn-failed').catch(() => {});
      }
    };

    this.syncSfuTracksUserInfo();

    // Publica faixas locais iniciais (voz para não-adminMonitor; câmera se já ligada)
    const initialPublish = [];
    if (!this.isAdminMonitor) {
      const voiceTrack = this.getActiveOutgoingAudioTrack();
      if (voiceTrack && voiceTrack.readyState === 'live') {
        initialPublish.push({
          key: 'voice',
          trackName: 'voice',
          track: voiceTrack,
          stream: this.getVoiceSendStream(voiceTrack)
        });
      }
      if (!this.isObserver && this.userInfo.videoOff === false) {
        const camTrack = this.localStream?.getVideoTracks()[0];
        if (camTrack && camTrack.readyState === 'live') {
          initialPublish.push({
            key: 'camera',
            trackName: 'camera',
            track: camTrack,
            stream: this.localStream
          });
        }
      }
    }

    // Garante que o PeerConnection estabeleça a sessão inicial com o SFU mesmo sem microfone/câmera ou no modo Monitor
    if (initialPublish.length === 0) {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          if (this._sfuDummyAudioCtx) {
            try { this._sfuDummyAudioCtx.close(); } catch (e) {}
          }
          const dummyCtx = new AudioCtx();
          this._sfuDummyAudioCtx = dummyCtx;
          const dest = dummyCtx.createMediaStreamDestination();
          const silentTrack = dest.stream.getAudioTracks()[0];
          if (silentTrack) {
            initialPublish.push({
              key: 'monitor-idle',
              trackName: 'monitor-idle',
              track: silentTrack,
              stream: dest.stream,
              ephemeralSilent: true
            });
          }
        }
      } catch (e) {}
    }

    if (initialPublish.length > 0) {
      await this.sfuPublishTracks(initialPublish);
    }
  }

  async reconnectSfuSession(reason = 'unknown') {
    if (this._leftRoom || !this.isSfuMode || !this.sfuEndpoint || this._sfuReconnecting) return;
    this._sfuReconnecting = true;
    console.warn(`[WebRTC][SFU] Reconectando sessão SFU (${reason})...`);
    try {
      if (this._sfuSyncTimer) {
        clearTimeout(this._sfuSyncTimer);
        this._sfuSyncTimer = null;
      }
      if (this._sfuDisconnectTimer) {
        clearTimeout(this._sfuDisconnectTimer);
        this._sfuDisconnectTimer = null;
      }
      if (this.sfuPc) {
        try { this.sfuPc.ontrack = null; } catch (e) {}
        try { this.sfuPc.oniceconnectionstatechange = null; } catch (e) {}
        try { this.sfuPc.onconnectionstatechange = null; } catch (e) {}
        try { this.sfuPc.close(); } catch (e) {}
        this.sfuPc = null;
      }
      this.sfuSessionId = null;
      this.sfuPublishedTracks = {};
      this.sfuSubscriptions.clear();
      this.sfuMidMap.clear();
      this._sfuStatsPrev = null;
      this._sfuTracksUpdateUnsupported = false;

      await this.initSfuConnection();

      // Re-publica transmissão de tela e sussurro caso estivessem ativos
      if (this.isScreenSharing && this.screenStream && !this.isObserver && !this.isAdminMonitor) {
        const sv = this.screenStream.getVideoTracks()[0] || null;
        const sa = this.screenStream.getAudioTracks()[0] || null;
        await this.syncSfuScreenTracks(sv, sa).catch(() => {});
      }
      if (this.isObserver && !this.isAdminMonitor && this.whisperTargets.size > 0) {
        await this.syncSfuWhisperTrack(true).catch(() => {});
      }

      this.broadcastMetadata();
      this.scheduleSfuSubscriptionSync();
      console.log(`[WebRTC][SFU] Sessão SFU restaurada (${this.sfuSessionId}).`);
    } catch (err) {
      console.warn('[WebRTC][SFU] Falha ao reconectar sessão SFU:', err?.message || err);
      if (!this._leftRoom && this.isSfuMode) {
        setTimeout(() => {
          if (!this._leftRoom && this.isSfuMode && (!this.sfuPc || this.sfuPc.connectionState === 'failed' || this.sfuPc.connectionState === 'closed')) {
            this.reconnectSfuSession('retry-after-fail').catch(() => {});
          }
        }, 3500);
      }
    } finally {
      this._sfuReconnecting = false;
    }
  }

  async closeSfuConnection(syncBroadcast = false) {
    if (this._sfuSyncTimer) {
      clearTimeout(this._sfuSyncTimer);
      this._sfuSyncTimer = null;
    }
    if (this._sfuDisconnectTimer) {
      clearTimeout(this._sfuDisconnectTimer);
      this._sfuDisconnectTimer = null;
    }
    const oldPc = this.sfuPc;
    this.sfuPc = null;
    this.sfuSessionId = null;
    this._sfuInitialOfferSent = false;
    this._sfuConnectedOnce = false;
    this.notifySfuConnectedWaiters();
    if (this._sfuDummyAudioCtx) {
      try { this._sfuDummyAudioCtx.close(); } catch (e) {}
      this._sfuDummyAudioCtx = null;
    }
    this.sfuPublishedTracks = {};
    this.sfuSubscriptions.clear();
    this.sfuMidMap.clear();
    this._sfuStatsPrev = null;
    if (this.userInfo) {
      this.userInfo.sfuSessionId = null;
      this.userInfo.sfuTracks = null;
    }
    if (oldPc) {
      try { oldPc.ontrack = null; } catch (e) {}
      try { oldPc.oniceconnectionstatechange = null; } catch (e) {}
      try { oldPc.onconnectionstatechange = null; } catch (e) {}
      try { oldPc.close(); } catch (e) {}
    }
    if (syncBroadcast && !this._leftRoom) {
      this.broadcastMetadata();
    }
  }

  async ensureSfuStableSignaling(pc = this.sfuPc) {
    if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') return;
    try {
      if (pc.signalingState === 'have-remote-offer') {
        await pc.setRemoteDescription({ type: 'rollback' }).catch(() => {});
      } else if (pc.signalingState === 'have-local-offer') {
        await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
      }
    } catch (e) {}
  }

  async sfuPublishTracks(items) {
    if (!Array.isArray(items) || items.length === 0) return { publishedKeys: [] };
    return this.enqueueSfuOp(async () => {
      const pc = this.sfuPc;
      const sessionId = this.sfuSessionId;
      if (!pc || !sessionId || pc.connectionState === 'closed' || this._leftRoom) {
        throw new Error('Sessão Cloudflare SFU fechada ou desconectada.');
      }

      if (this._sfuInitialOfferSent && !this.isSfuPeerConnected(pc)) {
        const ready = await this.waitForSfuConnected(pc, 12000);
        if (!ready || this.sfuPc !== pc || this._leftRoom) {
          throw new Error('Conexão Cloudflare SFU não ficou pronta a tempo para publicar mídia.');
        }
      }

      await this.ensureSfuStableSignaling(pc);

      const added = [];
      for (const item of items) {
        if (!item || !item.track || item.track.readyState === 'ended') continue;
        const canPublishSimulcast = (
          item.key === 'camera' &&
          !this.hayfaPcMode &&
          this.adaptiveProfile !== 'audio-priority'
        );
        let tr = null;
        let hasSimulcast = false;
        if (canPublishSimulcast) {
          try {
            tr = pc.addTransceiver(item.track, {
              direction: 'sendonly',
              streams: item.stream ? [item.stream] : [],
              sendEncodings: [
                { rid: 'h', scaleResolutionDownBy: 1.0, maxBitrate: 420000, maxFramerate: 24 },
                { rid: 'l', scaleResolutionDownBy: 2.0, maxBitrate: 90000, maxFramerate: 12 }
              ]
            });
            hasSimulcast = true;
          } catch (simErr) {
            tr = null;
          }
        }
        if (!tr) {
          tr = pc.addTransceiver(item.track, {
            direction: 'sendonly',
            streams: item.stream ? [item.stream] : []
          });
        }
        added.push({ ...item, transceiver: tr, hasSimulcast });
      }
      if (added.length === 0) return { publishedKeys: [] };

      let resp = null;
      const validAdded = [];
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await this.waitForIceGatheringComplete(pc, 700);

        for (const it of added) {
          if (it.transceiver && it.transceiver.mid) {
            validAdded.push(it);
          }
        }
        if (validAdded.length === 0) {
          await this.ensureSfuStableSignaling(pc);
          throw new Error('Nenhuma faixa gerou transceiver válido para envio.');
        }

        const tracksPayload = validAdded.map(it => ({
          location: 'local',
          mid: String(it.transceiver.mid),
          trackName: it.trackName
        }));

        const reqBody = {
          sessionDescription: {
            type: pc.localDescription.type,
            sdp: pc.localDescription.sdp
          },
          tracks: tracksPayload
        };

        resp = this._sfuInitialOfferSent
          ? await this.sfuApiFetchWith425Retry(`/sessions/${encodeURIComponent(sessionId)}/tracks/new`, 'POST', reqBody)
          : await this.sfuApiFetch(`/sessions/${encodeURIComponent(sessionId)}/tracks/new`, 'POST', reqBody);

        // Cloudflare Calls retorna sessionDescription (type: 'answer') com requiresImmediateRenegotiation=false;
        // é obrigatório aplicar setRemoteDescription sempre que sessionDescription vier na resposta!
        if (resp.sessionDescription && resp.sessionDescription.sdp) {
          await pc.setRemoteDescription(new RTCSessionDescription(resp.sessionDescription));
          this._sfuInitialOfferSent = true;
        } else if (pc.signalingState !== 'stable') {
          await this.ensureSfuStableSignaling(pc);
        }
      } catch (err) {
        await this.ensureSfuStableSignaling(pc);
        for (const it of added) {
          try { await it.transceiver?.sender?.replaceTrack(null); } catch (e) {}
          try { if (it.transceiver) it.transceiver.direction = 'inactive'; } catch (e) {}
        }
        throw err;
      }

      const respTracks = Array.isArray(resp?.tracks) ? resp.tracks : [];
      const failedItems = [];
      const publishedKeys = [];

      for (let i = 0; i < validAdded.length; i++) {
        const it = validAdded[i];
        const rt = respTracks[i];
        if (rt && rt.errorCode) {
          failedItems.push({ key: it.key, errorCode: rt.errorCode, errorDescription: rt.errorDescription });
          try { await it.transceiver?.sender?.replaceTrack(null); } catch (e) {}
          try { if (it.transceiver) it.transceiver.direction = 'inactive'; } catch (e) {}
          continue;
        }
        if (it.ephemeralSilent) continue;
        if (it.transceiver && it.transceiver.mid) {
          this.sfuPublishedTracks[it.key] = {
            key: it.key,
            trackName: it.trackName,
            mid: String(it.transceiver.mid),
            transceiver: it.transceiver,
            hasSimulcast: !!it.hasSimulcast
          };
          publishedKeys.push(it.key);
          this.applySenderQualityParameters(it.transceiver.sender, this.adaptiveProfile || 'balanced');
        }
      }

      this.syncSfuTracksUserInfo();

      if (failedItems.length > 0) {
        const criticalFailed = failedItems.some(f => f.key !== 'screenAudio');
        if (criticalFailed || publishedKeys.length === 0) {
          const summary = failedItems.map(f => `${f.key}:${f.errorCode}`).join(', ');
          const err = new Error(`SFU rejeitou publicação (${summary})`);
          err.failedItems = failedItems;
          throw err;
        }
      }

      return {
        publishedKeys,
        audioDropped: failedItems.some(f => f.key === 'screenAudio')
      };
    });
  }

  async sfuUnpublishTracks(keys) {
    if (!Array.isArray(keys) || keys.length === 0) return;
    return this.enqueueSfuOp(async () => {
      const pc = this.sfuPc;
      const sessionId = this.sfuSessionId;
      if (!pc || !sessionId || pc.connectionState === 'closed' || this._leftRoom) return;

      if (!this.isSfuPeerConnected(pc)) {
        const ready = await this.waitForSfuConnected(pc, 12000);
        if (!ready || this.sfuPc !== pc || this._leftRoom) return;
      }

      const toClose = [];
      for (const k of keys) {
        const entry = this.sfuPublishedTracks[k];
        if (entry && entry.mid) {
          toClose.push({ key: k, entry });
        }
      }
      if (toClose.length === 0) return;

      for (const { entry } of toClose) {
        try { await entry.transceiver.sender.replaceTrack(null); } catch (e) {}
        try { entry.transceiver.direction = 'inactive'; } catch (e) {}
      }

      await this.ensureSfuStableSignaling(pc);

      let resp = null;
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await this.waitForIceGatheringComplete(pc, 500);

        resp = await this.sfuApiFetchWith425Retry(
          `/sessions/${encodeURIComponent(sessionId)}/tracks/close`,
          'PUT',
          {
            tracks: toClose.map(({ entry }) => ({ mid: String(entry.mid) })),
            sessionDescription: {
              type: pc.localDescription.type,
              sdp: pc.localDescription.sdp
            },
            force: false
          }
        ).catch(() => null);

        if (resp && resp.sessionDescription && resp.sessionDescription.sdp) {
          await pc.setRemoteDescription(new RTCSessionDescription(resp.sessionDescription)).catch(() => {});
        }
      } finally {
        if (pc.signalingState !== 'stable') {
          await this.ensureSfuStableSignaling(pc);
        }
      }

      for (const { key } of toClose) {
        delete this.sfuPublishedTracks[key];
      }
      this.syncSfuTracksUserInfo();
    });
  }

  async publishOrReplaceSfuTrack(key, track, trackName, stream = null) {
    if (!this.isSfuMode || !this.sfuPc || !this.sfuSessionId || !track) return;
    const existing = this.sfuPublishedTracks[key];
    if (existing && existing.transceiver && existing.transceiver.sender && existing.transceiver.direction !== 'inactive') {
      try {
        await existing.transceiver.sender.replaceTrack(track);
        if (stream && typeof existing.transceiver.sender.setStreams === 'function') {
          existing.transceiver.sender.setStreams(stream);
        }
        this.applySenderQualityParameters(existing.transceiver.sender, this.adaptiveProfile || 'balanced');
        return;
      } catch (e) {}
    }
    if (existing && existing.mid) {
      await this.sfuUnpublishTracks([key]).catch(() => {});
    }
    await this.sfuPublishTracks([{ key, trackName: trackName || key, track, stream }]);
  }

  async syncSfuLocalAudioTrack(track) {
    if (!this.isSfuMode || this.isAdminMonitor || !track) return;
    const hadVoice = !!(this.sfuPublishedTracks?.voice);
    const voiceStream = this.getVoiceSendStream(track);
    await this.publishOrReplaceSfuTrack('voice', track, 'voice', voiceStream);
    if (!hadVoice && this.sfuPublishedTracks?.voice) {
      this.broadcastMetadata();
    }
    if (this.isObserver && this.sfuPublishedTracks?.whisper?.transceiver?.sender) {
      await this.sfuPublishedTracks.whisper.transceiver.sender.replaceTrack(track).catch(() => {});
    }
  }

  async syncSfuScreenTracks(screenVideoTrack, screenAudioTrack = null) {
    if (!this.isSfuMode || this.isAdminMonitor || this.isObserver) {
      return { ok: true, audioDropped: false };
    }
    if (!screenVideoTrack || screenVideoTrack.readyState === 'ended') {
      throw new Error('Nenhuma faixa de vídeo da tela disponível para publicação.');
    }

    if (!this.sfuPc || !this.sfuSessionId || this.sfuPc.connectionState === 'closed') {
      await this.reconnectSfuSession('screen-no-session');
      if (!this.sfuPc || !this.sfuSessionId) {
        throw new Error('Sessão Cloudflare SFU indisponível para publicar tela.');
      }
    }

    const attemptPublish = async (includeAudio) => {
      const toPublish = [];
      const pubVideo = this.sfuPublishedTracks?.screenVideo;
      let replacedVideo = false;
      if (pubVideo?.transceiver?.sender && pubVideo.transceiver.direction !== 'inactive') {
        try {
          await pubVideo.transceiver.sender.replaceTrack(screenVideoTrack);
          if (this.screenStream && typeof pubVideo.transceiver.sender.setStreams === 'function') {
            pubVideo.transceiver.sender.setStreams(this.screenStream);
          }
          this.applySenderQualityParameters(pubVideo.transceiver.sender, this.adaptiveProfile || 'balanced');
          replacedVideo = true;
        } catch (e) {}
      }
      if (!replacedVideo) {
        if (pubVideo?.mid) {
          await this.sfuUnpublishTracks(['screenVideo']).catch(() => {});
        }
        toPublish.push({ key: 'screenVideo', trackName: 'screenVideo', track: screenVideoTrack, stream: this.screenStream });
      }

      const pubAudio = this.sfuPublishedTracks?.screenAudio;
      if (includeAudio && screenAudioTrack && screenAudioTrack.readyState !== 'ended') {
        let replacedAudio = false;
        if (pubAudio?.transceiver?.sender && pubAudio.transceiver.direction !== 'inactive') {
          try {
            await pubAudio.transceiver.sender.replaceTrack(screenAudioTrack);
            if (this.screenStream && typeof pubAudio.transceiver.sender.setStreams === 'function') {
              pubAudio.transceiver.sender.setStreams(this.screenStream);
            }
            replacedAudio = true;
          } catch (e) {}
        }
        if (!replacedAudio) {
          if (pubAudio?.mid) {
            await this.sfuUnpublishTracks(['screenAudio']).catch(() => {});
          }
          toPublish.push({ key: 'screenAudio', trackName: 'screenAudio', track: screenAudioTrack, stream: this.screenStream });
        }
      } else if (pubAudio) {
        await this.sfuUnpublishTracks(['screenAudio']).catch(() => {});
      }

      if (toPublish.length > 0) {
        const res = await this.sfuPublishTracks(toPublish);
        return { ok: true, audioDropped: !!res?.audioDropped };
      }
      return { ok: true, audioDropped: false };
    };

    try {
      return await attemptPublish(true);
    } catch (err) {
      console.warn('[WebRTC][SFU] Primeira tentativa de publicar tela falhou:', err?.message || err);
      this._emitTelemetry('warn', 'sfu', 'Falha na publicação inicial de tela; tentando recuperação automática', `${err?.name || 'Error'}: ${err?.message || err}`);

      // Se havia áudio junto, tenta primeiro publicar só o vídeo da tela
      if (screenAudioTrack) {
        try {
          const videoOnlyRes = await attemptPublish(false);
          if (videoOnlyRes?.ok) {
            return { ok: true, audioDropped: true };
          }
        } catch (vidOnlyErr) {}
      }

      // Última tentativa: reconecta a sessão SFU limpa e republica a tela
      await this.reconnectSfuSession('screen-publish-recovery');
      try {
        return await attemptPublish(true);
      } catch (retryWithAudioErr) {
        if (screenAudioTrack) {
          const fallbackRes = await attemptPublish(false);
          return { ok: true, audioDropped: true, recovered: true };
        }
        throw retryWithAudioErr;
      }
    }
  }

  async syncSfuWhisperTrack(active) {
    if (!this.isSfuMode || !this.isObserver || this.isAdminMonitor) return;
    if (active) {
      const track = this.getActiveOutgoingAudioTrack();
      if (!track) return;
      const already = !!(this.sfuPublishedTracks?.whisper);
      await this.publishOrReplaceSfuTrack('whisper', track, 'whisper', this.localStream || new MediaStream([track]));
      if (!already) {
        this.broadcastMetadata();
      }
    } else if (this.sfuPublishedTracks?.whisper) {
      await this.sfuUnpublishTracks(['whisper']).catch(() => {});
      this.broadcastMetadata();
    }
  }

  scheduleSfuSubscriptionSync(delayMs = 90) {
    if (!this.isSfuMode || this._leftRoom) return;
    if (this._sfuSyncInFlight) {
      this._sfuSyncPending = true;
      return;
    }
    if (this._sfuSyncTimer) clearTimeout(this._sfuSyncTimer);
    this._sfuSyncTimer = setTimeout(() => {
      this._sfuSyncTimer = null;
      this.syncRemoteSfuSubscriptions().catch((err) => {
        console.warn('[WebRTC][SFU] Erro ao sincronizar inscrições:', err?.message || err);
      });
    }, Math.max(0, Number(delayMs) || 0));
  }

  async syncRemoteSfuSubscriptions() {
    const pc = this.sfuPc;
    if (!this.isSfuMode || !pc || !this.sfuSessionId || this._leftRoom) return;
    if (this._sfuSyncInFlight) {
      this._sfuSyncPending = true;
      return;
    }
    this._sfuSyncInFlight = true;
    try {
      if (!this.isSfuPeerConnected(pc)) {
        const ready = await this.waitForSfuConnected(pc, 12000);
        if (!ready || this.sfuPc !== pc || this._leftRoom) return;
      }

      const desired = new Map();
      const pauseRemoteVideo = !!(this.audioOnlyDataSaver || this._autoAudioOnlyPaused);
      const cameraCandidates = [];

      for (const [peerId, peer] of this.peers.entries()) {
        if (!peerId || peerId === this.myPeerId) continue;
        const info = peer?.peerInfo || {};
        const remoteSessionId = info.sfuSessionId;
        if (!remoteSessionId || remoteSessionId === this.sfuSessionId || info.adminMonitor) continue;
        const tracks = info.sfuTracks || {};

        if (info.observer) {
          if (this.isAdminMonitor) continue;
          if (this.isObserver) {
            if (tracks.voice) {
              desired.set(`${peerId}:voice`, { subKey: `${peerId}:voice`, peerId, remoteSessionId, kindKey: 'voice', trackName: 'voice' });
            }
          } else if (peer.whisperActive && tracks.whisper) {
            desired.set(`${peerId}:whisper`, { subKey: `${peerId}:whisper`, peerId, remoteSessionId, kindKey: 'whisper', trackName: 'whisper' });
          }
          continue;
        }

        if (tracks.voice) {
          desired.set(`${peerId}:voice`, { subKey: `${peerId}:voice`, peerId, remoteSessionId, kindKey: 'voice', trackName: 'voice' });
        }
        if (tracks.camera && info.videoOff === false && !pauseRemoteVideo) {
          const existingCamSub = this.sfuSubscriptions.get(`${peerId}:camera`);
          cameraCandidates.push({
            subKey: `${peerId}:camera`,
            peerId,
            remoteSessionId,
            kindKey: 'camera',
            trackName: 'camera',
            hasSimulcast: !!tracks.cameraSimulcast,
            isStaged: this._stagedPeerId === peerId,
            isSharingScreen: info.isScreenSharing === true,
            isSubscribedHigh: existingCamSub ? existingCamSub.preferredRid === 'h' : false,
            lastSpokeAt: Number(peer.lastSpokeAt || 0)
          });
        }
        if (tracks.screenVideo && info.isScreenSharing === true) {
          desired.set(`${peerId}:screenVideo`, { subKey: `${peerId}:screenVideo`, peerId, remoteSessionId, kindKey: 'screenVideo', trackName: 'screenVideo' });
        }
        if (tracks.screenAudio && info.isScreenSharing === true) {
          desired.set(`${peerId}:screenAudio`, { subKey: `${peerId}:screenAudio`, peerId, remoteSessionId, kindKey: 'screenAudio', trackName: 'screenAudio' });
        }
      }

      // Todas as câmeras permanecem sempre visíveis (essencial para interpretação no RPG).
      // No modo Vivobook, priorizamos até 3 câmeras em camada normal ('h': Palco, Tela e quem fala por último)
      // e mantemos todas as demais visíveis em camada leve ('l', baixa resolução/FPS).
      const MAX_VIVOBOOK_HIGH_RES_CAMERAS = 3;
      const highQualityQuota = this.hayfaPcMode
        ? MAX_VIVOBOOK_HIGH_RES_CAMERAS
        : (cameraCandidates.length >= 8 ? 5 : cameraCandidates.length);

      if (cameraCandidates.length > highQualityQuota) {
        const nowSwap = Date.now();
        const allowReorder = (nowSwap - (this._lastVivobookCamSwapAt || 0)) >= 6000;
        cameraCandidates.sort((a, b) => {
          if (a.isStaged !== b.isStaged) return a.isStaged ? -1 : 1;
          if (a.isSharingScreen !== b.isSharingScreen) return a.isSharingScreen ? -1 : 1;
          if (!allowReorder && a.isSubscribedHigh !== b.isSubscribedHigh) return a.isSubscribedHigh ? -1 : 1;
          if (b.lastSpokeAt !== a.lastSpokeAt) return b.lastSpokeAt - a.lastSpokeAt;
          return a.isSubscribedHigh === b.isSubscribedHigh ? 0 : (a.isSubscribedHigh ? -1 : 1);
        });
        if (allowReorder) this._lastVivobookCamSwapAt = nowSwap;
      }

      cameraCandidates.forEach((cam, idx) => {
        const preferredRid = idx < highQualityQuota ? 'h' : 'l';
        desired.set(cam.subKey, {
          subKey: cam.subKey,
          peerId: cam.peerId,
          remoteSessionId: cam.remoteSessionId,
          kindKey: 'camera',
          trackName: 'camera',
          hasSimulcast: cam.hasSimulcast,
          preferredRid
        });
      });

      for (const [peerId, peer] of this.peers.entries()) {
        if (!peer) continue;
        if (peer.videoPausedByVivobook) {
          peer.videoPausedByVivobook = false;
          try { this.onPeerInfoUpdated(peerId, peer.peerInfo); } catch (e) {}
        }
      }

      const toClose = [];
      for (const [subKey, existing] of this.sfuSubscriptions.entries()) {
        const want = desired.get(subKey);
        if (!want || want.remoteSessionId !== existing.remoteSessionId || want.trackName !== existing.trackName) {
          toClose.push(subKey);
        }
      }

      const toPull = [];
      const toUpdateRid = [];
      for (const [subKey, want] of desired.entries()) {
        const existing = this.sfuSubscriptions.get(subKey);
        if (!existing || existing.remoteSessionId !== want.remoteSessionId || existing.trackName !== want.trackName) {
          toPull.push(want);
        } else if (
          want.kindKey === 'camera' &&
          want.hasSimulcast &&
          want.preferredRid &&
          existing.preferredRid !== want.preferredRid &&
          existing.mid &&
          !this._sfuTracksUpdateUnsupported
        ) {
          toUpdateRid.push({
            subKey,
            mid: existing.mid,
            preferredRid: want.preferredRid
          });
        }
      }

      if (toClose.length > 0) {
        await this.sfuUnsubscribeTracks(toClose);
      }
      if (toPull.length > 0) {
        await this.sfuSubscribeTracks(toPull);
      }
      if (toUpdateRid.length > 0) {
        await this.sfuUpdateSimulcastLayers(toUpdateRid);
      }
    } finally {
      this._sfuSyncInFlight = false;
      if (this._sfuSyncPending && !this._leftRoom && this.isSfuMode) {
        this._sfuSyncPending = false;
        this.scheduleSfuSubscriptionSync(80);
      }
    }
  }

  async sfuUpdateSimulcastLayers(updates) {
    if (!Array.isArray(updates) || updates.length === 0 || this._sfuTracksUpdateUnsupported) return;
    return this.enqueueSfuOp(async () => {
      const pc = this.sfuPc;
      const sessionId = this.sfuSessionId;
      if (!pc || !sessionId || pc.connectionState === 'closed' || this._leftRoom || this._sfuTracksUpdateUnsupported) return;

      const validUpdates = updates.filter((u) => {
        const cur = this.sfuSubscriptions.get(u.subKey);
        return cur && String(cur.mid) === String(u.mid) && cur.preferredRid !== u.preferredRid;
      });
      if (validUpdates.length === 0) return;

      try {
        await this.sfuApiFetchWith425Retry(
          `/sessions/${encodeURIComponent(sessionId)}/tracks/update`,
          'PUT',
          {
            tracks: validUpdates.map((u) => ({
              mid: String(u.mid),
              simulcast: {
                preferredRid: u.preferredRid
              }
            }))
          }
        );
        for (const u of validUpdates) {
          const cur = this.sfuSubscriptions.get(u.subKey);
          if (cur) cur.preferredRid = u.preferredRid;
        }
      } catch (err) {
        const msg = String(err?.message || '');
        if (msg.includes('HTTP 404') || msg.includes('HTTP 405')) {
          this._sfuTracksUpdateUnsupported = true;
        } else {
          console.warn('[WebRTC][SFU] Falha ao ajustar camada simulcast:', msg);
        }
      }
    });
  }

  async sfuSubscribeTracks(wantedList) {
    if (!Array.isArray(wantedList) || wantedList.length === 0) return;
    return this.enqueueSfuOp(async () => {
      const pc = this.sfuPc;
      const sessionId = this.sfuSessionId;
      if (!pc || !sessionId || pc.connectionState === 'closed' || this._leftRoom) return;

      if (!this.isSfuPeerConnected(pc)) {
        const ready = await this.waitForSfuConnected(pc, 12000);
        if (!ready || this.sfuPc !== pc || this._leftRoom) return;
      }

      await this.ensureSfuStableSignaling(pc);

      // Filtra faixas já assinadas para evitar assinaturas duplicadas (mids repetidos no SFU)
      const filteredList = wantedList.filter((w) => {
        if (!w || !w.subKey) return false;
        const existing = this.sfuSubscriptions.get(w.subKey);
        return !existing || existing.remoteSessionId !== w.remoteSessionId || existing.trackName !== w.trackName;
      });
      if (filteredList.length === 0) return;

      const resp = await this.sfuApiFetchWith425Retry(
        `/sessions/${encodeURIComponent(sessionId)}/tracks/new`,
        'POST',
        {
          tracks: filteredList.map((w) => {
            const item = {
              location: 'remote',
              sessionId: w.remoteSessionId,
              trackName: w.trackName
            };
            if (w.kindKey === 'camera' && w.hasSimulcast && w.preferredRid) {
              item.simulcast = {
                preferredRid: w.preferredRid,
                priorityOrdering: 'asciibetical',
                ridNotAvailable: 'asciibetical'
              };
            }
            return item;
          })
        }
      );

      const retTracks = Array.isArray(resp.tracks) ? resp.tracks : [];
      const committedKeys = [];
      const committedMids = [];
      let retryDelayMs = 0;

      for (let i = 0; i < retTracks.length; i++) {
        const rt = retTracks[i];
        const want = filteredList[i];
        if (!want) continue;
        if (!rt || rt.errorCode || !rt.mid) {
          const prevAttempts = this._sfuSubRetryCounts.get(want.subKey) || 0;
          if (prevAttempts < 5) {
            this._sfuSubRetryCounts.set(want.subKey, prevAttempts + 1);
            retryDelayMs = Math.max(retryDelayMs, Math.min(4000, 750 * (prevAttempts + 1)));
          }
          continue;
        }
        this._sfuSubRetryCounts.delete(want.subKey);
        const midStr = String(rt.mid);
        this.sfuMidMap.set(midStr, {
          subKey: want.subKey,
          peerId: want.peerId,
          remoteSessionId: want.remoteSessionId,
          kindKey: want.kindKey,
          trackName: want.trackName
        });
        this.sfuSubscriptions.set(want.subKey, {
          subKey: want.subKey,
          peerId: want.peerId,
          remoteSessionId: want.remoteSessionId,
          kindKey: want.kindKey,
          trackName: want.trackName,
          preferredRid: want.hasSimulcast ? (want.preferredRid || 'h') : null,
          mid: midStr
        });
        committedKeys.push(want.subKey);
        committedMids.push(midStr);
      }

      if (resp.requiresImmediateRenegotiation && resp.sessionDescription) {
        try {
          await pc.setRemoteDescription(new RTCSessionDescription(resp.sessionDescription));
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await this.waitForIceGatheringComplete(pc, 400);
          await this.sfuApiFetchWith425Retry(
            `/sessions/${encodeURIComponent(sessionId)}/renegotiate`,
            'PUT',
            {
              sessionDescription: {
                type: pc.localDescription.type,
                sdp: pc.localDescription.sdp
              }
            }
          );
        } catch (renegErr) {
          await this.ensureSfuStableSignaling(pc);
          // Desfaz registro local para permitir nova tentativa limpa das faixas que não completaram renegotiate
          for (const k of committedKeys) this.sfuSubscriptions.delete(k);
          for (const m of committedMids) this.sfuMidMap.delete(m);
          retryDelayMs = Math.max(retryDelayMs, 750);
          console.warn('[WebRTC][SFU] Falha na renegociação de inscrição; reagendando:', renegErr?.message || renegErr);
        }
      }

      if (retryDelayMs > 0 && !this._leftRoom) {
        this.scheduleSfuSubscriptionSync(retryDelayMs);
      }
    });
  }

  async sfuUnsubscribeTracks(subKeys) {
    if (!Array.isArray(subKeys) || subKeys.length === 0) return;
    return this.enqueueSfuOp(async () => {
      const pc = this.sfuPc;
      const sessionId = this.sfuSessionId;
      const subs = [];
      for (const subKey of subKeys) {
        this._sfuSubRetryCounts?.delete(subKey);
        const entry = this.sfuSubscriptions.get(subKey);
        if (entry) {
          this.sfuSubscriptions.delete(subKey);
          if (entry.mid) {
            this.sfuMidMap.delete(String(entry.mid));
            subs.push(entry);
          }
        }
      }
      if (subs.length === 0 || !pc || !sessionId || pc.connectionState === 'closed' || this._leftRoom) return;

      if (!this.isSfuPeerConnected(pc)) {
        const ready = await this.waitForSfuConnected(pc, 12000);
        if (!ready || this.sfuPc !== pc || this._leftRoom) return;
      }

      await this.ensureSfuStableSignaling(pc);

      const resp = await this.sfuApiFetchWith425Retry(
        `/sessions/${encodeURIComponent(sessionId)}/tracks/close`,
        'PUT',
        {
          tracks: subs.map(s => ({ mid: String(s.mid) })),
          force: true
        }
      ).catch(() => null);

      if (resp && resp.requiresImmediateRenegotiation && resp.sessionDescription) {
        try {
          await pc.setRemoteDescription(new RTCSessionDescription(resp.sessionDescription));
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await this.sfuApiFetchWith425Retry(
            `/sessions/${encodeURIComponent(sessionId)}/renegotiate`,
            'PUT',
            {
              sessionDescription: {
                type: pc.localDescription.type,
                sdp: pc.localDescription.sdp
              }
            }
          );
        } catch (e) {
          await this.ensureSfuStableSignaling(pc);
        }
      }
    });
  }

  startScreenVideoWatchdog(peerId, peerData, track, mid) {
    if (!peerData || !track) return;
    if (peerData.screenWatchdogTimer) {
      clearTimeout(peerData.screenWatchdogTimer);
      peerData.screenWatchdogTimer = null;
    }
    const checkDelayMs = 4500;
    peerData.screenWatchdogTimer = setTimeout(async () => {
      peerData.screenWatchdogTimer = null;
      if (this._leftRoom || !this.isSfuMode || !this.sfuPc || this.sfuPc.connectionState === 'closed') return;
      if (this.peers.get(peerId) !== peerData) return;
      if (peerData.peerInfo?.isScreenSharing !== true) return;
      const curTrack = peerData.remoteScreenStream?.getVideoTracks().find(t => t.id === track.id);
      if (!curTrack || curTrack.readyState !== 'live') return;

      let decodedFrames = 0;
      let bytesReceived = 0;
      let foundReport = false;
      try {
        const stats = await this.sfuPc.getStats();
        stats.forEach((report) => {
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            if ((mid && String(report.mid || '') === String(mid)) || report.trackIdentifier === curTrack.id) {
              foundReport = true;
              decodedFrames = Math.max(decodedFrames, Number(report.framesDecoded) || 0);
              bytesReceived = Math.max(bytesReceived, Number(report.bytesReceived) || 0);
            }
          }
        });
      } catch (e) {
        return;
      }

      if (foundReport && decodedFrames > 0) {
        peerData.screenBlackRecoveries = 0;
        return;
      }

      const attempts = Number(peerData.screenBlackRecoveries) || 0;
      if (attempts >= 2) return;
      peerData.screenBlackRecoveries = attempts + 1;
      this._screenRecoveryAttempts = (this._screenRecoveryAttempts || 0) + 1;

      console.warn(`[WebRTC][SFU] Transmissão de tela sem quadros decodificados para ${peerId} (bytes=${bytesReceived}, decoded=${decodedFrames}); reinscrevendo faixa...`);
      this._emitTelemetry(
        'warn',
        'sfu',
        'Tela recebida sem imagem inicial; reinscrevendo transmissão no SFU',
        `peer=${peerId}; attempt=${peerData.screenBlackRecoveries}; bytes=${bytesReceived}`
      );
      await this.sfuUnsubscribeTracks([`${peerId}:screenVideo`]).catch(() => {});
      if (!this._leftRoom && this.isSfuMode && this.peers.get(peerId) === peerData) {
        this.scheduleSfuSubscriptionSync(120);
      }
    }, checkDelayMs);
  }

  handleSfuTrack(event) {
    const track = event.track;
    const mid = event.transceiver?.mid ? String(event.transceiver.mid) : null;
    if (!track || !mid || this._leftRoom) return;
    const meta = this.sfuMidMap.get(mid);
    if (!meta || !meta.peerId) return;

    const peerId = meta.peerId;
    const peerData = this.peers.get(peerId);
    if (!peerData) return;
    const latestInfo = peerData.peerInfo || {};

    console.log(`[WebRTC][SFU] Faixa recebida de ${peerId} (${meta.kindKey}, mid=${mid})`);

    if (meta.kindKey === 'whisper') {
      if (!this.isObserver && !this.isAdminMonitor && latestInfo.observer) {
        peerData.whisperStream = new MediaStream([track]);
        if (peerData.whisperActive) {
          this.onWhisperState(peerId, latestInfo, true, peerData.whisperStream);
        }
      }
      return;
    }

    if (meta.kindKey === 'voice') {
      if (latestInfo.observer) {
        if (!this.isObserver || this.isAdminMonitor) return;
        replaceStreamTrackByKind(peerData.remoteStream, track);
        this.setupRemoteAudioAnalyser(peerId, peerData.remoteStream);
        track.onunmute = () => this.onObserverVoiceAdded(peerId, peerData.peerInfo || latestInfo, peerData.remoteStream);
        track.onended = () => this.cleanupRemoteAudioAnalyser(peerId);
        this.onObserverVoiceAdded(peerId, latestInfo, peerData.remoteStream);
        return;
      }

      if (!peerData.remoteStream) peerData.remoteStream = new MediaStream();
      if (!peerData.remoteAudioStream) peerData.remoteAudioStream = new MediaStream();
      try {
        if (event.receiver && 'playoutDelayHint' in event.receiver && event.receiver.playoutDelayHint !== null) {
          event.receiver.playoutDelayHint = null;
        }
      } catch (e) {}
      replaceStreamTrackByKind(peerData.remoteStream, track);
      for (const existingAudio of peerData.remoteAudioStream.getAudioTracks()) {
        if (existingAudio !== track) {
          try { peerData.remoteAudioStream.removeTrack(existingAudio); } catch (e) {}
        }
      }
      if (!peerData.remoteAudioStream.getTracks().includes(track)) {
        peerData.remoteAudioStream.addTrack(track);
      }
      this.setupRemoteAudioAnalyser(peerId, peerData.remoteAudioStream);
      peerData._tileNotified = true;
      this.onPeerStreamAdded(peerId, latestInfo, peerData.remoteStream);
      track.onunmute = () => {
        if (this.peers.get(peerId) !== peerData) return;
        this.setupRemoteAudioAnalyser(peerId, peerData.remoteAudioStream || peerData.remoteStream);
        this.onPeerStreamAdded(peerId, peerData.peerInfo || latestInfo, peerData.remoteStream);
      };
      return;
    }

    if (meta.kindKey === 'camera') {
      this.clearRemoteCameraEndGrace(peerData);
      if (!peerData.remoteStream) peerData.remoteStream = new MediaStream();
      try {
        if (event.receiver && 'playoutDelayHint' in event.receiver) {
          event.receiver.playoutDelayHint = 0;
        }
        if (event.receiver && 'jitterBufferTarget' in event.receiver) {
          event.receiver.jitterBufferTarget = 0;
        }
      } catch (e) {}
      replaceStreamTrackByKind(peerData.remoteStream, track);
      peerData._tileNotified = true;
      this.onPeerStreamAdded(peerId, peerData.peerInfo || latestInfo, peerData.remoteStream);
      if (typeof this.onPeerInfoUpdated === 'function') {
        this.onPeerInfoUpdated(peerId, peerData.peerInfo || latestInfo);
      }
      track.onunmute = () => {
        if (this.peers.get(peerId) !== peerData) return;
        this.clearRemoteCameraEndGrace(peerData);
        if (!peerData.remoteStream) peerData.remoteStream = new MediaStream();
        replaceStreamTrackByKind(peerData.remoteStream, track);
        this.onPeerStreamAdded(peerId, peerData.peerInfo || latestInfo, peerData.remoteStream);
        if (typeof this.onPeerInfoUpdated === 'function') {
          this.onPeerInfoUpdated(peerId, peerData.peerInfo || latestInfo);
        }
      };
      return;
    }

    if (meta.kindKey === 'screenVideo' || meta.kindKey === 'screenAudio') {
      this.clearRemoteScreenEndGrace(peerData);
      if (!peerData.remoteScreenStream) peerData.remoteScreenStream = new MediaStream();
      replaceStreamTrackByKind(peerData.remoteScreenStream, track);
      if (!peerData._tileNotified) {
        peerData._tileNotified = true;
        this.onPeerStreamAdded(peerId, peerData.peerInfo || latestInfo, peerData.remoteStream);
      }
      if (typeof this.onRemoteScreenStreamAdded === 'function') {
        this.onRemoteScreenStreamAdded(peerId, peerData.peerInfo || latestInfo, peerData.remoteScreenStream);
      }
      if (meta.kindKey === 'screenVideo') {
        this.startScreenVideoWatchdog(peerId, peerData, track, mid);
      }
      track.onunmute = () => {
        if (this.peers.get(peerId) !== peerData) return;
        this.clearRemoteScreenEndGrace(peerData);
        if (!peerData.remoteScreenStream) peerData.remoteScreenStream = new MediaStream();
        replaceStreamTrackByKind(peerData.remoteScreenStream, track);
        if (typeof this.onRemoteScreenStreamAdded === 'function') {
          this.onRemoteScreenStreamAdded(peerId, peerData.peerInfo || latestInfo, peerData.remoteScreenStream);
        }
      };
    }
  }
}
