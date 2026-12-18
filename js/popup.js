// LingoFlow Popup Script

document.addEventListener('DOMContentLoaded', () => {
  // 同一个 js/popup.js 被两个宿主复用：popup.html（小窗）与 pages/settings.html（整页）。
  // 设置面板已从 popup 移到整页，这里按宿主分流初始化，避免在缺失 DOM 上瞎跑。
  const isSettingsPage = document.body.classList.contains('settings-page');
  console.log(isSettingsPage ? 'LingoFlow: Settings page loaded' : 'LingoFlow: Popup loaded');

  // popup 固定浅色起始（避免暗色闪一下）；设置页直接用保存的主题，不强制
  if (!isSettingsPage) applyPopupTheme('light');

  // Preload saved settings to avoid losing data on force-save.
  // Also pre-fill all hidden API key inputs so they have correct values
  // even if the settings panel hasn't been opened yet.
  chrome.runtime.sendMessage({ action: 'get_settings' }, (response) => {
    if (response && response.settings) {
      panelState.savedSettings = cloneSettings(response.settings);
      // Pre-fill hidden inputs to prevent force-save from overwriting keys
      prefillHiddenInputs(response.settings);
      console.log('LingoFlow: Preloaded settings', {
        translationEngine: panelState.savedSettings.translationEngine,
        hasSiliconflowKey: !!panelState.savedSettings.siliconflowApiKey,
        hasMicrosoftKey: !!panelState.savedSettings.microsoftApiKey,
        hasGeminiKey: !!panelState.savedSettings.geminiApiKey,
        hasDeepseekKey: !!panelState.savedSettings.deepseekApiKey,
        hasBaiduAppId: !!panelState.savedSettings.baiduAppId,
        hasBaiduSecretKey: !!panelState.savedSettings.baiduSecretKey,
        hasBaiduLLMKey: !!panelState.savedSettings.baiduLLMApiKey,
        hasYoudaoAppKey: !!panelState.savedSettings.youdaoAppKey,
        hasYoudaoAppSecret: !!panelState.savedSettings.youdaoAppSecret
      });
    }
  });

  if (isSettingsPage) {
    // 整页设置：只需要设置面板相关的初始化
    initPanels();        // 内部按需调用 initSettingsPanel / initSecretToggles / initModelCustomRowToggles
    initBackup();
    loadPopupLanguage();
    initSettingsPage();  // 把已保存的设置填进表单
    return;
  }

  // popup：模式开关 / 词典 / 词库 / 历史
  initModeSwitches();
  initPanels();
  initDictionarySearch();
  buildPageNav();
  // 恢复上次所在页 + 词卡（需在 buildPageNav 之后，页面容器才存在）
  restorePopupView();
  initBackup();
  loadPopupLanguage();

  // Restore active mode state from storage
  restoreModeState();

  // Update status
  updateStatus();
});

const panelState = {
  history: [],
  historyEnabled: true,
  vocabulary: [],
  historyQuery: '',
  vocabularyQuery: '',
  vocabularyFilter: 'all',
  savedSettings: null,
  settingsDirty: false,
  settingsSaveState: 'saved'
};

let settingsAutoSaveTimer = null;

// ======================== Mode Switches ========================

function initModeSwitches() {
  const translateToggle = document.getElementById('mode-translate');
  const bilingualToggle = document.getElementById('mode-bilingual');
  const restoreButton = document.getElementById('restore-original-btn');

  if (translateToggle) {
    translateToggle.addEventListener('change', () => onModeToggle('translate'));
  }
  if (bilingualToggle) {
    bilingualToggle.addEventListener('change', () => onModeToggle('bilingual'));
  }
  if (restoreButton) {
    restoreButton.addEventListener('click', () => {
      _modeStateSeq++;
      setActiveMode(null);
      updateModeUI(null);
      sendMessageToContent({ action: 'restore_original' });
    });
  }

  // Secondary nav buttons (vocabulary / history / settings)
  const vocabBtn = document.querySelector('[data-action="vocabulary"]');
  const historyBtn = document.querySelector('[data-action="history"]');
  const settingsBtn = document.querySelector('[data-action="settings"]');
  if (vocabBtn) vocabBtn.addEventListener('click', () => openVocabularyPanel());
  if (historyBtn) historyBtn.addEventListener('click', () => openHistoryPanel());
  if (settingsBtn) settingsBtn.addEventListener('click', () => openSettingsPage());
}

// 用户模式操作代数：每次手动切换/恢复都 +1，
// 用于让迟到的 get_page_state 响应作废（防止竞态把已关闭的模式又打开）
let _modeStateSeq = 0;

function onModeToggle(mode) {
  _modeStateSeq++;

  const translateToggle = document.getElementById('mode-translate');
  const bilingualToggle = document.getElementById('mode-bilingual');

  if (mode === 'translate') {
    if (translateToggle && translateToggle.checked) {
      // Activating translate → turn off bilingual
      if (bilingualToggle) bilingualToggle.checked = false;
      setActiveMode('translate');
      updateModeUI('translate');
      sendMessageToContent({ action: 'translate_page' });
    } else {
      // Deactivating translate → restore original
      setActiveMode(null);
      updateModeUI(null);
      sendMessageToContent({ action: 'restore_original' });
    }
  }

  if (mode === 'bilingual') {
    if (bilingualToggle && bilingualToggle.checked) {
      // Activating bilingual → turn off translate
      if (translateToggle) translateToggle.checked = false;
      setActiveMode('bilingual');
      updateModeUI('bilingual');
      sendMessageToContent({ action: 'bilingual_mode' });
    } else {
      // Deactivating bilingual → restore original
      setActiveMode(null);
      updateModeUI(null);
      sendMessageToContent({ action: 'restore_original' });
    }
  }
}

function setActiveMode(mode) {
  chrome.runtime.sendMessage(
    { action: 'update_settings', settings: { activeMode: mode } },
    () => {}
  );
}

function restoreModeState() {
  const seqAtStart = _modeStateSeq;
  sendMessageToContent({ action: 'get_page_state' }, (response) => {
    // 用户在响应返回前已手动操作过 → 这份页面状态已过期，绝不能再套用到 UI/storage
    if (_modeStateSeq !== seqAtStart) return;
    if (response && response.received) {
      updateModeUI(response.mode || null);
      // 注意：这里只做只读同步，不再回写 storage ——
      // 之前 setActiveMode(response.mode) 会和用户刚做的关闭操作竞态，
      // 把已关闭的模式重新写回 storage（表现为"关不掉/自己开始翻译"）
    } else {
      // Content script 无响应，fallback 读 storage
      chrome.runtime.sendMessage({ action: 'get_settings' }, (resp) => {
        if (_modeStateSeq !== seqAtStart) return;
        const settings = resp && resp.settings;
        updateModeUI(settings && settings.activeMode || null);
      });
    }
  }, { silent: true });
}

function updateModeUI(mode) {
  const translateToggle = document.getElementById('mode-translate');
  const bilingualToggle = document.getElementById('mode-bilingual');
  const restoreButton = document.getElementById('restore-original-btn');
  const status = document.getElementById('mode-status');
  const statusText = status && status.querySelector('.mode-status-text');

  if (translateToggle) translateToggle.checked = mode === 'translate';
  if (bilingualToggle) bilingualToggle.checked = mode === 'bilingual';

  // Restore button is ALWAYS enabled — user can force-restore at any time
  if (restoreButton) {
    restoreButton.disabled = false;
    restoreButton.classList.toggle('is-active', !!mode);
  }

  if (statusText) {
    const key = mode === 'bilingual'
      ? 'mode_bilingual'
      : mode === 'translate'
        ? 'mode_translation'
        : 'mode_original';
    statusText.textContent = getMessage(key);
  }

  if (status) {
    status.classList.toggle('is-active', !!mode);
  }
}

// ======================== Dictionary Search ========================

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getDictTargetLang() {
  // 优先使用已保存的设置；DOM 下拉框仅在弹窗打开时同步，可能滞后
  if (panelState.savedSettings && panelState.savedSettings.targetLanguage) {
    return panelState.savedSettings.targetLanguage;
  }
  const sel = document.getElementById('popup-translate-to');
  if (sel && sel.value) return sel.value;
  return 'zh';
}

function initDictionarySearch() {
  const input = document.getElementById('popup-dict-input');
  const btn = document.getElementById('popup-dict-search');
  const result = document.getElementById('popup-dict-result');
  if (!input || !btn || !result) return;

  const doSearch = () => {
    const text = input.value.trim();
    if (!text) { input.focus(); return; }
    runDictSearch(text, result);
  };

  btn.addEventListener('click', doSearch);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doSearch(); }
  });

  // 清空搜索框（含原生 ×）时同步清掉已存的词卡
  input.addEventListener('search', () => {
    if (!input.value.trim()) clearDictResult();
  });
}

// ===== 查询状态持久化：弹窗关闭后查询仍在后台继续，重开弹窗可恢复 =====
const DICT_PENDING_KEY = 'lingoflow_dict_pending';
const DICT_PENDING_TTL = 5 * 60 * 1000;

function saveDictPending(text, targetLang) {
  try {
    chrome.storage.local.set({
      [DICT_PENDING_KEY]: { text: text, targetLang: targetLang, startedAt: Date.now() }
    });
  } catch (_) {}
}

// 仅在与待办查询一致时清除，避免并发的另一次查询被误删
function clearDictPending(text, targetLang) {
  try {
    chrome.storage.local.get([DICT_PENDING_KEY], (res) => {
      const p = res && res[DICT_PENDING_KEY];
      if (!p) return;
      if (text != null && (p.text !== text || p.targetLang !== targetLang)) return;
      chrome.storage.local.remove(DICT_PENDING_KEY);
    });
  } catch (_) {}
}

// ===== 视图状态持久化：重开弹窗保留在之前的页 + 词卡（浏览器关闭即失效） =====
const POPUP_VIEW_KEY = 'lingoflow_popup_view';
// 优先 session（关弹窗仍在、关浏览器清空）；旧版 Chrome 无 session 时回落 local
const popupViewStore = (chrome.storage && chrome.storage.session) ? chrome.storage.session : chrome.storage.local;

// 内存基线：避免「读-改-写」竞态把词卡冲掉
let popupViewCache = null;

function readPopupView(cb) {
  try {
    popupViewStore.get([POPUP_VIEW_KEY], (res) => {
      if (chrome.runtime.lastError) { cb(popupViewCache); return; }
      if (popupViewCache === null) popupViewCache = (res && res[POPUP_VIEW_KEY]) || null;
      cb(popupViewCache);
    });
  } catch (_) { cb(popupViewCache); }
}

function writePopupView(patch) {
  if (popupViewCache !== null) {
    popupViewCache = Object.assign({}, popupViewCache, patch, { ts: Date.now() });
    try { popupViewStore.set({ [POPUP_VIEW_KEY]: popupViewCache }); } catch (_) {}
    return;
  }
  // 基线尚未建立（弹窗刚开）：先读出来合并，避免覆盖已有词卡
  try {
    popupViewStore.get([POPUP_VIEW_KEY], (res) => {
      const cur = (res && res[POPUP_VIEW_KEY]) || null;
      popupViewCache = Object.assign({}, cur || {}, patch, { ts: Date.now() });
      try { popupViewStore.set({ [POPUP_VIEW_KEY]: popupViewCache }); } catch (_) {}
    });
  } catch (_) {}
}

// 记住当前所在页（切 tab 时调用）。词卡不受影响，只有新查询或点 × 才会覆盖/清除。
function savePopupTab(tab) {
  writePopupView({ tab: tab === 'words' ? 'words' : 'home' });
}

// 查询结束（成功或失败）后记录结果 + 输入原文，供弹窗重开还原
function saveDictResult(text, targetLang, result) {
  writePopupView({
    tab: 'words',
    dictText: text || '',
    dictTargetLang: targetLang || '',
    dictResult: result || null
  });
}

// 点 × ：只清词卡，保留输入框内容与当前所在页
function clearDictResult() {
  writePopupView({ dictResult: null });
}

function dictCardCloseButtonHtml() {
  const label = getMessage('clear') || 'Clear';
  // 用 data-tip + CSS 伪元素自绘提示，避免原生 title 的黑框 tooltip
  return '<button class="dict-card-close" type="button" data-tip="' + escapeHtml(label) +
    '" aria-label="' + escapeHtml(label) + '">' +
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">' +
    '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>';
}

function wireDictCardClose(resultEl) {
  const btn = resultEl.querySelector('.dict-card-close');
  if (!btn) return;
  btn.addEventListener('click', () => {
    resultEl.hidden = true;
    resultEl.innerHTML = '';
    clearDictResult();
  });
}

// 统一渲染：句子走简版卡片，单词走词卡
function renderDictResponse(result, text, resultEl) {
  const isSentence = (result && result.mode === 'sentence') || /\s/.test(String(text || '').trim());
  if (isSentence) {
    renderQuickCard(text, (result && result.translation) || '', resultEl, true);
  } else {
    renderDictCard(result, text, resultEl);
  }
}

function runDictSearch(text, resultEl) {
  resultEl.hidden = false;
  resultEl.className = 'dict-result';
  resultEl.innerHTML = '<div class="dict-loading">' +
    (getMessage('dict_searching') || 'Searching…') + '</div>';

  const targetLang = getDictTargetLang();
  const isSentence = /\s/.test(String(text || '').trim());
  // 离线词库为英→中，目标语言非中文时一律直接走翻译引擎
  const zhTarget = /^zh/i.test(String(targetLang || '').trim());

  // 记录本次查询：弹窗关闭后后台照常跑完，重开弹窗据此恢复
  saveDictPending(text, targetLang);

  // 句子 或 非中文目标语言：走被追踪的 lookup_dictionary（内部会直接整句翻译）
  if (isSentence || !zhTarget) {
    chrome.runtime.sendMessage(
      { action: 'lookup_dictionary', text: text, targetLang: targetLang },
      (response) => {
        clearDictPending(text, targetLang);
        if (chrome.runtime.lastError) {
          saveDictResult(text, targetLang, null);
          resultEl.innerHTML = '<div class="dict-empty">' +
            escapeHtml(getMessage('dict_error') || 'Lookup failed') + '</div>';
          return;
        }
        const r = response && response.success && response.result ? response.result : null;
        saveDictResult(text, targetLang, r);
        if (r) {
          renderDictResponse(r, text, resultEl);
        } else {
          resultEl.innerHTML = '<div class="dict-empty">' +
            escapeHtml(getMessage('dict_not_found') || 'No result found') + '</div>';
        }
      }
    );
    return;
  }

  // 单词：优先离线词典（毫秒级）；仅当离线慢/未命中时才显示简版译文，之后才尝试 AI
  let settled = false;
  let rendered = false;

  // 300ms 内离线结果未到，才显示简版译文（避免闪烁）
  const quickTimer = setTimeout(() => {
    if (settled || rendered) return;
    rendered = true;
    chrome.runtime.sendMessage({ action: 'translate', text: text, targetLang: targetLang }, (res) => {
      if (settled) return;
      if (res && res.success && res.translation) {
        renderQuickCard(text, res.translation, resultEl, false);
      }
    });
  }, 300);

  chrome.runtime.sendMessage(
    { action: 'lookup_dictionary', text: text, targetLang: targetLang },
    (response) => {
      settled = true;
      clearTimeout(quickTimer);
      clearDictPending(text, targetLang);
      if (chrome.runtime.lastError) {
        if (!rendered) {
          resultEl.innerHTML = '<div class="dict-empty">' +
            escapeHtml(getMessage('dict_error') || 'Lookup failed') + '</div>';
        }
        return;
      }
      const r = response && response.success && response.result ? response.result : null;
      if (!r) {
        if (!rendered) {
          resultEl.innerHTML = '<div class="dict-empty">' +
            escapeHtml(getMessage('dict_not_found') || 'No result found') + '</div>';
        }
        return;
      }
      saveDictResult(text, targetLang, r);
      renderDictResponse(r, text, resultEl);
    }
  );

  // 兜底：12s 未返回就保留简版译文并提示
  setTimeout(() => {
    if (settled || !rendered) return;
    const hint = resultEl.querySelector('.dict-generating-hint');
    if (hint) hint.textContent = getMessage('dict_timeout') || '详细释义超时，已显示简版译文';
  }, 12000);
}

// 弹窗重开时的视图恢复：
// ① 有进行中的查询 → 切到单词页显示「查询中」并继续轮询；
// ② 有已完成的词卡 → 还原输入框与词卡；
// ③ 其余按上次所在页恢复（默认首页）。词卡一直保留，直到新查询或点 ×。
function restorePopupView() {
  chrome.storage.local.get([DICT_PENDING_KEY], (res) => {
    const pending = res && res[DICT_PENDING_KEY];
    if (pending && pending.text && (Date.now() - (pending.startedAt || 0)) <= DICT_PENDING_TTL) {
      const input = document.getElementById('popup-dict-input');
      const resultEl = document.getElementById('popup-dict-result');
      switchPopupTab('words', { silent: true });
      if (input) input.value = pending.text;
      if (resultEl) {
        resultEl.hidden = false;
        resultEl.className = 'dict-result';
        resultEl.innerHTML = '<div class="dict-loading">' +
          (getMessage('dict_searching') || 'Searching…') + '</div>';
        pollDictLookup(pending.text, pending.targetLang, resultEl, pending.startedAt || Date.now());
      }
      return;
    }
    if (pending) clearDictPending();

    readPopupView((view) => {
      const input = document.getElementById('popup-dict-input');
      const resultEl = document.getElementById('popup-dict-result');
      if (view && view.dictText && input) input.value = view.dictText;
      if (view && view.dictResult && resultEl) {
        resultEl.hidden = false;
        resultEl.className = 'dict-result';
        renderDictResponse(view.dictResult, view.dictText, resultEl);
      }
      switchPopupTab(view && view.tab === 'words' ? 'words' : 'home', { silent: true });
    });
  });
}

function pollDictLookup(text, targetLang, resultEl, startedAt) {
  let retried = false;
  const tick = () => {
    chrome.runtime.sendMessage(
      { action: 'get_lookup_state', text: text, targetLang: targetLang },
      (response) => {
        if (chrome.runtime.lastError) {
          if (!retried && Date.now() - startedAt > 3000) {
            retried = true;
            runDictSearch(text, resultEl);
          } else {
            setTimeout(tick, 900);
          }
          return;
        }

        const state = response && response.state;
        if (state && state.status === 'done' && state.result) {
          clearDictPending(text, targetLang);
          saveDictResult(text, targetLang, state.result);
          renderDictResponse(state.result, text, resultEl);
          return;
        }
        if (state && state.status === 'error') {
          clearDictPending(text, targetLang);
          saveDictResult(text, targetLang, null);
          resultEl.innerHTML = '<div class="dict-empty">' +
            escapeHtml(getMessage('dict_not_found') || 'No result found') + '</div>';
          return;
        }
        // 后台没有这个任务（service worker 重启等原因）：重发一次
        if (!state && !retried) {
          retried = true;
          runDictSearch(text, resultEl);
          return;
        }
        if (Date.now() - startedAt > DICT_PENDING_TTL) {
          clearDictPending(text, targetLang);
          resultEl.innerHTML = '<div class="dict-empty">' +
            escapeHtml(getMessage('dict_not_found') || 'No result found') + '</div>';
          return;
        }
        setTimeout(tick, 900);
      }
    );
  };
  tick();
}

