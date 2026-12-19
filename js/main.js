let selectedSmartMode = getSelectedConversation()?.mode || "chat";
let pendingDeleteConversationId = null;
let pendingDeleteDocumentId = null;

applyGlobalFont(localStorage.getItem(FONT_STORAGE_KEY));

fontOptionButtons.forEach((button) => {
  button.addEventListener("click", () => {
    applyGlobalFont(button.dataset.fontOption);
  });
});

openSettingsButton?.addEventListener("click", () => {
  syncResetPageLayoutButton();
  settingsDialog?.classList.remove("hidden");
});
closeSettingsButton?.addEventListener("click", () => settingsDialog?.classList.add("hidden"));
settingsDialog?.addEventListener("click", (event) => {
  if (event.target === settingsDialog) settingsDialog.classList.add("hidden");
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") settingsDialog?.classList.add("hidden");
});

// —— 首页布局：拖动左右栏边界与输入框上边线，尺寸保存在 localStorage ——
const HOME_LAYOUT_STORAGE_KEY = `${SITE_STORAGE_PREFIX}.homeLayout.schema1`;
const HOME_LAYOUT_LIMITS = {
  leftMin: 180,
  rightMin: 200,
  centerMin: 280,
  sideRatio: 0.38,
  dockTextMin: 56,
  messageMin: 160,
};

