/* reader-text-dom:start */
/* 纯文本偏移为 UTF-16，与 DOM Range 及 reader-content 的区间一致。 */
function getReaderTextNodes(container) {
  const result = [];
  function visit(node, offset) {
    if (node.nodeType === 3) {
      const text = node.nodeValue || "";
      if (text) result.push({ node, start: offset, end: offset + text.length });
      return offset + text.length;
    }
    if (node.nodeType !== 1 && node !== container) return offset;
    if (node.hasAttribute?.("data-reader-auxiliary")) return offset;
    const explicit = node.getAttribute?.("data-reader-text-start");
    if (explicit !== null && explicit !== undefined && /^\d+$/.test(explicit)) offset = Number(explicit);
    for (const child of node.childNodes || []) offset = visit(child, offset);
    return offset;
  }
  if (container) visit(container, 0);
  return result;
}
/* reader-text-dom:end */

const READER_PANEL_STATE_STORAGE_KEY = `${SITE_STORAGE_PREFIX}.readerPanels`;
const READER_SIDEBAR_CARD_KEYS = ["detail", "progress", "search", "chapters", "catalog"];
// 新文献默认只展开「信息」「处理」；检索、章节与图表按需打开。
const READER_SIDEBAR_CARD_DEFAULT = { detail: true, progress: true, search: false, chapters: false, catalog: false };

function normalizeReaderSidebarCards(value) {
  const source = value && typeof value === "object" ? value : {};
  const cards = {};
  for (const key of READER_SIDEBAR_CARD_KEYS) {
    const fallback = READER_SIDEBAR_CARD_DEFAULT[key] !== false;
    cards[key] = source[key] === undefined ? fallback : source[key] !== false;
  }
  return cards;
}

function normalizeReaderDocumentCards(value) {
  const source = value && typeof value === "object" ? value : {};
  const cards = {};
  for (const [documentId, entry] of Object.entries(source)) {
    if (typeof documentId === "string" && documentId && entry && typeof entry === "object") {
      cards[documentId] = normalizeReaderSidebarCards(entry);
    }
  }
  return cards;
}

function loadReaderPanelState() {
  try {
    const value = JSON.parse(localStorage.getItem(READER_PANEL_STATE_STORAGE_KEY)) || {};
    return {
      sidebarCollapsed: value.sidebarCollapsed === true,
      originalCollapsed: value.originalCollapsed === true,
      annotationCollapsed: value.annotationCollapsed === true,
      // 每次进入阅读页都从当前文献重新载入，不沿用上次页面会话的文献 id。
      activeDocumentId: "",
      documentCards: normalizeReaderDocumentCards(value.documentCards),
      sidebarCards: { ...READER_SIDEBAR_CARD_DEFAULT },
    };
  } catch {
    return {
      sidebarCollapsed: false,
      originalCollapsed: false,
      annotationCollapsed: false,
      activeDocumentId: "",
      documentCards: {},
      sidebarCards: { ...READER_SIDEBAR_CARD_DEFAULT },
    };
  }
}

let readerPanelState = loadReaderPanelState();

// 把当前文献的卡片状态写回 documentCards，再整体落盘。
function saveReaderPanelState() {
  const activeId = readerPanelState.activeDocumentId;
  if (activeId) {
    readerPanelState.documentCards = {
      ...readerPanelState.documentCards,
      [activeId]: { ...readerPanelState.sidebarCards },
    };
  }
  localStorage.setItem(READER_PANEL_STATE_STORAGE_KEY, JSON.stringify({
    sidebarCollapsed: readerPanelState.sidebarCollapsed,
    originalCollapsed: readerPanelState.originalCollapsed,
    annotationCollapsed: readerPanelState.annotationCollapsed,
    documentCards: readerPanelState.documentCards,
  }));
}

// 切换文献时载入该文献上次的卡片状态；没有记录的新文献使用默认值（信息 + 处理）。
function syncReaderSidebarDocument(documentId) {
  const id = typeof documentId === "string" ? documentId : "";
  if (readerPanelState.activeDocumentId === id) {
    return;
  }
  saveReaderPanelState();
  readerPanelState.activeDocumentId = id;
  const saved = id ? readerPanelState.documentCards[id] : null;
  readerPanelState.sidebarCards = saved
    ? normalizeReaderSidebarCards(saved)
    : { ...READER_SIDEBAR_CARD_DEFAULT };
  applyReaderSidebarCards();
  saveReaderPanelState();
}