function renderQuickCard(text, translation, resultEl, isSentence) {
  let html = '<div class="dict-card"><div class="dict-card-head"><div>' +
    '<div class="dict-card-word">' + escapeHtml(text) + '</div></div>' +
    '<div class="dict-card-actions">' + dictCardCloseButtonHtml() + '</div></div>' +
    '<div class="dict-meaning"><div class="dict-meaning-row">' +
    '<div class="dict-card-def">' + escapeHtml(translation) + '</div></div></div>';
  if (!isSentence) {
    html += '<div class="dict-loading dict-generating-hint">' +
      escapeHtml(getMessage('dict_generating') || '正在生成详细释义…') + '</div>';
  }
  html += '</div>';
  resultEl.innerHTML = html;
  wireDictCardClose(resultEl);
}

function renderDictCard(r, originalText, resultEl) {
  const word = r.word || originalText;
  const isSentence = r.mode === 'sentence' || /\s/.test(String(originalText || '').trim());
  const phonetic = (!isSentence && r.phonetic) ? '/' + escapeHtml(r.phonetic) + '/' : '';
  const meanings = Array.isArray(r.meanings) ? r.meanings : [];
  const examples = Array.isArray(r.examples) ? r.examples : [];

  let html = '<div class="dict-card">';
  html += '<div class="dict-card-head">';
  html += '<div><div class="dict-card-word">' + escapeHtml(word) + '</div>';
  if (phonetic) html += '<div class="dict-card-phonetic">' + phonetic + '</div>';
  html += '</div>';
  html += '<div class="dict-card-actions">';
  html += '<button class="dict-card-save" type="button" data-text="' + escapeHtml(word) +
    '" data-translation="' + escapeHtml(r.translation || '') + '" title="' +
    escapeHtml(getMessage('save_to_vocabulary') || 'Save') + '" aria-label="' +
    escapeHtml(getMessage('save_to_vocabulary') || 'Save') + '">' +
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
    '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>' +
    '<polyline points="17 21 17 13 7 13 7 21"/></svg></button>';
  html += dictCardCloseButtonHtml();
  html += '</div>';
  html += '</div>';

  if (meanings.length) {
    html += '<div class="dict-meaning">';
    meanings.forEach((m) => {
      html += '<div class="dict-meaning-row">';
      if (m.partOfSpeech) {
        html += '<span class="dict-card-pos">' + escapeHtml(m.partOfSpeech) + '</span>';
      }
      html += '<div class="dict-card-def">' + escapeHtml(m.definition || '');
      if (m.synonyms && m.synonyms.length) {
        html += '<div class="dict-card-syn">' + escapeHtml(m.synonyms.join(', ')) + '</div>';
      }
      html += '</div></div>';
    });
    html += '</div>';
  } else if (r.translation) {
    html += '<div class="dict-meaning"><div class="dict-meaning-row">' +
      '<div class="dict-card-def">' + escapeHtml(r.translation) + '</div></div></div>';
  }

  if (examples.length) {
    html += '<div class="dict-card-examples">';
    examples.forEach((ex) => {
      html += '<div class="dict-card-example">' + escapeHtml(ex) + '</div>';
    });
    html += '</div>';
  }
  if (r.note) {
    html += '<div class="dict-card-syn">' + escapeHtml(r.note) + '</div>';
  }
  html += '</div>';

  resultEl.innerHTML = html;
  wireDictCardClose(resultEl);

  const saveBtn = resultEl.querySelector('.dict-card-save');
  if (saveBtn) {
    saveBtn.addEventListener('click', () => {
      saveDictToVocabulary(
        saveBtn.getAttribute('data-text'),
        saveBtn.getAttribute('data-translation'),
        saveBtn,
        isSentence ? 'sentence' : 'word'
      );
    });
  }
}

function saveDictToVocabulary(text, translation, btn, type) {
  chrome.runtime.sendMessage(
    { action: 'save_to_vocabulary', data: { text: text, translation: translation || '', type: type || 'word' } },
    () => {
      if (btn) {
        btn.classList.add('is-saved');
        const saved = getMessage('saved') || 'Saved';
        btn.title = saved;
        btn.setAttribute('aria-label', saved);
      }
      showStatus(getMessage('saved_to_vocabulary') || 'Saved to vocabulary', 'success');
    }
  );
}

function buildPageNav() {
  const container = document.querySelector('.popup-container');
  const header = container && container.querySelector('.popup-header');
  const modes = container && container.querySelector('.popup-modes');
  const secondary = container && container.querySelector('.popup-secondary');
  const status = container && container.querySelector('.popup-status');
  const dict = container && container.querySelector('.popup-dict');
  const vocabPanel = document.getElementById('vocabulary-panel');
  if (!container || !header || !modes || !secondary || !status) return;

  const pages = document.createElement('div');
  pages.className = 'popup-pages';
  const home = document.createElement('div');
  home.className = 'popup-page';
  home.id = 'page-home';
  const words = document.createElement('div');
  words.className = 'popup-page';
  words.id = 'page-words';

  home.appendChild(modes);
  home.appendChild(secondary);
  home.appendChild(status);
  pages.appendChild(home);

  if (dict) words.appendChild(dict);
  if (vocabPanel) {
    vocabPanel.hidden = false;
    const closeBtn = vocabPanel.querySelector('[data-panel-close]');
    if (closeBtn) closeBtn.remove();
    words.appendChild(vocabPanel);
  }
  pages.appendChild(words);

  header.insertAdjacentElement('afterend', pages);

  const tabbar = document.createElement('nav');
  tabbar.className = 'popup-tabbar';
  tabbar.innerHTML =
    '<button class="tab-btn active" type="button" data-tab="home" title="' + escapeHtml(getMessage('tab_home') || 'Home') + '">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>' +
      '<span data-i18n="tab_home">Home</span></button>' +
    '<button class="tab-btn" type="button" data-tab="words" title="' + escapeHtml(getMessage('tab_words') || 'Words') + '">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>' +
      '<span data-i18n="tab_words">Words</span></button>';
  container.appendChild(tabbar);

  tabbar.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      switchPopupTab(btn.getAttribute('data-tab') === 'words' ? 'words' : 'home');
    });
  });
  refreshWordsPage();
}

// 切换「首页 / 单词」页。silent=true 时不写入持久化状态（用于恢复时避免自覆盖）。
function switchPopupTab(tab, opts) {
  const home = document.getElementById('page-home');
  const words = document.getElementById('page-words');
  const tabbar = document.querySelector('.popup-tabbar');
  if (!home || !words) return;
  const toWords = tab === 'words';
  home.style.visibility = toWords ? 'hidden' : 'visible';
  words.classList.toggle('active', toWords);
  if (tabbar) {
    tabbar.querySelectorAll('.tab-btn').forEach(t => {
      t.classList.toggle('active', (t.getAttribute('data-tab') === 'words') === toWords);
    });
  }
  if (toWords) refreshWordsPage();
  if (!opts || !opts.silent) savePopupTab(toWords ? 'words' : 'home');
}

function refreshWordsPage() {
  chrome.runtime.sendMessage({ action: 'get_vocabulary' }, (response) => {
    panelState.vocabulary = (response && response.vocabulary) || [];
    renderVocabularyPanel();
  });
}

function initPanels() {
  document.querySelectorAll('[data-panel-close]').forEach(button => {
    button.addEventListener('click', closePanels);
  });

  const historySearch = document.getElementById('history-search');
  if (historySearch) {
    historySearch.addEventListener('input', () => {
      panelState.historyQuery = historySearch.value.trim().toLowerCase();
      renderHistoryPanel();
    });
  }

  const vocabularySearch = document.getElementById('vocabulary-search');
  if (vocabularySearch) {
    vocabularySearch.addEventListener('input', () => {
      panelState.vocabularyQuery = vocabularySearch.value.trim().toLowerCase();
      renderVocabularyPanel();
    });
  }

  document.querySelectorAll('[data-vocab-filter]').forEach(button => {
    button.addEventListener('click', () => {
      document.querySelectorAll('[data-vocab-filter]').forEach(item => item.classList.remove('active'));
      button.classList.add('active');
      panelState.vocabularyFilter = button.getAttribute('data-vocab-filter') || 'all';
      renderVocabularyPanel();
    });
  });

  const vocabToggle = document.getElementById('vocab-toggle');
  const vocabBody = document.getElementById('vocab-body');
  if (vocabToggle && vocabBody) {
    vocabToggle.addEventListener('click', () => {
      const willOpen = vocabBody.hidden;
      vocabBody.hidden = !willOpen;
      vocabToggle.setAttribute('aria-expanded', String(willOpen));
    });
  }

  const clearHistory = document.getElementById('history-clear-btn');
  if (clearHistory) {
    clearHistory.addEventListener('click', showHistoryClearConfirm);
  }
  // Inline clear-all confirm bar for history panel
  const historyConfirm = document.getElementById('history-clear-confirm');
  if (historyConfirm) {
    const confirmBtn = historyConfirm.querySelector('[data-confirm-action="clear-history"]');
    const cancelBtn = historyConfirm.querySelector('[data-confirm-cancel]');
    if (confirmBtn) confirmBtn.addEventListener('click', clearHistoryAll);
    if (cancelBtn) cancelBtn.addEventListener('click', hideHistoryClearConfirm);
  }

  const exportVocabulary = document.getElementById('vocabulary-export-btn');
  if (exportVocabulary) {
    exportVocabulary.addEventListener('click', () => exportVocabularyFile('csv'));
  }

  // 设置面板现在只在独立整页（pages/settings.html）存在；popup 里点击「设置」直接跳转整页
  if (document.getElementById('settings-panel')) {
    initSettingsPanel();
    initSecretToggles();
    initModelCustomRowToggles();
    initSiliconFlowTest();
  }
}

// SiliconFlow「测试连接」：用输入框里的 key + 当前模型做一次真实请求。
// 不保存设置、不打印 key；测试期间按钮禁用，结果只显示在行内状态。
function initSiliconFlowTest() {
  const btn = document.getElementById('popup-siliconflow-test');
  const statusEl = document.getElementById('popup-siliconflow-test-status');
  if (!btn || !statusEl) return;

  const keyInput = document.getElementById('popup-siliconflow-key');
  const modelSelect = document.getElementById('popup-siliconflow-model');
  const customInput = document.getElementById('popup-siliconflow-model-custom-input');

  const setStatus = (text, kind) => {
    statusEl.hidden = false;
    statusEl.textContent = text || '';
    statusEl.classList.toggle('is-ok', kind === 'ok');
    statusEl.classList.toggle('is-error', kind === 'error');
  };

  const clearStatus = () => {
    statusEl.hidden = true;
    statusEl.textContent = '';
    statusEl.classList.remove('is-ok', 'is-error');
  };

  [keyInput, modelSelect, customInput].forEach(el => {
    if (!el) return;
    el.addEventListener('input', clearStatus);
    el.addEventListener('change', clearStatus);
  });

  btn.addEventListener('click', () => {
    if (btn.disabled) return;

    const apiKey = String(keyInput?.value || '').trim();
    if (!apiKey) {
      setStatus(getMessage('api_key_test_empty'), 'error');
      return;
    }

    const selected = String(modelSelect?.value || '').trim();
    const model = selected === '__custom__'
      ? String(customInput?.value || '').trim()
      : selected;
    if (!model) {
      setStatus(getMessage('api_key_test_no_model'), 'error');
      return;
    }

    btn.disabled = true;
    btn.textContent = getMessage('api_key_testing');
    setStatus(getMessage('api_key_testing'), '');

    try {
      chrome.runtime.sendMessage(
        { action: 'lf_test_siliconflow', apiKey: apiKey, model: model },
        (res) => {
          btn.disabled = false;
          btn.textContent = getMessage('api_key_test');
          if (chrome.runtime.lastError) {
            setStatus(getMessage('api_key_test_network'), 'error');
            return;
          }

          if (res && res.ok) {
            setStatus(getMessage('api_key_test_ok', [res.model || model, String(res.latencyMs || 0)]), 'ok');
            return;
          }

          const code = (res && res.code) || 'bad_response';
          const key = 'api_key_test_err_' + code;
          const msg = getMessage(key);
          setStatus(msg !== key ? msg : getMessage('api_key_test_bad_response'), 'error');
        }
      );
    } catch (_) {
      btn.disabled = false;
      btn.textContent = getMessage('api_key_test');
      setStatus(getMessage('api_key_test_network'), 'error');
    }
  });
}

// 眼睛按钮：切换 input type=password <-> text
function initSecretToggles() {
  document.querySelectorAll('.secret-toggle').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      // 找到包裹 .input-secret 内紧邻的 input
      const wrap = btn.closest('.input-secret');
      if (!wrap) return;
      const input = wrap.querySelector('input[data-secret-input], input.panel-input');
      if (!input) return;
      const willReveal = input.type === 'password';
      input.type = willReveal ? 'text' : 'password';
      btn.classList.toggle('is-revealed', willReveal);
      btn.setAttribute('aria-pressed', String(willReveal));
      btn.setAttribute('aria-label', willReveal ? '隐藏 API Key' : '显示 API Key');
      // 切回密码时同步 blur 触发密码保险副提示
      if (!willReveal) {
        try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) {}
      }
    });
  });
}

// 自定义模型内联输入框：根据 modelSelect 值显示/隐藏 + 双向同步到 storage
function initModelCustomRowToggles() {
  const map = [
    { selectId: 'popup-siliconflow-model', rowId: 'siliconflow-model-custom-row', inputId: 'popup-siliconflow-model-custom-input', storageKey: 'siliconflowModelCustom', cacheKey: 'siliconflow' },
    { selectId: 'popup-bailian-model', rowId: 'bailian-model-custom-row', inputId: 'popup-bailian-model-custom-input', storageKey: 'bailianModelCustom', cacheKey: 'bailian' },
    { selectId: 'popup-gemini-model', rowId: 'gemini-model-custom-row', inputId: 'popup-gemini-model-custom-input', storageKey: 'geminiModelCustom', cacheKey: 'gemini' },
    { selectId: 'popup-deepseek-model', rowId: 'deepseek-model-custom-row', inputId: 'popup-deepseek-model-custom-input', storageKey: 'deepseekModelCustom', cacheKey: 'deepseek' },
    { selectId: 'popup-youdao-llm-model', rowId: 'youdao-llm-model-custom-row', inputId: 'popup-youdao-llm-model-custom-input', storageKey: 'youdaoLLMModelCustom', cacheKey: 'youdaollm' }
  ];

  function refreshRow(item) {
    const sel = document.getElementById(item.selectId);
    const row = document.getElementById(item.rowId);
    const input = document.getElementById(item.inputId);
    if (!sel || !row || !input) return;
    const showCustom = sel.value === '__custom__';
    row.hidden = !showCustom;
  }

  map.forEach(item => {
    const sel = document.getElementById(item.selectId);
    const input = document.getElementById(item.inputId);
    if (!sel || !input) return;
    // 监听 model select 变化 → 切换显示
    sel.addEventListener('change', () => refreshRow(item));
    // 监听 input 输入 → 写 storage（实时同步自定义模型名）
    input.addEventListener('input', () => {
      const cacheKey = item.cacheKey;
      if (typeof window.__customModelCache !== 'object') window.__customModelCache = {};
      // 同步更新 cache
      window.__customModelCache[cacheKey] = input.value.trim();
      // 写 chrome.storage.local
      chrome.storage.local.get(['lingoflow_settings'], (res) => {
        const settings = (res && res.lingoflow_settings) || {};
        const next = Object.assign({}, settings, { [item.storageKey]: input.value.trim() });
        chrome.storage.local.set({ lingoflow_settings: next });
        markSettingsChanged();
      });
    });
  });

  // 暴露到全局供 syncXxxModelSelect 调用
  window.__refreshModelCustomRows = () => map.forEach(refreshRow);
}

// Inline clear-all confirm helpers (replaces native confirm())
let historyClearTimer = null;
function showHistoryClearConfirm() {
  const bar = document.getElementById('history-clear-confirm');
  if (!bar) return;
  bar.hidden = false;
  clearTimeout(historyClearTimer);
  historyClearTimer = setTimeout(hideHistoryClearConfirm, 6000);
}
function hideHistoryClearConfirm() {
  clearTimeout(historyClearTimer);
  const bar = document.getElementById('history-clear-confirm');
  if (bar) bar.hidden = true;
}
function clearHistoryAll() {
  hideHistoryClearConfirm();
  chrome.runtime.sendMessage({ action: 'clear_history' }, (response) => {
    if (response && response.success) {
      panelState.history = [];
      renderHistoryPanel();
      showStatus(getMessage('cleared'), 'success');
    }
  });
}

// Show/hide incognito-mode banner and clear-all button in the history panel
function updateIncognitoBanner(isIncognito) {
  const banner = document.getElementById('incognito-banner');
  if (banner) banner.hidden = !isIncognito;
  const clearBtn = document.getElementById('history-clear-btn');
  if (clearBtn) clearBtn.disabled = isIncognito;
}

function openPanel(panelId) {
  resetUnsavedSettingsPreview(panelId);
  document.querySelectorAll('.popup-panel').forEach(panel => {
    if (panel.classList.contains('vocab-inline')) return;
    panel.hidden = panel.id !== panelId;
  });
}

function closePanels() {
  // 独立设置页里设置本身就是整页，没有「面板」可关（否则保存后会把自己藏起来）
  if (document.body.classList.contains('settings-page')) return;
  resetUnsavedSettingsPreview(null);
  document.querySelectorAll('.popup-panel').forEach(panel => {
    if (panel.classList.contains('vocab-inline')) return;
    panel.hidden = true;
  });
}

function resetUnsavedSettingsPreview(nextPanelId) {
  const settingsPanel = document.getElementById('settings-panel');
  if (!settingsPanel || settingsPanel.hidden || nextPanelId === 'settings-panel') return;
  if (!panelState.settingsDirty || !panelState.savedSettings) return;

  if (isSettingsAutoSaveEnabled()) {
    clearTimeout(settingsAutoSaveTimer);
    persistPopupSettings({ closeOnSuccess: false, auto: true });
    return;
  }

  applyPopupSettings(panelState.savedSettings);
  if (typeof setLanguage === 'function') {
    setLanguage(panelState.savedSettings.uiLanguage || 'auto');
    syncEngineSelect(document.getElementById('popup-translation-engine')?.value || 'siliconflow');
  }
  setSettingsDirty(false);
}

