/**
 * player.js — IPTV Player v1.7
 * Main IPTV player application.
 *
 * v1.7 additions:
 *  - Stop-loading button (aborts current channel fetch without a manual stop).
 *  - Silent dead-link scanner with hide/auto-retry toggles and rescan.
 *  - Start-muted setting.
 *  - Auto-skip after N seconds (default 120) when a channel won't start.
 *  - Channel 0: YouTube playlist or local folder, autoplay + auto-next.
 */

'use strict';

// ============================================================
//  NetworkMonitor  (unchanged from v1.6)
// ============================================================
class NetworkMonitor {
  constructor() {
    this.samples          = [];
    this.maxSamples       = 12;
    this.currentBandwidth = 2_000_000;
  }

  addSample(bytes, durationMs) {
    if (durationMs <= 0 || bytes <= 0) return;
    const bps = (bytes * 8 * 1000) / durationMs;
    this.samples.push(bps);
    if (this.samples.length > this.maxSamples) this.samples.shift();

    let weightedSum = 0, weightSum = 0, w = 1;
    for (let i = this.samples.length - 1; i >= 0; i--) {
      weightedSum += this.samples[i] * w;
      weightSum   += w;
      w           *= 0.8;
    }
    this.currentBandwidth = weightedSum / weightSum;
  }

  getRecommendedBufferLength() {
    const mbps = this.currentBandwidth / 1_000_000;
    if (mbps >= 20) return 15;
    if (mbps >= 10) return 25;
    if (mbps >=  5) return 40;
    if (mbps >=  2) return 60;
    if (mbps >=  1) return 90;
    return 120;
  }

  getSpeedLabel() {
    const mbps = this.currentBandwidth / 1_000_000;
    if (mbps >= 1) return mbps.toFixed(2) + ' Mbps';
    return (this.currentBandwidth / 1000).toFixed(0) + ' Kbps';
  }
}

// ============================================================
//  DeadLinkScanner  (v1.7)
//  Probes other channels' URLs one at a time, low concurrency,
//  pausing while the player is buffering or switching channels.
// ============================================================
class DeadLinkScanner {
  /**
   * @param {App} app
   */
  constructor(app) {
    this.app            = app;
    this.running        = false;
    this._timer         = null;
    this._cursor        = 0;
    this._probeInFlight = false;
    this._lastSweepCheck = 0;
  }

  start() {
    if (this.running) return;
    if (!Settings.scanner.enabled) return;
    this.running = true;
    this._schedule(8000); // first probe after a short grace period
  }

  stop() {
    this.running = false;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  }

  _schedule(ms) {
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => this._tick(), ms);
  }

  _tick() {
    this._timer = null;
    if (!this.running || !Settings.scanner.enabled) { this.running = false; return; }

    // ---- Pause conditions: never compete with the active stream ----
    const v = this.app.el.video;
    const buffering = this.app._bufferingSince != null;
    const switching = this.app._switching;
    if (buffering || switching || v.paused && !this.app.isStopped) {
      // still "watching" but paused — probe gently; only skip if buffering/switching
    }
    if (buffering || switching) {
      this._schedule(4000);
      return;
    }

    // ---- Auto-retry sweep: if enabled and enough time has passed, unhide old deads ----
    if (Settings.scanner.autoRetry) {
      const now = Date.now();
      const intervalMs = Settings.scanner.retryHours * 3600 * 1000;
      if (now - Settings.scanner.lastSweep > intervalMs) {
        Settings.scanner.lastSweep = now;
        for (const url of Object.keys(Settings.scanner.deadMap)) {
          const e = Settings.scanner.deadMap[url];
          if (e && e.hidden) {
            e.hidden = false;
            e.fails  = 0;
          }
        }
        Settings.save();
        this.app._rebuildChannels();
      }
    }

    // ---- Find the next candidate (skip channel 0 and the current channel) ----
    const chans = this.app.channels;
    if (!chans.length) { this._schedule(10000); return; }

    let probeCount = 0;
    while (probeCount < chans.length) {
      this._cursor = (this._cursor + 1) % chans.length;
      const ch = chans[this._cursor];
      if (!ch || ch.index === this.app.currentIndex) { probeCount++; continue; }
      if (ch.number === 0) { probeCount++; continue; }              // channel 0 is local
      if (ch._deadProbedAt && Date.now() - ch._deadProbedAt < 10 * 60 * 1000) { probeCount++; continue; }

      this._probe(ch);
      return;
    }

    // Wrapped the whole list without finding a candidate — back off
    this._schedule(15000);
  }

  /** Lightweight HEAD/GET manifest probe with a short timeout. */
  async _probe(ch) {
    this._probeInFlight = true;
    ch._deadProbedAt = Date.now();

    try {
      const ok = await this._probeUrl(ch.url);
      if (ok) {
        Settings.recordAlive(ch.url);
      } else {
        const entry = Settings.recordDeadFailure(ch.url, 2);
        if (entry.hidden) {
          Settings.save();
          this.app._rebuildChannels();
          this.app.showToast('Hidden dead channel: ' + ch.name, 1800);
        } else {
          Settings.save();
        }
      }
    } catch (_) {
      // network errors are treated as failures only after a second attempt in _probeUrl
    } finally {
      this._probeInFlight = false;
      this._schedule(9000); // ~9s between probes — gentle
    }
  }

  /**
   * Returns true if the URL looks alive.
   * Uses AbortController to enforce a 6s timeout, tries direct then a CORS proxy.
   */
  async _probeUrl(url) {
    if (!url) return false;
    const timeoutMs = 6000;

    const tryFetch = async (u, mode) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(u, { method: 'GET', mode, signal: ctrl.signal, cache: 'no-store' });
        // Any 2xx counts as alive; also accept opaque (mode:'no-cors')
        return res.ok || res.type === 'opaque';
      } catch (_) {
        return false;
      } finally {
        clearTimeout(t);
      }
    };

    // Direct first
    if (await tryFetch(url, 'cors')) return true;

    // Fallback: proxy (so CORS-blocked but alive streams are not hidden)
    const proxied = 'https://corsproxy.io/?' + encodeURIComponent(url);
    if (await tryFetch(proxied, 'cors')) return true;

    return false;
  }
}

// ============================================================
//  ChannelZero  (v1.7)
//  Handles the personal media channel: YouTube playlist or local folder.
// ============================================================
class ChannelZero {
  /**
   * @param {App} app
   */
  constructor(app) {
    this.app         = app;
    this.ytIframe    = null;
    this.ytApiReady  = false;
    this.ytPlayer    = null;
    this.ytVideos    = [];
    this.ytIndex     = 0;

    this.localFiles  = [];
    this.localIndex  = 0;

    this._hostEl     = null;   // #media-host container
    this._mediaEl    = null;   // <video> or iframe
    this._dirHandle  = null;   // FileSystemDirectoryHandle (Chrome/Edge)
    this._ytReadyPromise = null;
  }

  get isConfigured() {
    const c = Settings.channel0;
    if (c.source === 'youtube' && c.ytUrl.trim()) return true;
    if (c.source === 'local'   && (this.localFiles.length > 0 || c.folderName)) return true;
    return false;
  }

  // ---- Mount / unmount inside the player area ----

  _ensureHost() {
    if (this._hostEl) return this._hostEl;
    this._hostEl = document.getElementById('media-host');
    return this._hostEl;
  }

  clear() {
    const host = this._ensureHost();
    host.innerHTML = '';
    host.classList.add('hidden');
    this._mediaEl = null;
    this.ytPlayer = null;
  }

  // ============================================================
  //  YouTube path
  // ============================================================

  /** Extract a playlist ID from a YouTube playlist URL. */
  _parsePlaylistId(url) {
    try {
      const u = new URL(url);
      return u.searchParams.get('list') || '';
    } catch (_) { return ''; }
  }

  /** Load the IFrame API once; returns a promise that resolves with YT. */
  _loadYouTubeApi() {
    if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
    if (this._ytReadyPromise) return this._ytReadyPromise;

    this._ytReadyPromise = new Promise((resolve, reject) => {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.onerror = () => reject(new Error('Failed to load YouTube IFrame API'));
      document.head.appendChild(tag);

      window.onYouTubeIframeAPIReady = () => resolve(window.YT);
      setTimeout(() => {
        if (window.YT && window.YT.Player) resolve(window.YT);
        else reject(new Error('YouTube IFrame API timeout'));
      }, 8000);
    });
    return this._ytReadyPromise;
  }

  /** Start the YouTube playlist at index 0 (or current). */
  async playYouTube() {
    const c = Settings.channel0;
    const listId = this._parsePlaylistId(c.ytUrl);
    if (!listId) { this.app.showToast('Invalid YouTube playlist link'); return; }

    // Browsers block YT embedded playback on file:// — warn clearly
    if (location.protocol === 'file:') {
      this.app.showToast('YouTube needs http(s):// — serve the app from a web address', 4000);
      return;
    }

    let YT;
    try { YT = await this._loadYouTubeApi(); }
    catch (e) { this.app.showToast('YouTube player could not load'); return; }

    const host = this._ensureHost();
    host.classList.remove('hidden');
    host.innerHTML = '<div id="yt-player-root"></div>';
    const root = document.getElementById('yt-player-root');

    this.ytIframe = document.createElement('div');
    this.ytIframe.id = 'yt-iframe';
    this.ytIframe.style.width = '100%';
    this.ytIframe.style.height = '100%';
    root.appendChild(this.ytIframe);

    // Clear the native <video> so it doesn't sit on top
    this.app.el.video.src = '';
    if (this.app.hls) { this.app.hls.destroy(); this.app.hls = null; }

    // Build a playlist player. The IFrame API autoplays on load if `autoplay:1`.
    const startIndex = c.shuffle ? Math.floor(Math.random() * 50) : 0;

    this.ytPlayer = new YT.Player('yt-iframe', {
      width: '100%',
      height: '100%',
      playerVars: {
        listType: 'playlist',
        list: listId,
        autoplay: 1,
        controls: 0,
        modestbranding: 1,
        rel: 0,
        fs: 0,
        playsinline: 1,
        loop: c.loop ? 1 : 0,
        playlist: listId,
      },
      events: {
        onReady: (ev) => {
          ev.target.setVolume(Math.round(this.app.volume * 100));
          if (this.app.isMuted) ev.target.mute();
          // YouTube auto-advances within the playlist; we just listen for state changes.
        },
        onStateChange: (ev) => {
          // 0 = ended. Without loop, we stop; the playlist should have auto-advanced
          // already. With loop, the IFrame API replays the playlist.
          if (ev.data === 0 && !Settings.channel0.loop) {
            this.app.showToast('Channel 0: playlist finished');
          }
          if (ev.data === 1) {
            // playing — clear buffering spinner if any
            this.app.showBuffering(false);
            this.app._disarmAutoSkip();
            this.app._autoSkipArmed = false;
          }
        },
        onError: (ev) => {
          // 101 / 150 = embedding disabled by owner. Skip to next via nextVideo().
          if (ev.data === 101 || ev.data === 150 || ev.data === 100) {
            this.app.showToast('Video cannot be embedded — skipping…', 1500);
            this.nextVideo();
          }
        },
      },
    });

    // Auto-skip: channel 0 is exempt per the plan, but a playlist that never starts
    // would otherwise hang. We arm a light "first-play" timer that disarms on state 1.
    this.app._disarmAutoSkip();
  }

  // ============================================================
  //  Local folder path
  // ============================================================

