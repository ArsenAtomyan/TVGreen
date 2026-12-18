/**
 * player.js — v1.7
 * Main IPTV player application.
 *
 * New in v1.7:
 *  - Stop-loading button (default hotkey: x) with on-screen visibility toggle.
 *  - Silent background dead-link scanner (hide permanently / auto-retry toggles + rescan).
 *  - "Start muted" toggle in Settings.
 *  - Auto-skip timer for unresponsive channels (default: 120s, adjustable).
 *  - Channel 0 personal media channel (YouTube playlist or local video folder).
 */

'use strict';

// ============================================================
//  NetworkMonitor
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
//  IndexedDB helper for persisting Chrome/Edge folder handle
// ============================================================
const FolderStore = {
  dbName: 'iptv_ch0_store',
  store:  'handles',
  key:    'localFolder',

  async _open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(this.store);
      req.onsuccess = () => resolve(req.result);
      req.onerror   = () => reject(req.error);
    });
  },

  async saveHandle(handle) {
    try {
      const db = await this._open();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(this.store, 'readwrite');
        tx.objectStore(this.store).put(handle, this.key);
        tx.oncomplete = resolve;
        tx.onerror    = () => reject(tx.error);
      });
    } catch (_) {}
  },

  async loadHandle() {
    try {
      const db = await this._open();
      return await new Promise((resolve, reject) => {
        const tx  = db.transaction(this.store, 'readonly');
        const req = tx.objectStore(this.store).get(this.key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror   = () => reject(req.error);
      });
    } catch (_) {
      return null;
    }
  },
};