function loadPopupLanguage() {
  chrome.runtime.sendMessage({ action: 'get_settings' }, (response) => {
    const settings = response && response.settings;
    if (settings && typeof setLanguage === 'function') {
      applyPopupTheme(settings.theme || 'light');
      setLanguage(settings.uiLanguage || 'auto');
      // 引擎选择器只存在于独立设置整页（popup 已移除设置面板）→ 缺失时跳过
      const engineSelect = document.getElementById('popup-translation-engine');
      if (engineSelect) syncEngineSelect(engineSelect.value || 'siliconflow');
      // 设置页存在「翻译为」下拉框时同步；popup 里已移除，目标语言改由 storage 提供
      const translateTo = document.getElementById('popup-translate-to');
      if (translateTo) translateTo.value = settings.targetLanguage || 'zh';
      panelState.savedSettings = cloneSettings(settings);
    }
  });
}

function openHistoryPanel() {
  openPanel('history-panel');
  chrome.runtime.sendMessage({ action: 'get_history' }, (response) => {
    panelState.history = (response && response.history) || [];
    panelState.historyEnabled = !response || response.historyEnabled !== false;
    renderHistoryPanel();
  });
  // Sync incognito state from saved settings
  if (panelState.savedSettings) {
    panelState.incognitoMode = panelState.savedSettings.incognitoMode === true;
  }
}

function openVocabularyPanel() {
  openPanel('vocabulary-panel');
  chrome.runtime.sendMessage({ action: 'get_vocabulary' }, (response) => {
    panelState.vocabulary = (response && response.vocabulary) || [];
    renderVocabularyPanel();
  });
}

// 独立设置整页启动：把已保存的设置填进表单
// （等价于 popup 里「打开设置面板」那一步，只是这里页面一加载就要填）
function initSettingsPage() {
  chrome.runtime.sendMessage({ action: 'get_settings' }, (response) => {
    const settings = (response && response.settings) || getDefaultSettings();
    try {
      panelState.savedSettings = cloneSettings(settings);
      applyPopupSettings(panelState.savedSettings);
      setSettingsDirty(false);
      // 同步缓存自定义模型值，给 prompt 输入前的 getCustomModelFromUI 用
      refreshCustomModelCache();
      // 刷新 5 个 provider 模型下拉同步自定义内联框的 value + 可见性
      refreshCustomModelInputs();
    } catch (error) {
      console.error('LingoFlow: Failed to populate settings page', error);
    }
  });
}

// 把 storage 里的 xxxModelCustom 写到对应内联 input.value，并触发可见性刷新
function refreshCustomModelInputs() {
  const map = [
    { inputId: 'popup-siliconflow-model-custom-input', storageKey: 'siliconflowModelCustom', selectId: 'popup-siliconflow-model', rowId: 'siliconflow-model-custom-row', provider: 'siliconflow' },
    { inputId: 'popup-bailian-model-custom-input', storageKey: 'bailianModelCustom', selectId: 'popup-bailian-model', rowId: 'bailian-model-custom-row', provider: 'bailian' },
    { inputId: 'popup-gemini-model-custom-input', storageKey: 'geminiModelCustom', selectId: 'popup-gemini-model', rowId: 'gemini-model-custom-row', provider: 'gemini' },
    { inputId: 'popup-deepseek-model-custom-input', storageKey: 'deepseekModelCustom', selectId: 'popup-deepseek-model', rowId: 'deepseek-model-custom-row', provider: 'deepseek' },
    { inputId: 'popup-youdao-llm-model-custom-input', storageKey: 'youdaoLLMModelCustom', selectId: 'popup-youdao-llm-model', rowId: 'youdao-llm-model-custom-row', provider: 'youdaollm' }
  ];
  map.forEach(item => {
    const input = document.getElementById(item.inputId);
    const sel = document.getElementById(item.selectId);
    const row = document.getElementById(item.rowId);
    if (!input || !sel || !row) return;
    // 自定义模型 placeholder 走 i18n（按当前 UI 语言切换）
    const placeholderKey = `model_custom_input_placeholder_${item.provider}`;
    const placeholderText = getMessage(placeholderKey) || '';
    if (placeholderText) input.placeholder = placeholderText;
    // 恢复已存的 custom model value
    const v = (window.__customModelCache && window.__customModelCache[({
      siliconflowModelCustom: 'siliconflow', bailianModelCustom: 'bailian',
      geminiModelCustom: 'gemini', deepseekModelCustom: 'deepseek',
      youdaoLLMModelCustom: 'youdaollm'
    })[item.storageKey]]) || '';
    if (v) input.value = v;
    row.hidden = sel.value !== '__custom__';
  });
}

// SiliconFlow models list (must match background.js)
// Sources: SiliconFlow 官方模型中心当前在列 + 用户截图确认。
// 免费档：Hunyuan-MT-7B（默认，翻译专精）→ Qwen3-8B（8B 通用，已关思考链）→ Qwen2.5-7B（老款备胎）；
// 付费档按「越便宜越靠前」排序（Qwen2.5-14B → Qwen3-14B(¥0.5/¥2) → DeepSeek-V4-Flash → DeepSeek-V3.2）。
// 2026-11-25：inclusionAI/Ling-mini-2.0 已被官方标记 Deprecated（模型中心显示灰色），移除；
//   同系列现役是 Ling-flash-2.0，需要的话再加。
// 2026-09-17：Qwen3.5 系列（4B / 35B-A3B / 27B / 122B-A10B）全部因实测响应过慢移除
// （推测是 Qwen3.5 默认开思考链，而翻译请求未传 enable_thinking:false）。
// 末尾 '__custom__' 为自定义占位。
const SILICONFLOW_MODELS = [
  {
    id: 'tencent/Hunyuan-MT-7B',
    name: 'Hunyuan-MT-7B',
    badge: 'free',
    descZh: '翻译专用 · 默认推荐',
    descEn: 'Translation · Default'
  },
  {
    id: 'Qwen/Qwen3-8B',
    name: 'Qwen3-8B',
    badge: 'free',
    descZh: '通义千问 3 代 8B · 免费 · 比 2.5 强',
    descEn: 'Qwen3 8B · Free · Better than 2.5'
  },
  {
    id: 'Qwen/Qwen2.5-7B-Instruct',
    name: 'Qwen2.5-7B-Instruct',
    badge: 'free',
    descZh: '通义千问 · 免费通用',
    descEn: 'Qwen · Free general'
  },
  {
    id: 'Qwen/Qwen2.5-14B-Instruct',
    name: 'Qwen2.5-14B-Instruct',
    badge: 'paid',
    descZh: '通义千问 14B · 便宜好用',
    descEn: 'Qwen 14B · Cheap & solid'
  },
  {
    id: 'Qwen/Qwen3-14B',
    name: 'Qwen3-14B',
    badge: 'paid',
    descZh: '通义千问 3 代 14B · 便宜好用',
    descEn: 'Qwen3 14B · Cheap & strong'
  },
  {
    id: 'deepseek-ai/DeepSeek-V4-Flash',
    name: 'DeepSeek-V4-Flash',
    badge: 'paid',
    descZh: 'DeepSeek V4 Flash · 便宜',
    descEn: 'DeepSeek V4 Flash · Fast'
  },
  {
    id: 'deepseek-ai/DeepSeek-V3.2',
    name: 'DeepSeek-V3.2',
    badge: 'paid',
    descZh: 'DeepSeek · 旗舰对话',
    descEn: 'DeepSeek · Flagship chat'
  },
  {
    id: '__custom__',
    name: '__custom__',  // sentinel: name resolved via i18n key 'model_custom_option'
    // 自定义模型不带免费/付费标：用户填的模型可能免费也可能付费，标了会误导
    descZh: '在下方输入模型名称',
    descEn: 'Type a model name below'
  }
];