function clampHomeLayout(value, min, max) {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function readHomeLayout() {
  try {
    const raw = JSON.parse(localStorage.getItem(HOME_LAYOUT_STORAGE_KEY) || "{}");
    const layout = {};
    for (const key of ["left", "right", "dock", "dockText"]) {
      const value = Math.round(Number(raw?.[key]));
      if (Number.isFinite(value) && value > 0) {
        layout[key] = value;
      }
    }
    return layout;
  } catch (_) {
    return {};
  }
}

let homeLayout = readHomeLayout();

function saveHomeLayout() {
  try {
    if (Object.keys(homeLayout).length) {
      localStorage.setItem(HOME_LAYOUT_STORAGE_KEY, JSON.stringify(homeLayout));
    } else {
      localStorage.removeItem(HOME_LAYOUT_STORAGE_KEY);
    }
  } catch (_) {
    /* 存储不可用时只影响下次打开 */
  }
}

function homeLayoutNodes() {
  return {
    view: document.querySelector("#library-view"),
    board: document.querySelector(".home-board"),
    center: document.querySelector(".center-stack"),
    chat: document.querySelector(".home-sidebar.chat-sidebar"),
    library: document.querySelector(".home-sidebar.library-sidebar"),
    dock: document.querySelector("#smart-dock"),
    dockInput: document.querySelector("#search-input"),
  };
}

function setHomeLayoutVar(style, name, value) {
  if (value) {
    style.setProperty(name, `${Math.round(value)}px`);
  } else {
    style.removeProperty(name);
  }
}

// 把保存的尺寸换算成当前窗口允许的有效值，不修改保存值，窗口变小时自动收缩。
function applyHomeLayout() {
  const nodes = homeLayoutNodes();
  if (!nodes.view || !nodes.board) {
    return;
  }
  const boardWidth = nodes.board.clientWidth;
  if (!boardWidth) {
    return;
  }
  const style = nodes.view.style;
  let left = homeLayout.left;
  let right = homeLayout.right;
  const sideMax = boardWidth * HOME_LAYOUT_LIMITS.sideRatio;
  const sidesMax = boardWidth - HOME_LAYOUT_LIMITS.centerMin;
  if (left) {
    left = clampHomeLayout(left, HOME_LAYOUT_LIMITS.leftMin, Math.min(sideMax, sidesMax));
  }
  if (right) {
    right = clampHomeLayout(right, HOME_LAYOUT_LIMITS.rightMin, Math.min(sideMax, sidesMax));
  }
  const sidesTotal = (left || 0) + (right || 0);
  if (sidesTotal > sidesMax) {
    const scale = sidesMax / sidesTotal;
    if (left) {
      left = Math.max(HOME_LAYOUT_LIMITS.leftMin, Math.floor(left * scale));
    }
    if (right) {
      right = Math.max(HOME_LAYOUT_LIMITS.rightMin, Math.floor(right * scale));
    }
  }
  setHomeLayoutVar(style, "--home-left-width", left);
  setHomeLayoutVar(style, "--home-right-width", right);

  let dock = homeLayout.dock;
  let dockText = homeLayout.dockText;
  if (dock) {
    const overlap = Math.max(0, dock - (dockText || dock));
    const minDock = overlap + HOME_LAYOUT_LIMITS.dockTextMin;
    const stackHeight = nodes.center?.clientHeight || 0;
    const maxDock = stackHeight
      ? Math.max(minDock, stackHeight - HOME_LAYOUT_LIMITS.messageMin)
      : dock;
    dock = clampHomeLayout(dock, minDock, maxDock);
    dockText = Math.max(HOME_LAYOUT_LIMITS.dockTextMin, dock - overlap);
  }
  setHomeLayoutVar(style, "--home-dock-height", dock);
  setHomeLayoutVar(style, "--home-dock-textarea-height", dockText);
}

function trackHomeLayoutDrag(startEvent, axis, onMove, onEnd) {
  const pointerId = startEvent.pointerId;
  const captureTarget = startEvent.currentTarget;
  if (captureTarget?.setPointerCapture) {
    try {
      captureTarget.setPointerCapture(pointerId);
    } catch (_) {
      /* 不支持捕获时仍靠 document 监听 */
    }
  }
  const move = (event) => {
    if (event.pointerId !== pointerId) return;
    event.preventDefault();
    onMove(event);
  };
  const finish = (event) => {
    if (event.pointerId !== pointerId) return;
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", finish);
    document.removeEventListener("pointercancel", finish);
    document.body.classList.remove("home-resizing-col", "home-resizing-row");
    onEnd?.();
  };
  document.addEventListener("pointermove", move, { passive: false });
  document.addEventListener("pointerup", finish);
  document.addEventListener("pointercancel", finish);
  document.body.classList.add(axis === "x" ? "home-resizing-col" : "home-resizing-row");
}

function startHomeColumnResize(event, side) {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  const nodes = homeLayoutNodes();
  if (!nodes.board || !nodes.chat || !nodes.library || !nodes.center) return;
  event.preventDefault();
  const startX = event.clientX;
  const startWidth = (side === "left" ? nodes.chat : nodes.library).getBoundingClientRect().width;
  const centerWidth = nodes.center.getBoundingClientRect().width;
  const boardWidth = nodes.board.clientWidth;
  const sideMax = Math.max(0, Math.min(
    boardWidth * HOME_LAYOUT_LIMITS.sideRatio,
    startWidth + centerWidth - HOME_LAYOUT_LIMITS.centerMin,
  ));
  const min = side === "left" ? HOME_LAYOUT_LIMITS.leftMin : HOME_LAYOUT_LIMITS.rightMin;
  trackHomeLayoutDrag(event, "x", (moveEvent) => {
    const delta = moveEvent.clientX - startX;
    const next = clampHomeLayout(side === "left" ? startWidth + delta : startWidth - delta, min, sideMax);
    if (side === "left") {
      homeLayout.left = Math.round(next);
    } else {
      homeLayout.right = Math.round(next);
    }
    applyHomeLayout();
  }, saveHomeLayout);
}

function startHomeDockResize(event) {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  const nodes = homeLayoutNodes();
  if (!nodes.dock || !nodes.center || !nodes.dockInput) return;
  event.preventDefault();
  const startY = event.clientY;
  const startDock = nodes.dock.getBoundingClientRect().height;
  const startText = nodes.dockInput.getBoundingClientRect().height;
  const overlap = Math.max(0, startDock - startText);
  const minDock = overlap + HOME_LAYOUT_LIMITS.dockTextMin;
  const stackHeight = nodes.center.getBoundingClientRect().height;
  const maxDock = Math.max(minDock, stackHeight - HOME_LAYOUT_LIMITS.messageMin);
  trackHomeLayoutDrag(event, "y", (moveEvent) => {
    const next = clampHomeLayout(startDock + (startY - moveEvent.clientY), minDock, maxDock);
    homeLayout.dock = Math.round(next);
    homeLayout.dockText = Math.round(Math.max(HOME_LAYOUT_LIMITS.dockTextMin, next - overlap));
    applyHomeLayout();
  }, saveHomeLayout);
}

function nudgeHomeLayout(target, key, step) {
  const nodes = homeLayoutNodes();
  if (!nodes.board) return false;
  if (target === "dock") {
    if (key !== "ArrowUp" && key !== "ArrowDown") return false;
    if (!nodes.dock) return false;
    const startDock = nodes.dock.getBoundingClientRect().height;
    const startText = nodes.dockInput?.getBoundingClientRect().height || 0;
    const overlap = Math.max(0, startDock - startText);
    const next = Math.max(overlap + HOME_LAYOUT_LIMITS.dockTextMin,
      startDock + (key === "ArrowUp" ? step : -step));
    homeLayout.dock = Math.round(next);
    homeLayout.dockText = Math.round(Math.max(HOME_LAYOUT_LIMITS.dockTextMin, next - overlap));
  } else {
    if (key !== "ArrowLeft" && key !== "ArrowRight") return false;
    const isLeft = target === "left";
    const node = isLeft ? nodes.chat : nodes.library;
    if (!node) return false;
    const delta = (key === "ArrowRight" ? 1 : -1) * step;
    const width = node.getBoundingClientRect().width + (isLeft ? delta : -delta);
    const min = isLeft ? HOME_LAYOUT_LIMITS.leftMin : HOME_LAYOUT_LIMITS.rightMin;
    homeLayout[isLeft ? "left" : "right"] = Math.round(Math.max(min, width));
  }
  applyHomeLayout();
  saveHomeLayout();
  return true;
}

document.querySelectorAll("[data-home-resizer]").forEach((node) => {
  const target = node.dataset.homeResizer;
  node.addEventListener("pointerdown", (event) => {
    if (target === "dock") {
      startHomeDockResize(event);
    } else {
      startHomeColumnResize(event, target);
    }
  });
  node.addEventListener("keydown", (event) => {
    if (nudgeHomeLayout(target, event.key, event.shiftKey ? 24 : 8)) {
      event.preventDefault();
    }
  });
});

const resetPageLayoutButton = document.querySelector("#reset-page-layout");

// 当前页面是否有可还原的布局改动：首页看 homeLayout，阅览器看三栏宽度，文献库页没有可调项。
function hasResetPageLayout() {
  const page = document.body.dataset.page;
  if (page === "library") {
    return Object.keys(homeLayout).length > 0;
  }
  if (page === "reader" && typeof hasReaderColumnWidths === "function") {
    return hasReaderColumnWidths();
  }
  return false;
}

function syncResetPageLayoutButton() {
  const button = resetPageLayoutButton;
  if (!button) return;
  button.disabled = !hasResetPageLayout();
}

resetPageLayoutButton?.addEventListener("click", () => {
  const page = document.body.dataset.page;
  if (page === "library") {
    homeLayout = {};
    saveHomeLayout();
    applyHomeLayout();
  } else if (page === "reader" && typeof resetReaderColumnWidths === "function") {
    resetReaderColumnWidths();
  }
  syncResetPageLayoutButton();
});

applyHomeLayout();
syncResetPageLayoutButton();
window.addEventListener("resize", applyHomeLayout);
if (typeof ResizeObserver === "function") {
  const homeBoard = homeLayoutNodes().board;
  if (homeBoard) {
    new ResizeObserver(() => applyHomeLayout()).observe(homeBoard);
  }
}

document.querySelectorAll("[data-view]").forEach((button) => {
  button.addEventListener("click", () => setView(button.dataset.view));
});

document.querySelectorAll("[data-smart-mode]").forEach((button) => {
  button.addEventListener("click", () => {
    selectSmartMode(button.dataset.smartMode);
  });
});

document.querySelector("#close-document-form")?.addEventListener("click", closeDocumentForm);

formSheet?.addEventListener("click", (event) => {
  if (event.target === formSheet) {
    closeDocumentForm();
  }
});

deleteConversationDialog?.addEventListener("click", (event) => {
  if (event.target === deleteConversationDialog) {
    closeDeleteConversationDialog();
  }
});

cancelDeleteConversation?.addEventListener("click", closeDeleteConversationDialog);

confirmDeleteConversation?.addEventListener("click", () => {
  if (pendingDeleteDocumentId) {
    deleteDocument(pendingDeleteDocumentId);
    pendingDeleteDocumentId = null;
    closeDeleteConversationDialog();
    renderAll();
    return;
  }

  if (!pendingDeleteConversationId) {
    closeDeleteConversationDialog();
    return;
  }

  deleteConversation(pendingDeleteConversationId);
  pendingDeleteConversationId = null;
  searchInput.value = "";
  chronicleTopic.value = "";
  clearSmartResults();
  closeDeleteConversationDialog();
  renderAll();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && referenceDocumentDialog && !referenceDocumentDialog.classList.contains("hidden")) {
    closeReferenceDocumentDialog();
    return;
  }

  if (event.key === "Escape" && deleteConversationDialog && !deleteConversationDialog.classList.contains("hidden")) {
    closeDeleteConversationDialog();
  }
});

