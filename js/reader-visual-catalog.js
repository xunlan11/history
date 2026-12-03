/* 可选的图表目录，作为左侧工具栏的第五张卡片。父级在 renderReader 中调用 syncReaderVisualCatalog(item)。 */
const readerVisualCatalogCache = new Map();
const readerVisualCatalogState = {
  documentId: null, snapshot: "", loading: false, error: "", catalog: null,
  revision: 0, navigationRevision: 0, button: null, panel: null, bound: false,
  refreshTimer: 0, debounceSnapshot: "",
};

function readerVisualCatalogSnapshot(item) {
  // 图表目录按页内容与图表版本生成；正文懒加载不参与判断。
  return JSON.stringify([typeof currentUser === "undefined" ? "" : currentUser?.id, item?.id,
    Number(item?.__pagesRevision) || 0, item?.catalogRevision]);
}

function readerVisualCatalogNode(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function ensureReaderVisualCatalog() {
  const state = readerVisualCatalogState;
  const button = document.querySelector('[data-reader-sidebar-tab="catalog"]');
  const panel = document.querySelector("#reader-visual-catalog");
  if (!button || !panel) return false;
  button.setAttribute("aria-controls", "reader-visual-catalog");
  button.setAttribute("aria-label", "图表目录");
  state.button = button;
  state.panel = panel;
  if (!state.bound) {
    state.bound = true;
    panel.addEventListener("click", (event) => {
      const row = event.target?.closest?.("[data-catalog-page-id]");
      if (row && panel.contains(row)) navigateReaderVisualCatalog(row.dataset.catalogPageId, row.dataset.catalogVisualId);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !panel.hidden) { event.preventDefault(); closeReaderVisualCatalog(); }
    });
  }
  return true;
}

function closeReaderVisualCatalog() {
  const state = readerVisualCatalogState;
  if (typeof setReaderSidebarCardExpanded === "function") {
    setReaderSidebarCardExpanded("catalog", false);
  } else if (state.panel) {
    state.panel.hidden = true;
  }
  state.button?.focus();
}