const BAILIAN_MODELS = [
  { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', badge: 'free', descZh: '通用 · 免费额度', descEn: 'General · Free quota' },
  { id: 'qwen-mt-flash', name: 'Qwen-MT-Flash', badge: 'free', descZh: '翻译专用 · 推荐', descEn: 'Translation · Recommended' },
  { id: 'qwen-mt-plus', name: 'Qwen-MT-Plus', badge: 'paid', descZh: '翻译最高质量', descEn: 'Highest translation quality' },
  // 自定义模型不带任何标（免费/付费/手动）——用户填的模型无法预先归类
  { id: '__custom__', name: '__custom__', descZh: '在下方输入模型名称', descEn: 'Type a model name below' }
];

const GEMINI_MODELS = [
  { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite（推荐·免费层）' },
  { id: 'gemini-3-flash', name: 'Gemini 3 Flash（速度快）' },
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash（高质量）' },
  { id: '__custom__', name: '__custom__' }  // sentinel: 走 i18n key 'model_custom_option'
];

const YOUDAO_LLM_MODELS = [
  // 有道大模型翻译 API (llm-trans) 官方仅支持以下 handleOption 值（'0' 子曰 Pro / '3' 子曰 Lite）。
  // '__custom__' 是哨兵位，给用户输入其它 handleOption 留位（如官方未来新增选项）。
  { id: '3', group: '有道子曰', name: '子曰 Lite (1.5B)', descZh: '免费 · 推荐' },
  { id: '0', group: '有道子曰', name: '子曰 Pro (14B)', descZh: '高质量 · 付费' },
  { id: '__custom__', group: '__custom__', name: '__custom__', descZh: '在下方输入 handleOption' }  // sentinel: group/name 都走 i18n
];

// DeepSeek 官方模型 id（2026-09-22 起）：deepseek-flash / deepseek-v4-pro
// 旧名 deepseek-v4-flash、deepseek-chat、deepseek-reasoner 已不在官方文档中（前者仍可调用但模型已下线）
const DEEPSEEK_MODELS = [
  { id: 'deepseek-flash', name: 'DeepSeek Flash', desc: '推荐 · 极速 · 便宜' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', desc: '高质量 · 更强' },
  { id: '__custom__', name: '__custom__' }  // sentinel: 走 i18n key 'model_custom_option'
];

function populateDeepSeekModelSelect(selectId) {
  const select = document.getElementById(selectId);
  if (!select) return;
  select.textContent = '';
  DEEPSEEK_MODELS.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.name + (m.desc ? '  ' + m.desc : '');
    select.appendChild(opt);
  });
}

function initSettingsPanel() {
  const controls = [
    'popup-translation-engine',
    'popup-fallback-engine',
    'popup-siliconflow-key',
    'popup-siliconflow-model',
    'popup-bailian-key',
    'popup-bailian-host',
    'popup-bailian-model',
    'popup-microsoft-key',
    'popup-gemini-key',
    'popup-gemini-model',
    'popup-youdao-app-key',
    'popup-youdao-app-secret',
    'popup-youdao-llm-model',
    'popup-deepseek-key',
    'popup-deepseek-model',
    'popup-baidu-app-id',
    'popup-baidu-secret-key',
    'popup-translate-to',
    'popup-ui-language',
    'popup-selection-translation',
    'popup-hover-paragraph-translation',
    'popup-auto-save-settings',
    'popup-existing-bilingual-strategy',
    'popup-history-limit',
    'popup-incognito-mode',
    'popup-translation-color',
    'popup-dictionary-source',
    'popup-yt-subs-enabled',
    'popup-yt-subs-content',
    'popup-yt-subs-offset',
    'popup-yt-subs-source-lang',
    'popup-yt-subs-style',
    'popup-yt-subs-font-size'
  ];

  controls.forEach(id => {
    const control = document.getElementById(id);
    if (!control) return;
    control.addEventListener('change', () => {
      if (id === 'popup-translation-engine') {
        const isSF = control.value === 'siliconflow';
        const isMS = control.value === 'microsoft';
        const isGemini = control.value === 'gemini';
        const isYoudao = control.value === 'youdao' || control.value === 'youdaollm';
        const isDeepSeek = control.value === 'deepseek';
        const isBaidu = control.value === 'baidu';
        const isBaiduLLM = control.value === 'baidullm';
        const isBailian = control.value === 'bailian';
        const isCustom = control.value === 'custom';
        toggleApiKeyRow(isSF);
        toggleModelRow(isSF);
        toggleBailianRows(isBailian);
        toggleMicrosoftRow(isMS);
        toggleGeminiRows(isGemini);
        toggleYoudaoRows(isYoudao);
        toggleDeepSeekRows(isDeepSeek);
        toggleBaiduRows(isBaidu);
        // Baidu LLM needs appid (from developer info) + API Key (Bearer token)
        if (isBaiduLLM) {
          document.getElementById('popup-baidu-app-id-row').hidden = false;
        }
        toggleBaiduLLMRows(isBaiduLLM);
        toggleCustomRows(isCustom);
        syncEngineSelect(control.value);
      }
      if (id === 'popup-ui-language' && typeof setLanguage === 'function') {
        Promise.resolve(setLanguage(control.value || 'auto')).then(() => {
          syncEngineSelect(document.getElementById('popup-translation-engine')?.value || 'siliconflow');
          syncSiliconFlowModelSelect(document.getElementById('popup-siliconflow-model')?.value || 'tencent/Hunyuan-MT-7B');
          syncPanelCustomSelects();
          updateSettingsFooter();
          // 同步 5 个 provider 自定义模型输入 placeholder，按新 UI 语言切换
          if (typeof refreshCustomModelInputs === 'function') refreshCustomModelInputs();
        });
      }
      // Fix: auto-save setting itself must always be persisted,
      // even when auto-save is being turned off (markSettingsChanged would skip saving).
      if (id === 'popup-auto-save-settings') {
        persistPopupSettings({ closeOnSuccess: false, auto: true });
      }
      // YouTube 字幕：字幕内容/样式变化时联动其它行的可用状态
      if (id === 'popup-yt-subs-content' || id === 'popup-yt-subs-style') {
        syncYtSubsRowState();
      }
      markSettingsChanged();
    });
  });

  initEngineSelect();

  // Also listen on input events for the API key fields
  const apiKeyInput = document.getElementById('popup-siliconflow-key');
  if (apiKeyInput) {
    apiKeyInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const microsoftKeyInput = document.getElementById('popup-microsoft-key');
  if (microsoftKeyInput) {
    microsoftKeyInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const geminiKeyInput = document.getElementById('popup-gemini-key');
  if (geminiKeyInput) {
    geminiKeyInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const youdaoAppKeyInput = document.getElementById('popup-youdao-app-key');
  if (youdaoAppKeyInput) {
    youdaoAppKeyInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const youdaoAppSecretInput = document.getElementById('popup-youdao-app-secret');
  if (youdaoAppSecretInput) {
    youdaoAppSecretInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const baiduAppIdInput = document.getElementById('popup-baidu-app-id');
  if (baiduAppIdInput) {
    baiduAppIdInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const baiduSecretKeyInput = document.getElementById('popup-baidu-secret-key');
  if (baiduSecretKeyInput) {
    baiduSecretKeyInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const baiduLLMAkInput = document.getElementById('popup-baidullm-ak');
  if (baiduLLMAkInput) {
    baiduLLMAkInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const deepseekKeyInput = document.getElementById('popup-deepseek-key');
  if (deepseekKeyInput) {
    deepseekKeyInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const bailianKeyInput = document.getElementById('popup-bailian-key');
  if (bailianKeyInput) {
    bailianKeyInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const bailianHostInput = document.getElementById('popup-bailian-host');
  if (bailianHostInput) {
    bailianHostInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const customKeyInput = document.getElementById('popup-custom-key');
  if (customKeyInput) {
    customKeyInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const customHostInput = document.getElementById('popup-custom-host');
  if (customHostInput) {
    customHostInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }
  const customModelInput = document.getElementById('popup-custom-model');
  if (customModelInput) {
    customModelInput.addEventListener('input', () => {
      markSettingsChanged();
    });
  }


  // Populate model selector options
  populateModelSelect('popup-siliconflow-model');
  populateGeminiModelSelect('popup-gemini-model');
  populateYoudaoLLMModelSelect('popup-youdao-llm-model');
  initSiliconFlowModelSelect();
  initBailianModelSelect();
  initPanelCustomSelects();

  document.querySelectorAll('[data-popup-theme]').forEach(button => {
    button.addEventListener('click', () => {
      document.querySelectorAll('[data-popup-theme]').forEach(item => item.classList.remove('active'));
      button.classList.add('active');
      applyPopupTheme(button.getAttribute('data-popup-theme') || 'light');
      markSettingsChanged();
    });
  });

  document.querySelectorAll('[data-position]').forEach(button => {
    button.addEventListener('click', () => {
      document.querySelectorAll('[data-position]').forEach(item => item.classList.remove('active'));
      button.classList.add('active');
      markSettingsChanged();
    });
  });

  const saveButton = document.getElementById('popup-settings-save');
  if (saveButton) saveButton.addEventListener('click', savePopupSettings);

  const cancelButton = document.getElementById('popup-settings-cancel');
  if (cancelButton) {
    cancelButton.addEventListener('click', () => {
      if (isSettingsAutoSaveEnabled()) {
        if (panelState.settingsDirty) {
          clearTimeout(settingsAutoSaveTimer);
          persistPopupSettings({ closeOnSuccess: true, auto: true });
          return;
        }
        closePanels();
        return;
      }

      if (panelState.savedSettings) {
        applyPopupSettings(panelState.savedSettings);
        if (typeof setLanguage === 'function') {
          setLanguage(panelState.savedSettings.uiLanguage || 'auto');
          syncEngineSelect(document.getElementById('popup-translation-engine')?.value || 'siliconflow');
        }
      }
      setSettingsDirty(false);
      closePanels();
    });
  }

  // Force-save unsaved settings before popup closes (handles outside-click dismiss)
  // Chrome destroys popups immediately on outside-click; visibilitychange fires first,
  // pagehide is the last chance.
  // IMPORTANT: We must read existing storage first, then merge with UI values.
  // Otherwise hidden API key inputs (for non-active engines) will have empty values,
  // and directly saving from UI will overwrite those keys with empty strings.
  let forceSaveDone = false;
  const forceSaveOnClose = () => {
    if (forceSaveDone) return;
    forceSaveDone = true;
    clearTimeout(settingsAutoSaveTimer);
    
    // Only save if settings have actually been modified
    if (!panelState.settingsDirty) {
      console.log('LingoFlow: No unsaved settings, skipping force save');
      return;
    }
    
    // Read existing storage first, then merge UI values on top.
    // This preserves API keys for hidden (inactive) engine inputs.
    chrome.storage.local.get(['lingoflow_settings'], (result) => {
      const existing = result.lingoflow_settings || {};
      const current = getPopupSettingsFromUI();
      const merged = getDefaultSettings({ ...existing, ...current });
      
      console.log('LingoFlow: Force saving settings before close', {
        translationEngine: merged.translationEngine,
        hasSiliconflowKey: !!merged.siliconflowApiKey,
        hasMicrosoftKey: !!merged.microsoftApiKey,
        hasGeminiKey: !!merged.geminiApiKey,
        hasDeepseekKey: !!merged.deepseekApiKey,
        hasBaiduAppId: !!merged.baiduAppId,
        hasBaiduSecretKey: !!merged.baiduSecretKey,
        hasBaiduLLMKey: !!merged.baiduLLMApiKey,
        hasYoudaoAppKey: !!merged.youdaoAppKey,
        hasYoudaoAppSecret: !!merged.youdaoAppSecret
      });
      
      chrome.storage.local.set({ lingoflow_settings: merged }, () => {
        if (chrome.runtime.lastError) {
          console.error('LingoFlow: Force save failed', chrome.runtime.lastError);
        } else {
          console.log('LingoFlow: Force save succeeded');
        }
      });
      
      panelState.settingsDirty = false;
    });
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') forceSaveOnClose();
  });
  window.addEventListener('pagehide', forceSaveOnClose);
}

function markSettingsChanged() {
  setSettingsDirty(true);
  if (isSettingsAutoSaveEnabled()) {
    scheduleSettingsAutoSave();
  } else {
    clearTimeout(settingsAutoSaveTimer);
    setSettingsSaveState('unsaved');
  }
}

function isSettingsAutoSaveEnabled() {
  const autoSave = document.getElementById('popup-auto-save-settings');
  return autoSave ? autoSave.checked !== false : true;
}

function scheduleSettingsAutoSave() {
  clearTimeout(settingsAutoSaveTimer);
  if (!isSettingsAutoSaveEnabled()) {
    setSettingsSaveState(panelState.settingsDirty ? 'unsaved' : 'saved');
    return;
  }
  setSettingsSaveState('saving');
  settingsAutoSaveTimer = setTimeout(() => {
    persistPopupSettings({ closeOnSuccess: false, auto: true });
  }, 350);
}

const ENGINE_SELECT_META = {
  microsoft:   { label: 'Microsoft Translator', description: '需 Azure Key · 企业级' },
  siliconflow: { label: '硅基流动 AI',           description: '需 Key · 有免费模型' },
  gemini:      { label: 'Gemini AI',            description: '需 Key · 有免费层' },
  bailian:     { label: '阿里百炼（通义千问）',   description: '需 Key · 有免费额度' },
  deepseek:    { label: 'DeepSeek AI',          description: '需 Key · 高质量低价' },
  youdao:      { label: '有道翻译',              description: '需 Key · 国内稳定' },
  youdaollm:   { label: '有道大模型',            description: '需 Key · AI 翻译' },
  baidu:       { label: '百度翻译',              description: '需 Key · 国内稳定' },
  baidullm:    { label: '百度大模型',            description: '需 Key · 高质量' },
  custom:      { label: '自定义 (OpenAI 兼容)',   description: '需 Key · 填自有端点' }
};

const ENGINE_SELECT_API_REQUIRED = new Set([
  'microsoft',
  'siliconflow',
  'gemini',
  'deepseek',
  'youdao',
  'youdaollm',
  'baidu',
  'baidullm'
]);

function engineRequiresApi(value) {
  return ENGINE_SELECT_API_REQUIRED.has(value);
}

function createEngineBadge(text, type) {
  const badge = document.createElement('span');
  badge.className = `engine-select-badge engine-select-badge-${type}`;
  badge.textContent = text;
  if (type === 'api') badge.title = 'Requires API key';
  return badge;
}

function renderEngineBadges(host, value, description) {
  if (!host) return;
  host.textContent = '';
  const hasDescription = !!description;
  const hasApi = engineRequiresApi(value);
  host.hidden = !hasDescription && !hasApi;
  if (!hasDescription && !hasApi) return;

  if (hasDescription) {
    host.appendChild(createEngineBadge(description, 'desc'));
  }
  if (hasApi) {
    host.appendChild(createEngineBadge('API', 'api'));
  }
}

function getOrCreateEngineTriggerBadgeHost() {
  const trigger = document.getElementById('engine-select-trigger');
  if (!trigger) return null;
  let host = document.getElementById('engine-select-badges');
  if (host) return host;

  host = document.createElement('span');
  host.id = 'engine-select-badges';
  host.className = 'engine-select-badges';
  const chevron = trigger.querySelector('.engine-select-chevron');
  trigger.insertBefore(host, chevron || null);
  return host;
}

function getOrCreateEngineOptionBadgeHost(option) {
  if (!option) return null;
  let host = option.querySelector('.engine-select-option-badges');
  if (host) return host;

  host = document.createElement('span');
  host.className = 'engine-select-option-badges';
  const text = option.querySelector(':scope > span');
  if (text) {
    text.appendChild(host);
  }
  return host;
}

function initEngineSelect() {
  const nativeSelect = document.getElementById('popup-translation-engine');
  const customSelect = document.getElementById('engine-select');
  const trigger = document.getElementById('engine-select-trigger');
  const menu = document.getElementById('engine-select-menu');
  if (!nativeSelect || !customSelect || !trigger || !menu) return;

  trigger.addEventListener('click', () => {
    setEngineSelectOpen(!customSelect.classList.contains('open'));
  });

  menu.querySelectorAll('[data-engine-value]').forEach(option => {
    option.addEventListener('click', () => {
      const value = option.getAttribute('data-engine-value') || 'siliconflow';
      nativeSelect.value = value;
      nativeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      setEngineSelectOpen(false);
    });
  });

  document.addEventListener('click', (event) => {
    if (!customSelect.contains(event.target)) {
      setEngineSelectOpen(false);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      setEngineSelectOpen(false);
    }
  });

  syncEngineSelect(nativeSelect.value || 'siliconflow');
}

// 同步读 chrome.storage 的自定义模型缓存（用 chrome.storage.local.get 是异步的，
// 但 chrome.storage.session 没有，所以我们要么在 popup 打开时把 storage 拍平成同步 cache）。
function getCustomModelFromUI(key) {
  if (typeof window.__customModelCache !== 'object') return '';
  return window.__customModelCache[key] || '';
}

function refreshCustomModelCache(cb) {
  chrome.storage.local.get(['lingoflow_settings'], (res) => {
    const s = (res && res.lingoflow_settings) || {};
    window.__customModelCache = {
      siliconflow: s.siliconflowModelCustom || '',
      bailian: s.bailianModelCustom || '',
      gemini: s.geminiModelCustom || '',
      deepseek: s.deepseekModelCustom || '',
      youdaollm: s.youdaoLLMModelCustom || ''
    };
    if (typeof cb === 'function') cb();
  });
}

function setEngineSelectOpen(open) {
  const customSelect = document.getElementById('engine-select');
  const trigger = document.getElementById('engine-select-trigger');
  const menu = document.getElementById('engine-select-menu');
  if (!customSelect || !trigger || !menu) return;

  if (open) {
    closePanelCustomSelects();
    setSiliconFlowModelSelectOpen(false);
  }
  customSelect.classList.toggle('open', open);
  trigger.setAttribute('aria-expanded', String(open));
  menu.hidden = !open;
}

function getEngineSelectLabel(value) {
  const nativeSelect = document.getElementById('popup-translation-engine');
  const nativeOption = nativeSelect && nativeSelect.querySelector(`option[value="${value}"]`);
  const meta = ENGINE_SELECT_META[value] || ENGINE_SELECT_META.google;
  return (nativeOption && nativeOption.textContent.trim()) || meta.label;
}

function syncEngineSelect(value) {
  const currentValue = value || 'siliconflow';
  const label = document.getElementById('engine-select-label');
  const desc = document.getElementById('engine-select-desc');
  const meta = ENGINE_SELECT_META[currentValue] || ENGINE_SELECT_META.siliconflow;

  if (label) label.textContent = getEngineSelectLabel(currentValue);
  if (desc) {
    desc.textContent = meta.description;
    desc.hidden = true;
  }
  renderEngineBadges(getOrCreateEngineTriggerBadgeHost(), currentValue, meta.description);

  document.querySelectorAll('[data-engine-value]').forEach(option => {
    const selected = option.getAttribute('data-engine-value') === currentValue;
    const optionValue = option.getAttribute('data-engine-value') || 'siliconflow';
    const optionLabel = option.querySelector('strong');
    const optionDesc = option.querySelector('small');
    const optionMeta = ENGINE_SELECT_META[optionValue] || ENGINE_SELECT_META.siliconflow;

    option.setAttribute('aria-selected', String(selected));
    if (optionLabel) optionLabel.textContent = getEngineSelectLabel(optionValue);
    if (optionDesc) optionDesc.hidden = true;
    renderEngineBadges(getOrCreateEngineOptionBadgeHost(option), optionValue, optionMeta.description);
  });
}

function initPanelCustomSelects() {
  document.querySelectorAll('select.panel-select').forEach(select => {
    if (select.id === 'popup-translation-engine') return;
    if (select.id === 'popup-siliconflow-model') return;
    if (select.id === 'popup-bailian-model') return;
    if (select.dataset.customSelectReady === 'true') return;

    select.dataset.customSelectReady = 'true';
    select.classList.add('native-select-hidden');

    const customSelect = document.createElement('div');
    customSelect.className = 'panel-custom-select';
    customSelect.dataset.selectFor = select.id || '';

    const trigger = document.createElement('button');
    trigger.className = 'panel-custom-select-trigger';
    trigger.type = 'button';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');

    const label = document.createElement('span');
    label.className = 'panel-custom-select-label';

    const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chevron.setAttribute('class', 'panel-custom-select-chevron');
    chevron.setAttribute('width', '16');
    chevron.setAttribute('height', '16');
    chevron.setAttribute('viewBox', '0 0 24 24');
    chevron.setAttribute('fill', 'none');
    chevron.setAttribute('stroke', 'currentColor');
    chevron.setAttribute('stroke-width', '2');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'm6 9 6 6 6-6');
    chevron.appendChild(path);

    trigger.append(label, chevron);

    const menu = document.createElement('div');
    menu.className = 'panel-custom-select-menu';
    menu.setAttribute('role', 'listbox');
    menu.hidden = true;

    customSelect.append(trigger, menu);
    select.insertAdjacentElement('afterend', customSelect);

    trigger.addEventListener('click', () => {
      // 底层 select 被禁用时（例如「跟随 YouTube」下的字号），自定义下拉也不能展开
      if (select.disabled) return;
      setPanelCustomSelectOpen(customSelect, !customSelect.classList.contains('open'));
    });

    select.addEventListener('change', () => {
      refreshPanelCustomSelect(select);
    });

    refreshPanelCustomSelect(select);
  });

  document.addEventListener('click', (event) => {
    if (!event.target.closest('.panel-custom-select') && !event.target.closest('.engine-select') && !event.target.closest('.model-select')) {
      closePanelCustomSelects();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closePanelCustomSelects();
  });
}

function getPanelCustomSelect(select) {
  if (!select) return null;
  return select.nextElementSibling && select.nextElementSibling.classList.contains('panel-custom-select')
    ? select.nextElementSibling
    : null;
}

function refreshPanelCustomSelect(select) {
  const customSelect = getPanelCustomSelect(select);
  if (!select || !customSelect) return;

  const trigger = customSelect.querySelector('.panel-custom-select-trigger');
  const label = customSelect.querySelector('.panel-custom-select-label');
  const menu = customSelect.querySelector('.panel-custom-select-menu');
  if (!trigger || !label || !menu) return;

  // 自定义下拉是原生 select 的镜像，disabled 状态要同步过去
  // （注意：只给 trigger 降透明度，不要给整行加 opacity —— 那会创建层叠上下文，
  //   把展开的菜单压在下一行下面，看起来就像被遮挡/截断）
  const disabled = !!select.disabled;
  customSelect.classList.toggle('is-disabled', disabled);
  trigger.setAttribute('aria-disabled', String(disabled));
  if (disabled) {
    customSelect.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    menu.hidden = true;
  }

  const selectedOption = select.selectedOptions && select.selectedOptions[0];
  label.textContent = selectedOption ? selectedOption.textContent.trim() : '';
  menu.textContent = '';

  Array.from(select.options).forEach(option => {
    const item = document.createElement('button');
    item.className = 'panel-custom-select-option';
    item.type = 'button';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(option.value === select.value));
    item.textContent = option.textContent.trim();
    item.addEventListener('click', () => {
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      setPanelCustomSelectOpen(customSelect, false);
    });
    menu.appendChild(item);
  });

  trigger.setAttribute('aria-expanded', String(customSelect.classList.contains('open')));
}

function setPanelCustomSelectOpen(customSelect, open) {
  if (!customSelect) return;
  if (open) setEngineSelectOpen(false);
  if (open) { setSiliconFlowModelSelectOpen(false); setBailianModelSelectOpen(false); }
  closePanelCustomSelects(customSelect);

  const trigger = customSelect.querySelector('.panel-custom-select-trigger');
  const menu = customSelect.querySelector('.panel-custom-select-menu');
  if (!trigger || !menu) return;

  customSelect.classList.toggle('open', open);
  trigger.setAttribute('aria-expanded', String(open));
  menu.hidden = !open;
}

function closePanelCustomSelects(except = null) {
  document.querySelectorAll('.panel-custom-select.open').forEach(customSelect => {
    if (customSelect === except) return;
    const trigger = customSelect.querySelector('.panel-custom-select-trigger');
    const menu = customSelect.querySelector('.panel-custom-select-menu');
    customSelect.classList.remove('open');
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    if (menu) menu.hidden = true;
  });
}

function syncPanelCustomSelects() {
  document.querySelectorAll('select.panel-select[data-custom-select-ready="true"]').forEach(select => {
    refreshPanelCustomSelect(select);
  });
}

function populateModelSelect(selectId) {
  const select = document.getElementById(selectId);
  if (!select) return;
  select.textContent = '';
  SILICONFLOW_MODELS.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.name;
    select.appendChild(opt);
  });
}

function getSiliconFlowModelMeta(value) {
  return SILICONFLOW_MODELS.find(model => model.id === value) || SILICONFLOW_MODELS[0];
}

/**
 * 模型显示名获取器：model.name 为 sentinel '__custom__' 时走 i18n key 'model_custom_option'；
 * 否则原样返回（模型 id 都是英文，保留不做翻译）。
 */
function getModelDisplayName(model) {
  if (!model) return '';
  if (model.name === '__custom__') return getMessage('model_custom_option') || 'Custom';
  return model.name;
}

function getSiliconFlowModelDescription(model) {
  const lang = document.getElementById('popup-ui-language')?.value || 'auto';
  if (lang === 'en') return model.descEn || model.descZh || '';
  return model.descZh || model.descEn || '';
}

function getModelBadgeText(type) {
  // 无 badge 类型（如自定义模型）→ 返回空串，调用方据此不渲染角标
  if (!type) return '';
  // 'custom' 为中性紫色「手动 / Manual」badge；'free' 绿；'paid' 红
  if (type === 'custom') return getMessage('custom_model_badge') || '手动';
  return getMessage(type === 'paid' ? 'paid' : 'free');
}

function initSiliconFlowModelSelect() {
  const nativeSelect = document.getElementById('popup-siliconflow-model');
  const customSelect = document.getElementById('siliconflow-model-select');
  const trigger = document.getElementById('siliconflow-model-trigger');
  const menu = document.getElementById('siliconflow-model-menu');
  if (!nativeSelect || !customSelect || !trigger || !menu) return;

  trigger.addEventListener('click', () => {
    setSiliconFlowModelSelectOpen(!customSelect.classList.contains('open'));
  });

  nativeSelect.addEventListener('change', () => {
    syncSiliconFlowModelSelect(nativeSelect.value || 'tencent/Hunyuan-MT-7B');
  });

  document.addEventListener('click', (event) => {
    if (!customSelect.contains(event.target)) {
      setSiliconFlowModelSelectOpen(false);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      setSiliconFlowModelSelectOpen(false);
    }
  });

  syncSiliconFlowModelSelect(nativeSelect.value || 'tencent/Hunyuan-MT-7B');
}

function setSiliconFlowModelSelectOpen(open) {
  const customSelect = document.getElementById('siliconflow-model-select');
  const trigger = document.getElementById('siliconflow-model-trigger');
  const menu = document.getElementById('siliconflow-model-menu');
  if (!customSelect || !trigger || !menu) return;

  if (open) {
    setEngineSelectOpen(false);
    setBailianModelSelectOpen(false);
    closePanelCustomSelects();
  }

  customSelect.classList.toggle('open', open);
  trigger.setAttribute('aria-expanded', String(open));
  menu.hidden = !open;
}

function syncSiliconFlowModelSelect(value) {
  const nativeSelect = document.getElementById('popup-siliconflow-model');
  const menu = document.getElementById('siliconflow-model-menu');
  const label = document.getElementById('siliconflow-model-label');
  const badge = document.getElementById('siliconflow-model-badge');
  const desc = document.getElementById('siliconflow-model-desc');
  if (!nativeSelect || !menu || !label || !badge || !desc) return;

  const currentValue = value || nativeSelect.value || 'tencent/Hunyuan-MT-7B';
  const currentModel = getSiliconFlowModelMeta(currentValue);
  if (currentValue === '__custom__') {
    // 从 storage 同步拿自定义值
    chrome.storage.local.get(['lingoflow_settings'], (res) => {
      const v = (res.lingoflow_settings && res.lingoflow_settings.siliconflowModelCustom) || '';
      const labelText = getMessage('model_custom_label') || 'Custom';
      label.textContent = v ? `${labelText}: ${v}` : labelText;
      desc.textContent = getMessage('model_custom_desc') || 'Type a model name below';
      // 自定义模型不显示免费/付费标（用户填的模型可能免费也可能付费）
      badge.textContent = '';
      badge.hidden = true;
    });
  } else {
    label.textContent = getModelDisplayName(currentModel);
    desc.textContent = getSiliconFlowModelDescription(currentModel);
    badge.textContent = getModelBadgeText(currentModel.badge);
    badge.className = `model-select-badge model-select-badge-${currentModel.badge === 'paid' ? 'paid' : (currentModel.badge === 'custom' ? 'custom' : 'free')}`;
    badge.hidden = !currentModel.badge;
  }
  menu.textContent = '';

  let lastBadgeType = null;

  SILICONFLOW_MODELS.forEach((model) => {
    // 分隔线只在「免费 ⇄ 付费」之间插入；无 badge 的项（自定义）不插线、也不参与分组
    if (model.badge && lastBadgeType !== null && model.badge !== lastBadgeType) {
      const separator = document.createElement('div');
      separator.className = 'model-select-separator';
      separator.setAttribute('role', 'separator');
      const separatorText = document.createElement('span');
      separatorText.textContent = model.badge === 'paid' ? getMessage('paid_models') : getMessage('free_models');
      separator.appendChild(separatorText);
      menu.appendChild(separator);
    }
    if (model.badge) lastBadgeType = model.badge;

    const option = document.createElement('button');
    option.className = 'model-select-option';
    option.type = 'button';
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(model.id === currentValue));
    option.dataset.modelValue = model.id;

    const text = document.createElement('span');
    text.className = 'model-select-option-text';

    const top = document.createElement('span');
    top.className = 'model-select-title-row';

    const title = document.createElement('strong');
    title.textContent = getModelDisplayName(model);

    const optionBadge = document.createElement('span');
    optionBadge.className = `model-select-badge model-select-badge-${model.badge === 'paid' ? 'paid' : (model.badge === 'custom' ? 'custom' : 'free')}`;
    optionBadge.textContent = getModelBadgeText(model.badge);
    if (!model.badge) optionBadge.hidden = true; // 自定义项不显示角标

    const optionDesc = document.createElement('small');
    optionDesc.textContent = getSiliconFlowModelDescription(model);

    const check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    check.setAttribute('class', 'model-select-check');
    check.setAttribute('width', '16');
    check.setAttribute('height', '16');
    check.setAttribute('viewBox', '0 0 24 24');
    check.setAttribute('fill', 'none');
    check.setAttribute('stroke', 'currentColor');
    check.setAttribute('stroke-width', '2.4');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M20 6 9 17l-5-5');
    check.appendChild(path);

    top.append(title, optionBadge);
    text.append(top, optionDesc);
    option.append(text, check);

    option.addEventListener('click', () => {
      if (model.id === '__custom__') {
        // 选中 Custom：直接切到 __custom__，由 initModelCustomRowToggles 负责显示下方内联 input
        nativeSelect.value = '__custom__';
        nativeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        // 自动 focus 到内联 input
        setTimeout(() => {
          const inp = document.getElementById('popup-siliconflow-model-custom-input');
          if (inp) { try { inp.focus(); inp.select(); } catch (_) {} }
        }, 30);
      } else {
        nativeSelect.value = model.id;
        nativeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      setSiliconFlowModelSelectOpen(false);
    });

    menu.appendChild(option);
  });
}

function populateBailianModelSelect(selectId) {
  const select = document.getElementById(selectId);
  if (!select) return;
  select.textContent = '';
  BAILIAN_MODELS.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.name;
    select.appendChild(opt);
  });
}

function getBailianModelMeta(value) {
  return BAILIAN_MODELS.find(model => model.id === value) || BAILIAN_MODELS[0];
}

function getBailianModelDescription(model) {
  const lang = document.getElementById('popup-ui-language')?.value || 'auto';
  if (lang === 'en') return model.descEn || model.descZh || '';
  return model.descZh || model.descEn || '';
}

function initBailianModelSelect() {
  const nativeSelect = document.getElementById('popup-bailian-model');
  const trigger = document.getElementById('bailian-model-trigger');
  const menu = document.getElementById('bailian-model-menu');
  if (!nativeSelect || !trigger || !menu) return;

  populateBailianModelSelect('popup-bailian-model');

  trigger.addEventListener('click', () => {
    setBailianModelSelectOpen(!document.getElementById('bailian-model-select').classList.contains('open'));
  });

  nativeSelect.addEventListener('change', () => {
    syncBailianModelSelect(nativeSelect.value || 'qwen3.7-plus');
  });

  document.addEventListener('click', (event) => {
    const customSelect = document.getElementById('bailian-model-select');
    if (customSelect && !customSelect.contains(event.target)) {
      setBailianModelSelectOpen(false);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setBailianModelSelectOpen(false);
  });

  syncBailianModelSelect(nativeSelect.value || 'qwen3.7-plus');
}

function setBailianModelSelectOpen(open) {
  const customSelect = document.getElementById('bailian-model-select');
  const trigger = document.getElementById('bailian-model-trigger');
  const menu = document.getElementById('bailian-model-menu');
  if (!customSelect || !trigger || !menu) return;
  if (open) {
    setEngineSelectOpen(false);
    setSiliconFlowModelSelectOpen(false);
    closePanelCustomSelects();
  }
  customSelect.classList.toggle('open', open);
  trigger.setAttribute('aria-expanded', String(open));
  menu.hidden = !open;
}

function syncBailianModelSelect(value) {
  const nativeSelect = document.getElementById('popup-bailian-model');
  const menu = document.getElementById('bailian-model-menu');
  const label = document.getElementById('bailian-model-label');
  const badge = document.getElementById('bailian-model-badge');
  const desc = document.getElementById('bailian-model-desc');
  if (!nativeSelect || !menu || !label || !badge || !desc) return;

  const currentValue = value || nativeSelect.value || 'qwen3.7-plus';
  const currentModel = getBailianModelMeta(currentValue);
  if (currentValue === '__custom__') {
    chrome.storage.local.get(['lingoflow_settings'], (res) => {
      const v = (res.lingoflow_settings && res.lingoflow_settings.bailianModelCustom) || '';
      const labelText = getMessage('model_custom_label') || 'Custom';
      label.textContent = v ? `${labelText}: ${v}` : labelText;
      desc.textContent = getMessage('model_custom_desc') || 'Type a model name below';
      // 自定义模型不显示任何角标（免费/付费/手动都不标）
      badge.textContent = '';
      badge.hidden = true;
    });
  } else {
    label.textContent = getModelDisplayName(currentModel);
    desc.textContent = getBailianModelDescription(currentModel);
    badge.textContent = getModelBadgeText(currentModel.badge);
    badge.className = `model-select-badge model-select-badge-${currentModel.badge === 'paid' ? 'paid' : (currentModel.badge === 'custom' ? 'custom' : 'free')}`;
    badge.hidden = !currentModel.badge;
  }
  menu.textContent = '';

  let lastBadgeType = null;

  BAILIAN_MODELS.forEach((model) => {
    // 分隔线只在「免费 ⇄ 付费」之间插入；无 badge 的项（自定义）不插线、也不参与分组
    if (model.badge && lastBadgeType !== null && model.badge !== lastBadgeType) {
      const separator = document.createElement('div');
      separator.className = 'model-select-separator';
      separator.setAttribute('role', 'separator');
      const separatorText = document.createElement('span');
      separatorText.textContent = model.badge === 'paid' ? getMessage('paid_models') : getMessage('free_models');
      separator.appendChild(separatorText);
      menu.appendChild(separator);
    }
    if (model.badge) lastBadgeType = model.badge;

    const option = document.createElement('button');
    option.className = 'model-select-option';
    option.type = 'button';
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(model.id === currentValue));
    option.dataset.modelValue = model.id;

    const text = document.createElement('span');
    text.className = 'model-select-option-text';

    const top = document.createElement('span');
    top.className = 'model-select-title-row';

    const title = document.createElement('strong');
    title.textContent = getModelDisplayName(model);

    const optionBadge = document.createElement('span');
    optionBadge.className = `model-select-badge model-select-badge-${model.badge === 'paid' ? 'paid' : (model.badge === 'custom' ? 'custom' : 'free')}`;
    optionBadge.textContent = getModelBadgeText(model.badge);
    if (!model.badge) optionBadge.hidden = true; // 自定义项不显示角标

    const optionDesc = document.createElement('small');
    optionDesc.textContent = getBailianModelDescription(model);

    const check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    check.setAttribute('class', 'model-select-check');
    check.setAttribute('width', '16');
    check.setAttribute('height', '16');
    check.setAttribute('viewBox', '0 0 24 24');
    check.setAttribute('fill', 'none');
    check.setAttribute('stroke', 'currentColor');
    check.setAttribute('stroke-width', '2.4');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M20 6 9 17l-5-5');
    check.appendChild(path);

    top.append(title, optionBadge);
    text.append(top, optionDesc);
    option.append(text, check);

    option.addEventListener('click', () => {
      if (model.id === '__custom__') {
        nativeSelect.value = '__custom__';
        nativeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        setTimeout(() => {
          const inp = document.getElementById('popup-bailian-model-custom-input');
          if (inp) { try { inp.focus(); inp.select(); } catch (_) {} }
        }, 30);
      } else {
        nativeSelect.value = model.id;
        nativeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      }
      setBailianModelSelectOpen(false);
    });

    menu.appendChild(option);
  });
}

function populateGeminiModelSelect(selectId) {
  const select = document.getElementById(selectId);
  if (!select) return;
  select.textContent = '';
  GEMINI_MODELS.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.name;
    select.appendChild(opt);
  });
}

function populateYoudaoLLMModelSelect(selectId) {
  const select = document.getElementById(selectId);
  if (!select) return;
  select.textContent = '';

  let currentGroup = null;
  YOUDAO_LLM_MODELS.forEach((m, i) => {
    // Insert group separator <optgroup>
    if (m.group !== currentGroup) {
      currentGroup = m.group;
      const og = document.createElement('optgroup');
      og.label = currentGroup;
      // Append remaining models of this group as options
      for (let j = i; j < YOUDAO_LLM_MODELS.length && YOUDAO_LLM_MODELS[j].group === currentGroup; j++) {
        const mm = YOUDAO_LLM_MODELS[j];
        const opt = document.createElement('option');
        opt.value = mm.id;
        opt.textContent = mm.name + (mm.descZh ? '  ' + mm.descZh : '');
        og.appendChild(opt);
      }
      select.appendChild(og);
    }
  });
}

function toggleApiKeyRow(show) {
  const row = document.getElementById('popup-api-key-row');
  if (row) row.hidden = !show;
}

function toggleModelRow(show) {
  const row = document.getElementById('popup-model-row');
  if (row) row.hidden = !show;
}

function toggleMicrosoftRow(show) {
  const keyRow = document.getElementById('popup-microsoft-key-row');
  if (keyRow) keyRow.hidden = !show;
}

function toggleGeminiRows(show) {
  const keyRow = document.getElementById('popup-gemini-key-row');
  const modelRow = document.getElementById('popup-gemini-model-row');
  if (keyRow) keyRow.hidden = !show;
  if (modelRow) modelRow.hidden = !show;
}

function toggleYoudaoRows(show) {
  const keyRow = document.getElementById('popup-youdao-key-row');
  const secretRow = document.getElementById('popup-youdao-secret-row');
  const modelRow = document.getElementById('popup-youdao-llm-model-row');
  if (keyRow) keyRow.hidden = !show;
  if (secretRow) secretRow.hidden = !show;
  if (modelRow) modelRow.hidden = !show;
}

function toggleDeepSeekRows(show) {
  const keyRow = document.getElementById('popup-deepseek-key-row');
  const modelRow = document.getElementById('popup-deepseek-model-row');
  if (keyRow) keyRow.hidden = !show;
  if (modelRow) modelRow.hidden = !show;
}

function toggleBailianRows(show) {
  const keyRow = document.getElementById('popup-bailian-key-row');
  const hostRow = document.getElementById('popup-bailian-host-row');
  const modelRow = document.getElementById('popup-bailian-model-row');
  if (keyRow) keyRow.hidden = !show;
  if (hostRow) hostRow.hidden = !show;
  if (modelRow) modelRow.hidden = !show;
}

function toggleBaiduRows(show) {
  const appIdRow = document.getElementById('popup-baidu-app-id-row');
  const secretKeyRow = document.getElementById('popup-baidu-secret-key-row');
  if (appIdRow) appIdRow.hidden = !show;
  if (secretKeyRow) secretKeyRow.hidden = !show;
}

function toggleBaiduLLMRows(show) {
  const akRow = document.getElementById('popup-baidullm-ak-row');
  if (akRow) akRow.hidden = !show;
}

function toggleCustomRows(show) {
  const keyRow = document.getElementById('popup-custom-key-row');
  const hostRow = document.getElementById('popup-custom-host-row');
  const modelRow = document.getElementById('popup-custom-model-row');
  if (keyRow) keyRow.hidden = !show;
  if (hostRow) hostRow.hidden = !show;
  if (modelRow) modelRow.hidden = !show;
}

// YouTube 字幕：把历史设置迁移成「字幕内容」
//   旧：ytSubsContent / ytSubsMode / ytSubsLayout / ytSubsDisplayMode / ytSubsDual
function migrateYtSubsContent(settings) {
  const s = settings || {};
  if (s.ytSubsContent === 'dual' || s.ytSubsContent === 'translation' || s.ytSubsContent === 'off') {
    return s.ytSubsContent;
  }
  if (s.ytSubsMode === 'translation') return 'translation';
  if (s.ytSubsMode === 'off') return 'off';
  if (s.ytSubsMode === 'merged') return 'dual';

  if (s.ytSubsLayout === 'takeover-translation') return 'translation';
  if (s.ytSubsLayout === 'takeover-source') return 'off';
  if (s.ytSubsLayout === 'takeover-dual' || s.ytSubsLayout === 'avoid') return 'dual';

  const disp = s.ytSubsDisplayMode || (s.ytSubsDual === false ? 'translation' : 'dual');
  if (disp === 'translation') return 'translation';
  if (disp === 'source') return 'off';
  return 'dual';
}

// 旧「译文位置 上/下」→ 新「垂直位置 低/中/高」
function migrateYtSubsOffset(settings) {
  const s = settings || {};
  if (s.ytSubsOffset === 'low' || s.ytSubsOffset === 'mid' || s.ytSubsOffset === 'high') {
    return s.ytSubsOffset;
  }
  if (s.ytSubsTranslationPos === 'above') return 'high';
  return 'mid';
}

// 联动规则：只有「关闭」时把样式/字号置灰；其余情况都可调
// （「跟随 YouTube」已移除，字号不再有"由 YouTube 决定"的情况）
function syncYtSubsRowState() {
  const contentSel = document.getElementById('popup-yt-subs-content');
  const styleSel = document.getElementById('popup-yt-subs-style');
  const fontSel = document.getElementById('popup-yt-subs-font-size');
  if (!contentSel && !styleSel) return;

  const off = contentSel ? contentSel.value === 'off' : false;

  if (styleSel) styleSel.disabled = off;
  if (fontSel) fontSel.disabled = off;

  // 这两项是自定义下拉的镜像控件，必须同步 disabled 与视觉
  ['popup-yt-subs-style', 'popup-yt-subs-font-size'].forEach((id) => {
    const sel = document.getElementById(id);
    if (sel && sel.dataset && sel.dataset.customSelectReady === 'true'
      && typeof refreshPanelCustomSelect === 'function') {
      refreshPanelCustomSelect(sel);
    }
  });
}

function applyPopupSettings(settings) {
  const translationEngine = document.getElementById('popup-translation-engine');
  const apiKeyInput = document.getElementById('popup-siliconflow-key');
  const modelSelect = document.getElementById('popup-siliconflow-model');
  const microsoftKeyInput = document.getElementById('popup-microsoft-key');
  const geminiKeyInput = document.getElementById('popup-gemini-key');
  const geminiModelSelect = document.getElementById('popup-gemini-model');
  const translateTo = document.getElementById('popup-translate-to');
  const uiLanguage = document.getElementById('popup-ui-language');
  const autoSaveSettings = document.getElementById('popup-auto-save-settings');
  const existingBilingualStrategy = document.getElementById('popup-existing-bilingual-strategy');
  const historyLimit = document.getElementById('popup-history-limit');
  const theme = settings.theme || 'light';
  applyPopupTheme(theme);

  if (translationEngine) {
    translationEngine.value = settings.translationEngine || 'siliconflow';
    const fallbackEngine = document.getElementById('popup-fallback-engine');
    if (fallbackEngine) fallbackEngine.value = settings.fallbackEngine || '';
    const isSF = translationEngine.value === 'siliconflow';
    const isMS = translationEngine.value === 'microsoft';
    const isGemini = translationEngine.value === 'gemini';
    const isYoudao = translationEngine.value === 'youdao' || translationEngine.value === 'youdaollm';
    const isDeepSeek = translationEngine.value === 'deepseek';
    const isBaidu = translationEngine.value === 'baidu';
    const isBaiduLLM = translationEngine.value === 'baidullm';
    const isBailian = translationEngine.value === 'bailian';
    const isCustom = translationEngine.value === 'custom';
    toggleApiKeyRow(isSF);
    toggleModelRow(isSF);
    toggleMicrosoftRow(isMS);
    toggleGeminiRows(isGemini);
    toggleYoudaoRows(isYoudao);
    toggleDeepSeekRows(isDeepSeek);
    toggleBaiduRows(isBaidu);
    if (isBaiduLLM) {
      document.getElementById('popup-baidu-app-id-row').hidden = false;
    }
    toggleBaiduLLMRows(isBaiduLLM);
    toggleBailianRows(isBailian);
    toggleCustomRows(isCustom);
    syncEngineSelect(translationEngine.value);
  }
  if (apiKeyInput) apiKeyInput.value = settings.siliconflowApiKey || '';
  if (modelSelect) {
    modelSelect.value = settings.siliconflowModel || 'tencent/Hunyuan-MT-7B';
    if (!modelSelect.value) modelSelect.value = 'tencent/Hunyuan-MT-7B';
    syncSiliconFlowModelSelect(modelSelect.value);
  }
  const bailianKeyInput = document.getElementById('popup-bailian-key');
  if (bailianKeyInput) bailianKeyInput.value = settings.bailianApiKey || '';
  const bailianHostInput = document.getElementById('popup-bailian-host');
  if (bailianHostInput) bailianHostInput.value = settings.bailianApiHost || '';
  const bailianModelSelect = document.getElementById('popup-bailian-model');
  if (bailianModelSelect) {
    bailianModelSelect.value = settings.bailianModel || 'qwen3.7-plus';
    if (!bailianModelSelect.value) bailianModelSelect.value = 'qwen3.7-plus';
    syncBailianModelSelect(bailianModelSelect.value);
  }
  if (microsoftKeyInput) microsoftKeyInput.value = settings.microsoftApiKey || '';
  if (geminiKeyInput) geminiKeyInput.value = settings.geminiApiKey || '';
  if (geminiModelSelect) {
    geminiModelSelect.value = settings.geminiModel || 'gemini-3.1-flash-lite';
    if (!geminiModelSelect.value) geminiModelSelect.value = 'gemini-3.1-flash-lite';
  }
  const deepseekKeyInput = document.getElementById('popup-deepseek-key');
  if (deepseekKeyInput) deepseekKeyInput.value = settings.deepseekApiKey || '';
  const deepseekModelSelect = document.getElementById('popup-deepseek-model');
  if (deepseekModelSelect) {
    deepseekModelSelect.value = settings.deepseekModel || 'deepseek-flash';
    if (!deepseekModelSelect.value) deepseekModelSelect.value = 'deepseek-flash';
  }

  const baiduAppIdInput = document.getElementById('popup-baidu-app-id');
  if (baiduAppIdInput) baiduAppIdInput.value = settings.baiduAppId || '';
  const baiduSecretKeyInput = document.getElementById('popup-baidu-secret-key');
  if (baiduSecretKeyInput) baiduSecretKeyInput.value = settings.baiduSecretKey || '';
  const baiduLLMAkInput = document.getElementById('popup-baidullm-ak');
  if (baiduLLMAkInput) baiduLLMAkInput.value = settings.baiduLLMApiKey || '';

  const customKeyInput = document.getElementById('popup-custom-key');
  if (customKeyInput) customKeyInput.value = settings.customApiKey || '';
  const customHostInput = document.getElementById('popup-custom-host');
  if (customHostInput) customHostInput.value = settings.customApiHost || '';
  const customModelInput = document.getElementById('popup-custom-model');
  if (customModelInput) customModelInput.value = settings.customModel || '';

  const youdaoAppKeyInput = document.getElementById('popup-youdao-app-key');
  if (youdaoAppKeyInput) youdaoAppKeyInput.value = settings.youdaoAppKey || '';
  const youdaoAppSecretInput = document.getElementById('popup-youdao-app-secret');
  if (youdaoAppSecretInput) youdaoAppSecretInput.value = settings.youdaoAppSecret || '';
  const youdaoLLMModelSelect = document.getElementById('popup-youdao-llm-model');
  if (youdaoLLMModelSelect) {
    youdaoLLMModelSelect.value = settings.youdaoLLMModel || '3';
    if (!youdaoLLMModelSelect.value) youdaoLLMModelSelect.value = '3';
  }
  if (translateTo) translateTo.value = settings.targetLanguage || 'zh';
  if (uiLanguage) uiLanguage.value = settings.uiLanguage || 'auto';
  const selectionTranslation = document.getElementById('popup-selection-translation');
  if (selectionTranslation) selectionTranslation.checked = settings.selectionTranslation !== false;
  const hoverParagraphTranslation = document.getElementById('popup-hover-paragraph-translation');
  if (hoverParagraphTranslation) hoverParagraphTranslation.checked = settings.hoverParagraphTranslation === true;

  if (autoSaveSettings) autoSaveSettings.checked = settings.autoSaveSettings !== false;
  if (existingBilingualStrategy) existingBilingualStrategy.value = settings.existingBilingualStrategy || 'skip';
  if (historyLimit) historyLimit.value = String(settings.historyLimit || 50);
  const translationColor = document.getElementById('popup-translation-color');
  if (translationColor) translationColor.value = settings.translationColor || 'inherit';
  const incognitoMode = document.getElementById('popup-incognito-mode');
  if (incognitoMode) incognitoMode.checked = settings.incognitoMode === true;
  const dictionarySource = document.getElementById('popup-dictionary-source');
  if (dictionarySource) dictionarySource.value = settings.dictionarySource || 'offline';

  const ytSubsEnabled = document.getElementById('popup-yt-subs-enabled');
  if (ytSubsEnabled) ytSubsEnabled.checked = settings.ytSubsEnabled === true;
  const ytSubsContent = document.getElementById('popup-yt-subs-content');
  if (ytSubsContent) ytSubsContent.value = migrateYtSubsContent(settings);
  const ytSubsOffset = document.getElementById('popup-yt-subs-offset');
  if (ytSubsOffset) ytSubsOffset.value = migrateYtSubsOffset(settings);
  const ytSubsSourceLang = document.getElementById('popup-yt-subs-source-lang');
  if (ytSubsSourceLang) ytSubsSourceLang.value = settings.ytSubsSourceLang || 'auto';
  const ytSubsStyle = document.getElementById('popup-yt-subs-style');
  if (ytSubsStyle) {
    // 「跟随 YouTube」已下线 → 旧值 native / 未知值一律回落到 classic
    // 「极简」已下线（无描边看不清）→ 旧值 / 未知值统一回落到 classic
    ytSubsStyle.value = settings.ytSubsStyle === 'box' ? 'box' : 'classic';
  }
  const ytSubsFontSize = document.getElementById('popup-yt-subs-font-size');
  if (ytSubsFontSize) ytSubsFontSize.value = String(settings.ytSubsFontSize || 22);
  syncYtSubsRowState();

  updateIncognitoBanner(settings.incognitoMode === true);

  document.querySelectorAll('[data-popup-theme]').forEach(button => {
    button.classList.toggle('active', button.getAttribute('data-popup-theme') === theme);
  });
  const toolbarPosition = settings.toolbarPosition || 'above';
  document.querySelectorAll('[data-position]').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-position') === toolbarPosition);
  });
  syncPanelCustomSelects();
  syncSiliconFlowModelSelect(modelSelect?.value || 'tencent/Hunyuan-MT-7B');
  updateSettingsFooter();
}

function applyPopupTheme(theme) {
  const normalizedTheme = theme === 'dark' ? 'dark' : 'light';
  if (document.body) {
    document.body.setAttribute('data-theme', normalizedTheme);
  }
}

function getPopupSettingsFromUI() {
  return {
    translationEngine: document.getElementById('popup-translation-engine')?.value || 'siliconflow',
    fallbackEngine: document.getElementById('popup-fallback-engine')?.value || '',
    siliconflowApiKey: document.getElementById('popup-siliconflow-key')?.value || '',
    siliconflowModel: document.getElementById('popup-siliconflow-model')?.value || 'tencent/Hunyuan-MT-7B',
    siliconflowModelCustom: getCustomModelFromUI('siliconflowModelCustom') || (window.__customModelCache && window.__customModelCache.siliconflow) || '',
    bailianApiKey: document.getElementById('popup-bailian-key')?.value || '',
    bailianApiHost: document.getElementById('popup-bailian-host')?.value || '',
    bailianModel: document.getElementById('popup-bailian-model')?.value || 'qwen3.7-plus',
    bailianModelCustom: getCustomModelFromUI('bailianModelCustom') || (window.__customModelCache && window.__customModelCache.bailian) || '',
    microsoftApiKey: document.getElementById('popup-microsoft-key')?.value || '',
    geminiApiKey: document.getElementById('popup-gemini-key')?.value || '',
    geminiModel: document.getElementById('popup-gemini-model')?.value || 'gemini-3.1-flash-lite',
    geminiModelCustom: getCustomModelFromUI('geminiModelCustom') || (window.__customModelCache && window.__customModelCache.gemini) || '',
    deepseekApiKey: document.getElementById('popup-deepseek-key')?.value || '',
    deepseekModel: document.getElementById('popup-deepseek-model')?.value || 'deepseek-flash',
    deepseekModelCustom: getCustomModelFromUI('deepseekModelCustom') || (window.__customModelCache && window.__customModelCache.deepseek) || '',
    baiduAppId: document.getElementById('popup-baidu-app-id')?.value || '',
    baiduSecretKey: document.getElementById('popup-baidu-secret-key')?.value || '',
    baiduLLMApiKey: document.getElementById('popup-baidullm-ak')?.value || '',
    customApiKey: document.getElementById('popup-custom-key')?.value || '',
    customApiHost: document.getElementById('popup-custom-host')?.value || '',
    customModel: document.getElementById('popup-custom-model')?.value || '',
    youdaoAppKey: document.getElementById('popup-youdao-app-key')?.value || '',
    youdaoAppSecret: document.getElementById('popup-youdao-app-secret')?.value || '',
    youdaoLLMModel: document.getElementById('popup-youdao-llm-model')?.value || '3',
    youdaoLLMModelCustom: getCustomModelFromUI('youdaoLLMModelCustom') || (window.__customModelCache && window.__customModelCache.youdaollm) || '',
    targetLanguage: document.getElementById('popup-translate-to')?.value || 'zh',
    uiLanguage: document.getElementById('popup-ui-language')?.value || 'auto',
    theme: document.querySelector('[data-popup-theme].active')?.getAttribute('data-popup-theme') || 'light',
    selectionTranslation: document.getElementById('popup-selection-translation')?.checked !== false,
    hoverParagraphTranslation: document.getElementById('popup-hover-paragraph-translation')?.checked === true,

    autoSaveSettings: document.getElementById('popup-auto-save-settings')?.checked !== false,
    toolbarPosition: document.querySelector('[data-position].active')?.getAttribute('data-position') || 'above',
    existingBilingualStrategy: document.getElementById('popup-existing-bilingual-strategy')?.value || 'skip',
    historyLimit: parseInt(document.getElementById('popup-history-limit')?.value, 10) || 50,
    incognitoMode: document.getElementById('popup-incognito-mode')?.checked === true,
    translationColor: document.getElementById('popup-translation-color')?.value || 'inherit',
    dictionarySource: document.getElementById('popup-dictionary-source')?.value || 'offline',
    ytSubsEnabled: document.getElementById('popup-yt-subs-enabled')?.checked === true,
    ytSubsContent: document.getElementById('popup-yt-subs-content')?.value || 'dual',
    ytSubsOffset: document.getElementById('popup-yt-subs-offset')?.value || 'mid',
    ytSubsSourceLang: document.getElementById('popup-yt-subs-source-lang')?.value || 'auto',
    ytSubsStyle: document.getElementById('popup-yt-subs-style')?.value || 'classic',
    ytSubsFontSize: parseInt(document.getElementById('popup-yt-subs-font-size')?.value, 10) || 22,
    // 旧字段保留，供老版本脚本回读（新脚本只用上面的键）
    ytSubsDual: (document.getElementById('popup-yt-subs-content')?.value || 'dual') === 'dual',
    ytSubsDisplayMode: (document.getElementById('popup-yt-subs-content')?.value || 'dual') === 'translation' ? 'translation' : 'dual'
  };
}

function savePopupSettings() {
  persistPopupSettings({ closeOnSuccess: true, auto: false });
}

function persistPopupSettings(options = {}) {
  const closeOnSuccess = options.closeOnSuccess !== false;
  const isAuto = !!options.auto;
  const settings = getPopupSettingsFromUI();
  
  console.log('LingoFlow: Persisting settings', {
    translationEngine: settings.translationEngine,
    isAuto: isAuto
  });
  
  setSettingsSaveState('saving');
  chrome.runtime.sendMessage({ action: 'update_settings', settings }, (response) => {
    if (chrome.runtime.lastError) {
      console.error('LingoFlow: Error sending message to background', chrome.runtime.lastError);
      setSettingsSaveState('failed');
      showStatus(getMessage('error_cannot_access'), 'error');
      return;
    }
    
    if (!response || !response.success) {
      console.error('LingoFlow: Background script reported failure', response);
      setSettingsSaveState('failed');
      showStatus(getMessage('error_cannot_access'), 'error');
      return;
    }

    panelState.savedSettings = cloneSettings(settings);
    setSettingsDirty(false);
    setSettingsSaveState('saved');
    // Mirror UI language to localStorage so pages opened in their own tab
    // (setup guide, support) can pick up the popup's language choice on next load.
    try {
      localStorage.setItem('lingoflow_ui_lang', settings.uiLanguage || 'auto');
    } catch (e) {}
    if (typeof setLanguage === 'function') {
      Promise.resolve(setLanguage(settings.uiLanguage || 'auto')).then(() => {
        syncEngineSelect(document.getElementById('popup-translation-engine')?.value || 'google');
        syncSiliconFlowModelSelect(document.getElementById('popup-siliconflow-model')?.value || 'tencent/Hunyuan-MT-7B');
        syncPanelCustomSelects();
        updateSettingsFooter();
      });
    }
    showStatus(getMessage(isAuto ? 'settings_auto_saved' : 'settings_saved'), 'success');
    if (closeOnSuccess) closePanels();
  });
}

function setSettingsDirty(isDirty) {
  panelState.settingsDirty = isDirty;
  updateSettingsFooter();
}

function setSettingsSaveState(state) {
  panelState.settingsSaveState = state || 'saved';
  updateSettingsFooter();
}

function updateSettingsFooter() {
  const footer = document.querySelector('.settings-panel-footer');
  const saveButton = document.getElementById('popup-settings-save');
  const cancelButton = document.getElementById('popup-settings-cancel');
  const status = document.getElementById('popup-settings-save-status');
  const autoSave = isSettingsAutoSaveEnabled();

  if (footer) footer.classList.toggle('settings-footer-auto', autoSave);

  if (saveButton) {
    saveButton.hidden = autoSave;
    saveButton.disabled = !panelState.settingsDirty || panelState.settingsSaveState === 'saving';
    saveButton.textContent = getMessage('save_settings');
  }

  if (cancelButton) {
    cancelButton.disabled = false;
    cancelButton.textContent = getMessage(autoSave ? 'done' : 'cancel');
  }

  if (status) {
    status.hidden = !autoSave;
    status.textContent = getSettingsSaveStatusText();
    status.dataset.state = panelState.settingsSaveState || 'saved';
  }
}

function getSettingsSaveStatusText() {
  if (panelState.settingsSaveState === 'saving') return getMessage('settings_saving');
  if (panelState.settingsSaveState === 'failed') return getMessage('settings_save_failed');
  if (panelState.settingsDirty) return getMessage('settings_unsaved');
  return getMessage('settings_auto_saved');
}

function cloneSettings(settings) {
  return JSON.parse(JSON.stringify(settings));
}

function getDefaultSettings(overrides = {}) {
  return {
    translationEngine: 'siliconflow',
    fallbackEngine: '',
    siliconflowApiKey: '',
    siliconflowModel: 'tencent/Hunyuan-MT-7B',
    siliconflowModelCustom: '',
    bailianApiKey: '',
    bailianApiHost: 'https://ws-qs3nf4dw21t7cnw9.cn-beijing.maas.aliyuncs.com',
    bailianModel: 'qwen3.7-plus',
    bailianModelCustom: '',
    customApiKey: '',
    customApiHost: 'https://api.openai.com',
    customModel: 'gpt-4o-mini',
    microsoftApiKey: '',
    geminiApiKey: '',
    geminiModel: 'gemini-3.1-flash-lite',
    geminiModelCustom: '',
    deepseekApiKey: '',
    deepseekModel: 'deepseek-flash',
    deepseekModelCustom: '',
    youdaoAppKey: '',
    youdaoAppSecret: '',
    youdaoLLMModel: '3',
    youdaoLLMModelCustom: '',
    baiduAppId: '',
    baiduSecretKey: '',
    baiduLLMApiKey: '',
    targetLanguage: 'zh',
    uiLanguage: 'auto',
    theme: 'light',
    autoSaveSettings: true,
    hoverParagraphTranslation: false,
    ytSubsEnabled: false,
    ytSubsContent: 'dual',
    ytSubsOffset: 'mid',
    ytSubsSourceLang: 'auto',
    ytSubsStyle: 'classic',
    ytSubsFontSize: 22,
    // 兼容旧键（不再写入 UI，但保留默认值避免老数据被清空）
    ytSubsDual: true,
    ytSubsDisplayMode: 'dual',
    ytSubsRenderMode: 'takeover',
    toolbarPosition: 'above',
    existingBilingualStrategy: 'skip',
    historyLimit: 50,
    incognitoMode: false,
    translationColor: 'inherit',
    activeMode: null,
    ...overrides
  };
}

// Pre-fill hidden API key inputs with saved values.
// This is critical: when popup opens, only the active engine's inputs are visible.
// Hidden inputs still hold their values in DOM, but on fresh popup load they are empty.
// If force-save fires before settings panel is opened, it would read empty strings
// from hidden inputs and overwrite storage. This function prevents that.
function prefillHiddenInputs(settings) {
  // 设置面板已移到独立整页，popup 里没有这些输入框 → 直接跳过
  if (!document.getElementById('popup-siliconflow-key')) return;
  const fields = [
    { id: 'popup-siliconflow-key', key: 'siliconflowApiKey' },
    { id: 'popup-siliconflow-model', key: 'siliconflowModel' },
    { id: 'popup-bailian-key', key: 'bailianApiKey' },
    { id: 'popup-bailian-host', key: 'bailianApiHost' },
    { id: 'popup-bailian-model', key: 'bailianModel' },
    { id: 'popup-microsoft-key', key: 'microsoftApiKey' },
    { id: 'popup-gemini-key', key: 'geminiApiKey' },
    { id: 'popup-gemini-model', key: 'geminiModel' },
    { id: 'popup-deepseek-key', key: 'deepseekApiKey' },
    { id: 'popup-deepseek-model', key: 'deepseekModel' },
    { id: 'popup-baidu-app-id', key: 'baiduAppId' },
    { id: 'popup-baidu-secret-key', key: 'baiduSecretKey' },
    { id: 'popup-baidullm-ak', key: 'baiduLLMApiKey' },
    { id: 'popup-custom-key', key: 'customApiKey' },
    { id: 'popup-custom-host', key: 'customApiHost' },
    { id: 'popup-custom-model', key: 'customModel' },
    { id: 'popup-youdao-app-key', key: 'youdaoAppKey' },
    { id: 'popup-youdao-app-secret', key: 'youdaoAppSecret' },
    { id: 'popup-youdao-llm-model', key: 'youdaoLLMModel' }
  ];
  // 模型自定义字段没有 DOM 元素（storage-only），同步到缓存供 getPopupSettingsFromUI 取
  if (settings && typeof window === 'object') {
    window.__customModelCache = {
      siliconflow: settings.siliconflowModelCustom || '',
      bailian: settings.bailianModelCustom || '',
      gemini: settings.geminiModelCustom || '',
      deepseek: settings.deepseekModelCustom || '',
      youdaollm: settings.youdaoLLMModelCustom || ''
    };
  }
  fields.forEach(({ id, key }) => {
    const el = document.getElementById(id);
    if (el && settings[key] !== undefined) {
      if (el.type === 'checkbox') {
        el.checked = !!settings[key];
      } else {
        el.value = settings[key] || '';
      }
    }
  });
}

function renderHistoryPanel() {
  const list = document.getElementById('history-list');
  const empty = document.getElementById('history-empty');
  const clearButton = document.getElementById('history-clear-btn');
  if (!list || !empty) return;

  const items = panelState.history.filter(item => matchesPanelQuery(item, panelState.historyQuery));
  if (clearButton) {
    clearButton.disabled = !panelState.historyEnabled || panelState.history.length === 0;
  }
  updateIncognitoBanner(!panelState.historyEnabled);

  list.textContent = '';
  empty.hidden = items.length > 0;
  list.hidden = items.length === 0;

  if (!panelState.historyEnabled && items.length === 0) {
    const title = empty.querySelector('strong');
    const hint = empty.querySelector('span');
    if (title) title.textContent = getMessage('history_incognito_title');
    if (hint) hint.textContent = getMessage('history_incognito_hint');
  } else if (items.length === 0) {
    const title = empty.querySelector('strong');
    const hint = empty.querySelector('span');
    if (title) title.textContent = getMessage('no_history');
    if (hint) hint.textContent = getMessage('history_hint');
  }

  items.forEach(item => {
    list.appendChild(createPanelItem(item, {
      type: 'history',
      meta: formatDateTime(item.createdAt),
      onDelete: () => deleteHistoryItem(item.id)
    }));
  });
}

function renderVocabularyPanel() {
  const list = document.getElementById('vocabulary-list');
  const empty = document.getElementById('vocabulary-empty');
  if (!list || !empty) return;

  const items = panelState.vocabulary
    .filter(item => panelState.vocabularyFilter === 'all' || item.type === panelState.vocabularyFilter)
    .filter(item => matchesPanelQuery(item, panelState.vocabularyQuery));

  list.textContent = '';
  empty.hidden = items.length > 0;
  list.hidden = items.length === 0;

  const count = document.getElementById('vocab-count');
  if (count) count.textContent = String(panelState.vocabulary.length);

  items.forEach(item => {
    list.appendChild(createPanelItem(item, {
      type: 'vocabulary',
      badge: getVocabularyTypeLabel(item.type),
      meta: formatDate(item.createdAt),
      onDelete: () => deleteVocabularyItem(item.id)
    }));
  });
}

function createPanelItem(item, options) {
  const row = document.createElement('article');
  row.className = 'panel-item';

  const top = document.createElement('div');
  top.className = 'panel-item-top';

  const text = document.createElement('div');
  text.className = 'panel-item-text';
  text.textContent = item.text || '';
  top.appendChild(text);

  if (options.badge) {
    const badge = document.createElement('span');
    badge.className = 'panel-badge';
    badge.textContent = options.badge;
    top.appendChild(badge);
  }

  const translation = document.createElement('div');
  translation.className = 'panel-item-translation';
  translation.textContent = getPanelTranslationText(item);

  const meta = document.createElement('div');
  meta.className = 'panel-item-meta';

  const source = document.createElement('span');
  source.textContent = getSourceLabel(item.sourceUrl);
  source.title = item.sourceUrl || '';
  meta.appendChild(source);

  const date = document.createElement('span');
  date.textContent = options.meta || '';
  meta.appendChild(date);

  const actions = document.createElement('div');
  actions.className = 'panel-item-actions';

  const copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.className = 'panel-mini-btn';
  copyButton.textContent = getMessage('copy') || 'Copy';
  copyButton.addEventListener('click', () => copyPanelText(item));
  actions.appendChild(copyButton);

  const deleteButton = document.createElement('button');
  deleteButton.type = 'button';
  deleteButton.className = 'panel-mini-btn danger';
  deleteButton.textContent = getMessage('delete') || 'Delete';
  deleteButton.addEventListener('click', () => {
    const onConfirm = options.onDelete;
    if (typeof onConfirm !== 'function') return;
    // Show a full-width confirm banner below the row (instead of squeezing into the meta line)
    if (row.querySelector('.panel-item-confirm')) return;
    let reverted = false;
    const revert = () => {
      if (reverted) return;
      reverted = true;
      const b = row.querySelector('.panel-item-confirm');
      if (b) b.remove();
    };

    const confirmBanner = document.createElement('div');
    confirmBanner.className = 'panel-item-confirm';
    const ask = document.createElement('span');
    ask.className = 'panel-item-confirm-text';
    ask.textContent = getMessage('delete_confirm') || 'Delete?';
    const yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'panel-mini-btn danger solid';
    yes.textContent = getMessage('delete') || 'Delete';
    yes.addEventListener('click', () => { reverted = true; confirmBanner.remove(); onConfirm(); });
    const no = document.createElement('button');
    no.type = 'button';
    no.className = 'panel-mini-btn cancel';
    no.textContent = getMessage('cancel') || 'Cancel';
    no.addEventListener('click', revert);

    confirmBanner.appendChild(ask);
    confirmBanner.appendChild(yes);
    confirmBanner.appendChild(no);
    row.appendChild(confirmBanner);
    setTimeout(revert, 5000);
  });
  actions.appendChild(deleteButton);

  meta.appendChild(actions);
  row.appendChild(top);
  if (translation.textContent) row.appendChild(translation);
  row.appendChild(meta);
  return row;
}

function getPanelTranslationText(item) {
  if (item.dictionary && Array.isArray(item.dictionary.meanings) && item.dictionary.meanings.length) {
    const first = item.dictionary.meanings[0];
    const pos = first.partOfSpeech ? `${first.partOfSpeech}. ` : '';
    return `${pos}${first.definition || item.dictionary.translation || item.translation || ''}`.trim();
  }
  if (item.dictionary && item.dictionary.translation) return item.dictionary.translation;
  return item.translation || '';
}

function matchesPanelQuery(item, query) {
  if (!query) return true;
  const dictionaryText = item.dictionary
    ? `${item.dictionary.translation || ''} ${(item.dictionary.meanings || []).map(item => item.definition || '').join(' ')}`
    : '';
  const paragraphText = Array.isArray(item.paragraphs)
    ? item.paragraphs.map(part => `${part.text || ''} ${part.translation || ''}`).join(' ')
    : '';
  const text = `${item.text || ''} ${item.translation || ''} ${paragraphText} ${dictionaryText} ${item.sourceUrl || ''}`.toLowerCase();
  return text.includes(query);
}

function deleteHistoryItem(id) {
  chrome.runtime.sendMessage({ action: 'delete_history_item', id }, (response) => {
    if (response && response.success) {
      panelState.history = panelState.history.filter(item => item.id !== id);
      renderHistoryPanel();
    }
  });
}

function deleteVocabularyItem(id) {
  chrome.runtime.sendMessage({ action: 'delete_vocabulary_item', id }, (response) => {
    if (response && response.success) {
      panelState.vocabulary = panelState.vocabulary.filter(item => item.id !== id);
      renderVocabularyPanel();
    }
  });
}

function exportVocabularyFile(format) {
  chrome.runtime.sendMessage({ action: 'export_vocabulary', format }, (response) => {
    if (response && response.data) {
      downloadFile(response.data, `lingoflow_vocabulary.${format}`, format === 'csv' ? 'text/csv' : 'application/json');
    }
  });
}

function downloadFile(content, filename, contentType) {
  const blob = new Blob([content], { type: contentType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

async function copyPanelText(item) {
  const text = Array.isArray(item.paragraphs) && item.paragraphs.length
    ? [
        item.paragraphs.map(part => part.text || '').filter(Boolean).join('\n\n'),
        item.paragraphs.map(part => part.translation || '').filter(Boolean).join('\n\n')
      ].filter(Boolean).join('\n\n')
    : [item.text, item.translation].filter(Boolean).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    showStatus(getMessage('copied'), 'success');
  } catch (error) {
    showStatus(getMessage('error_cannot_access'), 'error');
  }
}

function getVocabularyTypeLabel(type) {
  if (type === 'sentence') return getMessage('sentence') || 'Sentence';
  if (type === 'word') return getMessage('word') || 'Word';
  return type || '';
}

function getSourceLabel(url) {
  if (!url) return '';
  try {
    return new URL(url).hostname;
  } catch (error) {
    return '';
  }
}

function formatDateTime(timestamp) {
  if (!timestamp) return '';
  return new Date(timestamp).toLocaleString();
}

function formatDate(timestamp) {
  if (!timestamp) return '';
  return new Date(timestamp).toLocaleDateString();
}

// Check if URL is supported (content script can be injected)
function isSupportedUrl(url) {
  if (!url) return false;
  return !(
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('moz-extension://') ||
    url.startsWith('file://')
  );
}

// Send message to content script (with retry + explicit injection fallback)
function sendMessageToContent(message, callback, options = {}, retries = 2) {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (!tabs[0] || !tabs[0].id) {
      if (!options.silent) showStatus(getMessage('error_cannot_access'), 'error');
      return;
    }

    const url = tabs[0].url;
    if (!isSupportedUrl(url)) {
      if (!options.silent) showStatus(getMessage('error_cannot_access'), 'error');
      return;
    }

    const tabId = tabs[0].id;

    console.log('LingoFlow Popup: Sending message to tab', tabId, ', action:', message.action, ', retries left:', retries);

    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) {
        if (retries > 0) {
          // If we still have normal retries left, first try a quick retry
          setTimeout(() => sendMessageToContent(message, callback, options, retries - 1), 600);
          return;
        }
        if (options.silent) {
          if (callback) callback(null);
          return;
        }
        // All normal retries exhausted; try injecting content script explicitly as last resort.
        console.log('LingoFlow Popup: Attempting explicit content script injection for tab', tabId);
        injectContentScriptAndSend(tabId, message, callback, options);
        return;
      }
      console.log('LingoFlow Popup: Message sent successfully, response:', response);
      if (callback) callback(response);
    });
  });
}