editChatTitleButton?.addEventListener("mousedown", (event) => {
  // 保持输入框焦点，避免点击按钮时先触发 blur 提交、再被 click 重新置为编辑态。
  if (chatTitleEditingId) {
    event.preventDefault();
  }
});

editChatTitleButton?.addEventListener("click", toggleChatTitleEdit);

chatTitleInput?.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    finishChatTitleEdit(true);
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    finishChatTitleEdit(false);
  }
});

chatTitleInput?.addEventListener("blur", (event) => {
  // 点击对号按钮时先失焦，交给按钮的点击逻辑处理，避免重复进入编辑态。
  if (event.relatedTarget === editChatTitleButton) {
    return;
  }
  if (chatTitleEditingId) {
    finishChatTitleEdit(true);
  }
});

newConversationButton?.addEventListener("click", () => {
  const currentConversation = getSelectedConversation();
  const busy = currentConversation && typeof conversationTurnRequests !== "undefined" &&
    conversationTurnRequests.has(currentConversation.id);
  if (currentConversation && !(currentConversation.turns || []).length && !busy && !currentConversation.locked) {
    searchInput?.focus();
    return;
  }
  conversationShareEditingId = "";
  conversationShareSelectionIds = new Set();
  createConversation("新对话", selectedSmartMode);  searchInput.value = "";
  chronicleTopic.value = "";
  clearSmartResults();
  renderAll();
  searchInput.focus();
});