// 顶部按钮的展开/收起状态与下方卡片显隐保持一致（按钮用 aria-expanded 表达状态）。
function applyReaderSidebarCards() {
  const cards = normalizeReaderSidebarCards(readerPanelState.sidebarCards);
  let expandedCount = 0;
  document.querySelectorAll("[data-reader-sidebar-card]").forEach((card) => {
    const key = card.dataset.readerSidebarCard;
    const expanded = cards[key] !== false;
    if (expanded) expandedCount += 1;
    card.hidden = !expanded;
    const button = document.querySelector(`[data-reader-sidebar-tab="${key}"]`);
    if (button) button.setAttribute("aria-expanded", String(expanded));
    // 图表目录卡片展开时才拉取目录。
    if (key === "catalog" && expanded && typeof syncReaderVisualCatalog === "function") {
      syncReaderVisualCatalog(getSelectedDocument());
    }
    // 章节目录同理：展开时才识别/拉取。
    if (key === "chapters" && expanded && typeof syncReaderOutline === "function") {
      syncReaderOutline(getSelectedDocument());
    }
  });
  const empty = document.querySelector("#reader-sidebar-cards-empty");
  if (empty) empty.hidden = expandedCount > 0;
}

function setReaderSidebarCardExpanded(key, expanded) {
  if (!READER_SIDEBAR_CARD_KEYS.includes(key)) {
    return;
  }
  readerPanelState.sidebarCards = normalizeReaderSidebarCards(readerPanelState.sidebarCards);
  readerPanelState.sidebarCards[key] = Boolean(expanded);
  saveReaderPanelState();
  applyReaderSidebarCards();
}

function toggleReaderSidebarCard(key) {
  if (!READER_SIDEBAR_CARD_KEYS.includes(key)) {
    return;
  }
  const cards = normalizeReaderSidebarCards(readerPanelState.sidebarCards);
  setReaderSidebarCardExpanded(key, !cards[key]);
}

// 单栏最小宽度；三栏布局窄于该值时不参与拖动。
const READER_COLUMN_MIN_WIDTH = 160;
const READER_COLUMN_KEYBOARD_STEP = 16;

function normalizeReaderColumnWidths(value) {
  const source = value && typeof value === "object" ? value : {};
  const original = Number(source.original);
  const text = Number(source.text);
  return {
    original: Number.isFinite(original) && original >= READER_COLUMN_MIN_WIDTH ? original : null,
    text: Number.isFinite(text) && text >= READER_COLUMN_MIN_WIDTH ? text : null,
  };
}

function loadReaderColumnWidths() {
  try {
    return normalizeReaderColumnWidths(
      JSON.parse(localStorage.getItem(READER_COLUMN_WIDTHS_STORAGE_KEY)),
    );
  } catch {
    return { original: null, text: null };
  }
}

let readerColumnWidths = loadReaderColumnWidths();

function saveReaderColumnWidths() {
  try {
    if (readerColumnWidths.original === null || readerColumnWidths.text === null) {
      localStorage.removeItem(READER_COLUMN_WIDTHS_STORAGE_KEY);
    } else {
      localStorage.setItem(READER_COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify(readerColumnWidths));
    }
  } catch {
    // 存储不可用时只在当前页面内生效。
  }
  if (typeof syncResetPageLayoutButton === "function") {
    syncResetPageLayoutButton();
  }
}

function resetReaderColumnWidths() {
  readerColumnWidths = { original: null, text: null };
  saveReaderColumnWidths();
  applyReaderColumnWidths();
}

function hasReaderColumnWidths() {
  return readerColumnWidths.original !== null && readerColumnWidths.text !== null;
}

function getReaderColumnGap() {
  if (!readerCompare) return 14;
  const value = parseFloat(
    getComputedStyle(readerCompare).getPropertyValue("--reader-compare-column-gap"),
  );
  return Number.isFinite(value) ? value : 14;
}

// 计算后的五条轨道宽度，顺序为：原始、分隔带、整理、分隔带、笺注。
function getReaderCompareColumnWidths() {
  if (!readerCompare) return [];
  return getComputedStyle(readerCompare)
    .gridTemplateColumns.split(/\s+/)
    .map((track) => parseFloat(track))
    .filter((width) => Number.isFinite(width));
}

function isReaderColumnResizeEnabled() {
  return Boolean(readerCompare) && !window.matchMedia("(max-width: 980px)").matches;
}