// Fallback: inject content script then send message (with multi-attempt retry)
function injectContentScriptAndSend(tabId, message, callback, options = {}) {
  console.log('LingoFlow Popup: Attempting explicit content script injection for tab', tabId);
  chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ['js/i18n.js', 'js/content.js']
  }, () => {
    if (chrome.runtime.lastError) {
      console.error('LingoFlow Popup: Script injection failed:', chrome.runtime.lastError.message);

      // If file injection fails, try injecting a minimal inline script as last resort
      // This creates a bare-bones message handler that can respond to our actions
      console.log('LingoFlow Popup: Trying inline injection fallback...');
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: createInlineHandler,
        args: [message]
      }, (result2) => {
        if (chrome.runtime.lastError) {
          console.error('LingoFlow Popup: Inline injection also failed:', chrome.runtime.lastError.message);
          if (!options.silent) showStatus(getMessage('error_cannot_access'), 'error');
          if (callback) callback(null);
          return;
        }
        console.log('LingoFlow Popup: Inline handler injected successfully');
        if (!options.silent) showStatus(getMessage('ready'), 'success');
      });
      return;
    }

    console.log('LingoFlow Popup: Content script injected successfully');

    // Try sending message with progressive delays (content script needs init time)
    attemptSendAfterInjection(tabId, message, 3, callback, options);
  });
}

