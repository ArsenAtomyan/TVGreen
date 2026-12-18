/**
 * settings.js — IPTV Player v1.7
 * Manages all persistent settings. Saves to / loads from localStorage.
 */

'use strict';

const DEFAULT_HOTKEYS = {
  nextChannel:  { key: 'PageDown',   label: 'Next Channel' },
  prevChannel:  { key: 'PageUp',     label: 'Previous Channel' },
  playPause:    { key: ' ',          label: 'Play / Pause' },
  stop:         { key: 's',          label: 'Stop' },
  stopLoading:  { key: 'x',          label: 'Stop Loading' },
  fullscreen:   { key: 'f',          label: 'Fullscreen' },
  channelMenu:  { key: 'c',          label: 'Toggle Channel List' },
  mute:         { key: 'm',          label: 'Mute / Unmute' },
  volumeUp:     { key: '+',          label: 'Volume Up (+10%)' },
  volumeDown:   { key: '-',          label: 'Volume Down (−10%)' },
};

const STORAGE_KEY  = 'iptv_player_settings_v4';
const LEGACY_KEY   = 'iptv_player_settings_v3';
const LEGACY_KEY2  = 'iptv_player_settings_v2';

const Settings = {
  hotkeys:       {},
  bufferMode:    'auto',
  customBufferSeconds: 30,
  m3uUrls:       ['', ''],
  customChannels: [],

  startMuted:     false,
  autoSkipSeconds: 120,
  showStopLoadingBtn: true,

  scanner: {
    enabled:        true,
    hidePermanently: true,
    autoRetry:      true,
    retryHours:     24,
    deadMap:        {},
    lastSweep:      0,
  },

  channel0: {
    source:  'off',
    ytUrl:   '',
    folderName: '',
    shuffle: false,
    loop:    true,
  },

  load() {
    const raw = localStorage.getItem(STORAGE_KEY)
             || localStorage.getItem(LEGACY_KEY)
             || localStorage.getItem(LEGACY_KEY2);
    if (!raw) { this._applyDefaults(); return; }
    try {
      const data = JSON.parse(raw);

      this.hotkeys = {};
      for (const [action, def] of Object.entries(DEFAULT_HOTKEYS)) {
        this.hotkeys[action] = {
          label: def.label,
          key:   data.hotkeys?.[action]?.key ?? def.key,
        };
      }

      this.bufferMode = data.bufferMode || 'auto';
      this.customBufferSeconds = Number(data.customBufferSeconds) > 0
        ? Number(data.customBufferSeconds) : 30;
      this.customChannels = Array.isArray(data.customChannels) ? data.customChannels : [];

      if (Array.isArray(data.m3uUrls)) {
        this.m3uUrls = [data.m3uUrls[0] || '', data.m3uUrls[1] || ''];
      } else {
        this.m3uUrls = [data.m3uUrl || '', ''];
      }

      this.startMuted       = data.startMuted === true;
      this.autoSkipSeconds  = Number.isFinite(Number(data.autoSkipSeconds))
        ? Math.max(0, Number(data.autoSkipSeconds)) : 120;
      this.showStopLoadingBtn = data.showStopLoadingBtn !== false;

      const s = data.scanner || {};
      this.scanner = {
        enabled:        s.enabled !== false,
        hidePermanently: s.hidePermanently !== false,
        autoRetry:      s.autoRetry !== false,
        retryHours:     Math.max(1, Number(s.retryHours) || 24),
        deadMap:        (s.deadMap && typeof s.deadMap === 'object') ? s.deadMap : {},
        lastSweep:      Number(s.lastSweep) || 0,
      };

      const c0 = data.channel0 || {};
      this.channel0 = {
        source:     ['off', 'youtube', 'local'].includes(c0.source) ? c0.source : 'off',
        ytUrl:      c0.ytUrl || '',
        folderName: c0.folderName || '',
        shuffle:    c0.shuffle === true,
        loop:       c0.loop !== false,
      };
    } catch (e) {
      console.warn('[Settings] parse failed, defaults used:', e);
      this._applyDefaults();
    }
  },

  save() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      hotkeys:        this.hotkeys,
      bufferMode:     this.bufferMode,
      customBufferSeconds: this.customBufferSeconds,
      m3uUrls:        this.m3uUrls,
      customChannels: this.customChannels,
      startMuted:     this.startMuted,
      autoSkipSeconds: this.autoSkipSeconds,
      showStopLoadingBtn: this.showStopLoadingBtn,
      scanner:        this.scanner,
      channel0:       this.channel0,
    }));
  },

  hasAnyUrl() {
    return this.m3uUrls.some(u => u.trim() !== '');
  },

  resetHotkeys() {
    for (const [action, def] of Object.entries(DEFAULT_HOTKEYS)) {
      this.hotkeys[action] = { key: def.key, label: def.label };
    }
    this.save();
  },

  getActionForKey(key) {
    for (const [action, binding] of Object.entries(this.hotkeys)) {
      if (binding.key === key) return action;
    }
    return null;
  },

  isHiddenDead(url) {
    const e = this.scanner.deadMap[url];
    return !!(e && e.hidden);
  },

  recordDeadFailure(url, threshold = 2) {
    const e = this.scanner.deadMap[url] || { fails: 0, hidden: false, lastFail: 0, lastCheck: 0 };
    e.fails += 1;
    e.lastFail = Date.now();
    e.lastCheck = Date.now();
    if (e.fails >= threshold && this.scanner.hidePermanently) e.hidden = true;
    this.scanner.deadMap[url] = e;
    return e;
  },

  recordAlive(url) {
    const e = this.scanner.deadMap[url];
    if (e) {
      e.fails = 0;
      e.hidden = false;
      e.lastCheck = Date.now();
    }
  },

  resetDeadLinks() {
    this.scanner.deadMap = {};
    this.scanner.lastSweep = 0;
    this.save();
  },

  applyHidePermanentlyToExisting() {
    if (!this.scanner.hidePermanently) return false;
    let changed = false;
    for (const url of Object.keys(this.scanner.deadMap)) {
      const e = this.scanner.deadMap[url];
      if (e && e.fails >= 2 && !e.hidden) { e.hidden = true; changed = true; }
    }
    if (changed) this.save();
    return changed;
  },

  _applyDefaults() {
    for (const [action, def] of Object.entries(DEFAULT_HOTKEYS)) {
      this.hotkeys[action] = { key: def.key, label: def.label };
    }
    this.bufferMode = 'auto';
    this.customBufferSeconds = 30;
    this.m3uUrls = ['', ''];
    this.customChannels = [];
    this.startMuted = false;
    this.autoSkipSeconds = 120;
    this.showStopLoadingBtn = true;
    this.scanner = {
      enabled: true, hidePermanently: true, autoRetry: true, retryHours: 24,
      deadMap: {}, lastSweep: 0,
    };
    this.channel0 = { source: 'off', ytUrl: '', folderName: '', shuffle: false, loop: true };
  },
};

function formatKeyLabel(key) {
  const map = {
    ' ': 'Space', 'ArrowUp': '↑', 'ArrowDown': '↓', 'ArrowLeft': '←', 'ArrowRight': '→',
    'Enter': 'Enter', 'Escape': 'Esc', 'Backspace': '⌫', 'Delete': 'Del',
    'Tab': 'Tab', 'PageUp': 'PgUp', 'PageDown': 'PgDn',
    'Home': 'Home', 'End': 'End', 'Insert': 'Ins',
  };
  if (map[key]) return map[key];
  if (key.length === 1) return key.toUpperCase();
  return key;
}