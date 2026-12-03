/* 章节目录卡片：服务端从整理文本识别各级标题，点击跳到对应页并高亮该标题所在句。 */
const readerOutlineCache = new Map();
const readerOutlineState = {
  documentId: null, snapshot: "", loading: false, error: "", outline: null,
  revision: 0, navigationRevision: 0, activeId: "", button: null, panel: null, bound: false,
  refreshTimer: 0, debounceSnapshot: "",
  // 展开的条目 id；目录重新生成（快照变化）时清空，一开始只显示顶层。
  expanded: new Set(),
};

function readerOutlineSnapshot(item) {
  // 目录按页内容生成；这里只比对页内容版本，正文懒加载补全不算内容变化。
  return JSON.stringify([typeof currentUser === "undefined" ? "" : currentUser?.id, item?.id,
    Number(item?.__pagesRevision) || 0]);
}

function readerOutlineNode(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function ensureReaderOutline() {
  const state = readerOutlineState;
  const button = document.querySelector('[data-reader-sidebar-tab="chapters"]');
  const panel = document.querySelector("#reader-chapters-panel");
  if (!button || !panel) return false;
  button.setAttribute("aria-controls", "reader-chapters-panel");
  button.setAttribute("aria-label", "章节目录");
  state.button = button;
  state.panel = panel;
  if (!state.bound) {
    state.bound = true;
    panel.addEventListener("click", (event) => {
      const toggle = event.target?.closest?.("[data-outline-toggle]");
      if (toggle && panel.contains(toggle)) {
        event.preventDefault();
        event.stopPropagation();
        const id = toggle.dataset.outlineToggle;
        if (state.expanded.has(id)) state.expanded.delete(id);
        else state.expanded.add(id);
        renderReaderOutline();
        return;
      }
      const row = event.target?.closest?.("[data-outline-id]");
      if (row && panel.contains(row)) navigateReaderOutline(row.dataset.outlineId);
    });
  }
  return true;
}

// 按层级把平铺条目组织成父子关系：只把直接下一层挂到当前标题下。
function readerOutlineTree(items) {
  const children = new Map();
  const stack = [];
  for (const item of items) {
    while (stack.length && stack[stack.length - 1].level >= item.level) stack.pop();
    const parent = stack[stack.length - 1];
    if (parent) {
      if (!children.has(parent.id)) children.set(parent.id, []);
      children.get(parent.id).push(item);
    }
    stack.push(item);
  }
  return children;
}

function isReaderOutlineValid(outline, item) {
  return Boolean(outline && outline.version === 1 && outline.documentId === item.id &&
    Array.isArray(outline.items) && Number.isInteger(outline.total) && outline.total === outline.items.length &&
    Number.isInteger(outline.textPages) && Number.isInteger(outline.totalPages) &&
    outline.items.every((entry) => entry && typeof entry.id === "string" && entry.id &&
      typeof entry.pageId === "string" && entry.pageId && typeof entry.title === "string" && entry.title &&
      Number.isInteger(entry.level) && entry.level >= 1 && Number.isFinite(entry.pageNumber) &&
      Number.isInteger(entry.start) && entry.start >= 0));
}

function renderReaderOutline() {
  const state = readerOutlineState, panel = state.panel;
  if (!panel) return;
  const focused = document.activeElement;
  const focusedRow = focused?.closest?.("[data-outline-id]");
  const restoreId = focusedRow && panel.contains(focusedRow) ? focusedRow.dataset.outlineId : "";
  const focusedToggle = focused?.closest?.("[data-outline-toggle]")?.dataset.outlineToggle || "";
  // 列表每次重绘都会重建，滚动位置要接着上一次，翻页时目录不能跳回顶部。
  const listScrollTop = panel.querySelector(".reader-chapter-catalog-items")?.scrollTop || 0;
  panel.setAttribute("aria-busy", String(state.loading));
  panel.replaceChildren();
  const heading = readerOutlineNode("div", "section-heading reader-chapter-catalog-heading");
  heading.append(readerOutlineNode("h3", "", "章节"));
  panel.append(heading);
  // 提示只在没有目录可看时出现；有目录就直接给结构。
  const addStatus = (text) => {
    const status = readerOutlineNode("p", "reader-chapter-catalog-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.textContent = text;
    panel.append(status);
    return status;
  };
  if (!state.documentId) { addStatus("请先打开文献"); return; }
  if (state.loading) { addStatus("正在识别章节标题…"); return; }
  if (state.error) {
    addStatus(state.error);
    const retry = readerOutlineNode("button", "reader-chapter-catalog-retry", "重试");
    retry.type = "button";
    retry.addEventListener("click", () => {
      readerOutlineCache.delete(state.snapshot);
      syncReaderOutline(getSelectedDocument());
    });
    panel.append(retry);
    return;
  }
  const outline = state.outline;
  if (!outline) return;
  if (!outline.items.length) {
    addStatus(outline.complete ? "未识别到章节标题" : "尚未识别到章节标题，目录仍在生成");
    return;
  }
  const list = readerOutlineNode("ol", "reader-chapter-catalog-items");
  const children = readerOutlineTree(outline.items);
  const expanded = state.expanded;
  const appendEntry = (entry) => {
    const kids = children.get(entry.id) || [];
    const open = expanded.has(entry.id);
    const li = document.createElement("li");
    li.className = "reader-chapter-catalog-row";
    li.dataset.outlineLevel = String(entry.level);
    li.style.paddingLeft = `${(entry.level - 1) * 14}px`;
    if (kids.length) {
      const toggle = readerOutlineNode("button", "reader-chapter-catalog-toggle", open ? "▾" : "▸");
      toggle.type = "button";
      toggle.dataset.outlineToggle = entry.id;
      toggle.setAttribute("aria-expanded", String(open));
      toggle.setAttribute("aria-label", `${open ? "收起" : "展开"}：${entry.title}`);
      li.append(toggle);
    } else {
      const spacer = readerOutlineNode("span", "reader-chapter-catalog-toggle");
      spacer.setAttribute("aria-hidden", "true");
      li.append(spacer);
    }
    const button = readerOutlineNode("button", "reader-chapter-catalog-item");
    button.type = "button";
    button.dataset.outlineId = entry.id;
    button.dataset.level = String(entry.level);
    button.append(readerOutlineNode("span", "reader-chapter-catalog-title", entry.title));
    button.append(readerOutlineNode("span", "reader-chapter-catalog-page", `第 ${entry.pageNumber} 页`));
    if (entry.id === state.activeId) button.setAttribute("aria-current", "true");
    li.append(button);
    list.append(li);
    if (open) kids.forEach(appendEntry);
  };
  outline.items.filter((entry) => entry.level === 1).forEach(appendEntry);
  panel.append(list);
  list.scrollTop = listScrollTop;
  if (restoreId) {
    Array.from(list.querySelectorAll("[data-outline-id]"))
      .find((row) => row.dataset.outlineId === restoreId)?.focus();
  } else if (focusedToggle) {
    Array.from(list.querySelectorAll("[data-outline-toggle]"))
      .find((row) => row.dataset.outlineToggle === focusedToggle)?.focus();
  }
}

// 目录由服务端扫描整本生成；处理中的文献可能每秒都有页内容变化，
// 等变化稳定下来再重新拉取，避免大文献持续重算目录。
const READER_OUTLINE_REFRESH_DEBOUNCE_MS = 1500;

async function syncReaderOutline(item) {
  const state = readerOutlineState;
  const snapshot = readerOutlineSnapshot(item);
  if (snapshot !== state.snapshot) {
    const sameDocument = state.documentId === (item?.id || null);
    const hadOutline = Boolean(state.outline);
    state.snapshot = snapshot;
    state.documentId = item?.id || null;
    if (sameDocument && hadOutline) {
      // 保留已经展示的目录，等页内容稳定后再刷新。
      state.error = "";
      state.loading = false;
      state.debounceSnapshot = snapshot;
      window.clearTimeout(state.refreshTimer);
      state.refreshTimer = window.setTimeout(() => {
        state.refreshTimer = 0;
        state.debounceSnapshot = "";
        syncReaderOutline(getSelectedDocument());
      }, READER_OUTLINE_REFRESH_DEBOUNCE_MS);
      renderReaderOutline();
      return;
    }
    window.clearTimeout(state.refreshTimer);
    state.refreshTimer = 0;
    state.debounceSnapshot = "";
    if (!sameDocument) state.navigationRevision++;
    state.outline = null;
    state.error = "";
    state.loading = false;
    state.activeId = "";
    state.expanded.clear();
    state.revision++;
  } else if (state.debounceSnapshot === snapshot) {
    // 已排定「稳定后刷新」，这期间的每次重绘都不再单独拉目录。
    renderReaderOutline();
    return;
  }
  if (!ensureReaderOutline()) return;
  renderReaderOutline();
  const open = Boolean(state.panel && !state.panel.hidden);
  if (!open || !item?.id) return;
  const revision = state.revision;
  let entry = readerOutlineCache.get(snapshot);
  if (!entry) {
    entry = { value: null, promise: null };
    readerOutlineCache.set(snapshot, entry);
    while (readerOutlineCache.size > 6) readerOutlineCache.delete(readerOutlineCache.keys().next().value);
    entry.promise = (async () => {
      const response = await fetch(DATA_PROCESSING_URL + "/" + encodeURIComponent(item.id) + "/outline", { cache: "no-store" });
      if (!response.ok) throw new Error("章节目录加载失败，请重试");
      const outline = await response.json();
      if (!isReaderOutlineValid(outline, item)) throw new Error("章节目录数据无效，请重试");
      entry.value = outline;
      return outline;
    })();
  }
  if (entry.value) { state.outline = entry.value; state.error = ""; renderReaderOutline(); return; }
  state.loading = true;
  state.error = "";
  renderReaderOutline();
  try {
    const outline = await entry.promise;
    if (state.revision !== revision || state.snapshot !== snapshot || readerOutlineSnapshot(getSelectedDocument()) !== snapshot) return;
    state.outline = outline;
  } catch (error) {
    if (readerOutlineCache.get(snapshot) === entry) readerOutlineCache.delete(snapshot);
    if (state.revision !== revision || state.snapshot !== snapshot) return;
    state.error = error.message || "章节目录加载失败，请重试";
  } finally {
    if (state.revision === revision && state.snapshot === snapshot) {
      state.loading = false;
      renderReaderOutline();
    }
  }
}

function readerOutlineSentence(index, offset) {
  if (!index?.sentences?.length) return null;
  return index.sentences.find((sentence) => offset >= sentence.start && offset < sentence.end) ||
    index.sentences.find((sentence) => sentence.start >= offset) || null;
}

// 没有句子索引时（未校对的页），退回到「整理文本」里带偏移的文本节点。
function scrollReaderOutlineTarget(offset) {
  const container = typeof readerText === "undefined" ? null : readerText;
  const nodes = container?.querySelectorAll("[data-reader-text-start]") || [];
  if (!nodes.length) {
    if (container) container.scrollTop = 0;
    return null;
  }
  const target = Array.from(nodes).find((node) =>
    Number(node.dataset.readerTextStart) <= offset && offset < Number(node.dataset.readerTextEnd)) ||
    Array.from(nodes).find((node) => Number(node.dataset.readerTextStart) >= offset) || null;
  if (target) {
    target.scrollIntoView({ block: "center" });
    target.classList.add("is-outline-target");
    window.setTimeout(() => target.classList.remove("is-outline-target"), 2200);
  }
  return target;
}

async function navigateReaderOutline(id) {
  const state = readerOutlineState, item = getSelectedDocument();
  const entry = state.outline?.items.find((row) => row.id === id);
  if (!item || state.documentId !== item.id || !entry) return false;
  const token = ++state.navigationRevision;
  try {
    const beforePage = getSelectedPage();
    if (typeof saveReaderBeforeVisualNavigation === "function") {
      if (!await saveReaderBeforeVisualNavigation(item, beforePage)) throw new Error("请先保存当前页的修改");
    } else if (readerEditing) {
      throw new Error("请先保存当前页的修改");
    }
    if (getSelectedDocument()?.id !== item.id || token !== state.navigationRevision) return false;
    const live = getSelectedDocument();
    const page = live.pages.find((row) => row.id === entry.pageId);
    if (!page) throw new Error("目录对应的页面不存在，请重试");
    if (Number(entry.sourceRevision || 0) !== Number(page.processingRevision || 0)) {
      readerOutlineCache.delete(state.snapshot);
      throw new Error("章节目录已更新，请重试");
    }
    // 按页懒加载：先取回这页正文，再渲染与滚动定位。
    if (!pageTextLoaded(page)) await ensurePageText(live, page);
    // 等待期间用户可能已开始编辑或又点了别的目录项。
    if (typeof readerEditing !== "undefined" && readerEditing) return false;
    if (getSelectedDocument()?.id !== item.id || token !== state.navigationRevision) return false;
    state.activeId = id;
    selectedPageId = page.id;
    syncSelectionToUrl();
    renderReader();
    const index = await loadReaderIndex(live.id, page.id);
    if (token !== state.navigationRevision || getSelectedDocument()?.id !== live.id ||
        getSelectedPage()?.id !== page.id) return true;
    const currentPage = getSelectedPage();
    const sentence = index && typeof isReaderIndexValid === "function" && isReaderIndexValid(index, currentPage)
      ? readerOutlineSentence(index, entry.start) : null;
    if (sentence) {
      // 索引可能是在本次渲染之后才加载完的，重绘一次保证正文已经按句子切成节点。
      // 等待期间用户可能已进入编辑态，这时绝不能替换正在编辑的正文。
      if (!readerEditing && typeof readerText !== "undefined" && readerText &&
          !readerText.querySelector("[data-sentence-id]")) renderReader();
      if (typeof setReaderCitationSentence === "function") setReaderCitationSentence(sentence.id);
      else scrollReaderOutlineTarget(entry.start);
    } else {
      scrollReaderOutlineTarget(entry.start);
    }
    state.error = "";
    renderReaderOutline();
    return true;
  } catch (error) {
    if (token === state.navigationRevision && getSelectedDocument()?.id === item.id) {
      state.error = error.message || "章节定位失败，请重试";
      renderReaderOutline();
    }
    return false;
  }
}