function renderReaderVisualCatalog() {
  const state = readerVisualCatalogState, panel = state.panel;
  if (!panel) return;
  const focused = document.activeElement;
  const focusedRow = focused?.closest?.("[data-catalog-page-id]");
  const restoreRow = focusedRow && panel.contains(focusedRow) ? { ...focusedRow.dataset } : null;
  // 列表每次重绘都会重建，滚动位置要接着上一次，翻页时图表目录不能跳回顶部。
  const listScrollTop = panel.querySelector(".reader-visual-catalog-items")?.scrollTop || 0;
  panel.setAttribute("aria-busy", String(state.loading));
  panel.replaceChildren();
  const heading = readerVisualCatalogNode("div", "section-heading reader-visual-catalog-heading");
  heading.append(readerVisualCatalogNode("h3", "", "图表目录"));
  panel.append(heading);
  // 提示只在没有图表可看时出现；有图表就直接给列表。
  const addStatus = (text) => {
    const status = readerVisualCatalogNode("p", "reader-visual-catalog-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.textContent = text;
    panel.append(status);
    return status;
  };
  if (!state.documentId) { addStatus("请先打开文献"); return; }
  if (state.loading) { addStatus("正在加载图表目录…"); return; }
  if (state.error) {
    addStatus(state.error);
    const retry = readerVisualCatalogNode("button", "reader-visual-catalog-retry", "重试");
    retry.type = "button";
    retry.addEventListener("click", () => {
      readerVisualCatalogCache.delete(state.snapshot);
      syncReaderVisualCatalog(getSelectedDocument());
    });
    panel.append(retry);
    return;
  }
  const catalog = state.catalog;
  if (!catalog) return;
  const entries = catalog.items.slice().sort((a, b) => a.pageNumber - b.pageNumber || a.blockOrder - b.blockOrder);
  if (!entries.length) {
    addStatus(catalog.complete ? "暂无图表" : "已索引页面暂无图表，目录仍在生成");
    return;
  }
  const list = readerVisualCatalogNode("ol", "reader-visual-catalog-items");
  for (const entry of entries) {
    const li = document.createElement("li");
    const button = readerVisualCatalogNode("button", "reader-visual-catalog-item");
    button.type = "button";
    button.dataset.catalogPageId = entry.pageId;
    button.dataset.catalogVisualId = entry.visualId;
    // 目录只分三类：图（插图、统计图）、表、未归类（图注及其他）。
    const kindLabel = entry.kind === "table" ? "表"
      : entry.kind === "figure" || entry.kind === "chart" ? "图" : "未归类";
    const title = entry.title || "未题名";
    const stateLabel = entry.status === "missing" ? " · 图像待提取" : entry.status === "unassigned" ? " · 待核对" : "";
    button.append(readerVisualCatalogNode("span", "reader-visual-catalog-title", `${kindLabel} · ${title}${stateLabel}`));
    button.append(readerVisualCatalogNode("span", "reader-visual-catalog-page", `第 ${entry.pageNumber} 页`));
    const selected = getSelectedPage();
    if (selected?.id === entry.pageId && readerVisualState.selected?.id === entry.visualId) {
      button.setAttribute("aria-current", "true");
    }
    li.append(button); list.append(li);
  }
  panel.append(list);
  list.scrollTop = listScrollTop;
  if (restoreRow) {
    const restored = Array.from(list.querySelectorAll("[data-catalog-page-id]")).find((row) =>
      row.dataset.catalogPageId === restoreRow.catalogPageId && row.dataset.catalogVisualId === restoreRow.catalogVisualId);
    restored?.focus();
  }
}

function isReaderVisualCatalogValid(catalog, item) {
  return Boolean(catalog && catalog.documentId === item.id && Array.isArray(catalog.items) &&
    [catalog.total, catalog.indexedPages, catalog.totalPages].every((n) => Number.isInteger(n) && n >= 0) &&
    catalog.total === catalog.items.length && catalog.indexedPages <= catalog.totalPages && typeof catalog.complete === "boolean" &&
    catalog.items.every((entry) => entry && typeof entry.pageId === "string" && typeof entry.visualId === "string" && entry.visualId &&
      Number.isFinite(entry.pageNumber) && Number.isFinite(entry.blockOrder) &&
      ["figure", "chart", "table", "caption"].includes(entry.kind) && entry.renderMode === "image"));
}

// 图表目录由服务端扫描整本生成；处理中的文献等页内容稳定后再刷新。
const READER_CATALOG_REFRESH_DEBOUNCE_MS = 1500;

async function syncReaderVisualCatalog(item) {
  const state = readerVisualCatalogState;
  const snapshot = readerVisualCatalogSnapshot(item);
  if (snapshot !== state.snapshot) {
    const sameDocument = state.documentId === (item?.id || null);
    const hadCatalog = Boolean(state.catalog);
    state.snapshot = snapshot;
    state.documentId = item?.id || null;
    if (sameDocument && hadCatalog) {
      state.error = "";
      state.loading = false;
      state.debounceSnapshot = snapshot;
      window.clearTimeout(state.refreshTimer);
      state.refreshTimer = window.setTimeout(() => {
        state.refreshTimer = 0;
        state.debounceSnapshot = "";
        syncReaderVisualCatalog(getSelectedDocument());
      }, READER_CATALOG_REFRESH_DEBOUNCE_MS);
      renderReaderVisualCatalog();
      return;
    }
    window.clearTimeout(state.refreshTimer);
    state.refreshTimer = 0;
    state.debounceSnapshot = "";
    if (!sameDocument) state.navigationRevision++;
    state.catalog = null;
    state.error = "";
    state.loading = false;
    state.revision++;
  } else if (state.debounceSnapshot === snapshot) {
    // 已排定「稳定后刷新」，这期间的每次重绘都不再单独拉图表目录。
    renderReaderVisualCatalog();
    return;
  }
  if (!ensureReaderVisualCatalog()) return;
  renderReaderVisualCatalog();
  const open = Boolean(state.panel && !state.panel.hidden);
  if (!open || !item?.id) return;
  const revision = state.revision;
  let entry = readerVisualCatalogCache.get(snapshot);
  if (!entry) {
    entry = { value: null, promise: null };
    readerVisualCatalogCache.set(snapshot, entry);
    while (readerVisualCatalogCache.size > 6) readerVisualCatalogCache.delete(readerVisualCatalogCache.keys().next().value);
    entry.promise = (async () => {
      const response = await fetch(DATA_PROCESSING_URL + "/" + encodeURIComponent(item.id) + "/visual-catalog", { cache: "no-store" });
      if (!response.ok) throw new Error("图表目录加载失败，请重试");
      const catalog = await response.json();
      if (!isReaderVisualCatalogValid(catalog, item)) throw new Error("图表目录数据无效，请重试");
      entry.value = catalog;
      return catalog;
    })();
  }
  if (entry.value) { state.catalog = entry.value; state.error = ""; renderReaderVisualCatalog(); return; }
  state.loading = true;
  state.error = "";
  renderReaderVisualCatalog();
  try {
    const catalog = await entry.promise;
    if (state.revision !== revision || state.snapshot !== snapshot || readerVisualCatalogSnapshot(getSelectedDocument()) !== snapshot) return;
    state.catalog = catalog;
  } catch (error) {
    if (readerVisualCatalogCache.get(snapshot) === entry) readerVisualCatalogCache.delete(snapshot);
    if (state.revision !== revision || state.snapshot !== snapshot) return;
    state.error = error.message || "图表目录加载失败，请重试";
  } finally {
    if (state.revision === revision && state.snapshot === snapshot) {
      state.loading = false;
      renderReaderVisualCatalog();
    }
  }
}

async function saveReaderBeforeVisualNavigation(item, page) {
  if (!readerEditing) return true;
  const button = editDocumentButton;
  if (!button || button.disabled) return false;
  const expected = readerText.innerText.trim();
  button.click();
  // 现有保存逻辑先同步写本地，再等待 flushPendingSync()。
  // 同时兼容本地写入异步完成的父级保存逻辑。
  const deadline = Date.now() + 10000;
  while (readerEditing || getPagePrimaryText(page) !== expected) {
    if (getSelectedDocument()?.id !== item.id || getSelectedPage()?.id !== page.id || Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await flushPendingSync();
  if (syncDirty) return false;
  return !readerEditing && getSelectedDocument()?.id === item.id && getSelectedPage()?.id === page.id;
}

async function navigateReaderVisualCatalog(pageId, visualId) {
  const state = readerVisualCatalogState, item = getSelectedDocument();
  const entry = state.catalog?.items.find((row) => row.pageId === pageId && row.visualId === visualId);
  if (!item || state.documentId !== item.id || !entry) return false;
  const token = ++state.navigationRevision;
  try {
    const beforePage = getSelectedPage();
    if (!await saveReaderBeforeVisualNavigation(item, beforePage)) throw new Error("请先保存当前页的修改");
    if (getSelectedDocument()?.id !== item.id) return false;
    if (token !== state.navigationRevision) return false;
    const live = getSelectedDocument(), page = live.pages.find((p) => p.id === pageId);
    if (!page || entry.sourceRevision !== page.processingRevision) throw new Error("图表目录已更新，请重试");
    if (!pageTextLoaded(page)) await ensurePageText(live, page);
    // 等待期间用户可能开始编辑当前页或点了别的图表，不能打断编辑。
    if (readerEditing || token !== state.navigationRevision) return false;
    const contentKey = getReaderContentKey(live, page);
    selectedPageId = pageId;
    syncSelectionToUrl();
    renderReader();
    const content = await loadReaderContent(live, page);
    const current = getSelectedDocument(), currentPage = getSelectedPage();
    if (readerEditing || token !== state.navigationRevision || current?.id !== live.id || currentPage?.id !== pageId ||
        getReaderContentKey(current, currentPage) !== contentKey) return false;
    if (!content || content.sourceRevision !== entry.sourceRevision || !Object.hasOwn(content.visuals || {}, visualId)) {
      throw new Error("该图表内容暂不可用，请重试");
    }
    renderReader();
    const index = getCachedReaderIndex(current, currentPage);
    if (!renderReaderContent(currentPage, content, index)) throw new Error("该图表内容暂不可用，请重试");
    renderReaderVisualOverlay(currentPage, content);
    setReaderVisualActive(visualId, { scrollImage: true, scrollText: true });
    state.error = "";
    renderReaderVisualCatalog();
    return true;
  } catch (error) {
    if (token === state.navigationRevision && getSelectedDocument()?.id === item.id) {
      state.error = error.message || "图表定位失败，请重试";
      renderReaderVisualCatalog();
    }
    return false;
  }
}