// 按当前容器宽度收窄已保存的栏宽，避免侧栏展开或窗口变窄时撑出容器。
function applyReaderColumnWidths() {
  if (!readerCompare) return;
  const { original, text } = readerColumnWidths;
  if (original === null || text === null) {
    readerCompare.style.removeProperty("--reader-original-column");
    readerCompare.style.removeProperty("--reader-text-column");
    return;
  }
  const available = readerCompare.clientWidth - getReaderColumnGap() * 2 - READER_COLUMN_MIN_WIDTH;
  const total = original + text;
  const scale = available > 0 && total > available ? available / total : 1;
  const originalWidth = Math.max(READER_COLUMN_MIN_WIDTH, Math.round(original * scale));
  const textWidth = Math.max(READER_COLUMN_MIN_WIDTH, Math.round(text * scale));
  readerCompare.style.setProperty("--reader-original-column", `${originalWidth}px`);
  readerCompare.style.setProperty("--reader-text-column", `${textWidth}px`);
}

// 拖动原始/整理的边界：两栏总宽不变，笺注栏不动。
function resizeReaderColumnByOriginal(startOriginal, startText, delta) {
  const total = startOriginal + startText;
  const original = Math.min(
    Math.max(startOriginal + delta, READER_COLUMN_MIN_WIDTH),
    total - READER_COLUMN_MIN_WIDTH,
  );
  return { original, text: total - original };
}

// 拖动整理/笺注的边界：原始栏不动，笺注栏吸收变化。
function resizeReaderColumnByText(startText, startAnnotation, delta) {
  const maxText = startText + Math.max(startAnnotation - READER_COLUMN_MIN_WIDTH, 0);
  const text = Math.min(
    Math.max(startText + delta, READER_COLUMN_MIN_WIDTH),
    Math.max(maxText, READER_COLUMN_MIN_WIDTH),
  );
  return { text };
}

function writeReaderColumnWidths(original, text) {
  if (!readerCompare) return;
  readerCompare.style.setProperty("--reader-original-column", `${Math.round(original)}px`);
  readerCompare.style.setProperty("--reader-text-column", `${Math.round(text)}px`);
}

function commitReaderColumnWidths(original, text) {
  readerColumnWidths = { original: Math.round(original), text: Math.round(text) };
  saveReaderColumnWidths();
  applyReaderColumnWidths();
}

document.querySelectorAll("[data-reader-column-resizer]").forEach((handle) => {
  const kind = handle.dataset.readerColumnResizer;

  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !isReaderColumnResizeEnabled()) return;
    const columns = getReaderCompareColumnWidths();
    if (columns.length < 5) return;
    const startX = event.clientX;
    const startOriginal = columns[0];
    const startText = columns[2];
    const startAnnotation = columns[4];
    let currentOriginal = startOriginal;
    let currentText = startText;

    const onMove = (moveEvent) => {
      const delta = moveEvent.clientX - startX;
      if (kind === "original") {
        const next = resizeReaderColumnByOriginal(startOriginal, startText, delta);
        currentOriginal = next.original;
        currentText = next.text;
      } else {
        currentText = resizeReaderColumnByText(startText, startAnnotation, delta).text;
      }
      writeReaderColumnWidths(currentOriginal, currentText);
    };

    const finish = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.classList.remove("is-dragging");
      document.body.classList.remove("is-reader-column-dragging");
      if (handle.hasPointerCapture?.(event.pointerId)) {
        handle.releasePointerCapture(event.pointerId);
      }
      commitReaderColumnWidths(currentOriginal, currentText);
    };

    handle.setPointerCapture?.(event.pointerId);
    handle.classList.add("is-dragging");
    document.body.classList.add("is-reader-column-dragging");
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", finish, { once: true });
    handle.addEventListener("pointercancel", finish, { once: true });
    event.preventDefault();
  });

  handle.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (!isReaderColumnResizeEnabled()) return;
    const columns = getReaderCompareColumnWidths();
    if (columns.length < 5) return;
    const delta = (event.key === "ArrowRight" ? 1 : -1) * READER_COLUMN_KEYBOARD_STEP;
    if (kind === "original") {
      const next = resizeReaderColumnByOriginal(columns[0], columns[2], delta);
      commitReaderColumnWidths(next.original, next.text);
    } else {
      const next = resizeReaderColumnByText(columns[2], columns[4], delta);
      commitReaderColumnWidths(columns[0], next.text);
    }
    event.preventDefault();
  });
});

window.addEventListener("resize", applyReaderColumnWidths);