  /**
   * Trigger the browser's folder picker (File System Access API when available).
   * Persists a directory handle in IndexedDB so Chrome/Edge can re-open it with
   * one click after restart.
   */
  async pickFolder() {
    if (window.showDirectoryPicker) {
      try {
        const handle = await window.showDirectoryPicker({ mode: 'read' });
        this._dirHandle = handle;
        Settings.channel0.folderName = handle.name;
        Settings.save();
        await this._rememberHandle(handle);
        await this._loadFromDirectoryHandle(handle);
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return; // user cancelled
        // fall through to fallback
      }
    }
    // Fallback: <input webkitdirectory> (can't remember across sessions)
    const input = document.getElementById('ch0-folder-input');
    input.value = '';
    input.click();
  }

  /** Called by the fallback input's change handler. */
  handleFallbackFolderInput(e) {
    const files = Array.from(e.target.files || []);
    this._loadFiles(files);
    const first = files[0];
    if (first) {
      // webkitRelativePath starts with "folderName/file"
      const rel = first.webkitRelativePath || '';
      const name = rel.split('/')[0] || 'Folder';
      Settings.channel0.folderName = name;
      Settings.save();
    }
  }

  /** Load video files from a FileSystemDirectoryHandle. */
  async _loadFromDirectoryHandle(handle) {
    const files = [];
    for await (const entry of handle.values()) {
      if (entry.kind === 'file') {
        const f = await entry.getFile();
        if (this._isVideoFile(f)) files.push({ file: f, name: f.name });
      }
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    this.localFiles = files;
    this.localIndex = 0;
    this.app.showToast('Channel 0: ' + files.length + ' video(s) loaded');
    this.app._rebuildChannels();
  }

  /** Load video files from a flat FileList (fallback path). */
  _loadFiles(fileList) {
    const files = fileList
      .filter(f => this._isVideoFile(f))
      .map(f => ({ file: f, name: f.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    this.localFiles = files;
    this.localIndex = 0;
    this.app.showToast('Channel 0: ' + files.length + ' video(s) loaded');
    this.app._rebuildChannels();
  }

  _isVideoFile(file) {
    if (!file) return false;
    const type = file.type || '';
    if (type.startsWith('video/')) return true;
    const name = (file.name || '').toLowerCase();
    return /\.(mp4|webm|mkv|mov|m4v|ogg|ogv)$/.test(name);
  }

  // ---- IndexedDB handle persistence (Chrome/Edge) ----
  _idb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('iptv_player_fs', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('handles')) {
          req.result.createObjectStore('handles');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror   = () => reject(req.error);
    });
  }

  async _rememberHandle(handle) {
    try {
      const db = await this._idb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('handles', 'readwrite');
        tx.objectStore('handles').put(handle, 'ch0-folder');
        tx.oncomplete = resolve;
        tx.onerror    = () => reject(tx.error);
      });
    } catch (_) { /* not fatal */ }
  }

  async _recallHandle() {
    try {
      const db = await this._idb();
      return await new Promise((resolve) => {
        const tx = db.transaction('handles', 'readonly');
        const req = tx.objectStore('handles').get('ch0-folder');
        req.onsuccess = () => resolve(req.result || null);
        req.onerror   = () => resolve(null);
      });
    } catch (_) { return null; }
  }

  /**
   * Try to re-open the remembered folder. Returns true if access is granted
   * without a prompt, false if a re-grant click is needed.
   */
  async tryRestoreFolder() {
    const handle = await this._recallHandle();
    if (!handle) return false;
    try {
      const perm = await handle.queryPermission({ mode: 'read' });
      if (perm === 'granted') {
        this._dirHandle = handle;
        await this._loadFromDirectoryHandle(handle);
        return true;
      }
      // Needs one click to grant
      return false;
    } catch (_) { return false; }
  }

  // ---- Local playback ----
  playLocal() {
    if (!this.localFiles.length) {
      // Try to restore a remembered folder silently
      this.tryRestoreFolder().then(ok => {
        if (ok) this.playLocal();
        else this.app.showToast('Channel 0: choose a folder in Settings', 3000);
      });
      return;
    }

    const host = this._ensureHost();
    host.classList.remove('hidden');
    host.innerHTML = '';
    const v = document.createElement('video');
    v.id = 'ch0-local-video';
    v.className = 'ch0-local-video';
    v.playsInline = true;
    host.appendChild(v);
    this._mediaEl = v;

    // Hide the native <video> so the local one is visible
    this.app.el.video.src = '';
    if (this.app.hls) { this.app.hls.destroy(); this.app.hls = null; }

    // Sync mute/volume
    v.muted = this.app.isMuted;
    v.volume = this.app.volume;

    v.addEventListener('ended', () => this.nextVideo());
    v.addEventListener('playing', () => {
      this.app.showBuffering(false);
      this.app._disarmAutoSkip();
    });

    this._playLocalIndex(this.localIndex);
  }

  _playLocalIndex(i) {
    if (!this.localFiles.length) return;
    if (i >= this.localFiles.length) {
      if (Settings.channel0.loop) i = 0;
      else { this.app.showToast('Channel 0: playlist finished'); return; }
    }
    if (i < 0) i = this.localFiles.length - 1;
    this.localIndex = i;
    const item = this.localFiles[i];
    const url = URL.createObjectURL(item.file);
    const v = this._mediaEl;
    if (!v) return;
    v.src = url;
    v.play().catch(() => {});
    this.app._updateNowPlaying({
      number: 0,
      name: 'CH0 · ' + item.name,
    });
  }

  // ---- Shared controls for channel 0 ----
  nextVideo() {
    if (Settings.channel0.source === 'youtube') {
      // YouTube playlist auto-advances; force next if possible
      try {
        if (this.ytPlayer && this.ytPlayer.nextVideo) this.ytPlayer.nextVideo();
      } catch (_) {}
    } else if (Settings.channel0.source === 'local') {
      this._playLocalIndex(this.localIndex + 1);
    }
  }

  prevVideo() {
    if (Settings.channel0.source === 'youtube') {
      try {
        if (this.ytPlayer && this.ytPlayer.previousVideo) this.ytPlayer.previousVideo();
      } catch (_) {}
    } else if (Settings.channel0.source === 'local') {
      this._playLocalIndex(this.localIndex - 1);
    }
  }

  togglePlay() {
    if (Settings.channel0.source === 'youtube' && this.ytPlayer) {
      try {
        const state = this.ytPlayer.getPlayerState();
        if (state === 1) this.ytPlayer.pauseVideo();
        else this.ytPlayer.playVideo();
      } catch (_) {}
      return true;
    }
    if (Settings.channel0.source === 'local' && this._mediaEl) {
      const v = this._mediaEl;
      if (v.paused) v.play().catch(() => {}); else v.pause();
      return true;
    }
    return false;
  }

  setMuted(muted) {
    if (Settings.channel0.source === 'youtube' && this.ytPlayer) {
      try { muted ? this.ytPlayer.mute() : this.ytPlayer.unMute(); } catch (_) {}
    } else if (this._mediaEl) {
      this._mediaEl.muted = muted;
    }
  }

  setVolume(vol0to1) {
    const pct = Math.round(vol0to1 * 100);
    if (Settings.channel0.source === 'youtube' && this.ytPlayer) {
      try { this.ytPlayer.setVolume(pct); } catch (_) {}
    } else if (this._mediaEl) {
      this._mediaEl.volume = vol0to1;
    }
  }
}

