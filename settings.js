/**
 * settings.js — IPTV Player v1.7
 * Manages all persistent settings: M3U URL, hotkeys, buffer mode,
 * playback options (start muted, auto-skip), dead-link scanner,
 * and channel 0 (YouTube / local folder).
 * Saves to / loads from localStorage.
 */

'use strict';

// ============================================================
// Default hotkey bindings
// Keys are KeyboardEvent.key values.
// ============================================================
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

// Bumped to v4 for the v1.7 feature set. Migration from v3 is handled in load().
const STORAGE_KEY   = 'iptv_player_settings_v4';
const LEGACY_KEY    = 'iptv_player_settings_v3';
const LEGACY_KEY2   = 'iptv_player_settings_v2';

const Settings = {
  /** @type {Object<string,{key:string,label:string}>} */
  hotkeys:       {},
  bufferMode:    'auto',
  /** Buffer target in seconds when bufferMode === 'custom'. */
  customBufferSeconds: 30,
  m3uUrls:       ['', ''],
  /** @type {Array<{id,name,url,group,logo}>} */
  customChannels: [],

  // ---- v1.7: playback options ----
  startMuted:     false,
  autoSkipSeconds: 120,        // 0 = disabled

  // ---- v1.7: stop-loading button visibility ----
  showStopLoadingBtn: true,

  // ---- v1.7: dead-link scanner ----
  scanner: {
    enabled:        true,
    hidePermanently: true,
    autoRetry:      true,
    retryHours:     24,
    /** @type {Object<string,{fails:number, hidden:boolean, lastFail:number, lastCheck:number}>} */
    deadMap:        {},
    lastSweep:      0,
  },

  // ---- v1.7: channel 0 (personal media) ----
  channel0: {
    source:  'off',            // 'off' | 'youtube' | 'local'
    ytUrl:   '',
    folderName: '',
    shuffle: false,
    loop:    true,
  },

  /** Load from localStorage, falling back to defaults + migration. */
  load() {
    const raw = localStorage.getItem(STORAGE_KEY)
             || localStorage.getItem(LEGACY_KEY)
             || localStorage.getItem(LEGACY_KEY2);

    if (!raw) { this._applyDefaults(); return; }

    try {
      const data = JSON.parse(raw);

      // ---- hotkeys ----
      this.hotkeys = {};
      for (const [action, def] of Object.entries(DEFAULT_HOTKEYS)) {
        this.hotkeys[action] = {
          label: def.label,
          key:   data.hotkeys?.[action]?.key ?? def.key,
        };
      }

      // ---- buffer ----
      this.bufferMode = data.bufferMode || 'auto';
      this.customBufferSeconds = Number(data.customBufferSeconds) > 0
        ? Number(data.customBufferSeconds) : 30;

      // ---- custom channels ----
      this.customChannels = Array.isArray(data.customChannels) ? data.customChannels : [];

      // ---- m3u urls (migrate single m3uUrl → array) ----
      if (Array.isArray(data.m3uUrls)) {
        this.m3uUrls = [data.m3uUrls[0] || '', data.m3uUrls[1] || ''];
      } else {
        this.m3uUrls = [data.m3uUrl || '', ''];
      }

      // ---- v1.7 playback options (default when migrating from old data) ----
      this.startMuted       = data.startMuted === true;
      this.autoSkipSeconds  = Number.isFinite(Number(data.autoSkipSeconds))
        ? Math.max(0, Number(data.autoSkipSeconds)) : 120;
      this.showStopLoadingBtn = data.showStopLoadingBtn !== false;

      // ---- v1.7 scanner ----
      if (data.scanner && typeof data.scanner === 'object') {
        this.scanner.enabled         = data.scanner.enabled !== false;
        this.scanner.hidePermanently = data.scanner.hidePermanently !== false;
        this.scanner.autoRetry       = data.scanner.autoRetry !== false;
        this.scanner.retryHours      = Math.max(1, Number(data.scanner.retryHours) || 24);
        this.scanner.deadMap         = (data.scanner.deadMap && typeof data.scanner.deadMap === 'object')
          ? data.scanner.deadMap : {};
        this.scanner.lastSweep       = Number(data.scanner.lastSweep) || 0;
      }

      // ---- v1.7 channel 0 ----
      if (data.channel0 && typeof data.channel0 === 'object') {
        this.channel0.source     = ['off', 'youtube', 'local'].includes(data.channel0.source)
          ? data.channel0.source : 'off';
        this.channel0.ytUrl      = data.channel0.ytUrl || '';
        this.channel0.folderName = data.channel0.folderName || '';
        this.channel0.shuffle    = data.channel0.shuffle === true;
        this.channel0.loop       = data.channel0.loop !== false;
      }

    } catch (e) {
      console.warn('[Settings] Failed to parse stored settings, using defaults:', e);
      this._applyDefaults();
    }
  },

  /** Persist current settings. */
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

  /** True if at least one URL slot is filled. */
  hasAnyUrl() {
    return this.m3uUrls.some(u => u.trim() !== '');
  },

  /** Reset hotkeys to defaults and save. */
  resetHotkeys() {
    this._applyDefaults(true); // only hotkeys
    this.save();
  },

  /** Given a key string, return the matching action name (or null). */
  getActionForKey(key) {
    for (const [action, binding] of Object.entries(this.hotkeys)) {
      if (binding.key === key) return action;
    }
    return null;
  },

  // ---- Scanner helpers ----

  /** True if the given channel URL is currently hidden as dead. */
  isHiddenDead(url) {
    const entry = this.scanner.deadMap[url];
    return !!(entry && entry.hidden);
  },

  /** Record a failed probe for a URL. Returns the updated entry. */
  recordDeadFailure(url, threshold = 2) {
    const e = this.scanner.deadMap[url] || { fails: 0, hidden: false, lastFail: 0, lastCheck: 0 };
    e.fails += 1;
    e.lastFail = Date.now();
    e.lastCheck = Date.now();
    if (e.fails >= threshold && this.scanner.hidePermanently) e.hidden = true;
    this.scanner.deadMap[url] = e;
    return e;
  },

  /** Record a successful probe for a URL (clears any dead state). */
  recordAlive(url) {
    const e = this.scanner.deadMap[url];
    if (e) {
      e.fails = 0;
      e.hidden = false;
      e.lastCheck = Date.now();
    }
  },

  /** Reset every hidden/dead entry and start a fresh sweep. */
  resetDeadLinks() {
    this.scanner.deadMap = {};
    this.scanner.lastSweep = 0;
    this.save();
  },

  _applyDefaults(hotkeysOnly = false) {
    this.hotkeys = {};
    for (const [action, def] of Object.entries(DEFAULT_HOTKEYS)) {
      this.hotkeys[action] = { key: def.key, label: def.label };
    }
    if (hotkeysOnly) return;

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

/**
 * Human-readable label for a key value.
 * @param {string} key
 * @returns {string}
 */
function formatKeyLabel(key) {
  const map = {
    ' ':          'Space',
    'ArrowUp':    '↑',
    'ArrowDown':  '↓',
    'ArrowLeft':  '←',
    'ArrowRight': '→',
    'Enter':      'Enter',
    'Escape':     'Esc',
    'Backspace':  '⌫',
    'Delete':     'Del',
    'Tab':        'Tab',
    'PageUp':     'PgUp',
    'PageDown':   'PgDn',
    'Home':       'Home',
    'End':        'End',
    'Insert':     'Ins',
  };
  if (map[key]) return map[key];
  if (key.length === 1) return key.toUpperCase();
  return key;
}