// ============================================================
//  App
// ============================================================
const App = {
  channels:         [],
  playlistChannels: [],
  currentIndex:     -1,
  hls:              null,
  networkMonitor:   new NetworkMonitor(),

  dialBuffer:    '',
  dialTimer:     null,
  _editingId:    null,
  controlsTimer: null,
  statsInterval: null,

  isStopped:      false,
  isStopLoaded:   false,
  isMuted:        false,
  volume:         1.0,
  _initialLoad:   true,
  _isBuffering:   false,
  _lastSwitchAt:  0,

  // Auto-skip timer
  _autoSkipTimer: null,

  // Dead-link scanner state
  _deadLinks:    {}, // { [url]: { fails: number, dead: boolean, lastChecked: number } }
  _scannerTimer: null,
  _scannerIdx:   0,
  _scannerBusy:  false,

  // Channel 0 state
  _ytPlayer:        null,
  _ytReady:         false,
  _ytApiLoading:    false,
  _localFiles:      [],
  _localIndex:      0,
  _localObjectUrl:  null,
  _folderHandle:    null,

  el: {},

  // ============================================================
  //  Bootstrap
  // ============================================================
  init() {
    Settings.load();
    this._loadDeadLinks();
    this.cacheElements();
    this._applyStopLoadVisibility();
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
    this.setupScanner();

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
      setupScreen:       $('setup-screen'),
      setupUrl:          $('setup-url'),
      setupUrl2:         $('setup-url2'),
      setupBtn:          $('setup-btn'),
      setupUpload:       $('setup-upload'),
      setupError:        $('setup-error'),
      app:               $('app'),
      pageLoader:        $('page-loader'),
      sidebar:           $('sidebar'),
      channelSearch:     $('channel-search'),
      groupTabs:         $('group-tabs'),
      groupArrowL:       $('group-arrow-left'),
      groupArrowR:       $('group-arrow-right'),
      channelList:       $('channel-list'),
      video:             $('video'),
      ytPlayerWrap:      $('yt-player-wrap'),
      channelDial:       $('channel-dial'),
      dialNumber:        $('dial-number'),
      dialName:          $('dial-name'),
      buffering:         $('buffering'),
      bufferLabel:       $('buffer-label'),
      topbar:            $('player-topbar'),
      chBadgeTop:        $('ch-badge-top'),
      nowPlayingName:    $('now-playing-name'),
      settingsBtn:       $('settings-btn'),
      controls:          $('player-controls'),
      prevBtn:           $('prev-btn'),
      playBtn:           $('play-btn'),
      playIcon:          $('play-icon'),
      stopBtn:           $('stop-btn'),
      stopLoadBtn:       $('stop-load-btn'),
      nextBtn:           $('next-btn'),
      muteBtn:           $('mute-btn'),
      volIcon:           $('vol-icon'),
      volumeSlider:      $('volume-slider'),
      chBadge:           $('ch-badge'),
      chNameBar:         $('ch-name-bar'),
      audioTrackWrap:    $('audio-track-wrap'),
      audioTrackBtn:     $('audio-track-btn'),
      audioTrackCount:   $('audio-track-count'),
      audioTrackMenu:    $('audio-track-menu'),
      audioTrackList:    $('audio-track-list'),
      menuBtn:           $('menu-btn'),
      fullscreenBtn:     $('fullscreen-btn'),
      fsIcon:            $('fs-icon'),
      settingsModal:     $('settings-modal'),
      modalBackdrop:     $('modal-backdrop'),
      modalClose:        $('modal-close'),
      settingsUrl:       $('settings-url'),
      settingsUrl2:      $('settings-url2'),
      applyUrlBtn:       $('apply-url-btn'),
      uploadM3u:         $('upload-m3u'),
      optStartMuted:     $('opt-start-muted'),
      optShowStopLoad:   $('opt-show-stop-load'),
      cchName:           $('cch-name'),
      cchGroup:          $('cch-group'),
      cchUrl:            $('cch-url'),
      cchNumber:         $('cch-number'),
      cchLogo:           $('cch-logo'),
      cchAddBtn:         $('cch-add-btn'),
      cchCancelBtn:      $('cch-cancel-btn'),
      cchError:          $('cch-error'),
      customChList:      $('custom-ch-list'),
      ch0Enabled:        $('ch0-enabled'),
      ch0Source:         $('ch0-source'),
      ch0YtGroup:        $('ch0-yt-group'),
      ch0YtUrl:          $('ch0-yt-url'),
      ch0LocalGroup:     $('ch0-local-group'),
      ch0PickFolderBtn:  $('ch0-pick-folder-btn'),
      ch0FolderInput:    $('ch0-folder-input'),
      ch0FolderStatus:   $('ch0-folder-status'),
      ch0Shuffle:        $('ch0-shuffle'),
      ch0Loop:           $('ch0-loop'),
      hotkeyList:        $('hotkey-list'),
      resetHotkeys:      $('reset-hotkeys-btn'),
      bufferMode:        $('buffer-mode'),
      bufferCustomGroup: $('buffer-custom-group'),
      bufferCustomSeconds: $('buffer-custom-seconds'),
      optAutoskipSeconds:  $('opt-autoskip-seconds'),
      optScannerEnabled:   $('opt-scanner-enabled'),
      optScannerHidePerm:  $('opt-scanner-hide-perm'),
      optScannerAutoRetry: $('opt-scanner-auto-retry'),
      scannerRetryGroup:   $('scanner-retry-group'),
      optScannerRetryHours:$('opt-scanner-retry-hours'),
      scannerResetBtn:     $('scanner-reset-btn'),
      scannerStatus:       $('scanner-status'),
      statSpeed:         $('stat-speed'),
      statBuffer:        $('stat-buffer'),
      statQuality:       $('stat-quality'),
      statDropped:       $('stat-dropped'),
      toast:             $('toast'),
      navZoneHint:       $('nav-zone-hint'),
    };
  },

  _applyStopLoadVisibility() {
    this.el.stopLoadBtn.classList.toggle('hidden', !Settings.showStopLoadButton);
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
      this._rebuildChannels();
      this.hideSetup();

      // Restore last-watched channel (supports '0' for Channel 0)
      const savedLast = localStorage.getItem('iptv_last_channel_num');
      if (savedLast !== null) {
        const num = parseInt(savedLast, 10);
        const found = this.channels.find(c => c.number === num);
        if (found) {
          this.playChannel(found.index);
        } else {
          this._playFirstVisibleChannel();
        }
      } else {
        const lastIdx = parseInt(localStorage.getItem('iptv_last_channel') || '0', 10);
        if (this.channels[lastIdx] && !this._isChannelHidden(this.channels[lastIdx])) {
          this.playChannel(lastIdx);
        } else {
          this._playFirstVisibleChannel();
        }
      }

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

  _playFirstVisibleChannel() {
    const first = this.channels.find(c => !this._isChannelHidden(c));
    if (first) this.playChannel(first.index);
  },

  async _fetchM3U(url) {
    try {
      const res = await fetch(url, { mode: 'cors' });
      if (res.ok) return res.text();
      throw new Error('HTTP ' + res.status);
    } catch (_) {}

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

    throw new Error(
      'Could not fetch playlist "' + url + '".\n' +
      'Direct and proxy attempts both failed. Try downloading the M3U file and uploading it instead.'
    );
  },

  _mergeChannelLists(lists) {
    let offset = 0;
    let globalIndex = 0;
    const merged = [];

    for (const list of lists) {
      const maxNum = list.reduce((m, c) => Math.max(m, c.number || 0), 0);
      for (const ch of list) {
        merged.push({
          ...ch,
          number: offset + ch.number,
          index:  globalIndex++,
        });
      }
      offset += maxNum;
    }

    return merged;
  },

  _buildCh0Entry() {
    return {
      number: 0,
      name:   Settings.ch0Source === 'local' ? 'Local Media' : 'YouTube Playlist',
      logo:   '',
      id:     'channel_0',
      group:  'Personal',
      url:    '',
      _isCh0: true,
    };
  },

  _mergeCustomChannels(playlistChannels) {
    let merged = playlistChannels.map(c => ({ ...c }));

    if (Settings.customChannels.length) {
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
    }

    if (Settings.ch0Enabled) {
      merged.unshift(this._buildCh0Entry());
    }

    return merged.map((ch, i) => ({ ...ch, index: i }));
  },

  _rebuildChannels() {
    const prevCh = this.currentIndex >= 0 ? this.channels[this.currentIndex] : null;
    this.channels = this._mergeCustomChannels(this.playlistChannels);
    if (prevCh) {
      const newIdx = prevCh._isCh0
        ? this.channels.findIndex(c => c._isCh0)
        : this.channels.findIndex(c => c.url === prevCh.url);
      if (newIdx >= 0) this.currentIndex = newIdx;
    }
    this.renderChannelList();
    this._updateScannerStatus();
  },

  // ============================================================
  //  Dead-Link Scanner
  // ============================================================
  _loadDeadLinks() {
    try {
      this._deadLinks = JSON.parse(localStorage.getItem(DEAD_LINKS_KEY) || '{}') || {};
    } catch (_) {
      this._deadLinks = {};
    }
  },

  _saveDeadLinks() {
    try {
      localStorage.setItem(DEAD_LINKS_KEY, JSON.stringify(this._deadLinks));
    } catch (_) {}
    this._updateScannerStatus();
  },

  _isChannelHidden(ch) {
    if (!ch || ch._isCh0 || !ch.url) return false;
    const entry = this._deadLinks[ch.url];
    if (!entry || !entry.dead) return false;

    if (Settings.scannerHidePermanently) return true;

    if (Settings.scannerAutoRetry) {
      const intervalMs = Math.max(1, Settings.scannerRetryHours) * 3600 * 1000;
      if (Date.now() - entry.lastChecked >= intervalMs) return false;
    }
    return true;
  },

  _updateScannerStatus() {
    if (!this.el.scannerStatus) return;
    const deadCount = Object.values(this._deadLinks).filter(e => e.dead).length;
    this.el.scannerStatus.textContent = `Hidden dead channels: ${deadCount}`;
  },

  setupScanner() {
    if (this._scannerTimer) clearInterval(this._scannerTimer);
    this._scannerTimer = setInterval(() => this._scannerTick(), 8000);
  },

  async _scannerTick() {
    if (!Settings.scannerEnabled || this._scannerBusy) return;
    if (this.isStopped || this._isBuffering || !this.channels.length) return;
    if (Date.now() - this._lastSwitchAt < 10000) return;

    const currentCh = this.channels[this.currentIndex];
    if (!currentCh || currentCh._isCh0) return; // only scan while watching a working live channel

    const total = this.channels.length;
    let target = null;
    for (let tried = 0; tried < total; tried++) {
      const idx = (this._scannerIdx + tried) % total;
      const ch = this.channels[idx];
      if (!ch || ch._isCh0 || idx === this.currentIndex || !ch.url) continue;

      const entry = this._deadLinks[ch.url];
      if (entry && entry.dead) {
        if (Settings.scannerAutoRetry) {
          const intervalMs = Math.max(1, Settings.scannerRetryHours) * 3600 * 1000;
          if (Date.now() - entry.lastChecked < intervalMs) continue;
        } else {
          continue;
        }
      }
      // Skip recently checked healthy links (within 15 min)
      if (entry && !entry.dead && Date.now() - entry.lastChecked < 15 * 60 * 1000) continue;

      this._scannerIdx = (idx + 1) % total;
      target = ch;
      break;
    }

    if (!target) return;

    this._scannerBusy = true;
    const alive = await this._probeUrl(target.url);
    this._scannerBusy = false;

    const prev = this._deadLinks[target.url] || { fails: 0, dead: false, lastChecked: 0 };
    if (alive) {
      this._deadLinks[target.url] = { fails: 0, dead: false, lastChecked: Date.now() };
      if (prev.dead) {
        this._saveDeadLinks();
        this.renderChannelItems();
      } else {
        this._saveDeadLinks();
      }
    } else {
      const fails = prev.fails + 1;
      const dead = fails >= 2; // require 2 failures to avoid false positives
      this._deadLinks[target.url] = { fails, dead, lastChecked: Date.now() };
      this._saveDeadLinks();
      if (dead && !prev.dead) {
        this.renderChannelItems();
      }
    }
  },

  async _probeUrl(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(url, {
        method: 'GET',
        mode: 'cors',
        signal: ctrl.signal,
        headers: { Range: 'bytes=0-1024' },
      });
      clearTimeout(timer);
      return res.ok || res.status === 206;
    } catch (_) {
      clearTimeout(timer);
      // Fallback: HEAD no-cors cannot read status, so treat network abort/error as fail
      return false;
    }
  },

  resetDeadLinks() {
    this._deadLinks = {};
    this._scannerIdx = 0;
    this._saveDeadLinks();
    this.renderChannelItems();
    this.showToast('Hidden channels reset — rescanning in background');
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
      if (this._isChannelHidden(c)) return false;
      const inGroup  = this.activeGroup === 'All' || c.group === this.activeGroup;
      const inSearch = !query || c.name.toLowerCase().includes(query);
      return inGroup && inSearch;
    });

    if (list.length === 0) {
      this.el.channelList.innerHTML = '<div style="padding:24px;text-align:center;color:#5a5a80;font-size:13px;">No channels found</div>';
      return;
    }

    this.el.channelList.innerHTML = list.map(c => {
      const active = c.index === this.currentIndex ? ' active' : '';
      const logo   = c._isCh0
        ? `<div class="ch-logo-placeholder ch0-badge">0</div>`
        : (c.logo
          ? `<img class="ch-logo" src="${this._esc(c.logo)}" alt="" loading="lazy" onerror="this.style.display='none'" />`
          : `<div class="ch-logo-placeholder"></div>`);
      return `
        <div class="channel-item${active}" data-index="${c.index}">
          <span class="ch-num">${c.number}</span>
          ${logo}
          <span class="ch-item-name">${this._esc(c.name)}</span>
        </div>
      `;
    }).join('');

    this.el.channelList.querySelectorAll('.channel-item').forEach(item => {
      item.addEventListener('click', () => {
        this._clearNavFocus();
        this.playChannel(parseInt(item.dataset.index, 10));
      });
    });
  },

  scrollActiveIntoView() {
    const active = this.el.channelList.querySelector('.channel-item.active');
    if (active) active.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  },

  // ============================================================
  //  Playback — Channel Switching & Auto-Skip
  // ============================================================
  _clearAutoSkip() {
    if (this._autoSkipTimer) {
      clearTimeout(this._autoSkipTimer);
      this._autoSkipTimer = null;
    }
  },

  _startAutoSkip(ch) {
    this._clearAutoSkip();
    if (!ch || ch._isCh0) return;
    const secs = Math.max(10, Settings.autoSkipSeconds || 120);
    this._autoSkipTimer = setTimeout(() => {
      if (this.isStopped || this.isStopLoaded) return;
      if (this.currentIndex !== ch.index) return;
      this.showToast(`CH ${ch.number} didn't respond, skipping…`, 3500);
      this.nextChannel();
    }, secs * 1000);
  },

  playChannel(index) {
    if (index < 0 || index >= this.channels.length) return;
    const ch = this.channels[index];
    this.currentIndex  = index;
    this.isStopped     = false;
    this.isStopLoaded  = false;
    this._lastSwitchAt = Date.now();
    this._audioSilenceMs = 0;
    this._bufferingSince = null;

    this._updateNowPlaying(ch);
    this.renderChannelItems();
    this.scrollActiveIntoView();
    localStorage.setItem('iptv_last_channel', index);
    localStorage.setItem('iptv_last_channel_num', String(ch.number));
    this._resetAudioTracks();
    this._clearAutoSkip();

    // Destroy previous HLS instance cleanly
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }
    this.el.video.pause();
    this.el.video.src = '';

    // Channel 0: personal media
    if (ch._isCh0) {
      this.showBuffering(false);
      this._playChannel0();
      return;
    }

    // Switching back to live IPTV — hide YouTube container, show <video>
    this._hideYtPlayer();
    this.el.video.classList.remove('hidden');
    this.showBuffering(true);
    this._startAutoSkip(ch);

    if (Hls.isSupported()) {
      this.hls = this._createHls();
      this.hls.attachMedia(this.el.video);
      this.hls.on(Hls.Events.MEDIA_ATTACHED, () => {
        if (!this.isStopLoaded) this.hls.loadSource(ch.url);
      });
      this.hls.once(Hls.Events.MANIFEST_PARSED, () => {
        this._playWithStartMute();
      });
    } else if (this.el.video.canPlayType('application/vnd.apple.mpegurl')) {
      this.el.video.src = ch.url;
      this._playWithStartMute();
      this._watchNativeAudioTracks();
    } else {
      this.el.video.src = ch.url;
      this._playWithStartMute();
      this._watchNativeAudioTracks();
    }
  },

  _playWithStartMute() {
    const v = this.el.video;
    if (this._initialLoad) {
      this.isMuted = Boolean(Settings.startMuted);
      v.muted      = this.isMuted;
      this._initialLoad = false;
    } else {
      v.muted = this.isMuted;
    }
    v.volume = this.volume;
    v.play().catch(() => {});
    this._updateVolumeUI();
  },

  stopLoading() {
    if (this.hls) {
      try { this.hls.stopLoad(); } catch (_) {}
    }
    this.isStopLoaded = true;
    this._clearAutoSkip();
    this.showBuffering(false);
    this.showToast('Channel fetch stopped');
  },

  // ============================================================
  //  Channel 0 — YouTube Playlist & Local Folder
  // ============================================================
  _extractPlaylistId(input) {
    if (!input) return '';
    const trimmed = input.trim();
    const match = trimmed.match(/[?&]list=([^&]+)/);
    if (match) return match[1];
    if (/^[A-Za-z0-9_-]{10,}$/.test(trimmed)) return trimmed;
    return '';
  },

  _hideYtPlayer() {
    this.el.ytPlayerWrap.classList.add('hidden');
    if (this._ytPlayer && this._ytReady && typeof this._ytPlayer.pauseVideo === 'function') {
      try { this._ytPlayer.pauseVideo(); } catch (_) {}
    }
  },

  async _playChannel0() {
    if (this._initialLoad) {
      this.isMuted = Boolean(Settings.startMuted);
      this._initialLoad = false;
    }

    if (Settings.ch0Source === 'local') {
      this._hideYtPlayer();
      this.el.video.classList.remove('hidden');
      await this._startLocalFolder();
    } else {
      this.el.video.classList.add('hidden');
      this.el.ytPlayerWrap.classList.remove('hidden');
      this._startYouTubePlaylist();
    }
  },

  _ensureYouTubeAPI(cb) {
    if (window.YT && window.YT.Player) { cb(); return; }
    if (this._ytApiLoading) {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { if (prev) prev(); cb(); };
      return;
    }
    this._ytApiLoading = true;
    window.onYouTubeIframeAPIReady = () => cb();
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(tag);
  },

  _startYouTubePlaylist() {
    const listId = this._extractPlaylistId(Settings.ch0YtUrl);
    if (!listId) {
      this.showToast('Set a valid YouTube playlist URL in Settings → Channel 0');
      return;
    }

    this._ensureYouTubeAPI(() => {
      if (this._ytPlayer && this._ytReady) {
        this._ytPlayer.loadPlaylist({
          list: listId,
          listType: 'playlist',
          index: 0,
        });
        this._ytPlayer.setShuffle(Settings.ch0Shuffle);
        this._ytPlayer.setLoop(Settings.ch0Loop);
        if (this.isMuted) this._ytPlayer.mute(); else this._ytPlayer.unMute();
        this._ytPlayer.setVolume(Math.round(this.volume * 100));
        this._ytPlayer.playVideo();
        return;
      }

      this._ytPlayer = new YT.Player('yt-player', {
        width: '100%',
        height: '100%',
        playerVars: {
          listType: 'playlist',
          list: listId,
          autoplay: 1,
          mute: this.isMuted ? 1 : 0,
          rel: 0,
          modestbranding: 1,
          loop: Settings.ch0Loop ? 1 : 0,
        },
        events: {
          onReady: (e) => {
            this._ytReady = true;
            e.target.setShuffle(Settings.ch0Shuffle);
            e.target.setLoop(Settings.ch0Loop);
            e.target.setVolume(Math.round(this.volume * 100));
            if (this.isMuted) e.target.mute(); else e.target.unMute();
            e.target.playVideo();
            this._setPlayIcon(false);
          },
          onStateChange: (e) => {
            if (e.data === YT.PlayerState.PLAYING) this._setPlayIcon(false);
            if (e.data === YT.PlayerState.PAUSED) this._setPlayIcon(true);
          },
          onError: () => {
            // Skip unembeddable / deleted videos automatically
            if (this._ytPlayer && typeof this._ytPlayer.nextVideo === 'function') {
              this._ytPlayer.nextVideo();
            }
          },
        },
      });
    });
  },

  async _pickLocalFolder() {
    if ('showDirectoryPicker' in window) {
      try {
        const handle = await window.showDirectoryPicker({ mode: 'read' });
        this._folderHandle = handle;
        await FolderStore.saveHandle(handle);
        await this._loadFilesFromHandle(handle);
        return;
      } catch (e) {
        if (e.name === 'AbortError') return;
      }
    }
    this.el.ch0FolderInput.click();
  },

  async _loadFilesFromHandle(handle) {
    const files = [];
    for await (const entry of handle.values()) {
      if (entry.kind !== 'file') continue;
      const file = await entry.getFile();
      if (file.type.startsWith('video/') || /\.(mp4|mkv|webm|mov|avi|m4v)$/i.test(file.name)) {
        files.push(file);
      }
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    this._localFiles = Settings.ch0Shuffle ? this._shuffleArray(files) : files;
    this._localIndex = 0;
    this.el.ch0FolderStatus.textContent = files.length
      ? `Loaded ${files.length} videos from "${handle.name}"`
      : 'No video files found in that folder.';
  },

  _shuffleArray(arr) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  },

  async _startLocalFolder() {
    if (!this._localFiles.length) {
      const saved = await FolderStore.loadHandle();
      if (saved && saved.requestPermission) {
        try {
          const perm = await saved.queryPermission({ mode: 'read' });
          if (perm === 'granted' || (await saved.requestPermission({ mode: 'read' })) === 'granted') {
            this._folderHandle = saved;
            await this._loadFilesFromHandle(saved);
          }
        } catch (_) {}
      }
    }

    if (!this._localFiles.length) {
      this.showToast('Pick a local video folder in Settings → Channel 0');
      return;
    }

    this._playLocalFile(this._localIndex);
  },

  _playLocalFile(idx) {
    if (!this._localFiles.length) return;
    if (this._localObjectUrl) {
      URL.revokeObjectURL(this._localObjectUrl);
      this._localObjectUrl = null;
    }
    const file = this._localFiles[idx];
    this._localObjectUrl = URL.createObjectURL(file);
    this.el.video.src = this._localObjectUrl;
    this.el.chNameBar.textContent = file.name;
    this.el.nowPlayingName.textContent = file.name;
    this._playWithStartMute();
  },

  _nextCh0Item() {
    if (Settings.ch0Source === 'local') {
      if (!this._localFiles.length) return;
      if (this._localIndex + 1 < this._localFiles.length) {
        this._localIndex++;
        this._playLocalFile(this._localIndex);
      } else if (Settings.ch0Loop) {
        this._localIndex = 0;
        this._playLocalFile(0);
      }
    } else if (this._ytPlayer && this._ytReady) {
      this._ytPlayer.nextVideo();
    }
  },

  _prevCh0Item() {
    if (Settings.ch0Source === 'local') {
      if (!this._localFiles.length) return;
      this._localIndex = (this._localIndex - 1 + this._localFiles.length) % this._localFiles.length;
      this._playLocalFile(this._localIndex);
    } else if (this._ytPlayer && this._ytReady) {
      this._ytPlayer.previousVideo();
    }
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
        maxBufferLength = 15; maxMaxBufferLength = 30; abrDefaultEstimate = 8_000_000; abrUpFactor = 0.9; break;
      case 'medium':
        maxBufferLength = 45; maxMaxBufferLength = 90; abrDefaultEstimate = 3_000_000; abrUpFactor = 0.65; break;
      case 'high':
        maxBufferLength = 90; maxMaxBufferLength = 300; abrDefaultEstimate = 500_000; abrUpFactor = 0.4; break;
      case 'custom': {
        const secs = Math.max(1, Settings.customBufferSeconds || 30);
        maxBufferLength = secs; maxMaxBufferLength = Math.max(secs * 2, secs + 60); abrDefaultEstimate = 3_000_000; abrUpFactor = 0.6; break;
      }
      default:
        maxBufferLength = netBuf; maxMaxBufferLength = 300;
        abrDefaultEstimate = Math.min(this.networkMonitor.currentBandwidth * 0.9, 8_000_000); abrUpFactor = 0.5;
    }

    const hls = new Hls({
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
      fragLoadingMaxRetry: 10,
      manifestLoadingMaxRetry: 8,
      levelLoadingMaxRetry: 8,
      fragLoadingRetryDelay: 500,
      manifestLoadingRetryDelay: 500,
      levelLoadingRetryDelay: 500,
      fragLoadingMaxRetryTimeout: 64_000,
      manifestLoadingMaxRetryTimeout: 32_000,
    });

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
      if (!data.fatal || this.isStopLoaded) return;
      switch (data.type) {
        case Hls.ErrorTypes.NETWORK_ERROR:
          this.showBuffering(true, 'Network error — retrying…');
          setTimeout(() => { if (!this.isStopLoaded) try { hls.startLoad(); } catch (_) {} }, 2000);
          break;
        case Hls.ErrorTypes.MEDIA_ERROR:
          if (mediaRecoveryAttempts < 3) {
            mediaRecoveryAttempts++;
            try { hls.recoverMediaError(); } catch (_) {}
          } else {
            this.showBuffering(true, 'Stream error — restarting…');
            setTimeout(() => { if (!this.isStopLoaded) this.playChannel(this.currentIndex); }, 4000);
          }
          break;
        default:
          this.showBuffering(true, 'Stream unavailable — retrying…');
          setTimeout(() => { if (!this.isStopLoaded) this.playChannel(this.currentIndex); }, 5000);
      }
    });

    hls.on(Hls.Events.FRAG_LOADED, () => { mediaRecoveryAttempts = 0; });
    hls.on(Hls.Events.BUFFER_APPENDED, () => { if (!this.el.video.paused) this.showBuffering(false); });
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_evt, data) => this._onHlsAudioTracksUpdated(data.audioTracks || []));
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, () => this._renderAudioTrackList());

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
      if (!this.el.audioTrackWrap.contains(e.target)) this._closeAudioMenu();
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
      const tracks = this.hls.audioTracks || [];
      items = tracks.map((t, i) => ({ index: i, label: this._audioTrackLabel(t), active: i === this.hls.audioTrack }));
    } else {
      const tracks = this.el.video.audioTracks;
      if (!tracks) return;
      for (let i = 0; i < tracks.length; i++) {
        items.push({ index: i, label: this._audioTrackLabel(tracks[i]), active: tracks[i].enabled });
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
      for (let i = 0; i < tracks.length; i++) tracks[i].enabled = (i === index);
      this._renderAudioTrackList();
    }
    const label = this.el.audioTrackList.querySelectorAll('.audio-track-item')[index]?.textContent?.trim();
    if (label) this.showToast('🎧 ' + label);
  },

  _audioTrackLabel(track) {
    if (!track) return 'Track';
    const name = track.name || track.label || '';
    const lang = track.lang || track.language || '';
    if (name && lang && !name.toLowerCase().includes(lang.toLowerCase())) return name + ' (' + lang.toUpperCase() + ')';
    return name || lang.toUpperCase() || 'Track';
  },

  _updateNowPlaying(ch) {
    this.el.chBadgeTop.textContent     = 'CH ' + ch.number;
    this.el.nowPlayingName.textContent = ch.name;
    this.el.chBadge.textContent        = 'CH ' + ch.number;
    this.el.chNameBar.textContent      = ch.name;
    document.title = ch.name + ' — IPTV v1.7';
    this._setPlayIcon(false);
  },

  showBuffering(show, msg = 'Buffering…') {
    this._isBuffering = show;
    this.el.buffering.classList.toggle('hidden', !show);
    if (show) {
      this.el.bufferLabel.textContent = msg;
      if (!this._bufferingSince) this._bufferingSince = Date.now();
    } else {
      this._bufferingSince = null;
    }
  },

  // ============================================================
  //  Channel OSD & Dial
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
  _navZone: null, _navCtrlIndex: -1, _navChIndex: -1, _navGroupIndex: -1,

  _getCtrlButtons() {
    return Array.from(document.querySelectorAll('[data-nav="ctrl"]'))
      .filter(el => !el.classList.contains('hidden'))
      .sort((a, b) => parseInt(a.dataset.navOrder || 99) - parseInt(b.dataset.navOrder || 99));
  },

  _getVisibleChannelItems() {
    return Array.from(this.el.channelList.querySelectorAll('.channel-item'));
  },

  _getGroupTabs() {
    return Array.from(this.el.groupTabs.querySelectorAll('.group-tab'));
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
          e.preventDefault(); this._getCtrlButtons()[this._navCtrlIndex]?.click(); return;
        }
        if (this._navZone === 'groups' && this._navGroupIndex >= 0) {
          e.preventDefault(); this._getGroupTabs()[this._navGroupIndex]?.click(); return;
        }
        if (this._navZone === 'channels' && this._navChIndex >= 0) {
          e.preventDefault(); this._getVisibleChannelItems()[this._navChIndex]?.click(); return;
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

  _sidebarVisible() { return !this.el.app.classList.contains('sidebar-hidden'); },

  _handleArrowNav(key) {
    const sidebarOpen = this._sidebarVisible();
    if (sidebarOpen) this._resetSidebarIdleTimer?.();
    if (!this._navZone) {
      if (key === 'ArrowLeft' || key === 'ArrowRight') this._enterZone('controls', key === 'ArrowLeft' ? 'last' : 'first');
      else if (key === 'ArrowDown') this._enterZone(sidebarOpen ? 'groups' : 'controls');
      else this._enterZone(sidebarOpen ? 'channels' : 'controls', 'last');
      return;
    }
    if (this._navZone === 'controls') {
      const btns = this._getCtrlButtons();
      if (!btns.length) return;
      if (key === 'ArrowLeft') { this._navCtrlIndex = (this._navCtrlIndex - 1 + btns.length) % btns.length; this._applyCtrlFocus(); }
      else if (key === 'ArrowRight') { this._navCtrlIndex = (this._navCtrlIndex + 1) % btns.length; this._applyCtrlFocus(); }
      else if (key === 'ArrowUp' && sidebarOpen) this._enterZone('channels');
      else if (key === 'ArrowDown' && sidebarOpen) this._enterZone('groups');
      return;
    }
    if (this._navZone === 'groups') {
      if (!sidebarOpen) { this._enterZone('controls'); return; }
      const tabs = this._getGroupTabs();
      if (!tabs.length) return;
      if (key === 'ArrowLeft') { this._navGroupIndex = (this._navGroupIndex - 1 + tabs.length) % tabs.length; this._applyGroupFocus(); }
      else if (key === 'ArrowRight') { this._navGroupIndex = (this._navGroupIndex + 1) % tabs.length; this._applyGroupFocus(); }
      else if (key === 'ArrowDown') this._enterZone('channels', 'first');
      else if (key === 'ArrowUp') this._enterZone('controls', 'first');
      return;
    }
    if (this._navZone === 'channels') {
      if (!sidebarOpen) { this._enterZone('controls'); return; }
      const items = this._getVisibleChannelItems();
      if (!items.length) return;
      if (key === 'ArrowUp') { if (this._navChIndex <= 0) { this._enterZone('groups'); return; } this._navChIndex--; this._applyChFocus(); }
      else if (key === 'ArrowDown') { if (this._navChIndex >= items.length - 1) { this._enterZone('controls', 'first'); return; } this._navChIndex++; this._applyChFocus(); }
      else this._enterZone('controls', key === 'ArrowLeft' ? 'last' : 'first');
    }
  },

  _enterZone(zone, startPos = 'first') {
    this._clearNavFocus();
    this._navZone = zone;
    if (zone === 'controls') {
      const btns = this._getCtrlButtons();
      this._navCtrlIndex = startPos === 'last' ? btns.length - 1 : 0;
      this._applyCtrlFocus();
    } else if (zone === 'groups') {
      const tabs = this._getGroupTabs();
      if (!tabs.length) { this._enterZone('channels', 'first'); return; }
      const activeIdx = tabs.findIndex(t => t.classList.contains('active'));
      this._navGroupIndex = activeIdx >= 0 ? activeIdx : 0;
      this._applyGroupFocus();
    } else {
      const items = this._getVisibleChannelItems();
      if (!items.length) { this._navZone = null; return; }
      const playingIdx = items.findIndex(el => parseInt(el.dataset.index) === this.currentIndex);
      this._navChIndex = playingIdx >= 0 ? playingIdx : 0;
      this._applyChFocus();
    }
  },

  _cycleNavZone(reverse = false) {
    const zones = ['controls', 'groups', 'channels'];
    if (!this._navZone) { this._enterZone(reverse ? zones[zones.length - 1] : zones[0]); return; }
    const idx = zones.indexOf(this._navZone);
    this._enterZone(zones[(idx + (reverse ? -1 : 1) + zones.length) % zones.length]);
  },

  _applyCtrlFocus() {
    document.querySelectorAll('.ctrl-btn.kb-focus, .icon-btn.kb-focus').forEach(b => b.classList.remove('kb-focus'));
    const btn = this._getCtrlButtons()[this._navCtrlIndex];
    if (btn) { btn.classList.add('kb-focus'); btn.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
    this._showNavHint('Controls');
  },

  _applyGroupFocus() {
    document.querySelectorAll('.group-tab.kb-focus').forEach(b => b.classList.remove('kb-focus'));
    const tab = this._getGroupTabs()[this._navGroupIndex];
    if (tab) { tab.classList.add('kb-focus'); tab.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
    this._showNavHint('Groups');
  },

  _applyChFocus() {
    document.querySelectorAll('.channel-item.kb-focus').forEach(el => el.classList.remove('kb-focus'));
    const item = this._getVisibleChannelItems()[this._navChIndex];
    if (item) { item.classList.add('kb-focus'); item.scrollIntoView({ block: 'nearest', behavior: 'auto' }); }
    this._showNavHint('Channel List');
  },

  _clearNavFocus() {
    this._navZone = null; this._navCtrlIndex = -1; this._navChIndex = -1; this._navGroupIndex = -1;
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
  _hideNavHint() { this.el.navZoneHint.classList.remove('visible'); },

  _executeAction(action) {
    switch (action) {
      case 'nextChannel': this.nextChannel();     break;
      case 'prevChannel': this.prevChannel();     break;
      case 'playPause':   this.togglePlayPause(); break;
      case 'stop':        this.stopPlayback();    break;
      case 'stopLoading': this.stopLoading();     break;
      case 'fullscreen':  this.toggleFullscreen();break;
      case 'channelMenu': this.toggleSidebar();   break;
      case 'mute':        this.toggleMute();      break;
      case 'volumeUp':    this.adjustVolume(+10); break;
      case 'volumeDown':  this.adjustVolume(-10); break;
    }
  },

  _getPlayableIndices() {
    return this.channels.filter(c => !this._isChannelHidden(c)).map(c => c.index);
  },

  nextChannel() {
    const cur = this.channels[this.currentIndex];
    if (cur && cur._isCh0) { this._nextCh0Item(); return; }
    const playable = this._getPlayableIndices();
    if (!playable.length) return;
    const pos = playable.indexOf(this.currentIndex);
    const nextIdx = playable[(pos + 1) % playable.length];
    this.playChannel(nextIdx);
    this.showChannelOSD(this.channels[nextIdx], 2500);
  },

  prevChannel() {
    const cur = this.channels[this.currentIndex];
    if (cur && cur._isCh0) { this._prevCh0Item(); return; }
    const playable = this._getPlayableIndices();
    if (!playable.length) return;
    const pos = playable.indexOf(this.currentIndex);
    const prevIdx = playable[(pos - 1 + playable.length) % playable.length];
    this.playChannel(prevIdx);
    this.showChannelOSD(this.channels[prevIdx], 2500);
  },

  togglePlayPause() {
    const cur = this.channels[this.currentIndex];
    if (cur && cur._isCh0 && Settings.ch0Source === 'youtube' && this._ytPlayer && this._ytReady) {
      const state = this._ytPlayer.getPlayerState();
      if (state === YT.PlayerState.PLAYING) this._ytPlayer.pauseVideo();
      else this._ytPlayer.playVideo();
      return;
    }
    const v = this.el.video;
    if (this.isStopped || this.isStopLoaded) { this.playChannel(this.currentIndex); return; }
    if (v.paused) v.play().catch(() => {}); else v.pause();
  },

  stopPlayback() {
    this._clearAutoSkip();
    const cur = this.channels[this.currentIndex];
    if (cur && cur._isCh0 && Settings.ch0Source === 'youtube') {
      this._hideYtPlayer();
    }
    const v = this.el.video;
    v.pause();
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    v.src = '';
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

  toggleSidebar() { this.el.app.classList.toggle('sidebar-hidden'); },

  toggleMute() {
    this.isMuted = !this.isMuted;
    this.el.video.muted = this.isMuted;
    if (this._ytPlayer && this._ytReady) {
      if (this.isMuted) this._ytPlayer.mute(); else this._ytPlayer.unMute();
    }
    this._updateVolumeUI();
  },

  adjustVolume(delta) {
    this.volume = Math.max(0, Math.min(1, this.volume + delta / 100));
    this.isMuted = false;
    this.el.video.volume = this.volume;
    this.el.video.muted  = false;
    if (this._ytPlayer && this._ytReady) {
      this._ytPlayer.unMute();
      this._ytPlayer.setVolume(Math.round(this.volume * 100));
    }
    this._updateVolumeUI();
  },

  _updateVolumeUI() {
    const effectiveVol = this.isMuted ? 0 : this.volume;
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
  //  Control Buttons Setup
  // ============================================================
  setupControlButtons() {
    this.el.prevBtn.addEventListener('click',       () => this.prevChannel());
    this.el.nextBtn.addEventListener('click',       () => this.nextChannel());
    this.el.playBtn.addEventListener('click',       () => this.togglePlayPause());
    this.el.stopBtn.addEventListener('click',       () => this.stopPlayback());
    this.el.stopLoadBtn.addEventListener('click',   () => this.stopLoading());
    this.el.muteBtn.addEventListener('click',       () => this.toggleMute());
    this.el.menuBtn.addEventListener('click',       () => this.toggleSidebar());
    this.el.fullscreenBtn.addEventListener('click', () => this.toggleFullscreen());
    this.el.settingsBtn.addEventListener('click',   () => this.openSettings());

    this.el.volumeSlider.addEventListener('input', () => {
      this.volume  = this.el.volumeSlider.value / 100;
      this.isMuted = this.volume === 0;
      this.el.video.volume = this.volume;
      this.el.video.muted  = this.isMuted;
      if (this._ytPlayer && this._ytReady) {
        this._ytPlayer.setVolume(Math.round(this.volume * 100));
        if (this.isMuted) this._ytPlayer.mute(); else this._ytPlayer.unMute();
      }
      this._updateVolumeUI();
    });

    const v = this.el.video;
    v.addEventListener('waiting', () => this.showBuffering(true));
    v.addEventListener('stalled', () => this.showBuffering(true, 'Stream stalled…'));
    v.addEventListener('canplay', () => this.showBuffering(false));
    v.addEventListener('playing', () => {
      this.showBuffering(false);
      this._clearAutoSkip();
      this._setPlayIcon(false);
    });
    v.addEventListener('pause', () => this._setPlayIcon(true));
    v.addEventListener('ended', () => {
      const cur = this.channels[this.currentIndex];
      if (cur && cur._isCh0) {
        this._nextCh0Item();
      } else {
        setTimeout(() => this.nextChannel(), 500);
      }
    });

    document.addEventListener('fullscreenchange',       () => this._onFullscreenChange());
    document.addEventListener('webkitfullscreenchange', () => this._onFullscreenChange());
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
      if ((this._navZone === 'channels' || this._navZone === 'groups') && this.el.app.classList.contains('sidebar-hidden')) {
        this._clearNavFocus();
      }
    }
    this.el.fsIcon.innerHTML = isFs
      ? '<path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/>'
      : '<path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/>';
  },

  // ============================================================
  //  OSD Auto-Hide & Sidebar Auto-Hide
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
      if (document.fullscreenElement) this._showControls();
      else {
        if (this.controlsTimer) clearTimeout(this.controlsTimer);
        this.el.topbar.classList.add('visible');
        this.el.controls.classList.add('visible');
        document.body.style.cursor = '';
      }
    });
    this._showControls();
  },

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
    ['mousemove', 'click', 'touchstart'].forEach(evt => this.el.sidebar.addEventListener(evt, resetTimer, { passive: true }));
    this.el.channelList.addEventListener('scroll', resetTimer, { passive: true });
    this.el.groupTabs.addEventListener('scroll', resetTimer, { passive: true });
    this.el.channelSearch.addEventListener('input', resetTimer);
    new MutationObserver(resetTimer).observe(this.el.app, { attributes: true, attributeFilter: ['class'] });
    resetTimer();
  },

  // ============================================================
  //  24/7 Reliability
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

  _audioCtx: null, _audioAnalyser: null, _audioSilenceMs: 0, _lastRecoveryAt: 0,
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
    const cur = this.channels[this.currentIndex];
    if (cur && cur._isCh0) { this._audioSilenceMs = 0; return; }
    const v = this.el.video;
    if (v.paused || v.muted || v.volume <= 0 || this.isStopped || this.isStopLoaded) {
      this._audioSilenceMs = 0; return;
    }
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
      this.showToast('🔇 Audio issue detected — reloading channel…');
      this.playChannel(this.currentIndex);
    }
  },

  setupStallWatchdog() {
    setInterval(() => {
      const cur = this.channels[this.currentIndex];
      if (!this._bufferingSince || this.isStopped || this.isStopLoaded || (cur && cur._isCh0)) return;
      const stuckMs = Date.now() - this._bufferingSince;
      const now = Date.now();
      if (stuckMs > 30000 && now - this._lastRecoveryAt > 60000) {
        this._lastRecoveryAt = now;
        this._bufferingSince = null;
        this.playChannel(this.currentIndex);
      }
    }, 5000);
  },

  PREVENTIVE_REFRESH_MS: 6 * 60 * 60 * 1000,
  setupPreventiveRefresh() {
    const schedule = () => {
      if (this._preventiveRefreshTimer) clearTimeout(this._preventiveRefreshTimer);
      this._preventiveRefreshTimer = setTimeout(() => {
        const cur = this.channels[this.currentIndex];
        if (this.currentIndex >= 0 && !this.isStopped && !this.isStopLoaded && cur && !cur._isCh0) {
          this.playChannel(this.currentIndex);
        }
        schedule();
      }, this.PREVENTIVE_REFRESH_MS);
    };
    schedule();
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
      reader.onload = ev => { this.closeSettings(); this.loadAllPlaylists({ texts: [ev.target.result] }); };
      reader.readAsText(file);
    });

    // Start muted & Show stop-load button
    this.el.optStartMuted.addEventListener('change', () => {
      Settings.startMuted = this.el.optStartMuted.checked;
      Settings.save();
    });
    this.el.optShowStopLoad.addEventListener('change', () => {
      Settings.showStopLoadButton = this.el.optShowStopLoad.checked;
      Settings.save();
      this._applyStopLoadVisibility();
    });

    // Buffer & Auto-skip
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
    this.el.optAutoskipSeconds.addEventListener('change', () => {
      const secs = parseInt(this.el.optAutoskipSeconds.value, 10);
      Settings.autoSkipSeconds = (Number.isFinite(secs) && secs >= 10) ? secs : 120;
      this.el.optAutoskipSeconds.value = Settings.autoSkipSeconds;
      Settings.save();
    });

    // Dead-link scanner controls
    this.el.optScannerEnabled.addEventListener('change', () => {
      Settings.scannerEnabled = this.el.optScannerEnabled.checked;
      Settings.save();
    });
    this.el.optScannerHidePerm.addEventListener('change', () => {
      Settings.scannerHidePermanently = this.el.optScannerHidePerm.checked;
      Settings.save();
      this.renderChannelItems();
    });
    this.el.optScannerAutoRetry.addEventListener('change', () => {
      Settings.scannerAutoRetry = this.el.optScannerAutoRetry.checked;
      this.el.scannerRetryGroup.classList.toggle('hidden', !Settings.scannerAutoRetry);
      Settings.save();
      this.renderChannelItems();
    });
    this.el.optScannerRetryHours.addEventListener('change', () => {
      const hrs = parseInt(this.el.optScannerRetryHours.value, 10);
      Settings.scannerRetryHours = (Number.isFinite(hrs) && hrs >= 1) ? hrs : 24;
      this.el.optScannerRetryHours.value = Settings.scannerRetryHours;
      Settings.save();
    });
    this.el.scannerResetBtn.addEventListener('click', () => this.resetDeadLinks());

    // Channel 0 controls
    this.el.ch0Enabled.addEventListener('change', () => {
      Settings.ch0Enabled = this.el.ch0Enabled.checked;
      Settings.save();
      this._rebuildChannels();
    });
    this.el.ch0Source.addEventListener('change', () => {
      Settings.ch0Source = this.el.ch0Source.value;
      this.el.ch0YtGroup.classList.toggle('hidden', Settings.ch0Source !== 'youtube');
      this.el.ch0LocalGroup.classList.toggle('hidden', Settings.ch0Source !== 'local');
      Settings.save();
      this._rebuildChannels();
    });
    this.el.ch0YtUrl.addEventListener('change', () => {
      Settings.ch0YtUrl = this.el.ch0YtUrl.value.trim();
      Settings.save();
    });
    this.el.ch0Shuffle.addEventListener('change', () => {
      Settings.ch0Shuffle = this.el.ch0Shuffle.checked;
      Settings.save();
    });
    this.el.ch0Loop.addEventListener('change', () => {
      Settings.ch0Loop = this.el.ch0Loop.checked;
      Settings.save();
    });
    this.el.ch0PickFolderBtn.addEventListener('click', () => this._pickLocalFolder());
    this.el.ch0FolderInput.addEventListener('change', e => {
      const files = Array.from(e.target.files || []).filter(f =>
        f.type.startsWith('video/') || /\.(mp4|mkv|webm|mov|avi|m4v)$/i.test(f.name)
      );
      files.sort((a, b) => a.name.localeCompare(b.name));
      this._localFiles = Settings.ch0Shuffle ? this._shuffleArray(files) : files;
      this._localIndex = 0;
      this.el.ch0FolderStatus.textContent = files.length
        ? `Loaded ${files.length} videos`
        : 'No video files found.';
    });

    this.el.resetHotkeys.addEventListener('click', () => {
      Settings.resetHotkeys();
      this.renderHotkeyList();
      this.showToast('Hotkeys reset to defaults');
    });

    // Custom channels
    this.el.cchAddBtn.addEventListener('click', () => {
      const name   = this.el.cchName.value.trim();
      const url    = this.el.cchUrl.value.trim();
      const group  = this.el.cchGroup.value.trim() || 'Custom';
      const logo   = this.el.cchLogo.value.trim();
      const numRaw = this.el.cchNumber.value.trim();
      const num    = numRaw ? parseInt(numRaw, 10) : null;
      if (!name) { this._cchError('Please enter a channel name.'); return; }
      if (!url)  { this._cchError('Please enter a stream URL.'); return; }
      if (num !== null && (isNaN(num) || num < 1)) { this._cchError('Channel number must be a positive integer.'); return; }
      if (this._editingId) {
        const idx = Settings.customChannels.findIndex(c => c.id === this._editingId);
        if (idx >= 0) {
          Settings.customChannels[idx] = { ...Settings.customChannels[idx], name, url, group, logo, number: num };
          Settings.save();
        }
        this._cancelEditMode();
      } else {
        Settings.customChannels.push({ id: 'custom_' + Date.now(), name, url, group, logo, number: num });
        Settings.save();
        this.showToast(name + ' added');
      }
      this.el.cchName.value = ''; this.el.cchUrl.value = ''; this.el.cchGroup.value = '';
      this.el.cchLogo.value = ''; this.el.cchNumber.value = ''; this.el.cchError.classList.add('hidden');
      this._rebuildChannels();
      this.renderCustomChannelsList();
    });

    this.el.cchCancelBtn.addEventListener('click', () => {
      this._cancelEditMode();
      this.el.cchName.value = ''; this.el.cchUrl.value = ''; this.el.cchGroup.value = '';
      this.el.cchLogo.value = ''; this.el.cchNumber.value = ''; this.el.cchError.classList.add('hidden');
    });

    document.addEventListener('keydown', e => {
      if (this.el.settingsModal.classList.contains('hidden')) return;
      if (e.key === 'Escape') { e.preventDefault(); this.closeSettings(); return; }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const tabs = Array.from(document.querySelectorAll('.mtab'));
        const cur  = tabs.findIndex(t => t.classList.contains('active'));
        const next = (cur + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        e.preventDefault(); tabs[next].click();
      }
    });
  },

  renderCustomChannelsList() {
    const list = Settings.customChannels;
    if (!list.length) { this.el.customChList.innerHTML = ''; return; }
    this.el.customChList.innerHTML = list.map(cc => {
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
          <button class="cch-play-btn" title="Play now"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></button>
          <button class="cch-edit-btn" title="Edit"><svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zm17.71-10.21a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg></button>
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
      btn.addEventListener('click', () => this._beginEditChannel(btn.closest('.cch-item').dataset.id));
    });
    this.el.customChList.querySelectorAll('.cch-delete-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.closest('.cch-item').dataset.id;
        const idx = Settings.customChannels.findIndex(c => c.id === id);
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

  _cchError(msg) { this.el.cchError.textContent = msg; this.el.cchError.classList.remove('hidden'); },
  _beginEditChannel(id) {
    const cc = Settings.customChannels.find(c => c.id === id);
    if (!cc) return;
    this._editingId = id;
    this.el.cchName.value = cc.name; this.el.cchUrl.value = cc.url;
    this.el.cchGroup.value = cc.group !== 'Custom' ? cc.group : '';
    this.el.cchLogo.value = cc.logo || ''; this.el.cchNumber.value = cc.number || '';
    this.el.cchError.classList.add('hidden');
    this.el.cchAddBtn.textContent = '✓ Save Changes';
    this.el.cchCancelBtn.classList.remove('hidden');
    this.el.customChList.querySelectorAll('.cch-item').forEach(el => el.classList.toggle('editing', el.dataset.id === id));
    this.el.cchName.focus();
  },
  _cancelEditMode() {
    this._editingId = null;
    this.el.cchAddBtn.textContent = '+ Add Channel';
    this.el.cchCancelBtn.classList.add('hidden');
    this.el.customChList.querySelectorAll('.cch-item').forEach(el => el.classList.remove('editing'));
  },

  openSettings() {
    this.el.settingsUrl.value            = Settings.m3uUrls[0] || '';
    this.el.settingsUrl2.value           = Settings.m3uUrls[1] || '';
    this.el.optStartMuted.checked        = Settings.startMuted;
    this.el.optShowStopLoad.checked      = Settings.showStopLoadButton;
    this.el.bufferMode.value             = Settings.bufferMode;
    this.el.bufferCustomSeconds.value    = Settings.customBufferSeconds;
    this.el.bufferCustomGroup.classList.toggle('hidden', Settings.bufferMode !== 'custom');
    this.el.optAutoskipSeconds.value     = Settings.autoSkipSeconds;
    this.el.optScannerEnabled.checked    = Settings.scannerEnabled;
    this.el.optScannerHidePerm.checked   = Settings.scannerHidePermanently;
    this.el.optScannerAutoRetry.checked  = Settings.scannerAutoRetry;
    this.el.optScannerRetryHours.value   = Settings.scannerRetryHours;
    this.el.scannerRetryGroup.classList.toggle('hidden', !Settings.scannerAutoRetry);
    this._updateScannerStatus();

    this.el.ch0Enabled.checked = Settings.ch0Enabled;
    this.el.ch0Source.value    = Settings.ch0Source;
    this.el.ch0YtUrl.value     = Settings.ch0YtUrl;
    this.el.ch0Shuffle.checked = Settings.ch0Shuffle;
    this.el.ch0Loop.checked    = Settings.ch0Loop;
    this.el.ch0YtGroup.classList.toggle('hidden', Settings.ch0Source !== 'youtube');
    this.el.ch0LocalGroup.classList.toggle('hidden', Settings.ch0Source !== 'local');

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
      this.el.statBuffer.textContent = (v.buffered.end(v.buffered.length - 1) - v.currentTime).toFixed(1) + 's';
    } else {
      this.el.statBuffer.textContent = '—';
    }
    if (this.hls) {
      const level = this.hls.levels?.[this.hls.currentLevel];
      this.el.statQuality.textContent = level ? (level.height ? level.height + 'p' : Math.round(level.bitrate / 1000) + ' Kbps') : 'Auto';
    } else {
      this.el.statQuality.textContent = v.src ? 'Native' : '—';
    }
    const vq = v.getVideoPlaybackQuality?.();
    this.el.statDropped.textContent = vq ? vq.droppedVideoFrames : '—';
  },

  // ============================================================
  //  Hotkey Table
  // ============================================================
  _captureTarget: null, _captureHandler: null,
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
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { this._cancelKeyCapture(); return; }
      if (e.key >= '0' && e.key <= '9') {
        btn.textContent = 'Digits reserved'; btn.classList.remove('listening');
        setTimeout(() => { btn.textContent = formatKeyLabel(Settings.hotkeys[action].key); }, 1400);
        this._captureTarget = null; this._captureHandler = null;
        document.removeEventListener('keydown', handler, true);
        return;
      }
      Settings.hotkeys[action].key = e.key;
      Settings.save();
      btn.classList.remove('listening');
      btn.textContent = formatKeyLabel(e.key);
      this._captureTarget = null; this._captureHandler = null;
      document.removeEventListener('keydown', handler, true);
    };
    this._captureHandler = handler;
    document.addEventListener('keydown', handler, true);
  },
  _cancelKeyCapture() {
    if (this._captureHandler) document.removeEventListener('keydown', this._captureHandler, true);
    if (this._captureTarget) {
      const btn = this.el.hotkeyList.querySelector(`[data-action="${this._captureTarget}"]`);
      if (btn) { btn.classList.remove('listening'); btn.textContent = formatKeyLabel(Settings.hotkeys[this._captureTarget]?.key || ''); }
    }
    this._captureTarget = null; this._captureHandler = null;
  },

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

  _esc(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  },
};

document.addEventListener('DOMContentLoaded', () => App.init());