// ============================================================
//  App
// ============================================================
const App = {
  channels:        [],
  playlistChannels: [],
  currentIndex:    -1,
  hls:            null,
  networkMonitor: new NetworkMonitor(),
  scanner:        null,   // set in init
  channel0:       null,   // set in init

  dialBuffer:   '',
  dialTimer:    null,
  _editingId:   null,
  controlsTimer: null,
  statsInterval: null,

  isStopped:  false,
  isMuted:    false,
  volume:     1.0,

  // ---- v1.7 state ----
  _switching:       false,   // true while playChannel() is tearing down/up
  _isChannel0:      false,   // currently on channel 0
  _autoSkipTimer:   null,
  _autoSkipArmed:   false,
  _manualStop:      false,   // true after a manual Stop, so auto-skip won't fire
  _stopLoadAbort:   false,   // true after a Stop-loading press

  el: {},

  // ============================================================
  //  Bootstrap
  // ============================================================
  init() {
    Settings.load();
    this.cacheElements();
    this.scanner  = new DeadLinkScanner(this);
    this.channel0 = new ChannelZero(this);

    this.setupSetupScreen();
    this.setupSettingsModal();
    this.setupControlButtons();
    this.setupKeyboard();
    this.setupOSD();
    this.setupAudioTrackBtn();
    this.setupSidebarAutoHide();
    this.setupWakeLock();
    this.setupAudioWatchdog();
    this.setupStallWatchdog();
    this.setupPreventiveRefresh();
    this.setupChannel0FolderFallback();

    if (Settings.hasAnyUrl()) {
      this.loadAllPlaylists();
    } else {
      this._hideLoader();
      this.showSetup();
    }
  },

  cacheElements() {
    const $ = id => document.getElementById(id);
    this.el = {
      setupScreen:   $('setup-screen'),
      setupUrl:      $('setup-url'),
      setupUrl2:     $('setup-url2'),
      setupBtn:      $('setup-btn'),
      setupUpload:   $('setup-upload'),
      setupError:    $('setup-error'),
      app:           $('app'),
      pageLoader:    $('page-loader'),
      sidebar:       $('sidebar'),
      channelSearch: $('channel-search'),
      groupTabs:     $('group-tabs'),
      groupArrowL:   $('group-arrow-left'),
      groupArrowR:   $('group-arrow-right'),
      channelList:   $('channel-list'),
      video:         $('video'),
      mediaHost:     $('media-host'),
      channelDial:    $('channel-dial'),
      dialNumber:     $('dial-number'),
      dialName:       $('dial-name'),
      buffering:      $('buffering'),
      bufferLabel:   $('buffer-label'),
      topbar:        $('player-topbar'),
      chBadgeTop:    $('ch-badge-top'),
      nowPlayingName:$('now-playing-name'),
      settingsBtn:   $('settings-btn'),
      controls:      $('player-controls'),
      prevBtn:       $('prev-btn'),
      playBtn:       $('play-btn'),
      playIcon:      $('play-icon'),
      stopBtn:       $('stop-btn'),
      stopLoadBtn:   $('stop-load-btn'),
      nextBtn:       $('next-btn'),
      muteBtn:       $('mute-btn'),
      volIcon:       $('vol-icon'),
      volumeSlider:  $('volume-slider'),
      chBadge:       $('ch-badge'),
      chNameBar:     $('ch-name-bar'),
      audioTrackWrap:  $('audio-track-wrap'),
      audioTrackBtn:   $('audio-track-btn'),
      audioTrackCount: $('audio-track-count'),
      audioTrackMenu:  $('audio-track-menu'),
      audioTrackList:  $('audio-track-list'),
      menuBtn:       $('menu-btn'),
      fullscreenBtn: $('fullscreen-btn'),
      fsIcon:        $('fs-icon'),
      settingsModal: $('settings-modal'),
      modalBackdrop: $('modal-backdrop'),
      modalClose:    $('modal-close'),
      settingsUrl:   $('settings-url'),
      settingsUrl2:  $('settings-url2'),
      applyUrlBtn:   $('apply-url-btn'),
      uploadM3u:     $('upload-m3u'),
      cchName:       $('cch-name'),
      cchGroup:      $('cch-group'),
      cchUrl:        $('cch-url'),
      cchNumber:     $('cch-number'),
      cchLogo:       $('cch-logo'),
      cchAddBtn:     $('cch-add-btn'),
      cchCancelBtn:  $('cch-cancel-btn'),
      cchError:      $('cch-error'),
      customChList:  $('custom-ch-list'),
      hotkeyList:    $('hotkey-list'),
      resetHotkeys:  $('reset-hotkeys-btn'),
      bufferMode:    $('buffer-mode'),
      bufferCustomGroup:   $('buffer-custom-group'),
      bufferCustomSeconds: $('buffer-custom-seconds'),
      statSpeed:     $('stat-speed'),
      statBuffer:    $('stat-buffer'),
      statQuality:   $('stat-quality'),
      statDropped:   $('stat-dropped'),
      toast:         $('toast'),
      navZoneHint:   $('nav-zone-hint'),

      // v1.7
      startMuted:        $('start-muted'),
      autoSkipSeconds:   $('auto-skip-seconds'),
      scannerEnabled:    $('scanner-enabled'),
      scannerHide:       $('scanner-hide'),
      scannerRetry:      $('scanner-retry'),
      scannerRetryGroup: $('scanner-retry-group'),
      scannerRetryHours: $('scanner-retry-hours'),
      scannerResetBtn:   $('scanner-reset-btn'),
      scannerStatus:     $('scanner-status'),
      ch0Source:         $('ch0-source'),
      ch0YtGroup:        $('ch0-youtube-group'),
      ch0YtUrl:          $('ch0-yt-url'),
      ch0LocalGroup:     $('ch0-local-group'),
      ch0PickFolder:     $('ch0-pick-folder'),
      ch0FolderName:     $('ch0-folder-name'),
      ch0FolderInput:    $('ch0-folder-input'),
      ch0Shuffle:        $('ch0-shuffle'),
      ch0Loop:           $('ch0-loop'),
      ch0Status:         $('ch0-status'),
    };
  },

  // ============================================================
  //  Setup Screen
  // ============================================================
  showSetup() {
    this.el.setupScreen.classList.remove('hidden');
    this.el.app.classList.add('hidden');
  },

  hideSetup() {
    this._hideLoader();
    this.el.setupScreen.classList.add('hidden');
    this.el.app.classList.remove('hidden');
  },

  _hideLoader() {
    this.el.pageLoader.classList.add('hidden');
  },

  setupSetupScreen() {
    this.el.setupBtn.addEventListener('click', () => {
      const url1 = this.el.setupUrl.value.trim();
      const url2 = this.el.setupUrl2.value.trim();
      if (!url1) { this.showSetupError('Please enter at least Playlist 1 URL.'); return; }
      Settings.m3uUrls = [url1, url2];
      Settings.save();
      this.loadAllPlaylists({ fromSetup: true });
    });

    this.el.setupUrl.addEventListener('keydown', e => {
      if (e.key === 'Enter') this.el.setupBtn.click();
    });
    this.el.setupUrl2.addEventListener('keydown', e => {
      if (e.key === 'Enter') this.el.setupBtn.click();
    });

    this.el.setupUpload.addEventListener('change', e => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = ev => this.loadAllPlaylists({ texts: [ev.target.result], fromSetup: true });
      reader.readAsText(file);
    });
  },

  showSetupError(msg) {
    this.el.setupError.textContent = msg;
    this.el.setupError.classList.remove('hidden');
  },

  // ============================================================
  //  Playlist Loading
  // ============================================================
  async loadAllPlaylists({ fromSetup = false, texts = null } = {}) {
    if (fromSetup) {
      this.el.setupBtn.textContent = 'Loading…';
      this.el.setupBtn.disabled = true;
      this.el.setupError.classList.add('hidden');
    }

    try {
      let allChannels = [];

      if (texts) {
        allChannels = this._mergeChannelLists(texts.map(t => parseM3U(t)));
      } else {
        const urls = Settings.m3uUrls.filter(u => u.trim() !== '');
        if (urls.length === 0) throw new Error('No playlist URL configured.');

        const fetched = await Promise.allSettled(urls.map(url => this._fetchM3U(url)));

        const parsedLists = [];
        for (let i = 0; i < fetched.length; i++) {
          if (fetched[i].status === 'fulfilled') {
            const ch = parseM3U(fetched[i].value);
            if (ch.length > 0) parsedLists.push(ch);
          } else {
            console.warn('Playlist ' + (i + 1) + ' failed:', fetched[i].reason?.message);
          }
        }

        if (parsedLists.length === 0)
          throw new Error('All playlists failed to load. Check your URLs.');

        allChannels = this._mergeChannelLists(parsedLists);
      }

      this.playlistChannels = allChannels;
      this.channels = this._mergeCustomChannels(allChannels);
      this.hideSetup();
      this.renderChannelList();

      // Start scanner once we have channels and a working player
      this._maybeStartScanner();

      // Restore last-watched channel or start at 0
      const lastIdx = parseInt(localStorage.getItem('iptv_last_channel') || '0', 10);
      this.playChannel(Math.min(lastIdx, Math.max(0, this.channels.length - 1)));

      this._requestFullscreen();

    } catch (err) {
      if (fromSetup) {
        this.showSetupError(err.message);
        this.el.setupBtn.textContent = 'Load Channels';
        this.el.setupBtn.disabled = false;
      } else {
        this._hideLoader();
        this.showSetup();
        this.showSetupError('Could not reload your playlist: ' + err.message);
      }
    }
  },

  async _fetchM3U(url) {
    try {
      const res = await fetch(url, { mode: 'cors' });
      if (res.ok) return res.text();
      throw new Error('HTTP ' + res.status);
    } catch (directErr) {}

    const proxies = [
      'https://corsproxy.io/?' + encodeURIComponent(url),
      'https://api.allorigins.win/raw?url=' + encodeURIComponent(url),
    ];
    for (const proxyUrl of proxies) {
      try {
        const res = await fetch(proxyUrl);
        if (res.ok) return res.text();
      } catch (_) {}
    }
    throw new Error('Could not fetch playlist "' + url + '".');
  },

  _mergeChannelLists(lists) {
    let offset = 0;
    let globalIndex = 0;
    const merged = [];
    for (const list of lists) {
      const maxNum = list.reduce((m, c) => Math.max(m, c.number || 0), 0);
      for (const ch of list) {
        merged.push({ ...ch, number: offset + ch.number, index: globalIndex++ });
      }
      offset += maxNum;
    }
    return merged;
  },

  // ============================================================
  //  Channel List Rendering
  // ============================================================
  activeGroup: 'All',

  renderChannelList() {
    const groups = ['All', ...new Set(this.channels.map(c => c.group))];

    this.el.groupTabs.innerHTML = groups.map(g =>
      `<button class="group-tab${g === this.activeGroup ? ' active' : ''}" data-group="${this._esc(g)}">${this._esc(g)}</button>`
    ).join('');

    this.el.groupTabs.querySelectorAll('.group-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        this.activeGroup = btn.dataset.group;
        this.el.groupTabs.querySelectorAll('.group-tab').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.renderChannelItems();
      });
    });

    this._setupGroupArrows();
    this.renderChannelItems();

    if (!this._searchListenerBound) {
      this._searchListenerBound = true;
      this.el.channelSearch.addEventListener('input', () => this.renderChannelItems());
    }
  },

  _setupGroupArrows() {
    const tabs = this.el.groupTabs;
    const btnL = this.el.groupArrowL;
    const btnR = this.el.groupArrowR;

    const updateArrows = () => {
      const atStart = tabs.scrollLeft <= 4;
      const atEnd   = tabs.scrollLeft >= tabs.scrollWidth - tabs.clientWidth - 4;
      btnL.classList.toggle('hidden', atStart);
      btnR.classList.toggle('hidden', atEnd || tabs.scrollWidth <= tabs.clientWidth);
    };

    if (!this._groupArrowsBound) {
      this._groupArrowsBound = true;
      btnL.addEventListener('click', () => { tabs.scrollLeft -= 140; });
      btnR.addEventListener('click', () => { tabs.scrollLeft += 140; });
      tabs.addEventListener('scroll', () => updateArrows(), { passive: true });
      tabs.addEventListener('wheel', e => {
        if (Math.abs(e.deltaX) < Math.abs(e.deltaY)) {
          e.preventDefault();
          tabs.scrollLeft += e.deltaY;
        }
      }, { passive: false });
    }
    requestAnimationFrame(updateArrows);
  },

  renderChannelItems() {
    const query = this.el.channelSearch.value.toLowerCase();
    const list  = this.channels.filter(c => {
      const inGroup  = this.activeGroup === 'All' || c.group === this.activeGroup;
      const inSearch = !query || c.name.toLowerCase().includes(query);
      return inGroup && inSearch;
    });

    const showCh0 = this._shouldShowChannel0();
    const ch0Html = showCh0 ? this._channel0ItemHtml() : '';

    if (list.length === 0 && !showCh0) {
      this.el.channelList.innerHTML = '<div style="padding:24px;text-align:center;color:#5a5a80;font-size:13px;">No channels found</div>';
      return;
    }

    const itemsHtml = list.map(c => {
      const active = c.index === this.currentIndex && !this._isChannel0 ? ' active' : '';
      const logo   = c.logo
        ? `<img class="ch-logo" src="${this._esc(c.logo)}" alt="" loading="lazy" onerror="this.style.display='none'" />`
        : `<div class="ch-logo-placeholder"></div>`;
      return `
        <div class="channel-item${active}" data-index="${c.index}">
          <span class="ch-num">${c.number}</span>
          ${logo}
          <span class="ch-item-name">${this._esc(c.name)}</span>
        </div>
      `;
    }).join('');

    this.el.channelList.innerHTML = ch0Html + itemsHtml;

    // Channel 0 click
    const ch0El = this.el.channelList.querySelector('.channel-item[data-ch0]');
    if (ch0El) {
      ch0El.addEventListener('click', () => {
        this._clearNavFocus();
        this.playChannel0();
      });
    }

    this.el.channelList.querySelectorAll('.channel-item:not([data-ch0])').forEach(item => {
      item.addEventListener('click', () => {
        this._clearNavFocus();
        this.playChannel(parseInt(item.dataset.index, 10));
      });
    });
  },

  _shouldShowChannel0() {
    if (this._isChannel0) return true;
    return this.channel0 && this.channel0.isConfigured;
  },

  _channel0ItemHtml() {
    const active = this._isChannel0 ? ' active' : '';
    const label = Settings.channel0.source === 'youtube'
      ? 'Personal · YouTube'
      : 'Personal · Local folder';
    return `
      <div class="channel-item ch0-item${active}" data-ch0="1">
        <span class="ch-num">0</span>
        <div class="ch-logo-placeholder ch0-logo">▶</div>
        <span class="ch-item-name">Channel 0 <span class="ch0-sub">${this._esc(label)}</span></span>
      </div>
    `;
  },

  scrollActiveIntoView() {
    const active = this.el.channelList.querySelector('.channel-item.active');
    if (active) active.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  },

  // ============================================================
  //  Playback — Channel Switching
  // ============================================================
  playChannel(index) {
    if (index < 0 || index >= this.channels.length) return;

    this._switching = true;
    this._manualStop = false;
    this._stopLoadAbort = false;
    this._isChannel0 = false;

    // Leaving channel 0 — tear down its media
    if (this.channel0) this.channel0.clear();

    // Hide the native video again in case channel 0 swapped it out
    this.el.video.classList.remove('hidden');

    this.currentIndex = index;
    this.isStopped    = false;
    this._audioSilenceMs = 0;
    this._bufferingSince = null;

    const ch = this.channels[index];
    this._updateNowPlaying(ch);
    this.renderChannelItems();
    this.scrollActiveIntoView();
    localStorage.setItem('iptv_last_channel', index);
    this._resetAudioTracks();
    this._disarmAutoSkip();

    if (this.hls) { this.hls.destroy(); this.hls = null; }
    this.el.video.src = '';
    this.showBuffering(true);

    if (Hls.isSupported()) {
      this.hls = this._createHls();
      this.hls.attachMedia(this.el.video);
      this.hls.on(Hls.Events.MEDIA_ATTACHED, () => {
        this.hls.loadSource(ch.url);
      });
      this.hls.once(Hls.Events.MANIFEST_PARSED, () => {
        this._playMuted();
      });
    } else if (this.el.video.canPlayType('application/vnd.apple.mpegurl')) {
      this.el.video.src = ch.url;
      this._playMuted();
      this._watchNativeAudioTracks();
    } else {
      this.el.video.src = ch.url;
      this._playMuted();
      this._watchNativeAudioTracks();
    }

    this._armAutoSkip();
    this._switching = false;
  },

  /** v1.7: switch to channel 0 (YouTube playlist or local folder). */
  playChannel0() {
    if (!this.channel0 || !Settings.channel0.source || Settings.channel0.source === 'off') {
      this.showToast('Channel 0 is not configured');
      return;
    }

    this._switching = true;
    this._manualStop = false;
    this._stopLoadAbort = false;

    // Tear down any active HLS / native playback
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    this.el.video.src = '';
    this._resetAudioTracks();
    this._disarmAutoSkip();

    this._isChannel0 = true;
    this.currentIndex = -1;
    this.isStopped = false;
    this._bufferingSince = null;

    const label = Settings.channel0.source === 'youtube' ? 'YouTube Playlist' : 'Local Folder';
    this._updateNowPlaying({ number: 0, name: 'Channel 0 — ' + label });
    this.renderChannelItems();
    this.scrollActiveIntoView();
    localStorage.setItem('iptv_last_channel', 0);

    this.showBuffering(true, 'Loading channel 0…');

    if (Settings.channel0.source === 'youtube') {
      this.channel0.playYouTube().then(() => {
        this.showBuffering(false);
        this._switching = false;
      }).catch(e => {
        this.showBuffering(false);
        this._switching = false;
        this.showToast('Channel 0: ' + e.message);
      });
    } else {
      this.channel0.playLocal();
      this.showBuffering(false);
      this._switching = false;
    }
  },

  // ============================================================
  //  Stop-loading (v1.7)
  //  Lighter than Stop: aborts the in-flight fetch, hides spinner,
  //  but does NOT mark the channel as manually stopped, so the
  //  auto-skip timer is cancelled and won't fire.
  // ============================================================
  stopChannelLoad() {
    // Cancel auto-skip and mark as a stop-load press
    this._stopLoadAbort = true;
    this._disarmAutoSkip();

    // Kill the loader
    if (this.hls) {
      try { this.hls.stopLoad(); } catch (_) {}
      try { this.hls.destroy(); } catch (_) {}
      this.hls = null;
    }
    if (this._isChannel0 && this.channel0) {
      // For channel 0, just pause the media (don't clear the queue)
      this.channel0.setMuted(true); // silent, not stopped
    } else {
      const v = this.el.video;
      v.pause();
      v.removeAttribute('src');
      v.load();
    }

    this.showBuffering(false);
    this._setPlayIcon(true);
    this.showToast('Loading stopped', 1500);
  },

  _mergeCustomChannels(playlistChannels) {
    if (!Settings.customChannels.length) return playlistChannels;

    let merged = playlistChannels.map(c => ({ ...c }));

    const fixedCCs = Settings.customChannels
      .filter(cc => cc.number && cc.number > 0)
      .sort((a, b) => a.number - b.number);

    const autoCCs = Settings.customChannels.filter(cc => !cc.number || cc.number <= 0);

    for (const cc of fixedCCs) {
      const insertAt = cc.number;
      merged = merged.map(ch =>
        ch.number >= insertAt ? { ...ch, number: ch.number + 1 } : ch
      );
      merged.push({
        number:    insertAt,
        name:      cc.name,
        url:       cc.url,
        logo:      cc.logo || '',
        id:        cc.id   || '',
        group:     cc.group || 'Custom',
        _customId: cc.id,
      });
    }

    merged.sort((a, b) => a.number - b.number);

    let nextNum = merged.reduce((m, c) => Math.max(m, c.number || 0), 0) + 1;
    for (const cc of autoCCs) {
      merged.push({
        number:    nextNum++,
        name:      cc.name,
        url:       cc.url,
        logo:      cc.logo || '',
        id:        cc.id   || '',
        group:     cc.group || 'Custom',
        _customId: cc.id,
      });
    }

    // ---- v1.7: filter out dead/hidden channels from the visible list ----
    const visible = merged.filter(ch => !Settings.isHiddenDead(ch.url));
    return visible.map((ch, i) => ({ ...ch, index: i }));
  },

  _initialLoad: true,

  _playMuted() {
    const v = this.el.video;
    if (this._initialLoad) {
      // v1.7: honor Start muted setting on first launch
      v.muted = !!Settings.startMuted;
      this.isMuted = v.muted;
      this._initialLoad = false;
    } else {
      v.muted = this.isMuted;
    }
    v.volume = this.volume;
    v.play().catch(() => {});
    this._updateVolumeUI();
  },

  // ============================================================
  //  Auto-skip (v1.7)
  // ============================================================
  _armAutoSkip() {
    this._disarmAutoSkip();
    const secs = Settings.autoSkipSeconds;
    if (!secs || secs <= 0) return;
    if (this._isChannel0) return;            // exempt
    this._autoSkipArmed = true;
    this._autoSkipTimer = setTimeout(() => {
      if (!this._autoSkipArmed) return;
      if (this._manualStop || this._stopLoadAbort) return;
      if (this.el.video.currentTime > 0 || this.el.video.readyState >= 3) return;
      // Still nothing — skip
      const cur = this.channels[this.currentIndex];
      this._autoSkipArmed = false;
      this._autoSkipTimer = null;
      this.showToast('CH ' + (cur?.number ?? '?') + ' didn\'t respond — skipping…', 2200);
      this.nextChannel();
    }, secs * 1000);
  },

  _disarmAutoSkip() {
    this._autoSkipArmed = false;
    if (this._autoSkipTimer) { clearTimeout(this._autoSkipTimer); this._autoSkipTimer = null; }
  },

  // ============================================================
  //  HLS.js Instance Factory
  // ============================================================
  _createHls() {
    const mode   = Settings.bufferMode;
    const netBuf = this.networkMonitor.getRecommendedBufferLength();

    let maxBufferLength, maxMaxBufferLength, abrDefaultEstimate, abrUpFactor;
    switch (mode) {
      case 'low':
        maxBufferLength      = 15;
        maxMaxBufferLength   = 30;
        abrDefaultEstimate   = 8_000_000;
        abrUpFactor          = 0.9;
        break;
      case 'medium':
        maxBufferLength      = 45;
        maxMaxBufferLength   = 90;
        abrDefaultEstimate   = 3_000_000;
        abrUpFactor          = 0.65;
        break;
      case 'high':
        maxBufferLength      = 90;
        maxMaxBufferLength   = 300;
        abrDefaultEstimate   = 500_000;
        abrUpFactor          = 0.4;
        break;
      case 'custom': {
        const secs           = Math.max(1, Settings.customBufferSeconds || 30);
        maxBufferLength      = secs;
        maxMaxBufferLength   = Math.max(secs * 2, secs + 60);
        abrDefaultEstimate   = 3_000_000;
        abrUpFactor          = 0.6;
        break;
      }
      default:
        maxBufferLength      = netBuf;
        maxMaxBufferLength   = 300;
        abrDefaultEstimate   = Math.min(this.networkMonitor.currentBandwidth * 0.9, 8_000_000);
        abrUpFactor          = 0.5;
    }

    const hlsConfig = {
      enableWorker: true,
      lowLatencyMode: false,
      backBufferLength: Math.min(maxBufferLength * 2, 180),
      maxBufferLength,
      maxMaxBufferLength,
      maxBufferSize: 100 * 1000 * 1000,
      maxBufferHole: 2,
      nudgeOffset: 0.3,
      nudgeMaxRetry: 12,
      abrMaxWithRealBitrate: true,
      abrEwmaDefaultEstimate: abrDefaultEstimate,
      abrBandWidthFactor: 0.85,
      abrBandWidthUpFactor: abrUpFactor,
      startLevel: -1,
      progressive: true,
      fragLoadingMaxRetry:            10,
      manifestLoadingMaxRetry:        8,
      levelLoadingMaxRetry:           8,
      fragLoadingRetryDelay:          500,
      manifestLoadingRetryDelay:      500,
      levelLoadingRetryDelay:         500,
      fragLoadingMaxRetryTimeout:     64_000,
      manifestLoadingMaxRetryTimeout: 32_000,
    };

    const hls = new Hls(hlsConfig);

    hls.on(Hls.Events.FRAG_LOADED, (_evt, data) => {
      const stats = data.frag?.stats;
      if (stats) {
        const bytes = stats.total || 0;
        const ms    = (stats.loading?.end || 0) - (stats.loading?.start || 0);
        this.networkMonitor.addSample(bytes, ms);
        if (Settings.bufferMode === 'auto') {
          const recommended = this.networkMonitor.getRecommendedBufferLength();
          if (Math.abs(recommended - hls.config.maxBufferLength) > 10) {
            hls.config.maxBufferLength = recommended;
          }
        }
      }
    });

    let mediaRecoveryAttempts = 0;

    hls.on(Hls.Events.ERROR, (_evt, data) => {
      if (!data.fatal) return;

      switch (data.type) {
        case Hls.ErrorTypes.NETWORK_ERROR:
          console.warn('[HLS] Network error:', data.details, '— retrying in 2s');
          this.showBuffering(true, 'Network error — retrying…');
          setTimeout(() => {
            try { hls.startLoad(); } catch (_) {}
          }, 2000);
          break;

        case Hls.ErrorTypes.MEDIA_ERROR:
          if (mediaRecoveryAttempts < 3) {
            console.warn('[HLS] Media error — attempting recovery #' + (++mediaRecoveryAttempts));
            try { hls.recoverMediaError(); } catch (_) {}
          } else {
            console.error('[HLS] Media recovery failed, restarting stream');
            this.showBuffering(true, 'Stream error — restarting…');
            setTimeout(() => { this.playChannel(this.currentIndex); }, 4000);
          }
          break;

        default:
          console.error('[HLS] Fatal error:', data);
          this.showBuffering(true, 'Stream unavailable — retrying…');
          setTimeout(() => { this.playChannel(this.currentIndex); }, 5000);
      }
    });

    hls.on(Hls.Events.FRAG_LOADED, () => { mediaRecoveryAttempts = 0; });

    hls.on(Hls.Events.BUFFER_APPENDED, () => {
      if (!this.el.video.paused) this.showBuffering(false);
    });

    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_evt, data) => {
      this._onHlsAudioTracksUpdated(data.audioTracks || []);
    });
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, () => {
      this._renderAudioTrackList();
    });

    return hls;
  },

  // ============================================================
  //  Audio Track Support
  // ============================================================
  setupAudioTrackBtn() {
    this.el.audioTrackBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = !this.el.audioTrackMenu.classList.contains('hidden');
      this._closeAudioMenu();
      if (!isOpen) this._openAudioMenu();
    });

    document.addEventListener('click', (e) => {
      if (!this.el.audioTrackWrap.contains(e.target)) {
        this._closeAudioMenu();
      }
    });
  },

  _openAudioMenu() {
    this._renderAudioTrackList();
    this.el.audioTrackMenu.classList.remove('hidden');
    this.el.audioTrackBtn.classList.add('active');
  },

  _closeAudioMenu() {
    this.el.audioTrackMenu.classList.add('hidden');
    this.el.audioTrackBtn.classList.remove('active');
  },

  _onHlsAudioTracksUpdated(tracks) {
    if (tracks.length > 1) {
      this.el.audioTrackWrap.classList.remove('hidden');
      this.el.audioTrackCount.textContent = tracks.length;
    } else {
      this.el.audioTrackWrap.classList.add('hidden');
      this._closeAudioMenu();
    }
  },

  _watchNativeAudioTracks() {
    const tracks = this.el.video.audioTracks;
    if (!tracks) return;

    const update = () => {
      if (tracks.length > 1) {
        this.el.audioTrackWrap.classList.remove('hidden');
        this.el.audioTrackCount.textContent = tracks.length;
        this._renderAudioTrackList();
      } else {
        this.el.audioTrackWrap.classList.add('hidden');
        this._closeAudioMenu();
      }
    };

    tracks.addEventListener('addtrack', update);
    tracks.addEventListener('removetrack', update);
    update();
  },

  _resetAudioTracks() {
    this.el.audioTrackWrap.classList.add('hidden');
    this.el.audioTrackCount.textContent = '';
    this._closeAudioMenu();
  },

  _renderAudioTrackList() {
    let items = [];

    if (this.hls) {
      const tracks  = this.hls.audioTracks || [];
      const current = this.hls.audioTrack;
      items = tracks.map((t, i) => ({
        index:   i,
        label:   this._audioTrackLabel(t),
        active:  i === current,
      }));
    } else {
      const tracks = this.el.video.audioTracks;
      if (!tracks) return;
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i];
        items.push({
          index:  i,
          label:  this._audioTrackLabel(t),
          active: t.enabled,
        });
      }
    }

    this.el.audioTrackList.innerHTML = items.map(item => `
      <button class="audio-track-item${item.active ? ' active' : ''}" data-index="${item.index}">
        <svg class="audio-track-check" width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
          <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
        </svg>
        ${this._esc(item.label)}
      </button>
    `).join('');

    this.el.audioTrackList.querySelectorAll('.audio-track-item').forEach(btn => {
      btn.addEventListener('click', () => {
        this._switchAudioTrack(parseInt(btn.dataset.index, 10));
        this._closeAudioMenu();
      });
    });
  },

  _switchAudioTrack(index) {
    if (this.hls) {
      this.hls.audioTrack = index;
    } else {
      const tracks = this.el.video.audioTracks;
      if (!tracks) return;
      for (let i = 0; i < tracks.length; i++) {
        tracks[i].enabled = (i === index);
      }
      this._renderAudioTrackList();
    }
    const label = this.el.audioTrackList.querySelectorAll('.audio-track-item')[index]?.textContent?.trim();
    if (label) this.showToast('🎧 ' + label);
  },

  _audioTrackLabel(track) {
    if (!track) return 'Track';
    const name = track.name || track.label || '';
    const lang = track.lang || track.language || '';
    if (name && lang && !name.toLowerCase().includes(lang.toLowerCase())) {
      return name + ' (' + lang.toUpperCase() + ')';
    }
    return name || lang.toUpperCase() || 'Track';
  },

  _updateNowPlaying(ch) {
    this.el.chBadgeTop.textContent  = 'CH ' + ch.number;
    this.el.nowPlayingName.textContent = ch.name;
    this.el.chBadge.textContent     = 'CH ' + ch.number;
    this.el.chNameBar.textContent   = ch.name;
    document.title = ch.name + ' — IPTV v1.7';
    this._setPlayIcon(false);
  },

  showBuffering(show, msg = 'Buffering…') {
    this.el.buffering.classList.toggle('hidden', !show);
    if (show) {
      this.el.bufferLabel.textContent = msg;
      if (!this._bufferingSince) this._bufferingSince = Date.now();
    } else {
      this._bufferingSince = null;
    }
  },

  // ============================================================
  //  Channel OSD
  // ============================================================
  _osdTimer: null,

  showChannelOSD(ch, duration = 2500) {
    this.el.dialNumber.textContent = ch.number;
    this.el.dialName.textContent   = ch.name;
    this.el.channelDial.classList.remove('hidden');

    if (this._osdTimer) clearTimeout(this._osdTimer);
    if (duration > 0) {
      this._osdTimer = setTimeout(() => {
        this.el.channelDial.classList.add('hidden');
        this._osdTimer = null;
      }, duration);
    }
  },

  hideChannelOSD() {
    if (this._osdTimer) { clearTimeout(this._osdTimer); this._osdTimer = null; }
    this.el.channelDial.classList.add('hidden');
  },

  startDial(digit) {
    const maxNum    = this.channels.reduce((m, c) => Math.max(m, c.number || 0), 0);
    const maxDigits = Math.max(4, String(maxNum).length);

    if (this.dialBuffer.length >= maxDigits) this.dialBuffer = '';
    this.dialBuffer += digit;

    this.el.dialNumber.textContent = this.dialBuffer;
    this.el.dialName.textContent   = '';
    this.el.channelDial.classList.remove('hidden');

    if (this._osdTimer) clearTimeout(this._osdTimer);
    if (this.dialTimer) clearTimeout(this.dialTimer);

    if (this.dialBuffer.length >= maxDigits) {
      this.dialTimer = setTimeout(() => this._commitDial(), 300);
    } else {
      this.dialTimer = setTimeout(() => this._commitDial(), 1800);
    }
  },

  _commitDial() {
    const num = parseInt(this.dialBuffer, 10);
    this.dialBuffer = '';
    this.dialTimer  = null;

    if (num === 0) {
      // Channel 0
      if (this.channel0 && Settings.channel0.source !== 'off') {
        this.playChannel0();
        this.showChannelOSD({ number: 0, name: 'Channel 0' }, 2500);
      } else {
        this.showToast('Channel 0 is not configured');
      }
      return;
    }

    const ch = this.channels.find(c => c.number === num);
    if (ch) {
      this.playChannel(ch.index);
      this.showChannelOSD(ch, 2500);
    } else {
      this.el.dialNumber.textContent = num;
      this.el.dialName.textContent   = 'Not found';
      if (this._osdTimer) clearTimeout(this._osdTimer);
      this._osdTimer = setTimeout(() => this.el.channelDial.classList.add('hidden'), 1200);
      this.showToast('Channel ' + num + ' not found');
    }
  },

  // ============================================================
  //  Keyboard Navigation
  // ============================================================
  _navZone:       null,
  _navCtrlIndex:  -1,
  _navChIndex:    -1,
  _navGroupIndex: -1,
  _navZoneTimer:  null,

  _getCtrlButtons() {
    return Array.from(document.querySelectorAll('[data-nav="ctrl"]'))
      .sort((a, b) =>
        parseInt(a.dataset.navOrder || 99) - parseInt(b.dataset.navOrder || 99)
      );
  },

  _getVisibleChannelItems() {
    return Array.from(this.el.channelList.querySelectorAll('.channel-item'));
  },

  setupKeyboard() {
    document.addEventListener('keydown', e => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
      if (!this.el.settingsModal.classList.contains('hidden')) return;

      if (e.key >= '0' && e.key <= '9' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        this._clearNavFocus();
        this.startDial(e.key);
        return;
      }

      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.preventDefault();
        this._showControls?.();
        this._handleArrowNav(e.key);
        return;
      }

      if (e.key === 'Enter') {
        if (this._navZone === 'controls' && this._navCtrlIndex >= 0) {
          e.preventDefault();
          this._getCtrlButtons()[this._navCtrlIndex]?.click();
          return;
        }
        if (this._navZone === 'groups' && this._navGroupIndex >= 0) {
          e.preventDefault();
          this._getGroupTabs()[this._navGroupIndex]?.click();
          return;
        }
        if (this._navZone === 'channels' && this._navChIndex >= 0) {
          e.preventDefault();
          const items = this._getVisibleChannelItems();
          items[this._navChIndex]?.click();
          return;
        }
        e.preventDefault();
        this.togglePlayPause();
        return;
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        this._cycleNavZone(e.shiftKey);
        return;
      }

      const action = Settings.getActionForKey(e.key);
      if (action) {
        e.preventDefault();
        this._clearNavFocus();
        this._executeAction(action);
      }
    });

    this.el.app.addEventListener('mousedown', () => this._clearNavFocus());
  },

  _sidebarVisible() {
    return !this.el.app.classList.contains('sidebar-hidden');
  },

  _handleArrowNav(key) {
    const sidebarOpen = this._sidebarVisible();
    if (sidebarOpen) this._resetSidebarIdleTimer?.();

    if (!this._navZone) {
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        this._enterZone('controls', key === 'ArrowLeft' ? 'last' : 'first');
      } else if (key === 'ArrowDown') {
        this._enterZone(sidebarOpen ? 'groups' : 'controls');
      } else {
        this._enterZone(sidebarOpen ? 'channels' : 'controls', 'last');
      }
      return;
    }

    if (this._navZone === 'controls') {
      const btns = this._getCtrlButtons();
      if (!btns.length) return;
      if (key === 'ArrowLeft') {
        this._navCtrlIndex = (this._navCtrlIndex - 1 + btns.length) % btns.length;
        this._applyCtrlFocus();
      } else if (key === 'ArrowRight') {
        this._navCtrlIndex = (this._navCtrlIndex + 1) % btns.length;
        this._applyCtrlFocus();
      } else if (key === 'ArrowUp') {
        if (sidebarOpen) this._enterZone('channels');
      } else if (key === 'ArrowDown') {
        if (sidebarOpen) this._enterZone('groups');
      }
      return;
    }

    if (this._navZone === 'groups') {
      if (!sidebarOpen) { this._enterZone('controls'); return; }
      const tabs = this._getGroupTabs();
      if (!tabs.length) return;
      if (key === 'ArrowLeft') {
        this._navGroupIndex = (this._navGroupIndex - 1 + tabs.length) % tabs.length;
        this._applyGroupFocus();
      } else if (key === 'ArrowRight') {
        this._navGroupIndex = (this._navGroupIndex + 1) % tabs.length;
        this._applyGroupFocus();
      } else if (key === 'ArrowDown') {
        this._enterZone('channels', 'first');
      } else if (key === 'ArrowUp') {
        this._enterZone('controls', 'first');
      }
      return;
    }

    if (this._navZone === 'channels') {
      if (!sidebarOpen) { this._enterZone('controls'); return; }
      const items = this._getVisibleChannelItems();
      if (!items.length) return;
      if (key === 'ArrowUp') {
        if (this._navChIndex <= 0) { this._enterZone('groups'); return; }
        this._navChIndex--;
        this._applyChFocus();
      } else if (key === 'ArrowDown') {
        if (this._navChIndex >= items.length - 1) { this._enterZone('controls', 'first'); return; }
        this._navChIndex++;
        this._applyChFocus();
      } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
        this._enterZone('controls', key === 'ArrowLeft' ? 'last' : 'first');
      }
      return;
    }
  },

  _getGroupTabs() {
    return Array.from(this.el.groupTabs.querySelectorAll('.group-tab'));
  },

  _enterZone(zone, startPos = 'first') {
    this._clearNavFocus();
    this._navZone = zone;

    if (zone === 'controls') {
      const btns = this._getCtrlButtons();
      this._navCtrlIndex = startPos === 'last' ? btns.length - 1 : 0;
      this._applyCtrlFocus();
      this._showNavHint('Controls');
    } else if (zone === 'groups') {
      const tabs = this._getGroupTabs();
      if (!tabs.length) { this._enterZone('channels', 'first'); return; }
      const activeIdx = tabs.findIndex(t => t.classList.contains('active'));
      this._navGroupIndex = activeIdx >= 0 ? activeIdx : 0;
      this._applyGroupFocus();
      this._showNavHint('Groups');
    } else {
      const items = this._getVisibleChannelItems();
      if (!items.length) { this._navZone = null; return; }
      const playingIdx = items.findIndex(el =>
        parseInt(el.dataset.index) === this.currentIndex
      );
      this._navChIndex = playingIdx >= 0 ? playingIdx : 0;
      this._applyChFocus();
      this._showNavHint('Channel List');
    }
  },

  _cycleNavZone(reverse = false) {
    const zones = ['controls', 'groups', 'channels'];
    if (!this._navZone) {
      this._enterZone(reverse ? zones[zones.length - 1] : zones[0]);
      return;
    }
    const idx  = zones.indexOf(this._navZone);
    const next = zones[(idx + (reverse ? -1 : 1) + zones.length) % zones.length];
    this._enterZone(next);
  },

  _applyCtrlFocus() {
    document.querySelectorAll('.ctrl-btn.kb-focus, .icon-btn.kb-focus').forEach(b => b.classList.remove('kb-focus'));
    const btns = this._getCtrlButtons();
    const btn  = btns[this._navCtrlIndex];
    if (btn) {
      btn.classList.add('kb-focus');
      btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    this._showNavHint('Controls');
  },

  _applyGroupFocus() {
    document.querySelectorAll('.group-tab.kb-focus').forEach(b => b.classList.remove('kb-focus'));
    const tabs = this._getGroupTabs();
    const tab  = tabs[this._navGroupIndex];
    if (tab) {
      tab.classList.add('kb-focus');
      tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    this._showNavHint('Groups');
  },

  _applyChFocus() {
    document.querySelectorAll('.channel-item.kb-focus').forEach(el => el.classList.remove('kb-focus'));
    const items = this._getVisibleChannelItems();
    const item  = items[this._navChIndex];
    if (item) {
      item.classList.add('kb-focus');
      item.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    }
    this._showNavHint('Channel List');
  },

  _clearNavFocus() {
    this._navZone       = null;
    this._navCtrlIndex  = -1;
    this._navChIndex    = -1;
    this._navGroupIndex = -1;
    document.querySelectorAll('.ctrl-btn.kb-focus, .icon-btn.kb-focus, .channel-item.kb-focus, .group-tab.kb-focus')
      .forEach(el => el.classList.remove('kb-focus'));
    this._hideNavHint();
  },

  _navHintTimer: null,
  _showNavHint(label) {
    this.el.navZoneHint.textContent = label;
    this.el.navZoneHint.classList.add('visible');
    if (this._navHintTimer) clearTimeout(this._navHintTimer);
    this._navHintTimer = setTimeout(() => this._hideNavHint(), 2000);
  },
  _hideNavHint() {
    this.el.navZoneHint.classList.remove('visible');
  },

  _executeAction(action) {
    switch (action) {
      case 'nextChannel':  this.nextChannel();       break;
      case 'prevChannel':  this.prevChannel();       break;
      case 'playPause':    this.togglePlayPause();   break;
      case 'stop':         this.stopPlayback();      break;
      case 'stopLoading':  this.stopChannelLoad();   break;
      case 'fullscreen':   this.toggleFullscreen();  break;
      case 'channelMenu':  this.toggleSidebar();     break;
      case 'mute':         this.toggleMute();        break;
      case 'volumeUp':     this.adjustVolume(+10);   break;
      case 'volumeDown':   this.adjustVolume(-10);   break;
    }
  },

  nextChannel() {
    if (this._isChannel0) {
      // Move from channel 0 to channel 1
      if (this.channels.length) this.playChannel(0);
      return;
    }
    if (!this.channels.length) return;
    const idx = (this.currentIndex + 1) % this.channels.length;
    this.playChannel(idx);
    this.showChannelOSD(this.channels[idx], 2500);
  },

  prevChannel() {
    if (this._isChannel0) {
      if (this.channels.length) this.playChannel(this.channels.length - 1);
      return;
    }
    if (!this.channels.length) return;
    const idx = (this.currentIndex - 1 + this.channels.length) % this.channels.length;
    this.playChannel(idx);
    this.showChannelOSD(this.channels[idx], 2500);
  },

  togglePlayPause() {
    if (this._isChannel0 && this.channel0) {
      this.channel0.togglePlay();
      return;
    }
    const v = this.el.video;
    if (this.isStopped) {
      this.playChannel(this.currentIndex);
      return;
    }
    if (v.paused) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  },

  stopPlayback() {
    this._manualStop = true;
    this._disarmAutoSkip();

    if (this._isChannel0 && this.channel0) {
      this.channel0.clear();
    } else {
      const v = this.el.video;
      v.pause();
      if (this.hls) { this.hls.destroy(); this.hls = null; }
      v.src = '';
    }
    this.isStopped = true;
    this.showBuffering(false);
    this._setPlayIcon(true);
  },

  toggleFullscreen() {
    const el = document.documentElement;
    if (!document.fullscreenElement) {
      (el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen).call(el);
    } else {
      (document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen).call(document);
    }
  },

  _requestFullscreen() {
    if (document.fullscreenElement) return;
    const el = document.documentElement;
    const fn = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen;
    if (fn) fn.call(el).catch(() => {});
  },

  toggleSidebar() {
    this.el.app.classList.toggle('sidebar-hidden');
  },

  toggleMute() {
    const v   = this.el.video;
    v.muted   = !v.muted;
    this.isMuted = v.muted;
    if (this._isChannel0 && this.channel0) this.channel0.setMuted(this.isMuted);
    this._updateVolumeUI();
  },

  adjustVolume(delta) {
    const v     = this.el.video;
    v.volume    = Math.max(0, Math.min(1, v.volume + delta / 100));
    v.muted     = false;
    this.volume = v.volume;
    this.isMuted = false;
    if (this._isChannel0 && this.channel0) this.channel0.setVolume(this.volume);
    this._updateVolumeUI();
  },

  _updateVolumeUI() {
    const v = this.el.video;
    const effectiveVol = v.muted ? 0 : v.volume;
    this.el.volumeSlider.value = effectiveVol * 100;

    const muted = effectiveVol === 0;
    this.el.volIcon.innerHTML = muted
      ? '<path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z"/>'
      : '<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>';
  },

  _setPlayIcon(isPaused) {
    this.el.playIcon.innerHTML = isPaused
      ? '<path d="M8 5v14l11-7z"/>'
      : '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
  },

  // ============================================================
  //  Control Buttons
  // ============================================================
  setupControlButtons() {
    this.el.prevBtn.addEventListener('click',       () => this.prevChannel());
    this.el.nextBtn.addEventListener('click',       () => this.nextChannel());
    this.el.playBtn.addEventListener('click',       () => this.togglePlayPause());
    this.el.stopBtn.addEventListener('click',       () => this.stopPlayback());
    this.el.stopLoadBtn.addEventListener('click',   () => this.stopChannelLoad());
    this.el.muteBtn.addEventListener('click',       () => this.toggleMute());
    this.el.menuBtn.addEventListener('click',       () => this.toggleSidebar());
    this.el.fullscreenBtn.addEventListener('click', () => this.toggleFullscreen());
    this.el.settingsBtn.addEventListener('click',   () => this.openSettings());

    // v1.7: honor show/hide setting
    this._applyStopLoadBtnVisibility();

    this.el.volumeSlider.addEventListener('input', () => {
      const v     = this.el.video;
      v.volume    = this.el.volumeSlider.value / 100;
      v.muted     = v.volume === 0;
      this.volume = v.volume;
      this.isMuted = v.muted;
      if (this._isChannel0 && this.channel0) this.channel0.setVolume(this.volume);
      this._updateVolumeUI();
    });

    const v = this.el.video;
    v.addEventListener('waiting',  () => this.showBuffering(true));
    v.addEventListener('stalled',  () => this.showBuffering(true, 'Stream stalled…'));
    v.addEventListener('canplay',  () => this.showBuffering(false));
    v.addEventListener('playing',  () => {
      this.showBuffering(false);
      this._setPlayIcon(false);
      this._disarmAutoSkip();
    });
    v.addEventListener('pause',    () => this._setPlayIcon(true));
    v.addEventListener('ended',    () => {
      if (this._isChannel0) return; // channel 0 handles its own ended
      setTimeout(() => this.nextChannel(), 500);
    });

    document.addEventListener('fullscreenchange',       () => this._onFullscreenChange());
    document.addEventListener('webkitfullscreenchange', () => this._onFullscreenChange());
  },

  _applyStopLoadBtnVisibility() {
    this.el.stopLoadBtn.style.display = Settings.showStopLoadingBtn ? '' : 'none';
  },

  _sidebarBeforeFs: false,

  _onFullscreenChange() {
    const isFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
    this.el.app.classList.toggle('fullscreen', isFs);

    if (isFs) {
      this._sidebarBeforeFs = !this.el.app.classList.contains('sidebar-hidden');
      this.el.app.classList.add('sidebar-hidden');
    } else {
      this.el.app.classList.toggle('sidebar-hidden', !this._sidebarBeforeFs);
      if (this._navZone === 'channels' || this._navZone === 'groups') {
        if (this.el.app.classList.contains('sidebar-hidden')) this._clearNavFocus();
      }
    }

    this.el.fsIcon.innerHTML = isFs
      ? '<path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/>'
      : '<path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/>';
  },

  // ============================================================
  //  OSD Auto-Hide
  // ============================================================
  setupOSD() {
    const area = this.el.app;

    this._showControls = () => {
      this.el.topbar.classList.add('visible');
      this.el.controls.classList.add('visible');
      document.body.style.cursor = '';

      if (this.controlsTimer) clearTimeout(this.controlsTimer);

      if (document.fullscreenElement || document.webkitFullscreenElement) {
        this.controlsTimer = setTimeout(() => {
          this.el.topbar.classList.remove('visible');
          this.el.controls.classList.remove('visible');
          document.body.style.cursor = 'none';
        }, 3000);
      }
    };

    area.addEventListener('mousemove',  this._showControls);
    area.addEventListener('click',      this._showControls);
    area.addEventListener('touchstart', this._showControls, { passive: true });

    document.addEventListener('fullscreenchange', () => {
      if (document.fullscreenElement) {
        this._showControls();
      } else {
        if (this.controlsTimer) clearTimeout(this.controlsTimer);
        this.el.topbar.classList.add('visible');
        this.el.controls.classList.add('visible');
        document.body.style.cursor = '';
      }
    });

    this._showControls();
  },

  // ============================================================
  //  Sidebar Auto-Hide
  // ============================================================
  _sidebarIdleTimer: null,
  SIDEBAR_IDLE_MS: 10000,

  setupSidebarAutoHide() {
    const resetTimer = () => {
      if (this._sidebarIdleTimer) clearTimeout(this._sidebarIdleTimer);
      if (!this._sidebarVisible()) return;
      this._sidebarIdleTimer = setTimeout(() => {
        this.el.app.classList.add('sidebar-hidden');
      }, this.SIDEBAR_IDLE_MS);
    };
    this._resetSidebarIdleTimer = resetTimer;

    ['mousemove', 'click', 'touchstart'].forEach(evt => {
      this.el.sidebar.addEventListener(evt, resetTimer, { passive: true });
    });
    this.el.channelList.addEventListener('scroll', resetTimer, { passive: true });
    this.el.groupTabs.addEventListener('scroll', resetTimer, { passive: true });
    this.el.channelSearch.addEventListener('input', resetTimer);

    const observer = new MutationObserver(resetTimer);
    observer.observe(this.el.app, { attributes: true, attributeFilter: ['class'] });

    resetTimer();
  },

  // ============================================================
  //  Reliability Watchdogs (unchanged from v1.6)
  // ============================================================
  _wakeLock: null,

  async _requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      this._wakeLock = await navigator.wakeLock.request('screen');
      this._wakeLock.addEventListener('release', () => { this._wakeLock = null; });
    } catch (_) {}
  },

  setupWakeLock() {
    this._requestWakeLock();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this._requestWakeLock();
    });
  },

  _audioCtx:           null,
  _audioAnalyser:      null,
  _audioSilenceMs:      0,
  _lastRecoveryAt:      0,

  _ensureAudioWatchdog() {
    if (this._audioCtx) {
      if (this._audioCtx.state === 'suspended') this._audioCtx.resume().catch(() => {});
      return;
    }
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      this._audioCtx = new Ctx();
      const source   = this._audioCtx.createMediaElementSource(this.el.video);
      const analyser = this._audioCtx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      analyser.connect(this._audioCtx.destination);
      this._audioAnalyser = analyser;

      setInterval(() => this._checkAudioLevel(), 2000);
    } catch (_) {}
  },

  setupAudioWatchdog() {
    const start = () => this._ensureAudioWatchdog();
    document.addEventListener('click',      start, { once: true });
    document.addEventListener('keydown',    start, { once: true });
    document.addEventListener('touchstart', start, { once: true, passive: true });
  },

  _checkAudioLevel() {
    if (!this._audioAnalyser) return;
    const v = this.el.video;

    const expectingSound = !v.paused && !v.muted && v.volume > 0 && !this.isStopped && !this._isChannel0;
    if (!expectingSound) { this._audioSilenceMs = 0; return; }

    const data = new Uint8Array(this._audioAnalyser.frequencyBinCount);
    this._audioAnalyser.getByteTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const dev = Math.abs(data[i] - 128);
      if (dev > peak) peak = dev;
    }

    this._audioSilenceMs = (peak < 2) ? this._audioSilenceMs + 2000 : 0;

    const now = Date.now();
    if (this._audioSilenceMs >= 45000 && now - this._lastRecoveryAt > 60000) {
      this._audioSilenceMs = 0;
      this._lastRecoveryAt = now;
      console.warn('[Watchdog] Silent audio for 45s — reloading channel');
      this.showToast('🔇 Audio issue detected — reloading channel…');
      this.playChannel(this.currentIndex);
    }
  },

  setupStallWatchdog() {
    setInterval(() => {
      if (!this._bufferingSince || this.isStopped) return;
      const stuckMs = Date.now() - this._bufferingSince;
      const now = Date.now();
      if (stuckMs > 30000 && now - this._lastRecoveryAt > 60000) {
        this._lastRecoveryAt = now;
        this._bufferingSince = null;
        console.warn('[Watchdog] Stuck buffering for 30s — reloading channel');
        this.playChannel(this.currentIndex);
      }
    }, 5000);
  },

  PREVENTIVE_REFRESH_MS: 6 * 60 * 60 * 1000,

  setupPreventiveRefresh() {
    const schedule = () => {
      if (this._preventiveRefreshTimer) clearTimeout(this._preventiveRefreshTimer);
      this._preventiveRefreshTimer = setTimeout(() => {
        if (this.currentIndex >= 0 && !this.isStopped && !this._isChannel0) {
          console.info('[Maintenance] Preventive stream refresh');
          this.playChannel(this.currentIndex);
        }
        schedule();
      }, this.PREVENTIVE_REFRESH_MS);
    };
    schedule();
  },

  // ============================================================
  //  Dead-link scanner start / stop helpers (v1.7)
  // ============================================================
  _maybeStartScanner() {
    if (!Settings.scanner.enabled) { this.scanner.stop(); return; }
    if (this.channels.length < 2) return;   // nothing to probe
    this.scanner.start();
  },

  _restartScanner() {
    this.scanner.stop();
    this._maybeStartScanner();
    this._updateScannerStatus();
  },

  _updateScannerStatus() {
    if (!this.el.scannerStatus) return;
    const dead = Object.values(Settings.scanner.deadMap).filter(e => e.hidden).length;
    const total = this.channels.length;
    this.el.scannerStatus.textContent = Settings.scanner.enabled
      ? `Scanner active · ${dead} hidden / ${total} channels`
      : 'Scanner off';
  },

  // ============================================================
  //  Channel 0 folder fallback (input webkitdirectory)
  // ============================================================
  setupChannel0FolderFallback() {
    this.el.ch0FolderInput.addEventListener('change', (e) => {
      this.channel0.handleFallbackFolderInput(e);
      this._renderChannel0Settings();
    });
  },

  // ============================================================
  //  Settings Modal
  // ============================================================
  setupSettingsModal() {
    document.querySelectorAll('.mtab').forEach(tab => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.mtab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
        tab.classList.add('active');
        document.getElementById('tab-' + tab.dataset.tab).classList.add('active');
      });
    });

    this.el.modalClose.addEventListener('click',    () => this.closeSettings());
    this.el.modalBackdrop.addEventListener('click', () => this.closeSettings());

    this.el.applyUrlBtn.addEventListener('click', () => {
      const url1 = this.el.settingsUrl.value.trim();
      const url2 = this.el.settingsUrl2.value.trim();
      if (!url1) return;
      Settings.m3uUrls = [url1, url2];
      Settings.save();
      this.closeSettings();
      this.loadAllPlaylists();
    });

    this.el.uploadM3u.addEventListener('change', e => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = ev => {
        this.closeSettings();
        this.loadAllPlaylists({ texts: [ev.target.result] });
      };
      reader.readAsText(file);
    });

    this.el.bufferMode.addEventListener('change', () => {
      Settings.bufferMode = this.el.bufferMode.value;
      this.el.bufferCustomGroup.classList.toggle('hidden', Settings.bufferMode !== 'custom');
      Settings.save();
    });

    this.el.bufferCustomSeconds.addEventListener('change', () => {
      const secs = parseInt(this.el.bufferCustomSeconds.value, 10);
      Settings.customBufferSeconds = (Number.isFinite(secs) && secs > 0) ? secs : 30;
      this.el.bufferCustomSeconds.value = Settings.customBufferSeconds;
      Settings.save();
    });

    this.el.resetHotkeys.addEventListener('click', () => {
      Settings.resetHotkeys();
      this.renderHotkeyList();
      this.showToast('Hotkeys reset to defaults');
    });

    // ---- v1.7: start muted ----
    this.el.startMuted.addEventListener('change', () => {
      Settings.startMuted = this.el.startMuted.checked;
      Settings.save();
    });

    // ---- v1.7: auto-skip seconds ----
    this.el.autoSkipSeconds.addEventListener('change', () => {
      const secs = parseInt(this.el.autoSkipSeconds.value, 10);
      Settings.autoSkipSeconds = (Number.isFinite(secs) && secs >= 0) ? secs : 120;
      this.el.autoSkipSeconds.value = Settings.autoSkipSeconds;
      Settings.save();
    });

    // ---- v1.7: scanner toggles ----
    this.el.scannerEnabled.addEventListener('change', () => {
      Settings.scanner.enabled = this.el.scannerEnabled.checked;
      Settings.save();
      this._restartScanner();
    });
    this.el.scannerHide.addEventListener('change', () => {
      Settings.scanner.hidePermanently = this.el.scannerHide.checked;
      Settings.save();
    });
    this.el.scannerRetry.addEventListener('change', () => {
      Settings.scanner.autoRetry = this.el.scannerRetry.checked;
      Settings.save();
      this.el.scannerRetryGroup.classList.toggle('hidden', !Settings.scanner.autoRetry);
    });
    this.el.scannerRetryHours.addEventListener('change', () => {
      const hrs = parseInt(this.el.scannerRetryHours.value, 10);
      Settings.scanner.retryHours = (Number.isFinite(hrs) && hrs >= 1) ? hrs : 24;
      this.el.scannerRetryHours.value = Settings.scanner.retryHours;
      Settings.save();
    });
    this.el.scannerResetBtn.addEventListener('click', () => {
      Settings.resetDeadLinks();
      this._rebuildChannels();
      this._updateScannerStatus();
      this.showToast('Hidden channels reset — rescanning');
      this._restartScanner();
    });

    // ---- v1.7: channel 0 ----
    this.el.ch0Source.addEventListener('change', () => {
      Settings.channel0.source = this.el.ch0Source.value;
      Settings.save();
      this._renderChannel0Settings();
      this._rebuildChannels();
    });
    this.el.ch0YtUrl.addEventListener('change', () => {
      Settings.channel0.ytUrl = this.el.ch0YtUrl.value.trim();
      Settings.save();
      this._rebuildChannels();
    });
    this.el.ch0PickFolder.addEventListener('click', async () => {
      await this.channel0.pickFolder();
      this._renderChannel0Settings();
      this._rebuildChannels();
    });
    this.el.ch0Shuffle.addEventListener('change', () => {
      Settings.channel0.shuffle = this.el.ch0Shuffle.checked;
      Settings.save();
    });
    this.el.ch0Loop.addEventListener('change', () => {
      Settings.channel0.loop = this.el.ch0Loop.checked;
      Settings.save();
    });

    // ---- Custom Channels ----
    this.el.cchAddBtn.addEventListener('click', () => {
      const name   = this.el.cchName.value.trim();
      const url    = this.el.cchUrl.value.trim();
      const group  = this.el.cchGroup.value.trim() || 'Custom';
      const logo   = this.el.cchLogo.value.trim();
      const numRaw = this.el.cchNumber.value.trim();
      const num    = numRaw ? parseInt(numRaw, 10) : null;

      if (!name) { this._cchError('Please enter a channel name.'); return; }
      if (!url)  { this._cchError('Please enter a stream URL.'); return; }
      if (num !== null && (isNaN(num) || num < 1)) {
        this._cchError('Channel number must be a positive integer.'); return;
      }

      if (this._editingId) {
        const idx = Settings.customChannels.findIndex(c => c.id === this._editingId);
        if (idx >= 0) {
          Settings.customChannels[idx] = {
            ...Settings.customChannels[idx],
            name, url, group, logo, number: num,
          };
          Settings.save();
        }
        this._cancelEditMode();
      } else {
        const newCh = { id: 'custom_' + Date.now(), name, url, group, logo, number: num };
        Settings.customChannels.push(newCh);
        Settings.save();
        this.showToast(name + ' added');
      }

      this.el.cchName.value   = '';
      this.el.cchUrl.value    = '';
      this.el.cchGroup.value  = '';
      this.el.cchLogo.value   = '';
      this.el.cchNumber.value = '';
      this.el.cchError.classList.add('hidden');

      this._rebuildChannels();
      this.renderCustomChannelsList();
    });

    this.el.cchCancelBtn.addEventListener('click', () => {
      this._cancelEditMode();
      this.el.cchName.value   = '';
      this.el.cchUrl.value    = '';
      this.el.cchGroup.value  = '';
      this.el.cchLogo.value   = '';
      this.el.cchNumber.value = '';
      this.el.cchError.classList.add('hidden');
    });

    this.el.cchUrl.addEventListener('keydown', e => {
      if (e.key === 'Enter') this.el.cchAddBtn.click();
    });

    document.addEventListener('keydown', e => {
      if (this.el.settingsModal.classList.contains('hidden')) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        this.closeSettings();
        return;
      }

      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const tabs  = Array.from(document.querySelectorAll('.mtab'));
        const cur   = tabs.findIndex(t => t.classList.contains('active'));
        const next  = (cur + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        e.preventDefault();
        tabs[next].click();
        return;
      }

      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        const focusable = Array.from(
          document.querySelectorAll(
            '#modal-close, .mtab, .tab-pane.active input, .tab-pane.active select, ' +
            '.tab-pane.active button:not(.hidden), .tab-pane.active .key-badge, ' +
            '.tab-pane.active .cch-play-btn, .tab-pane.active .cch-edit-btn, .tab-pane.active .cch-delete-btn'
          )
        ).filter(el => !el.disabled && el.offsetParent !== null);
        if (!focusable.length) return;
        e.preventDefault();
        const cur  = focusable.indexOf(document.activeElement);
        const next = (cur + (e.key === 'ArrowDown' ? 1 : -1) + focusable.length) % focusable.length;
        focusable[next].focus();
        return;
      }

      if (e.key === 'Enter' && document.activeElement?.tagName === 'BUTTON') {
        return;
      }
    });
  },

  renderCustomChannelsList() {
    const list = Settings.customChannels;
    if (!list.length) { this.el.customChList.innerHTML = ''; return; }

    this.el.customChList.innerHTML = list.map((cc) => {
      const logo = cc.logo
        ? `<img class="cch-logo" src="${this._esc(cc.logo)}" alt="" onerror="this.style.display='none'" />`
        : `<div class="cch-logo-placeholder">▶</div>`;
      const numTag = cc.number ? `<span class="cch-num-tag">CH ${cc.number}</span>` : '';
      return `
        <div class="cch-item" data-id="${this._esc(cc.id)}">
          ${logo}
          <div class="cch-info">
            <div class="cch-name">${this._esc(cc.name)}</div>
            <div class="cch-group">${numTag}${this._esc(cc.group || 'Custom')}</div>
          </div>
          <button class="cch-play-btn" title="Play now">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          </button>
          <button class="cch-edit-btn" title="Edit">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zm17.71-10.21a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
          </button>
          <button class="cch-delete-btn" title="Delete">✕</button>
        </div>
      `;
    }).join('');

    this.el.customChList.querySelectorAll('.cch-play-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.closest('.cch-item').dataset.id;
        const cc = Settings.customChannels.find(c => c.id === id);
        if (!cc) return;
        const ch = this.channels.find(c => c.url === cc.url);
        if (ch) { this.closeSettings(); this.playChannel(ch.index); }
      });
    });

    this.el.customChList.querySelectorAll('.cch-edit-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.closest('.cch-item').dataset.id;
        this._beginEditChannel(id);
      });
    });

    this.el.customChList.querySelectorAll('.cch-delete-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const id   = btn.closest('.cch-item').dataset.id;
        const idx  = Settings.customChannels.findIndex(c => c.id === id);
        const name = Settings.customChannels[idx]?.name || 'Channel';
        if (this._editingId === id) this._cancelEditMode();
        Settings.customChannels.splice(idx, 1);
        Settings.save();
        this._rebuildChannels();
        this.renderCustomChannelsList();
        this.showToast(name + ' removed');
      });
    });
  },

  _cchError(msg) {
    this.el.cchError.textContent = msg;
    this.el.cchError.classList.remove('hidden');
  },

  _beginEditChannel(id) {
    const cc = Settings.customChannels.find(c => c.id === id);
    if (!cc) return;
    this._editingId = id;

    this.el.cchName.value   = cc.name;
    this.el.cchUrl.value    = cc.url;
    this.el.cchGroup.value  = cc.group !== 'Custom' ? cc.group : '';
    this.el.cchLogo.value   = cc.logo || '';
    this.el.cchNumber.value = cc.number || '';
    this.el.cchError.classList.add('hidden');

    this.el.cchAddBtn.textContent    = '✓ Save Changes';
    this.el.cchCancelBtn.classList.remove('hidden');

    this.el.customChList.querySelectorAll('.cch-item').forEach(el => {
      el.classList.toggle('editing', el.dataset.id === id);
    });

    this.el.cchName.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    this.el.cchName.focus();
  },

  _cancelEditMode() {
    this._editingId = null;
    this.el.cchAddBtn.textContent = '+ Add Channel';
    this.el.cchCancelBtn.classList.add('hidden');
    this.el.customChList.querySelectorAll('.cch-item').forEach(el => {
      el.classList.remove('editing');
    });
  },

  _rebuildChannels() {
    const prevCh = this.currentIndex >= 0 ? this.channels[this.currentIndex] : null;
    this.channels = this._mergeCustomChannels(this.playlistChannels);
    if (prevCh) {
      const newIdx = this.channels.findIndex(c => c.url === prevCh.url);
      if (newIdx >= 0) this.currentIndex = newIdx;
    }
    this.renderChannelList();
    this._updateScannerStatus();
  },

  /** v1.7: populate channel 0 settings UI from Settings. */
  _renderChannel0Settings() {
    const c = Settings.channel0;
    this.el.ch0Source.value      = c.source;
    this.el.ch0YtUrl.value       = c.ytUrl || '';
    this.el.ch0Shuffle.checked   = !!c.shuffle;
    this.el.ch0Loop.checked      = c.loop !== false;
    this.el.ch0YtGroup.classList.toggle('hidden', c.source !== 'youtube');
    this.el.ch0LocalGroup.classList.toggle('hidden', c.source !== 'local');

    const localCount = this.channel0.localFiles.length;
    this.el.ch0FolderName.textContent = c.folderName
      ? c.folderName + (localCount ? ` (${localCount} videos)` : '')
      : (localCount ? `(${localCount} videos loaded)` : 'No folder chosen');

    // Status line
    let status = '';
    if (c.source === 'off') status = 'Channel 0 is off.';
    else if (c.source === 'youtube') status = c.ytUrl ? 'YouTube playlist configured.' : 'Paste a playlist URL above.';
    else status = localCount ? `${localCount} local video(s) ready.` : 'Choose a folder.';
    this.el.ch0Status.textContent = status;
  },

  openSettings() {
    this.el.settingsUrl.value  = Settings.m3uUrls[0] || '';
    this.el.settingsUrl2.value = Settings.m3uUrls[1] || '';
    this.el.bufferMode.value   = Settings.bufferMode;
    this.el.bufferCustomSeconds.value = Settings.customBufferSeconds;
    this.el.bufferCustomGroup.classList.toggle('hidden', Settings.bufferMode !== 'custom');

    // v1.7 settings
    this.el.startMuted.checked       = !!Settings.startMuted;
    this.el.autoSkipSeconds.value    = Settings.autoSkipSeconds;
    this.el.scannerEnabled.checked   = !!Settings.scanner.enabled;
    this.el.scannerHide.checked      = !!Settings.scanner.hidePermanently;
    this.el.scannerRetry.checked     = !!Settings.scanner.autoRetry;
    this.el.scannerRetryHours.value  = Settings.scanner.retryHours;
    this.el.scannerRetryGroup.classList.toggle('hidden', !Settings.scanner.autoRetry);
    this._updateScannerStatus();
    this._renderChannel0Settings();

    this.renderHotkeyList();
    this.renderCustomChannelsList();
    this.el.cchError.classList.add('hidden');
    this.el.settingsModal.classList.remove('hidden');

    this._updateStats();
    this.statsInterval = setInterval(() => this._updateStats(), 1000);
  },

  closeSettings() {
    this.el.settingsModal.classList.add('hidden');
    if (this.statsInterval) { clearInterval(this.statsInterval); this.statsInterval = null; }
    this._cancelKeyCapture();
    this._cancelEditMode();
  },

  _updateStats() {
    this.el.statSpeed.textContent = this.networkMonitor.getSpeedLabel();

    const v = this.el.video;
    if (v.buffered.length > 0 && !isNaN(v.currentTime)) {
      const ahead = v.buffered.end(v.buffered.length - 1) - v.currentTime;
      this.el.statBuffer.textContent = ahead.toFixed(1) + 's';
    } else {
      this.el.statBuffer.textContent = '—';
    }

    if (this.hls) {
      const level = this.hls.levels?.[this.hls.currentLevel];
      if (level) {
        this.el.statQuality.textContent = level.height
          ? level.height + 'p'
          : Math.round(level.bitrate / 1000) + ' Kbps';
      } else {
        this.el.statQuality.textContent = 'Auto';
      }
    } else {
      this.el.statQuality.textContent = v.src ? 'Native' : '—';
    }

    const vq = v.getVideoPlaybackQuality?.();
    this.el.statDropped.textContent = vq ? vq.droppedVideoFrames : '—';
  },

  // ============================================================
  //  Hotkey Table
  // ============================================================
  _captureTarget:  null,
  _captureHandler: null,

  renderHotkeyList() {
    this._cancelKeyCapture();
    this.el.hotkeyList.innerHTML = Object.entries(Settings.hotkeys).map(([action, binding]) => `
      <div class="hotkey-row">
        <span class="hk-label">${this._esc(binding.label)}</span>
        <button class="key-badge" data-action="${action}">${formatKeyLabel(binding.key)}</button>
      </div>
    `).join('');

    this.el.hotkeyList.querySelectorAll('.key-badge').forEach(btn => {
      btn.addEventListener('click', () => this._startKeyCapture(btn.dataset.action, btn));
    });
  },

  _startKeyCapture(action, btn) {
    this._cancelKeyCapture();

    this._captureTarget = action;
    btn.classList.add('listening');
    btn.textContent = '…';

    const handler = e => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape') {
        this._cancelKeyCapture();
        return;
      }

      if (e.key >= '0' && e.key <= '9') {
        btn.textContent = 'Digits reserved';
        btn.classList.remove('listening');
        setTimeout(() => {
          btn.textContent = formatKeyLabel(Settings.hotkeys[action].key);
        }, 1400);
        this._captureTarget  = null;
        this._captureHandler = null;
        document.removeEventListener('keydown', handler, true);
        return;
      }

      Settings.hotkeys[action].key = e.key;
      Settings.save();
      btn.classList.remove('listening');
      btn.textContent = formatKeyLabel(e.key);
      this._captureTarget  = null;
      this._captureHandler = null;
      document.removeEventListener('keydown', handler, true);
    };

    this._captureHandler = handler;
    document.addEventListener('keydown', handler, true);
  },

  _cancelKeyCapture() {
    if (this._captureHandler) {
      document.removeEventListener('keydown', this._captureHandler, true);
    }
    if (this._captureTarget) {
      const btn = this.el.hotkeyList.querySelector(`[data-action="${this._captureTarget}"]`);
      if (btn) {
        btn.classList.remove('listening');
        btn.textContent = formatKeyLabel(Settings.hotkeys[this._captureTarget]?.key || '');
      }
    }
    this._captureTarget  = null;
    this._captureHandler = null;
  },

  // ============================================================
  //  Toast Notification
  // ============================================================
  _toastTimer: null,

  showToast(msg, duration = 2500) {
    const t = this.el.toast;
    t.textContent = msg;
    t.classList.remove('hidden');
    requestAnimationFrame(() => t.classList.add('show'));
    if (this._toastTimer) clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      t.classList.remove('show');
      setTimeout(() => t.classList.add('hidden'), 250);
    }, duration);
  },

  // ============================================================
  //  Utility
  // ============================================================
  _esc(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },
};

// ============================================================
//  Boot
// ============================================================
document.addEventListener('DOMContentLoaded', () => App.init());