document.querySelector("#jump-documents")?.addEventListener("click", () => {
  setView("documents");
});

document.querySelector("#file-input")?.addEventListener("change", (event) => {
  startRegistrationUploads(event.target.files);
  event.target.value = "";
});

// 每部分页数缩在「大串小并」选项里，只有选中它才可以编辑。
const chunkSizeInput = document.querySelector("#chunk-size-input");

function syncProcessingChunkInput() {
  if (!chunkSizeInput) return;
  const mode = form?.querySelector('input[name="processingMode"]:checked')?.value || "chunked";
  chunkSizeInput.disabled = mode !== "chunked";
}

form?.querySelectorAll('input[name="processingMode"]').forEach((input) => {
  input.addEventListener("change", syncProcessingChunkInput);
});
form?.addEventListener("reset", () => queueMicrotask(syncProcessingChunkInput));
syncProcessingChunkInput();

form?.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!currentUser?.id) return window.alert("请先登录后再登记文献。");
  registerSelectedUploads();
});

readerPrevPageButton?.addEventListener("click", () => {
  moveToAdjacentReaderPage(-1);
});

readerNextPageButton?.addEventListener("click", () => {
  moveToAdjacentReaderPage(1);
});

readerPageInput?.addEventListener("change", () => {
  moveToReaderPageIndex(readerPageInput.value);
});