// Retry sending message after injection with backoff
function attemptSendAfterInjection(tabId, message, attemptsLeft, callback, options = {}) {
  const delay = [300, 600, 1000][3 - attemptsLeft] || 1000;
  setTimeout(() => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) {
        console.warn('LingoFlow Popup: Post-injection send failed, attempts left:', attemptsLeft - 1,
          '-', chrome.runtime.lastError.message);
        if (attemptsLeft > 1) {
          attemptSendAfterInjection(tabId, message, attemptsLeft - 1, callback, options);
          return;
        }
        console.error('LingoFlow Popup: All post-injection attempts exhausted');
        if (!options.silent) showStatus(getMessage('error_cannot_access'), 'error');
        if (callback) callback(null);
        return;
      }
      console.log('LingoFlow Popup: Message sent after injection, response:', response);
      if (!options.silent) showStatus(getMessage('ready'), 'success');
      if (callback) callback(response);
    });
  }, delay);
}

// Inline fallback handler: a minimal self-contained content script.
// This runs inside the page context and handles translate/bilingual actions directly
function createInlineHandler(initialMessage) {
  var existingBilingualStrategy = 'skip';
  var activeInlineMode = null;

  try {
    chrome.storage.local.get(['lingoflow_settings'], function(result) {
      if (result && result.lingoflow_settings) {
        existingBilingualStrategy = result.lingoflow_settings.existingBilingualStrategy || 'skip';
      }
    });

    chrome.storage.onChanged.addListener(function(changes, namespace) {
      if (namespace === 'local' && changes.lingoflow_settings) {
        existingBilingualStrategy = changes.lingoflow_settings.newValue.existingBilingualStrategy || 'skip';
      }
    });
  } catch (_) {}

  injectBilingualStyles();

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    try {
      if (request && request.action === 'get_page_state') {
        sendResponse({ received: true, mode: activeInlineMode });
        return true;
      }
      handleActionInline(request);
      sendResponse({ received: true, mode: activeInlineMode });
    } catch (err) {
      sendResponse({ received: false, error: err && err.message });
    }
    return true;
  });

  handleActionInline(initialMessage);

  function injectBilingualStyles() {
    if (document.getElementById('lingoflow-inline-styles')) return;
    var styleEl = document.createElement('style');
    styleEl.id = 'lingoflow-inline-styles';
    styleEl.textContent = [
      '.lingoflow-block{max-width:100%!important;min-width:0!important;width:auto!important;text-align:left;color:inherit;background:transparent;box-sizing:border-box!important;overflow-wrap:anywhere!important;word-break:break-word!important}',
      '.lingoflow-block-external{display:block;width:100%}',
      '.lingoflow-block-internal{display:block;margin:0;padding:0}',
      '.lingoflow-original,.lingoflow-translation{display:block;max-width:100%!important;min-width:0!important;width:auto!important;margin:0;padding:0;text-align:left;background:transparent;box-sizing:border-box!important;overflow-wrap:anywhere!important;word-break:break-word!important}',
      '.lingoflow-original{color:inherit;font:inherit;line-height:inherit}',
      '.lingoflow-original>:first-child{margin-top:0!important}',
      '.lingoflow-original>:last-child{margin-bottom:0!important}',
      '.lingoflow-translation{color:inherit;font:inherit;font-size:inherit;font-style:inherit;font-weight:inherit;letter-spacing:inherit;line-height:inherit;text-align:inherit;margin-top:.18em!important;max-height:none!important;overflow:visible!important;display:block!important}',
      '.lingoflow-translation-only{display:block;max-width:100%!important;min-width:0!important;width:auto!important;color:inherit;background:transparent;font:inherit;font-size:inherit;font-style:inherit;font-weight:inherit;letter-spacing:inherit;line-height:inherit;text-align:inherit;box-sizing:border-box!important;overflow-wrap:anywhere!important;word-break:break-word!important;overflow:visible!important}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(styleEl);
  }

  function normalizeText(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  function isFallback(text) {
    return !text || text.indexOf('[LingoFlow translation') === 0 || text.indexOf('[translation failed]') === 0;
  }

  function isContextInvalidated(text) {
    return !!text && text.indexOf('[LingoFlow context invalidated]') === 0;
  }

  function getErrorMessage(error) {
    if (!error) return '';
    if (typeof error === 'string') return error;
    if (error.message) return error.message;
    try {
      return JSON.stringify(error);
    } catch (_) {
      return String(error);
    }
  }

  function isContextInvalidatedError(error) {
    var message = getErrorMessage(error).toLowerCase();
    return message.indexOf('extension context invalidated') >= 0 ||
      message.indexOf('context invalidated') >= 0 ||
      message.indexOf('receiving end does not exist') >= 0 ||
      message.indexOf('message port closed') >= 0 ||
      message.indexOf('extension has been reloaded') >= 0;
  }

  function isChinese(text) {
    var cleaned = (text || '').replace(/[\s\d\p{P}\p{S}]/gu, '');
    if (cleaned.length < 5) return false;
    var cjk = 0;
    for (var i = 0; i < cleaned.length; i++) {
      if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(cleaned[i])) cjk++;
    }
    return cjk / cleaned.length >= 0.45;
  }

  function isAllCapsShortLabel(text) {
    var normalized = (text || '').replace(/\s+/g, ' ').trim();
    if (!normalized || normalized.length > 24) return false;
    var words = normalized.split(/\s+/);
    if (words.length > 3) return false;
    var cleaned = normalized.replace(/[^A-Za-z0-9+#.&/-]/g, '');
    if (!cleaned || cleaned.length < 2) return false;
    if (!/[A-Z]{2,}/.test(cleaned)) return false;
    if (/[a-z]/.test(cleaned)) return false;
    var letters = cleaned.replace(/[^A-Za-z]/g, '');
    return letters.length >= 2 && letters.length <= 12;
  }

  function shouldTranslateText(text) {
    var normalized = normalizeText(text);
    if (normalized.length < 3 || normalized.length > 2000) return false;
    if (/^\d+([.,:/-]\d+)*$/.test(normalized)) return false;
    if (!/[A-Za-z]{2,}/.test(normalized)) return false;
    if (isAllCapsShortLabel(normalized)) return false;
    if (/[A-Za-z]{2,}/.test(normalized) && /[\u4e00-\u9fff\u3400-\u4dbf]/.test(normalized)) return false;
    if (isChinese(normalized)) return false;
    return true;
  }

  function getTextStats(text) {
    var normalized = normalizeText(text);
    var content = normalized.replace(/[\s\d\p{P}\p{S}]/gu, '');
    var cjkCount = 0;
    var latinCount = 0;
    for (var i = 0; i < content.length; i++) {
      if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(content[i])) cjkCount++;
      if (/[A-Za-z]/.test(content[i])) latinCount++;
    }
    return {
      normalized: normalized,
      contentLength: content.length,
      cjkCount: cjkCount,
      latinCount: latinCount,
      cjkRatio: content.length ? cjkCount / content.length : 0
    };
  }

  function hasLatinText(text) {
    return getTextStats(text).latinCount >= 2;
  }

  function hasChineseText(text) {
    var stats = getTextStats(text);
    return stats.cjkCount >= 2 && stats.cjkRatio >= 0.3;
  }

  function getElementText(element) {
    if (!element) return '';
    return normalizeText(element.innerText || element.textContent || '');
  }

  function hasChineseSibling(container) {
    var siblings = [container.previousElementSibling, container.nextElementSibling].filter(Boolean);
    return siblings.some(function(sibling) {
      if (sibling.matches && sibling.matches('[data-lingoflow], .lingoflow-ui')) return false;
      return hasChineseText(getElementText(sibling));
    });
  }

  function hasBilingualChildren(scope) {
    if (!scope || scope === document.body || scope === document.documentElement) return false;
    var scopeText = getElementText(scope);
    if (scopeText.length > 700 || scope.children.length > 12) return false;
    var hasEnglishChild = false;
    var hasChineseChild = false;
    var children = Array.from(scope.children).filter(function(child) {
      return !(child.matches && child.matches('[data-lingoflow], .lingoflow-ui'));
    });
    for (var i = 0; i < children.length; i++) {
      var text = getElementText(children[i]);
      if (hasLatinText(text)) hasEnglishChild = true;
      if (hasChineseText(text)) hasChineseChild = true;
      if (hasEnglishChild && hasChineseChild) return true;
    }
    return false;
  }

  function hasBilingualDescendants(scope) {
    if (!scope || scope === document.body || scope === document.documentElement) return false;
    var scopeText = getElementText(scope);
    if (scopeText.length < 6 || scopeText.length > 700) return false;
    if (!hasLatinText(scopeText) || !hasChineseText(scopeText)) return false;
    var candidates = Array.from(scope.querySelectorAll('p, h1, h2, h3, h4, h5, h6, div, span, strong, b'));
    var hasEnglish = false;
    var hasChinese = false;
    var limit = Math.min(candidates.length, 30);
    for (var i = 0; i < limit; i++) {
      var candidate = candidates[i];
      if (candidate.matches && candidate.matches('[data-lingoflow], .lingoflow-ui')) continue;
      var text = getElementText(candidate);
      if (hasLatinText(text)) hasEnglish = true;
      if (hasChineseText(text)) hasChinese = true;
      if (hasEnglish && hasChinese) return true;
    }
    return false;
  }

  function hasBilingualAncestor(container) {
    var scope = container.parentElement;
    for (var depth = 0; scope && depth < 5; depth++, scope = scope.parentElement) {
      if (hasBilingualChildren(scope) || hasBilingualDescendants(scope)) return true;
    }
    return false;
  }

  function hasExistingTranslation(container) {
    if (existingBilingualStrategy === 'translate_english') return false;

    var text = getElementText(container);
    if (hasLatinText(text) && hasChineseText(text)) return true;
    if (hasChineseSibling(container)) return true;
    return hasBilingualAncestor(container);
  }

  function shouldSkipTextNode(node) {
    if (!node || node.nodeType !== Node.TEXT_NODE || !node.parentElement) return true;
    var skipTags = { SCRIPT:1, STYLE:1, CODE:1, PRE:1, TEXTAREA:1, INPUT:1, BUTTON:1, SVG:1, CANVAS:1, IFRAME:1, NOSCRIPT:1 };
    var element = node.parentElement;
    while (element) {
      if (skipTags[element.tagName]) return true;
      if (element.matches && element.matches('[data-lingoflow],[data-lingoflow-processed="true"],.lingoflow-ui')) return true;
      if (element.isContentEditable) return true;
      element = element.parentElement;
    }
    return !shouldTranslateText(node.textContent);
  }

  function isLeafDiv(element) {
    if (!element || element.tagName !== 'DIV') return false;
    var blockTags = { ADDRESS:1, ARTICLE:1, ASIDE:1, BLOCKQUOTE:1, DETAILS:1, DIALOG:1, DIV:1, DL:1, FIELDSET:1, FIGCAPTION:1, FIGURE:1, FOOTER:1, FORM:1, H1:1, H2:1, H3:1, H4:1, H5:1, H6:1, HEADER:1, HR:1, LI:1, MAIN:1, NAV:1, OL:1, P:1, PRE:1, SECTION:1, TABLE:1, UL:1 };
    for (var i = 0; i < element.children.length; i++) {
      if (blockTags[element.children[i].tagName]) return false;
    }
    return shouldTranslateText(element.textContent);
  }

  function isTranslationContainer(element) {
    if (!element || element === document.body || element === document.documentElement) return false;
    if (element.getAttribute('role') === 'heading') return true;
    var containers = { P:1, LI:1, H1:1, H2:1, H3:1, H4:1, H5:1, H6:1, BLOCKQUOTE:1, TD:1, TH:1, FIGCAPTION:1, DD:1, DT:1 };
    return !!containers[element.tagName] || isLeafDiv(element);
  }

  function findTextContainer(textNode) {
    var skipTags = { SCRIPT:1, STYLE:1, CODE:1, PRE:1, TEXTAREA:1, INPUT:1, BUTTON:1, SVG:1, CANVAS:1, IFRAME:1, NOSCRIPT:1 };
    var element = textNode.parentElement;
    while (element && element !== document.body && element !== document.documentElement) {
      if (skipTags[element.tagName]) return null;
      if (element.matches && element.matches('[data-lingoflow],[data-lingoflow-processed="true"],.lingoflow-ui')) return null;
      if (element.isContentEditable) return null;
      if (isTranslationContainer(element)) return element;
      element = element.parentElement;
    }
    return null;
  }

  function isNestedInDifferentContainer(textNode, container) {
    var element = textNode.parentElement;
    while (element && element !== container) {
      if (isTranslationContainer(element)) return true;
      element = element.parentElement;
    }
    return false;
  }

  function collectTranslationUnits() {
    var units = new Map();
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: function(node) {
        return shouldSkipTextNode(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      }
    });
    var node;
    while ((node = walker.nextNode())) {
      var container = findTextContainer(node);
      if (!container || container.dataset.lingoflowProcessed === 'true') continue;
      if (isNestedInDifferentContainer(node, container)) continue;
      if (hasExistingTranslation(container)) {
        continue;
      }
      var text = normalizeText(node.textContent);
      if (!shouldTranslateText(text)) continue;
      if (!units.has(container)) units.set(container, { container: container, textParts: [] });
      units.get(container).textParts.push(text);
    }
    return Array.from(units.values()).map(function(unit) {
      return { container: unit.container, text: normalizeText(unit.textParts.join(' ')) };
    }).filter(function(unit) {
      return shouldTranslateText(unit.text);
    });
  }

  function translate(text, cb) {
    chrome.runtime.sendMessage({ action: 'translate', text: text.substring(0, 2000), targetLang: 'zh-CN' }, function(resp) {
      if (chrome.runtime.lastError) {
        if (isContextInvalidatedError(chrome.runtime.lastError)) {
          cb('[LingoFlow context invalidated] ' + text);
          return;
        }
        cb('[LingoFlow translation failed] ' + text);
        return;
      }
      if (resp && resp.success && resp.translation) cb(resp.translation);
      else cb('[LingoFlow translation failed] ' + text);
    });
  }

  function createBlock(translation, mode) {
    var block = document.createElement('div');
    block.className = 'lingoflow-block lingoflow-block-' + mode;
    block.setAttribute('data-lingoflow', 'true');
    block.setAttribute('data-lingoflow-mode', mode);

    var original = document.createElement('div');
    original.className = 'lingoflow-original';
    original.setAttribute('data-lingoflow', 'true');

    var translated = document.createElement('div');
    translated.className = 'lingoflow-translation';
    translated.setAttribute('data-lingoflow', 'true');
    translated.textContent = translation;

    var fragment = document.createDocumentFragment();
    fragment.appendChild(original);
    fragment.appendChild(translated);
    block.appendChild(fragment);
    return block;
  }

  function createTranslationOnlyBlock(translation) {
    var block = document.createElement('div');
    block.className = 'lingoflow-translation-only';
    block.setAttribute('data-lingoflow', 'true');
    block.textContent = translation;
    return block;
  }

  function copyLayoutMargins(source, block) {
    var style = window.getComputedStyle(source);
    block.style.marginTop = style.marginTop;
    block.style.marginRight = style.marginRight;
    block.style.marginBottom = style.marginBottom;
    block.style.marginLeft = style.marginLeft;
    block.style.textAlign = style.textAlign;
    block.style.color = style.color;
    block.style.fontFamily = style.fontFamily;
    block.style.fontSize = style.fontSize;
    block.style.fontStyle = style.fontStyle;
    block.style.fontWeight = style.fontWeight;
    block.style.letterSpacing = style.letterSpacing;
    block.style.lineHeight = style.lineHeight;
  }

  function shouldRenderInside(container) {
    return ['LI', 'DIV', 'TD', 'TH', 'BLOCKQUOTE', 'DD', 'DT', 'FIGCAPTION'].indexOf(container.tagName) >= 0;
  }

  function renderExternal(container, translation) {
    if (!container || !container.parentNode) return false;
    var range = document.createRange();
    range.selectNode(container);
    var marker = document.createComment('lingoflow-bilingual-anchor');
    range.insertNode(marker);
    var block = createBlock(translation, 'external');
    var original = block.querySelector(':scope > .lingoflow-original');
    copyLayoutMargins(container, block);
    original.appendChild(container);
    marker.replaceWith(block);
    range.detach();
    return true;
  }

  function getInternalInsertionPoint(container) {
    if (container.tagName !== 'LI') return null;
    for (var i = 0; i < container.childNodes.length; i++) {
      var node = container.childNodes[i];
      if (node.nodeType === Node.ELEMENT_NODE && (node.tagName === 'UL' || node.tagName === 'OL')) return node;
    }
    return null;
  }

  function renderInternal(container, translation) {
    if (!container) return false;
    var block = createBlock(translation, 'internal');
    var original = block.querySelector(':scope > .lingoflow-original');
    var stopNode = getInternalInsertionPoint(container);
    var fragment = document.createDocumentFragment();
    while (container.firstChild && container.firstChild !== stopNode) {
      fragment.appendChild(container.firstChild);
    }
    if (!fragment.childNodes.length) return false;
    original.appendChild(fragment);
    container.insertBefore(block, stopNode);
    return true;
  }

  function renderTranslationUnit(container, translation) {
    return shouldRenderInside(container)
      ? renderInternal(container, translation)
      : renderExternal(container, translation);
  }

  function renderTranslationOnlyUnit(container, translation) {
    if (!container || !container.parentNode) return false;
    var range = document.createRange();
    range.selectNode(container);
    var marker = document.createComment('lingoflow-translation-anchor');
    range.insertNode(marker);
    var block = createTranslationOnlyBlock(translation);
    copyLayoutMargins(container, block);
    marker.replaceWith(block);
    range.detach();
    container.setAttribute('data-lingoflow-hidden', 'true');
    container.hidden = true;
    return true;
  }

  function restoreOriginal() {
    var x = window.scrollX, y = window.scrollY;
    document.querySelectorAll('.lingoflow-block[data-lingoflow="true"]').forEach(function(block) {
      var mode = block.getAttribute('data-lingoflow-mode');
      var original = block.querySelector(':scope > .lingoflow-original');
      var fragment = document.createDocumentFragment();
      while (original && original.firstChild) fragment.appendChild(original.firstChild);
      if (mode === 'internal') {
        block.parentNode.insertBefore(fragment, block);
        block.remove();
      } else {
        block.replaceWith(fragment);
      }
    });
    document.querySelectorAll('[data-lingoflow]').forEach(function(node) { node.remove(); });
    document.querySelectorAll('[data-lingoflow-hidden]').forEach(function(el) {
      el.hidden = false;
      el.removeAttribute('data-lingoflow-hidden');
    });
    document.querySelectorAll('[data-lingoflow-processed]').forEach(function(el) { el.removeAttribute('data-lingoflow-processed'); });
    window.scrollTo(x, y);
  }

  async function runTranslation(mode) {
    var units = collectTranslationUnits();
    var stoppedByInvalidContext = false;
    for (var i = 0; i < units.length && !stoppedByInvalidContext; i++) {
      var item = units[i];
      if (!item.container.isConnected || item.container.dataset.lingoflowProcessed === 'true') continue;
      item.container.setAttribute('data-lingoflow-processed', 'true');
      await new Promise(function(resolve) {
        translate(item.text, function(trans) {
          if (isContextInvalidated(trans)) {
            item.container.removeAttribute('data-lingoflow-processed');
            stoppedByInvalidContext = true;
            resolve();
            return;
          }
          if (isFallback(trans)) {
            item.container.removeAttribute('data-lingoflow-processed');
            resolve();
            return;
          }
          var rendered = mode === 'translation'
            ? renderTranslationOnlyUnit(item.container, trans)
            : renderTranslationUnit(item.container, trans);
          if (!rendered) {
            item.container.removeAttribute('data-lingoflow-processed');
          }
          resolve();
        });
      });
    }
  }

  async function enableBilingualMode() {
    return runTranslation('bilingual');
  }

  async function enableTranslationMode() {
    return runTranslation('translation');
  }

  function handleActionInline(msg) {
    if (!msg || !document || !document.body) return;
    if (msg.action === 'restore_original') {
      restoreOriginal();
      activeInlineMode = null;
    }
    if (msg.action === 'translate_page') {
      enableTranslationMode();
      activeInlineMode = 'translate';
    }
    if (msg.action === 'bilingual_mode') {
      enableBilingualMode();
      activeInlineMode = 'bilingual';
    }
  }
}
// Open vocabulary page
function openVocabularyPage() {
  chrome.tabs.create({
    url: chrome.runtime.getURL('pages/vocabulary.html')
  });
}

