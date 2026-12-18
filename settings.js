/**
 * settings.js — v1.7
 * Manages all persistent settings: M3U URLs, hotkeys, buffer mode,
 * startup mute, stop-loading button, auto-skip, dead-link scanner, and Channel 0.
 * Saves to / loads from localStorage.
 */

'use strict';

const APP_VERSION = 'v1.7';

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

const STORAGE_KEY = 'iptv_player_settings_v4';
const DEAD_LINKS_KEY = 'iptv_dead_links_v1';

const Settings = {
  /** @type {Object<string,{key:string,label:string}>} */
  hotkeys:             {},
  bufferMode:          'auto',
  customBufferSeconds: 30,
  autoSkipSeconds:     120,
  startMuted:          true,
  showStopLoadButton:  true,
  m3uUrls:             ['', ''],
  customChannels:      [],

  // Dead-link scanner settings
  scannerEnabled:         false,
  scannerHidePermanently: true,
  scannerAutoRetry:       false,
  scannerRetryHours:      24,

  // Channel 0 settings
  ch0Enabled: true,
  ch0Source:  'youtube', // 'youtube' | 'local'
  ch0YtUrl:   'https://www.youtube.com/playlist?list=PL2aBZuCeDwlQMf6xMgQAUAY_nbHAgW5jz',
  ch0Shuffle: false,
  ch0Loop:    true,

  /** Load from localStorage, falling back to defaults. */
  load() {
    const raw    = localStorage.getItem(STORAGE_KEY);
    const oldRaw = !raw ? (localStorage.getItem('iptv_player_settings_v3') || localStorage.getItem('iptv_player_settings_v2')) : null;
    if (!raw && !oldRaw) { this._applyDefaults(); return; }
    try {
      const data = JSON.parse(raw || oldRaw);
      this.hotkeys = {};
      for (const [action, def] of Object.entries(DEFAULT_HOTKEYS)) {
        this.hotkeys[action] = {
          label: def.label,
          key:   data.hotkeys?.[action]?.key ?? def.key,
        };
      }
      this.bufferMode          = data.bufferMode || 'auto';
      this.customBufferSeconds = Number(data.customBufferSeconds) > 0 ? Number(data.customBufferSeconds) : 30;
      this.autoSkipSeconds     = Number(data.autoSkipSeconds) >= 10 ? Number(data.autoSkipSeconds) : 120;
      this.startMuted          = data.startMuted !== undefined ? Boolean(data.startMuted) : true;
      this.showStopLoadButton  = data.showStopLoadButton !== undefined ? Boolean(data.showStopLoadButton) : true;
      this.customChannels      = data.customChannels || [];

      // Scanner
      this.scannerEnabled         = Boolean(data.scannerEnabled);
      this.scannerHidePermanently = data.scannerHidePermanently !== undefined ? Boolean(data.scannerHidePermanently) : true;
      this.scannerAutoRetry       = Boolean(data.scannerAutoRetry);
      this.scannerRetryHours      = Number(data.scannerRetryHours) >= 1 ? Number(data.scannerRetryHours) : 24;

      // Channel 0
      this.ch0Enabled = data.ch0Enabled !== undefined ? Boolean(data.ch0Enabled) : true;
      this.ch0Source  = data.ch0Source === 'local' ? 'local' : 'youtube';
      this.ch0YtUrl   = typeof data.ch0YtUrl === 'string'
        ? data.ch0YtUrl
        : 'https://www.youtube.com/playlist?list=PL2aBZuCeDwlQMf6xMgQAUAY_nbHAgW5jz';
      this.ch0Shuffle = Boolean(data.ch0Shuffle);
      this.ch0Loop    = data.ch0Loop !== undefined ? Boolean(data.ch0Loop) : true;

      if (Array.isArray(data.m3uUrls)) {
        this.m3uUrls = [data.m3uUrls[0] || '', data.m3uUrls[1] || ''];
      } else {
        this.m3uUrls = [data.m3uUrl || '', ''];
      }
    } catch (e) {
      this._applyDefaults();
    }
  },

  /** Persist current settings. */
  save() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      hotkeys:                this.hotkeys,
      bufferMode:             this.bufferMode,
      customBufferSeconds:    this.customBufferSeconds,
      autoSkipSeconds:        this.autoSkipSeconds,
      startMuted:             this.startMuted,
      showStopLoadButton:     this.showStopLoadButton,
      m3uUrls:                this.m3uUrls,
      customChannels:         this.customChannels,
      scannerEnabled:         this.scannerEnabled,
      scannerHidePermanently: this.scannerHidePermanently,
      scannerAutoRetry:       this.scannerAutoRetry,
      scannerRetryHours:      this.scannerRetryHours,
      ch0Enabled:             this.ch0Enabled,
      ch0Source:              this.ch0Source,
      ch0YtUrl:               this.ch0YtUrl,
      ch0Shuffle:             this.ch0Shuffle,
      ch0Loop:                this.ch0Loop,
    }));
  },

  /** True if at least one URL slot is filled. */
  hasAnyUrl() {
    return this.m3uUrls.some(u => u.trim() !== '');
  },

  /** Reset hotkeys to defaults and save. */
  resetHotkeys() {
    this._applyDefaults();
    this.save();
  },

  /** Given a key string, return the matching action name (or null). */
  getActionForKey(key) {
    for (const [action, binding] of Object.entries(this.hotkeys)) {
      if (binding.key === key) return action;
    }
    return null;
  },

  _applyDefaults() {
    this.hotkeys = {};
    for (const [action, def] of Object.entries(DEFAULT_HOTKEYS)) {
      this.hotkeys[action] = { key: def.key, label: def.label };
    }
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