function applyReaderPanelState() {
  const { sidebarCollapsed, originalCollapsed, annotationCollapsed } = readerPanelState;
  readerLayout?.classList.toggle("is-sidebar-collapsed", sidebarCollapsed);
  if (readerSidebarStack) readerSidebarStack.hidden = sidebarCollapsed;
  if (readerSidebarToggle) {
    const label = sidebarCollapsed ? "展开工具栏" : "折叠工具栏";
    readerSidebarToggle.setAttribute("aria-expanded", String(!sidebarCollapsed));
    readerSidebarToggle.setAttribute("aria-label", label);
  }
  applyReaderSidebarCards();
  readerCompare?.classList.toggle("is-original-collapsed", originalCollapsed);
  readerCompare?.classList.toggle("is-annotation-collapsed", annotationCollapsed);
  readerOriginalPanel?.classList.toggle("reader-panel-collapsed", originalCollapsed);
  readerAnnotationPanel?.classList.toggle("reader-panel-collapsed", annotationCollapsed);

  if (readerOriginalToggle) {
    readerOriginalToggle.setAttribute("aria-expanded", String(!originalCollapsed));
    readerOriginalToggle.setAttribute("aria-label", originalCollapsed ? "展开原始资料" : "折叠原始资料");
  }
  if (readerAnnotationToggle) {
    readerAnnotationToggle.setAttribute("aria-expanded", String(!annotationCollapsed));
    readerAnnotationToggle.setAttribute("aria-label", annotationCollapsed ? "展开笺注" : "折叠笺注");
  }
  applyReaderColumnWidths();
}

function toggleReaderPanel(panel) {
  if (panel === "sidebar") {
    readerPanelState.sidebarCollapsed = !readerPanelState.sidebarCollapsed;
  } else if (panel === "original") {
    readerPanelState.originalCollapsed = !readerPanelState.originalCollapsed;
  } else if (panel === "annotation") {
    readerPanelState.annotationCollapsed = !readerPanelState.annotationCollapsed;
  } else {
    return;
  }
  saveReaderPanelState();
  applyReaderPanelState();
}

readerSidebarToggle?.addEventListener("click", () => toggleReaderPanel("sidebar"));
readerOriginalToggle?.addEventListener("click", () => toggleReaderPanel("original"));
readerAnnotationToggle?.addEventListener("click", () => toggleReaderPanel("annotation"));
document.querySelectorAll("[data-reader-sidebar-tab]").forEach((button) => {
  button.addEventListener("click", () => toggleReaderSidebarCard(button.dataset.readerSidebarTab));
});
applyReaderPanelState();
const readerProgressCache = new Map();
const readerProgressSaveStates = new Map();
let readerProgressLoadRevision = 0;

function getReaderProgressKey(documentId) {
  const userId = currentUser?.id ?? "";
  return `${userId}\u0000${documentId}`;
}

function getReaderProgressUrl(documentId) {
  return `${DOCUMENT_ANNOTATION_API_URL}/${encodeURIComponent(documentId)}/reading-progress`;
}

function getReaderProgressLocalStorageKey(documentId) {
  const userId = currentUser?.id ?? "";
  return `${SITE_STORAGE_PREFIX}.readerProgress.user-${userId}.document-${documentId}`;
}

function loadCachedReaderProgress(documentId) {
  try {
    const value = JSON.parse(localStorage.getItem(getReaderProgressLocalStorageKey(documentId)) || "null");
    return value?.pageId ? value : null;
  } catch {
    return null;
  }
}

function cacheReaderProgress(documentId, progress) {
  if (!progress?.pageId) {
    return;
  }
  readerProgressCache.set(getReaderProgressKey(documentId), progress);
  localStorage.setItem(getReaderProgressLocalStorageKey(documentId), JSON.stringify(progress));
}

function getReaderProgressSaveState(key, documentId) {
  if (!readerProgressSaveStates.has(key)) {
    readerProgressSaveStates.set(key, {
      documentId,
      timer: null,
      inFlight: false,
      pendingPageId: null,
      inFlightPageId: null,
      lastSavedPageId: null,
    });
  }
  return readerProgressSaveStates.get(key);
}

function scheduleReaderProgressSave(state, key) {
  window.clearTimeout(state.timer);
  state.timer = window.setTimeout(() => flushReaderProgressSave(key), 150);
}

function recordReaderProgress(item, page) {
  if (document.body.dataset.page !== "reader" || !currentUser?.id || !item?.id || !page?.id) {
    return;
  }
  const key = getReaderProgressKey(item.id);
  const state = getReaderProgressSaveState(key, item.id);
  if (state.lastSavedPageId === page.id && !state.pendingPageId && state.inFlightPageId !== page.id) {
    return;
  }
  state.pendingPageId = page.id;
  cacheReaderProgress(item.id, { pageId: page.id, pageNumber: page.pageNumber, updatedAt: "" });
  scheduleReaderProgressSave(state, key);
}