readerPageInput?.addEventListener("keydown", (event) => {
  if (event.key !== "Enter") {
    return;
  }

  event.preventDefault();
  moveToReaderPageIndex(readerPageInput.value);
  readerPageInput.blur();
});

readerBackButton?.addEventListener("click", returnFromReader);

exportDocumentPdfButton?.addEventListener("click", exportPdf);

editDocumentButton?.addEventListener("click", async () => {
  const item = getSelectedDocument();
  const page = getSelectedPage();
  if (!item || !page || !readerText || !canEditDocument(item)) {
    return;
  }

  if (!readerEditing) {
    setReaderEditing(true);
    return;
  }

  const editedText = readerText.innerText.trim();
  if (editedText === getPagePrimaryText(page)) {
    setReaderEditing(false);
    renderAll();
    return;
  }

  editDocumentButton.disabled = true;
  try {
    await saveReaderPageText(item.id, page.id, editedText);
    setReaderEditing(false);
    renderAll();
    if (getSelectedDocument()?.id === item.id && getSelectedPage()?.id === page.id) renderReader();
    showUploadToast("整理文本已保存");
  } catch (error) {
    // 保存失败保留编辑态与输入内容，明确报错。
    editDocumentButton.disabled = false;
    showUploadToast(`整理文本保存失败：${error.message}`, 4200);
  }
});

document.querySelector("#smart-send")?.addEventListener("click", runSelectedSmartMode);

searchInput?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    runSelectedSmartMode();
  }
});

function runSelectedSmartMode() {
  if (selectedSmartMode === "search") {
    sendConversationTurn("search");
    return;
  }

  if (selectedSmartMode === "chronicle") {
    sendConversationTurn("chronicle");
    return;
  }

  sendConversationTurn("chat");
}

function renderSmartModeButtons() {
  if (!searchInput) {
    return;
  }
  const conversation = getSelectedConversation();
  const lockedMode = conversation?.locked ? conversation.mode : "";

  if (lockedMode) {
    selectedSmartMode = lockedMode;
  }

  document.querySelectorAll("[data-smart-mode]").forEach((button) => {
    const isActive = button.dataset.smartMode === selectedSmartMode;
    button.classList.toggle("active", isActive);
    button.disabled = Boolean(lockedMode && button.dataset.smartMode !== lockedMode);
  });
  updateSmartPlaceholder();
}

function selectSmartMode(mode) {
  const conversation = getSelectedConversation();

  if (conversation?.locked && conversation.mode !== mode) {
    selectedSmartMode = conversation.mode;
    renderSmartModeButtons();
    renderActiveConversation();
    return;
  }

  selectedSmartMode = mode;
  setDraftConversationMode(mode);
  renderSmartModeButtons();
  renderConversationList();
  renderActiveConversation();
}

function updateSmartPlaceholder() {
  const placeholders = {
    chat: "输入问题，系统会结合已整理文献回答",
    search: "输入人名、地名、机构、部队番号或原文短语",
    chronicle: "输入人物、地点、机构、战事或关键词",
  };

  searchInput.placeholder = placeholders[selectedSmartMode] || placeholders.chat;
}

function openDeleteConversationDialog(item) {
  pendingDeleteConversationId = item.id;
  pendingDeleteDocumentId = null;
  deleteConversationTitle.textContent = "删除对话";
  deleteConversationMessage.textContent = `确定删除“${item.title || "新对话"}”吗？`;
  deleteConversationDialog.classList.remove("hidden");
  confirmDeleteConversation.focus();
}