// Open history page
function openHistoryPage() {
  chrome.tabs.create({
    url: chrome.runtime.getURL('pages/history.html')
  });
}

// Open settings page（独立整页）
function openSettingsPage() {
  // manifest 里已配置 options_ui（open_in_tab）→ 走官方入口，和 chrome://extensions 的
  // 「扩展程序选项」是同一个页面；极端情况下回退到直接开标签页。
  try {
    if (chrome.runtime && typeof chrome.runtime.openOptionsPage === 'function') {
      chrome.runtime.openOptionsPage();
      return;
    }
  } catch (_) {}
  chrome.tabs.create({ url: chrome.runtime.getURL('pages/settings.html') });
}

// Update status
function updateStatus() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs[0]) {
      const url = tabs[0].url;

      // Check if page is supported
      if (!isSupportedUrl(url)) {
        showStatus(getMessage('page_not_supported'), 'warning');
      } else {
        showStatus(getMessage('ready'), 'success');
      }
    }
  });
}

// ======================== Backup & Restore (full data) ========================

function initBackup() {
  const exportBtn = document.getElementById('popup-export-data');
  const importBtn = document.getElementById('popup-import-data');
  if (exportBtn) exportBtn.addEventListener('click', exportAllData);
  if (importBtn) importBtn.addEventListener('click', triggerImportData);

  const importConfirm = document.getElementById('import-confirm');
  if (importConfirm) {
    const doBtn = importConfirm.querySelector('[data-confirm-action="do-import"]');
    const cancelBtn = importConfirm.querySelector('[data-confirm-cancel]');
    if (doBtn) doBtn.addEventListener('click', doImportData);
    if (cancelBtn) cancelBtn.addEventListener('click', hideImportConfirm);
  }
}