async function flushReaderProgressSave(key) {
  const state = readerProgressSaveStates.get(key);
  if (!state || state.inFlight || !state.pendingPageId) {
    return false;
  }
  window.clearTimeout(state.timer);
  state.timer = null;
  const pageId = state.pendingPageId;
  state.pendingPageId = null;
  state.inFlight = true;
  state.inFlightPageId = pageId;
  try {
    const response = await fetch(getReaderProgressUrl(state.documentId), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pageId }),
      keepalive: true,
    });
    if (!response.ok) {
      throw new Error(`Reader progress save failed: ${response.status}`);
    }
    const result = await response.json();
    state.lastSavedPageId = result.pageId || pageId;
    cacheReaderProgress(state.documentId, {
      pageId: state.lastSavedPageId,
      pageNumber: result.pageNumber,
      updatedAt: result.updatedAt || "",
    });
    return true;
  } catch {
    state.pendingPageId = state.pendingPageId || pageId;
    scheduleReaderProgressSave(state, key);
    return false;
  } finally {
    state.inFlight = false;
    state.inFlightPageId = null;
    if (state.pendingPageId && !state.timer) {
      scheduleReaderProgressSave(state, key);
    }
  }
}

async function initializeReaderProgress() {
  if (document.body.dataset.page !== "reader" || !currentUser?.id) {
    return;
  }
  const item = getSelectedDocument();
  if (!item) {
    return;
  }
  const params = new URL(window.location.href).searchParams;
  const explicitPageId = params.get("page");
  if (explicitPageId && item.pages.some((page) => page.id === explicitPageId)) {
    const key = getReaderProgressKey(item.id);
    const state = getReaderProgressSaveState(key, item.id);
    state.lastSavedPageId = null;
    cacheReaderProgress(item.id, { pageId: explicitPageId, updatedAt: "" });
    return;
  }

  const revision = ++readerProgressLoadRevision;
  const cached = readerProgressCache.get(getReaderProgressKey(item.id)) || loadCachedReaderProgress(item.id);
  let persistedPageId = null;
  try {
    const response = await fetch(getReaderProgressUrl(item.id));
    if (!response.ok) {
      throw new Error(`Reader progress load failed: ${response.status}`);
    }
    const result = await response.json();
    if (revision !== readerProgressLoadRevision) {
      return;
    }
    const savedPageById = item.pages.find((page) => page.id === result.pageId);
    const savedPage = savedPageById || item.pages.find((page) => Number(page.pageNumber) === Number(result.pageNumber));
    const fallbackPage = savedPage || (cached && item.pages.find((page) => page.id === cached.pageId));
    if (fallbackPage) {
      selectedPageId = fallbackPage.id;
    }
    if (savedPage) {
      cacheReaderProgress(item.id, { ...result, pageId: savedPage.id });
      if (savedPageById) {
        persistedPageId = savedPage.id;
      }
    }
  } catch {
    const fallbackPage = cached && item.pages.find((page) => page.id === cached.pageId);
    if (fallbackPage) {
      selectedPageId = fallbackPage.id;
    }
  }

  const key = getReaderProgressKey(item.id);
  const state = getReaderProgressSaveState(key, item.id);
  state.lastSavedPageId = persistedPageId;
}

window.addEventListener("pagehide", () => {
  readerProgressSaveStates.forEach((_, key) => flushReaderProgressSave(key));
});
window.addEventListener("online", () => {
  readerProgressSaveStates.forEach((_, key) => flushReaderProgressSave(key));
});

const readerAnnotationCache = new Map();
const readerAnnotationSaveStates = new Map();
let readerAnnotationLoadRevision = 0;

function getReaderAnnotationKey(documentId, pageId) {
  return `${documentId}\u0000${pageId}`;
}

function getReaderAnnotationUrl(documentId, pageId) {
  return `${DOCUMENT_ANNOTATION_API_URL}/${encodeURIComponent(documentId)}/pages/${encodeURIComponent(pageId)}/annotation`;
}

function setReaderAnnotationStatus(message) {
  if (readerAnnotationStatus) {
    readerAnnotationStatus.textContent = message;
  }
}

function getReaderAnnotationSaveState(key, documentId, pageId) {
  if (!readerAnnotationSaveStates.has(key)) {
    readerAnnotationSaveStates.set(key, {
      documentId,
      pageId,
      timer: null,
      inFlight: false,
      pendingContent: null,
    });
  }
  return readerAnnotationSaveStates.get(key);
}

function scheduleReaderAnnotationSave(documentId, pageId, content) {
  const key = getReaderAnnotationKey(documentId, pageId);
  const state = getReaderAnnotationSaveState(key, documentId, pageId);
  readerAnnotationCache.set(key, content);
  state.pendingContent = content;
  window.clearTimeout(state.timer);
  state.timer = window.setTimeout(() => flushReaderAnnotationSave(key), 500);
  setReaderAnnotationStatus("保存中");
}