function openDeleteDocumentDialog(item) {
  if (!canEditDocument(item)) return;
  pendingDeleteDocumentId = item.id;
  pendingDeleteConversationId = null;
  deleteConversationTitle.textContent = "删除文献";
  deleteConversationMessage.textContent = `确定删除“${getDocumentDisplayTitle(item)}”吗？删除后不可找回。`;
  deleteConversationDialog.classList.remove("hidden");
  confirmDeleteConversation.focus();
}

function closeDeleteConversationDialog() {
  deleteConversationDialog.classList.add("hidden");
  pendingDeleteConversationId = null;
  pendingDeleteDocumentId = null;
}

function isLlmServiceConnected() {
  return llmServiceStatus?.classList.contains("service-ok");
}

function textValue(name) {
  return form.elements[name].value.trim();
}

function applyGlobalFont(fontKey) {
  const nextFont = fontKey === "kai" ? "kai" : "hei";
  document.documentElement.dataset.font = nextFont;
  localStorage.setItem(FONT_STORAGE_KEY, nextFont);

  fontOptionButtons.forEach((button) => {
    const isActive = button.dataset.fontOption === nextFont;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", String(isActive));
  });
}

function moveToAdjacentReaderPage(direction) {
  const item = getSelectedDocument();
  if (!item) {
    return;
  }

  ensureSelectedPage(item);
  const pages = sortedDocumentPages(item);
  const currentIndex = Math.max(0, pages.findIndex((page) => page.id === selectedPageId));
  const nextPage = pages[currentIndex + direction];

  if (!nextPage) {
    return;
  }

  selectedPageId = nextPage.id;
  renderAll();
}

function moveToReaderPageIndex(value) {
  const item = getSelectedDocument();
  if (!item) {
    return;
  }

  const pages = sortedDocumentPages(item);
  if (!pages.length) {
    renderAll();
    return;
  }

  const requestedIndex = Number.parseInt(value, 10) - 1;
  const targetIndex = Number.isFinite(requestedIndex)
    ? Math.min(Math.max(requestedIndex, 0), pages.length - 1)
    : 0;

  selectedPageId = pages[targetIndex].id;
  renderAll();
}

async function initializeApplication() {
  if (!(await ensureAuthenticated())) {
    return;
  }
  await initializeServerData();
  applyRouteSelection();
  if (typeof initializeReaderProgress === "function") {
    await initializeReaderProgress();
  }
  selectedSmartMode = getSelectedConversation()?.mode || selectedSmartMode;
  renderAll();
  renderSmartModeButtons();
  if (document.body.dataset.page === "documents") {
    const url = new URL(window.location.href);
    if (url.searchParams.get("new") === "1") {
      openDocumentForm();
      url.searchParams.delete("new");
      window.history.replaceState(null, "", url.href);
    }
  }
  resumePendingProcessingTasks();
  flushPendingProcessingCancels();
  startPeriodicSync();
  if (document.body.dataset.page !== "reader") {
    initializeDocumentPreparation();
  }
}

function resumePendingProcessingTasks() {
  documents.forEach((item) => {
    if (isProcessingTaskPending(item)) {
      startProcessingPolling(item);
      // 刷新结果由 refreshProcessingDocument 内的增量刷新处理，不能整页重绘：
      // 大文献的任务状态可能几秒后才返回，此时用户可能已经开始编辑正文。
      refreshProcessingDocument(item, { silent: true });
    }
  });
}

initializeApplication();
refreshOcrServiceStatus();
refreshEmbeddingServiceStatus();
refreshLlmServiceStatus();
refreshVersionStatus();
setInterval(refreshOcrServiceStatus, 10000);
setInterval(refreshEmbeddingServiceStatus, 10000);
setInterval(refreshLlmServiceStatus, 10000);
setInterval(refreshVersionStatus, 30000);
versionUpdateButton?.addEventListener("click", requestProjectUpdate);