function exportAllData() {
  chrome.storage.local.get(
    ['lingoflow_settings', 'lingoflow_history', 'lingoflow_vocabulary'],
    (result) => {
      const payload = {
        app: 'LingoFlow',
        schemaVersion: 1,
        exportedAt: new Date().toISOString(),
        settings: result.lingoflow_settings || null,
        history: result.lingoflow_history || [],
        vocabulary: result.lingoflow_vocabulary || []
      };
      const json = JSON.stringify(payload, null, 2);
      const stamp = new Date().toISOString().slice(0, 10);
      const filename = 'lingoflow-backup-' + stamp + '.json';
      const url = 'data:application/json;charset=utf-8,' + encodeURIComponent(json);
      fallbackDownload(url, filename);
      showStatus(getMessage('export_success'), 'success');
    }
  );
}

let _importFileInput = null;
function triggerImportData() {
  if (!_importFileInput) {
    _importFileInput = document.createElement('input');
    _importFileInput.type = 'file';
    _importFileInput.accept = 'application/json,.json';
    _importFileInput.style.display = 'none';
    _importFileInput.addEventListener('change', onImportFileSelected);
    document.body.appendChild(_importFileInput);
  }
  _importFileInput.value = '';
  _importFileInput.click();
}

function onImportFileSelected(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    let parsed;
    try {
      parsed = JSON.parse(reader.result);
    } catch (_) {
      showStatus(getMessage('import_invalid'), 'error');
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      showStatus(getMessage('import_invalid'), 'error');
      return;
    }
    // Accept both wrapped shape {settings,history,vocabulary} and flat lingoflow_* shape
    const hasWrapped = ('settings' in parsed) || ('history' in parsed) || ('vocabulary' in parsed);
    const hasFlat = ('lingoflow_settings' in parsed) || ('lingoflow_history' in parsed) || ('lingoflow_vocabulary' in parsed);
    if (!hasWrapped && !hasFlat) {
      showStatus(getMessage('import_invalid'), 'error');
      return;
    }
    // Show inline confirm instead of native confirm()
    showImportConfirm(parsed);
  };
  reader.onerror = () => showStatus(getMessage('import_failed'), 'error');
  reader.readAsText(file);
}

// Inline import-overwrite confirm (replaces native confirm())
let _pendingImport = null;
let importConfirmTimer = null;
function showImportConfirm(parsed) {
  _pendingImport = parsed;
  const bar = document.getElementById('import-confirm');
  if (!bar) return;
  bar.hidden = false;
  clearTimeout(importConfirmTimer);
  importConfirmTimer = setTimeout(hideImportConfirm, 6000);
}
function hideImportConfirm() {
  clearTimeout(importConfirmTimer);
  const bar = document.getElementById('import-confirm');
  if (bar) bar.hidden = true;
}

function doImportData() {
  const parsed = _pendingImport;
  _pendingImport = null;
  hideImportConfirm();
  if (!parsed || typeof parsed !== 'object') return;

  const settings = parsed.settings !== undefined ? parsed.settings : parsed.lingoflow_settings;
  const history = parsed.history !== undefined ? parsed.history : parsed.lingoflow_history;
  const vocabulary = parsed.vocabulary !== undefined ? parsed.vocabulary : parsed.lingoflow_vocabulary;

  const toSet = {};
  if (settings !== undefined && settings !== null) toSet.lingoflow_settings = settings;
  if (Array.isArray(history)) toSet.lingoflow_history = history;
  if (Array.isArray(vocabulary)) toSet.lingoflow_vocabulary = vocabulary;

  chrome.storage.local.set(toSet, () => {
      if (chrome.runtime.lastError) {
        showStatus(getMessage('import_failed'), 'error');
        return;
      }
      chrome.storage.local.get(
        ['lingoflow_settings', 'lingoflow_history', 'lingoflow_vocabulary'],
        (res) => {
          const s = res.lingoflow_settings || {};
          panelState.history = (res.lingoflow_history || []).slice();
          panelState.vocabulary = (res.lingoflow_vocabulary || []).slice();
          panelState.savedSettings = cloneSettings(s);
          applyPopupSettings(s);
          if (typeof setLanguage === 'function') {
            Promise.resolve(setLanguage(s.uiLanguage || 'auto')).then(() => {
              syncEngineSelect(document.getElementById('popup-translation-engine')?.value || 'google');
              syncSiliconFlowModelSelect(document.getElementById('popup-siliconflow-model')?.value || 'tencent/Hunyuan-MT-7B');
              syncPanelCustomSelects();
              updateSettingsFooter();
            });
          }
          setSettingsDirty(false);
          const historyPanel = document.getElementById('history-panel');
          const vocabPanel = document.getElementById('vocabulary-panel');
          if (historyPanel && !historyPanel.hidden) renderHistoryPanel();
          if (vocabPanel && !vocabPanel.hidden) renderVocabularyPanel();
          showStatus(getMessage('import_success'), 'success');
        }
      );
    });
}

function fallbackDownload(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    if (a.parentNode) document.body.removeChild(a);
  }, 1000);
}

// Show status
function showStatus(text, type = 'success') {
  const statusElement = document.querySelector('.popup-status');
  if (!statusElement) return; // 独立设置页没有 popup 状态条
  const statusText = statusElement.querySelector('.status-text');
  const statusIndicator = statusElement.querySelector('.status-indicator');
  if (!statusText || !statusIndicator) return;

  statusText.textContent = text;

  // Update indicator color
  switch (type) {
    case 'success':
      statusIndicator.style.background = '#62a8ff';
      break;
    case 'warning':
      statusIndicator.style.background = '#f59e0b';
      break;
    case 'error':
      statusIndicator.style.background = '#ef4444';
      break;
  }
}