async function flushReaderAnnotationSave(key) {
  const state = readerAnnotationSaveStates.get(key);
  if (!state || state.inFlight || state.pendingContent === null) {
    return;
  }

  window.clearTimeout(state.timer);
  state.timer = null;
  const content = state.pendingContent;
  state.pendingContent = null;
  state.inFlight = true;
  let failed = false;

  try {
    const response = await fetch(getReaderAnnotationUrl(state.documentId, state.pageId), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
      keepalive: true,
    });
    if (!response.ok) {
      throw new Error(`Annotation save failed: ${response.status}`);
    }
    const result = await response.json();
    if (state.pendingContent === null) {
      readerAnnotationCache.set(key, typeof result.content === "string" ? result.content : content);
    }
    if (
      readerAnnotation?.dataset.annotationKey === key &&
      state.pendingContent === null &&
      readerAnnotation.value === content
    ) {
      setReaderAnnotationStatus("已保存");
    }
  } catch {
    failed = true;
    if (state.pendingContent === null) {
      state.pendingContent = content;
    }
    if (readerAnnotation?.dataset.annotationKey === key) {
      setReaderAnnotationStatus("保存失败");
    }
  } finally {
    state.inFlight = false;
    if (!failed && state.pendingContent !== null) {
      flushReaderAnnotationSave(key);
    }
  }
}

async function renderReaderAnnotation(item, page) {
  if (!readerAnnotation) {
    return;
  }

  const previousKey = readerAnnotation.dataset.annotationKey || "";
  if (!item || !page) {
    if (previousKey) {
      flushReaderAnnotationSave(previousKey);
    }
    readerAnnotationLoadRevision += 1;
    readerAnnotation.dataset.annotationKey = "";
    readerAnnotation.dataset.documentId = "";
    readerAnnotation.dataset.pageId = "";
    readerAnnotation.value = "";
    readerAnnotation.disabled = true;
    setReaderAnnotationStatus("");
    return;
  }

  const key = getReaderAnnotationKey(item.id, page.id);
  if (previousKey === key) {
    return;
  }
  if (previousKey) {
    flushReaderAnnotationSave(previousKey);
  }

  const revision = ++readerAnnotationLoadRevision;
  readerAnnotation.dataset.annotationKey = key;
  readerAnnotation.dataset.documentId = item.id;
  readerAnnotation.dataset.pageId = page.id;

  if (readerAnnotationCache.has(key)) {
    readerAnnotation.value = readerAnnotationCache.get(key);
    readerAnnotation.disabled = false;
    const state = readerAnnotationSaveStates.get(key);
    setReaderAnnotationStatus(state && state.pendingContent !== null ? "保存中" : "已保存");
    return;
  }

  readerAnnotation.value = "";
  readerAnnotation.disabled = true;
  setReaderAnnotationStatus("");

  try {
    const response = await fetch(getReaderAnnotationUrl(item.id, page.id));
    if (!response.ok) {
      throw new Error(`Annotation load failed: ${response.status}`);
    }
    const result = await response.json();
    if (revision !== readerAnnotationLoadRevision || readerAnnotation.dataset.annotationKey !== key) {
      return;
    }
    const content = typeof result.content === "string" ? result.content : "";
    readerAnnotationCache.set(key, content);
    readerAnnotation.value = content;
    readerAnnotation.disabled = false;
    setReaderAnnotationStatus(content ? "已保存" : "");
  } catch {
    if (revision !== readerAnnotationLoadRevision || readerAnnotation.dataset.annotationKey !== key) {
      return;
    }
    readerAnnotation.disabled = false;
    setReaderAnnotationStatus("加载失败");
  }
}

readerAnnotation?.addEventListener("input", () => {
  const documentId = readerAnnotation.dataset.documentId;
  const pageId = readerAnnotation.dataset.pageId;
  if (!documentId || !pageId) {
    return;
  }
  scheduleReaderAnnotationSave(documentId, pageId, readerAnnotation.value);
});

readerAnnotation?.addEventListener("blur", () => {
  const key = readerAnnotation.dataset.annotationKey;
  if (key) {
    flushReaderAnnotationSave(key);
  }
});

window.addEventListener("pagehide", () => {
  readerAnnotationSaveStates.forEach((_, key) => flushReaderAnnotationSave(key));
});


// 大型索引只缓存在内存；键包含正文，防止相同处理版本下的编辑复用旧坐标。
const readerIndexCache = new Map();
let readerLinkRenderRevision = 0;
let readerLinkSelectionTimer = null;
let readerEditingPageKey = "";

function getReaderIndexUrl(documentId, pageId) {
  return DATA_PROCESSING_URL + "/" + encodeURIComponent(documentId) + "/pages/" + encodeURIComponent(pageId) + "/reader-index";
}

function getReaderIndexKey(item, page) {
  return JSON.stringify([currentUser?.id || "", item.id, page.id, page.processingRevision,
    page.readerIndexStatus, page.readerIndexRevision, page.readerIndexUpdatedAt,
    page.readerIndexTextHash, getPageImageSource(page), getPagePrimaryText(page)]);
}

function isReaderIndexEligible(page) {
  return Boolean(page?.proofreadingDone && page.readerIndexStatus === "ready" &&
    page.readerIndexRevision === page.processingRevision);
}

function isReaderIndexValid(index, page) {
  if (!index || index.status !== "ready" || index.sourceRevision !== page.processingRevision ||
      index.displayedText !== getPagePrimaryText(page) || !(index.imageWidth > 0) || !(index.imageHeight > 0) ||
      !Array.isArray(index.sentences)) return false;
  // 检查偏移与文本，任何不完整索引都退回普通阅读，不丢字或重复渲染。
  let offset = 0;
  for (const sentence of index.sentences) {
    if (!sentence.id || sentence.start !== offset || sentence.end <= offset ||
        index.displayedText.slice(offset, sentence.end) !== sentence.text || !Array.isArray(sentence.boxes)) return false;
    offset = sentence.end;
  }
  return offset === index.displayedText.length;
}

function getCachedReaderIndex(item, page) {
  if (!isReaderIndexEligible(page)) return null;
  const value = readerIndexCache.get(getReaderIndexKey(item, page))?.value;
  return isReaderIndexValid(value, page) ? value : null;
}

async function loadReaderIndex(documentId, pageId) {
  const item = documents.find((entry) => entry.id === documentId);
  const page = item?.pages.find((entry) => entry.id === pageId);
  if (!isReaderIndexEligible(page)) return null;
  const key = getReaderIndexKey(item, page);
  if (readerIndexCache.has(key)) {
    const entry = readerIndexCache.get(key);
    return entry.promise || entry.value;
  }
  const entry = { value: null, promise: null };
  readerIndexCache.set(key, entry);
  while (readerIndexCache.size > 12) readerIndexCache.delete(readerIndexCache.keys().next().value);
  entry.promise = (async () => {
    try {
      const response = await fetch(getReaderIndexUrl(documentId, pageId), { cache: "no-store" });
      if (!response.ok) return null;
      const index = await response.json();
      if (getReaderIndexKey(item, page) !== key || !isReaderIndexValid(index, page)) return null;
      entry.value = index;
      return index;
    } catch {
      return null;
    } finally {
      entry.promise = null;
    }
  })();
  return entry.promise;
}

// 引用跳转定位到的句子：高亮该句（正文句子 + 原文区域），与「选中高亮」同一形式。
// 悬停其它句子会改高亮那一句；移开后不恢复本句（与阅览器悬停行为一致）。
function setReaderCitationSentence(sentenceId) {
  window.clearTimeout(readerLinkSelectionTimer);
  setReaderLinkActive(sentenceId || null, { scrollText: true, scrollImage: true, selected: true });
}

function resetReaderLink() {
  readerLinkRenderRevision += 1;
  window.clearTimeout(readerLinkSelectionTimer);
  setReaderLinkActive(null);
  return readerLinkRenderRevision;
}

function scrollReaderRegionIntoView(element, container) {
  if (!element || !container || container.clientHeight === 0) return;
  const box = element.getBoundingClientRect();
  const viewport = container.getBoundingClientRect();
  if (box.top < viewport.top || box.bottom > viewport.bottom) {
    container.scrollTop += box.top - viewport.top - (container.clientHeight - box.height) / 2;
  }
}

function setReaderLinkActive(sentenceId, options = {}) {
  if (sentenceId && options.selected) clearReaderVisualSelection();
  setReaderVisualSentenceActive(Boolean(sentenceId));
  const textNodes = readerText?.querySelectorAll("[data-sentence-id]") || [];
  const imageNodes = readerOriginalPreview?.querySelectorAll("[data-sentence-id]") || [];
  let activeText = null;
  let activeRegion = null;
  for (const node of [...textNodes, ...imageNodes]) {
    const active = Boolean(sentenceId && node.dataset.sentenceId === sentenceId && !readerEditing);
    node.classList.toggle("is-active", active);
    node.classList.toggle("is-selected", active && options.selected === true);
    if (active && node.classList.contains("reader-sentence")) activeText = node;
    if (active && !activeRegion && node.classList.contains("reader-image-region")) activeRegion = node;
  }
  if (options.scrollText) scrollReaderRegionIntoView(activeText, readerText);
  if (options.scrollImage) scrollReaderRegionIntoView(activeRegion, readerOriginalPreview);
}

function activateReaderImageSentence(sentenceId) {
  window.clearTimeout(readerLinkSelectionTimer);
  setReaderLinkActive(sentenceId, { scrollText: true, selected: true });
  readerLinkSelectionTimer = window.setTimeout(() => setReaderLinkActive(null), 1800);
}

function bindReaderLinkEvents(container, imageSide = false) {
  if (!container) return;
  const sentenceFor = (target) => target?.closest?.("[data-sentence-id]");
  const activate = (event) => {
    const node = sentenceFor(event.target);
    if (node && !readerEditing) {
      window.clearTimeout(readerLinkSelectionTimer);
      setReaderLinkActive(node.dataset.sentenceId, { scrollImage: !imageSide });
    }
  };
  const deactivate = (event) => {
    if (!sentenceFor(event.target)) return;
    const related = sentenceFor(event.relatedTarget);
    if (related && container.contains(related)) {
      setReaderLinkActive(related.dataset.sentenceId);
      return;
    }
    const focused = sentenceFor(document.activeElement);
    if (event.type === "pointerout" && focused && container.contains(focused)) {
      setReaderLinkActive(focused.dataset.sentenceId);
    } else {
      setReaderLinkActive(null);
    }
  };
  container.addEventListener("pointerover", activate);
  container.addEventListener("focusin", activate);
  container.addEventListener("pointerout", deactivate);
  container.addEventListener("focusout", deactivate);
  if (imageSide) {
    container.addEventListener("click", (event) => {
      const node = sentenceFor(event.target);
      if (node && !readerEditing) activateReaderImageSentence(node.dataset.sentenceId);
    });
    container.addEventListener("keydown", (event) => {
      const node = sentenceFor(event.target);
      if (node && !readerEditing && ["Enter", " "].includes(event.key)) {
        event.preventDefault();
        activateReaderImageSentence(node.dataset.sentenceId);
      }
    });
  }
}

bindReaderLinkEvents(readerText);
bindReaderLinkEvents(readerOriginalPreview, true);


function createReaderImageOverlay(index, image) {
  const namespace = "http://www.w3.org/2000/svg";
  const overlay = document.createElementNS(namespace, "svg");
  overlay.classList.add("reader-image-overlay");
  overlay.setAttribute("viewBox", "0 0 " + index.imageWidth + " " + index.imageHeight);
  overlay.setAttribute("aria-label", "原文句子定位");
  overlay.style.visibility = "hidden";
  for (const sentence of index.sentences) {
    if (!["exact", "fuzzy"].includes(sentence.confidence)) continue;
    for (const box of sentence.boxes) {
      const bounds = box.bbox;
      if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) continue;
      const [x1, y1, x2, y2] = bounds;
      if (x1 < 0 || y1 < 0 || x2 <= x1 || y2 <= y1 || x2 > index.imageWidth || y2 > index.imageHeight) continue;
      const polygon = box.polygon;
      const usePolygon = Array.isArray(polygon) && polygon.length >= 3 &&
        polygon.every((point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite));
      const region = document.createElementNS(namespace, usePolygon ? "polygon" : "rect");
      if (usePolygon) {
        region.setAttribute("points", polygon.map((point) => point.join(",")).join(" "));
      } else {
        region.setAttribute("x", x1);
        region.setAttribute("y", y1);
        region.setAttribute("width", x2 - x1);
        region.setAttribute("height", y2 - y1);
      }
      region.classList.add("reader-image-region");
      region.dataset.sentenceId = sentence.id;
      region.setAttribute("tabindex", "0");
      region.setAttribute("role", "button");
      region.setAttribute("aria-label", "定位整理文本：" + sentence.text.trim());
      overlay.append(region);
    }
  }
  const show = () => {
    if (!image.naturalWidth || !image.naturalHeight) return;
    const expected = index.imageWidth / index.imageHeight;
    const actual = image.naturalWidth / image.naturalHeight;
    if (Math.abs(expected / actual - 1) < 0.01) overlay.style.visibility = "visible";
  };
  image.addEventListener("load", show, { once: true });
  image.addEventListener("error", () => overlay.remove(), { once: true });
  if (image.complete) show();
  return overlay;
}
