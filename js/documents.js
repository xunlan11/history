const DOCUMENT_DRAG_LONG_PRESS_MS = 420;
const DOCUMENT_DRAG_CANCEL_DISTANCE = 8;
let documentDragState = null;
// 阅读器当前正在请求正文的页；避免同一次重绘重复发起请求。
let readerPageLoadKey = "";
let suppressDocumentClickUntil = 0;
let readerReturnView = "library";
let readerReturnFolderId = "";
let readerEditing = false;
let chatTitleEditingId = "";

const PAGE_ROUTES = {
  library: "index.html",
  documents: "documents.html",
  reader: "reader.html",
};

function setReaderReturnView(name) {
  readerReturnView = name === "documents" ? "documents" : "library";
}

function returnFromReader() {
  setView(readerReturnView);
}

// 当前书架所在的文件夹（首页↔文献库互跳、进出文献页时带上它，落到对面还是同一层）。
function getCurrentShelfFolderId() {
  const listNode = documentList || allDocumentList;
  return listNode ? listNode.dataset.folderId || "" : readerReturnFolderId;
}

function setView(name) {
  const route = PAGE_ROUTES[name];
  if (!route) {
    return;
  }

  const url = new URL(route, window.location.href);
  if (name === "reader" && selectedDocumentId) {
    url.searchParams.set("document", selectedDocumentId);
    const folderId = getCurrentShelfFolderId();
    if (folderId) url.searchParams.set("folder", folderId);
  } else if (name === "documents" || name === "library") {
    const folderId = getCurrentShelfFolderId();
    if (folderId) url.searchParams.set("folder", folderId);
    if ((documentList || allDocumentList)?.dataset.publicLibrary === "true") url.searchParams.set("publicLibrary", "true");
  }

  const currentFrom = new URL(window.location.href).searchParams.get("from");
  const returnView = name === "reader" ? readerReturnView : currentFrom;
  if (name === "reader" && returnView === "documents") {
    url.searchParams.set("from", "documents");
  }

  window.location.assign(url.href);
}

function applyRouteSelection() {
  const params = new URL(window.location.href).searchParams;
  const documentId = params.get("document");
  const pageId = params.get("page");

  // 从对面页带过来的文件夹：确认存在就先把书架切到那一层，后面的首次渲染就是它。
  // 文献页没有书架列表，记下来供返回时带回首页/文献库。
  const folderId = params.get("folder");
  if (folderId && getShelfState().folders.some((entry) => entry.id === folderId)) {
    const listNode = documentList || allDocumentList;
    if (listNode) listNode.dataset.folderId = folderId;
    else readerReturnFolderId = folderId;
  }

  if (params.get("publicLibrary") === "true") {
    const listNode = documentList || allDocumentList;
    if (listNode) listNode.dataset.publicLibrary = "true";
  }

  if (documentId && documents.some((item) => item.id === documentId)) {
    selectedDocumentId = documentId;
  }

  const item = getSelectedDocument();
  if (pageId && item?.pages.some((page) => page.id === pageId)) {
    selectedPageId = pageId;
  } else if (item) {
    ensureSelectedPage(item);
  }

  setReaderReturnView(params.get("from") === "documents" ? "documents" : "library");
}

function syncSelectionToUrl() {
  const pageName = document.body.dataset.page;
  if (pageName !== "reader" || !selectedDocumentId) {
    return;
  }

  const url = new URL(window.location.href);
  url.searchParams.set("document", selectedDocumentId);
  if (selectedPageId) {
    url.searchParams.set("page", selectedPageId);
  }
  window.history.replaceState(null, "", url.href);
}

function renderAll() {
  renderConversationList();
  renderActiveConversation();
  if (typeof renderReferenceDocuments === "function") {
    renderReferenceDocuments();
  }
  if (typeof renderConversationAttachments === "function") {
    renderConversationAttachments();
  }
  renderDocumentList();
  renderReader();
  renderReaderSidebar();
  renderSmartEmpty();
  renderSmartModeButtons();
  syncSelectionToUrl();
}

function renderConversationList() {
  if (!conversationList) {
    return;
  }
  // 重建列表时滚动容器会被清空，scrollTop 会被浏览器夹到 0；
  // 后台增量同步触发重绘时不应改变用户当前的浏览位置。
  const scrollTop = conversationList.scrollTop;
  try {
    renderConversationListContent();
  } finally {
    conversationList.scrollTop = scrollTop;
  }
}

function renderConversationListContent() {
  conversationList.innerHTML = "";

  if (!conversations.length) {
    const empty = document.createElement("div");
    empty.className = "conversation-empty";
    empty.textContent = "暂无对话";
    conversationList.append(empty);
    return;
  }

  let activeDateGroup = "";
  getSortedConversations().forEach((item) => {
    const dateGroup = getConversationDateGroup(item);

    if (dateGroup !== activeDateGroup) {
      activeDateGroup = dateGroup;
      conversationList.append(createConversationDateHeading(dateGroup));
    }

    const row = document.createElement("article");
    const button = document.createElement("button");
    const shareButton = document.createElement("button");
    const deleteButton = document.createElement("button");
    const title = document.createElement("strong");
    const meta = document.createElement("span");

    row.className = "conversation-row";
    row.classList.toggle("active", item.id === selectedConversationId);
    button.className = "conversation-item";
    button.type = "button";
    title.textContent = item.title || "新对话";
    meta.className = "conversation-mode";
    const referenceCount = getConversationReferenceDocumentIds(item).length;
    const attachmentCount = getConversationAttachments(item).length;
    meta.textContent = [
      getConversationModeLabel(item.mode),
      referenceCount ? `${referenceCount} 篇` : "",
      attachmentCount ? `${attachmentCount} 个文件` : "",
    ].filter(Boolean).join(" · ");
    button.append(title, meta);
    button.addEventListener("click", () => {
      if (typeof conversationShareEditingId !== "undefined" && conversationShareEditingId) {
        conversationShareEditingId = "";
        conversationShareSelectionIds = new Set();
      }
      selectedConversationId = item.id;
      selectedSmartMode = item.mode || "chat";
      renderSmartModeButtons();
      searchInput.value = "";
      chronicleTopic.value = "";
      renderConversationList();
      renderActiveConversation();
      renderReferenceDocuments();
      renderConversationAttachments();
      messageFeed.scrollTop = messageFeed.scrollHeight;
    });

    shareButton.className = "conversation-share";
    shareButton.classList.toggle("active", Boolean(item.share?.active && item.share?.token));
    shareButton.type = "button";
    shareButton.title = item.share?.active ? "编辑分享内容" : "分享对话";
    shareButton.setAttribute("aria-label", item.share?.active ? `编辑分享：${item.title || "新对话"}` : `分享对话：${item.title || "新对话"}`);
    shareButton.textContent = item.share?.active ? "↗" : "分享";
    shareButton.addEventListener("click", (event) => {
      event.stopPropagation();
      openConversationShareEditor(item);
    });

    deleteButton.className = "conversation-delete";
    deleteButton.type = "button";
    deleteButton.title = "删除对话";
    deleteButton.setAttribute("aria-label", `删除对话：${item.title || "新对话"}`);
    deleteButton.textContent = "×";
    deleteButton.addEventListener("click", () => {
      openDeleteConversationDialog(item);
    });

    row.append(button, shareButton, deleteButton);
    conversationList.append(row);
  });
}

function getSortedConversations() {
  return conversations.slice().sort((a, b) => {
    return getConversationTime(b) - getConversationTime(a);
  });
}

function getConversationTime(item) {
  const value = item.updatedAt || item.createdAt || "";
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function getConversationDateGroup(item) {
  const value = item.updatedAt || item.createdAt || "";
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "未归档";
  }

  const now = new Date();
  const dayMs = 24 * 60 * 60 * 1000;
  if (now.getTime() - date.getTime() <= 30 * dayMs) {
    return "30 天内";
  }

  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function createConversationDateHeading(label) {
  const node = document.createElement("h3");
  node.className = "conversation-date-heading";
  node.textContent = label;
  return node;
}

function renderActiveConversation() {
  if (!chatTitle || !chatHint) {
    return;
  }
  const conversation = getSelectedConversation();

  // 切换对话时退出标题编辑态，避免把输入框留在别的对话上。
  if (chatTitleEditingId && chatTitleEditingId !== conversation?.id) {
    setChatTitleEditMode("");
  }

  if (!chatTitleEditingId) {
    chatTitle.textContent = conversation?.title || "新对话";
  }

  if (editChatTitleButton) {
    // 修改符号常驻占位，否则有/无对话时标题会左右跳动；没有对话时置灰不可点。
    editChatTitleButton.disabled = !conversation;
    editChatTitleButton.classList.remove("hidden");
  }

  chatHint.textContent = getConversationModeLabel(selectedSmartMode);
  if (typeof renderConversationTurns === "function") renderConversationTurns();
  if (typeof renderConversationShareEditor === "function") renderConversationShareEditor();
}

function setChatTitleEditMode(conversationId) {
  chatTitleEditingId = conversationId || "";
  const active = Boolean(chatTitleEditingId);

  if (!chatTitle || !chatTitleInput || !editChatTitleButton) {
    return;
  }

  chatTitle.classList.toggle("hidden", active);
  chatTitleInput.classList.toggle("hidden", !active);
  editChatTitleButton.classList.toggle("editing", active);
  editChatTitleButton.setAttribute("aria-label", active ? "保存对话标题" : "修改对话标题");
}

function startChatTitleEdit() {
  const conversation = getSelectedConversation();
  if (!conversation || !chatTitleInput) {
    return;
  }

  chatTitleInput.value = conversation.title || "";
  setChatTitleEditMode(conversation.id);
  chatTitleInput.focus();
  chatTitleInput.select();
}

function finishChatTitleEdit(commit) {
  const conversation = getSelectedConversation();
  const editingId = chatTitleEditingId;
  setChatTitleEditMode("");

  if (commit && conversation && conversation.id === editingId && chatTitleInput) {
    const resolvedTitle = chatTitleInput.value.trim() || "新对话";
    if (resolvedTitle !== (conversation.title || "")) {
      conversation.title = resolvedTitle;
      conversation.updatedAt = new Date().toISOString();
      persistConversations();
    }
  }

  renderActiveConversation();
  renderConversationList();
}

function toggleChatTitleEdit() {
  if (chatTitleEditingId) {
    finishChatTitleEdit(true);
  } else {
    startChatTitleEdit();
  }
}

function getConversationModeLabel(mode) {
  if (mode === "search") {
    return "检索";
  }

  if (mode === "chronicle") {
    return "编年";
  }

  return "对话";
}

function renderDocumentList() {
  // 后台登记/同步更新不能在拖拽过程中把卡片摘除。
  if (documentDragState?.phase === "dragging") return;
  renderBookShelf(documentList, documentCount);
  renderBookShelf(allDocumentList, allDocumentCount);
}

function renderBookShelf(listNode, countNode) {
  if (!listNode || !countNode) return;
  // 重建卡片时 innerHTML 清空会让滚动容器在这一瞬间没有高度，scrollTop 被浏览器夹到 0；
  // 后台增量同步等触发的重绘因此会把正在翻阅的书架弹回顶部。渲染前后保留滚动位置。
  const stage = listNode.closest("[data-shelf-stage]");
  const scrollTop = stage ? stage.scrollTop : 0;
  try {
    renderBookShelfContent(listNode, countNode);
  } finally {
    if (stage) stage.scrollTop = scrollTop;
  }
}

function renderBookShelfContent(listNode, countNode) {
  const state = getShelfState();
  const folder = state.folders.find((entry) => entry.id === listNode.dataset.folderId);
  listNode.dataset.folderId = folder?.id || "";
  listNode.innerHTML = "";
  countNode.textContent = `共 ${countShelfDocuments(state, folder?.id || "")} 项`;
  // 层级信息放在页面大标题里；书架里只排卡片。
  renderShelfTitle(listNode, folder, state);
  const query = getShelfSearchQuery(listNode);
  if (listNode.dataset.publicLibrary === "true") {
    const publicDocuments = getPublicLibraryDocuments();
    countNode.textContent = `共 ${publicDocuments.length} 项`;
    listNode.append(createPublicLibraryReturnCard(listNode, folder, state));
    if (query) renderShelfSearchResults(listNode, countNode, publicDocuments, query);
    else for (const item of publicDocuments) listNode.append(createBookCard(item, documents.indexOf(item)));
    return;
  }
  // 固定顺序：新增文献 → 新建文件夹 →（文件夹内）上一级 → 公开文献库。
  listNode.append(createShelfAddCard());
  listNode.append(createShelfCreateCard(folder?.id || ""));
  if (folder) listNode.append(createShelfParentCard(listNode, folder, state));
  listNode.append(createPublicLibraryCard(listNode));
  if (query) {
    renderShelfSearchResults(listNode, countNode, getShelfSearchDocuments(state, folder?.id || ""), query);
    return;
  }
  const documentsById = new Map(documents.map((item, index) => [item.id, { item, index }]));
  const foldersById = new Map(state.folders.map((entry) => [entry.id, entry]));
  const keys = folder ? folder.order : state.order;
  for (const key of keys) {
    if (key.startsWith("folder:")) {
      const entry = foldersById.get(key.slice(7));
      if (entry) listNode.append(createShelfFolderCard(entry, state));
    } else {
      const entry = documentsById.get(key.slice(9));
      if (entry) listNode.append(createBookCard(entry.item, entry.index));
    }
  }
}

function renderShelfSearchResults(listNode, countNode, scopedDocuments, query) {
  const matches = scopedDocuments.filter((item) => matchesShelfSearch(item, query));
  countNode.textContent = `匹配 ${matches.length} / ${scopedDocuments.length} 项`;
  for (const item of matches) listNode.append(createBookCard(item, documents.indexOf(item)));
  if (!matches.length) {
    const empty = emptyState("没有匹配的文献。");
    empty.classList.add("shelf-search-empty");
    listNode.append(empty);
  }
}

const BOOK_COVER_CLASSES = Array.from({ length: DOCUMENT_COVER_VARIANT_COUNT }, (_, index) => `cover-${index}`);

// 把文献的可见字段写进一张已存在的卡片；新建卡片和原地刷新共用，保证两处显示一致。
function fillBookCard(card, item, index) {
  const openButton = card.querySelector(".select-document");
  const cover = card.querySelector(".book-cover");
  const canEdit = canEditDocument(item);
  const uploadText = describeDocumentProcessingState(item.id);
  const preparationText = typeof describeDocumentPreparation === "function" ? describeDocumentPreparation(item.id) : "";
  const backendStatusPending = item.processingTask?.backendManaged &&
    (isDocumentRegistrationPending(item) || isProcessingTaskPending(item));
  const statusText = uploadText || preparationText || (backendStatusPending ? item.status : "");

  card.classList.toggle("selected", item.id === selectedDocumentId);
  card.classList.remove(...BOOK_COVER_CLASSES);
  card.classList.add(`cover-${normalizeCoverVariant(item.coverVariant, index)}`);
  card.classList.toggle("is-preparing", Boolean(!uploadText && preparationText));
  card.classList.toggle("read-only", !canEdit);
  card.dataset.documentId = item.id;
  card.dataset.shelfKey = `document:${item.id}`;
  card.dataset.documentIndex = String(index);
  if (canEdit) openButton.removeAttribute("title");
  else openButton.title = "预览公开文献，可下载到我的文献库后编辑";
  card.querySelector(".book-title").textContent = getDocumentDisplayTitle(item);
  card.querySelector(".book-year").textContent = item.year || "年份未录";
  const pagesNode = card.querySelector(".book-pages");
  pagesNode.textContent = statusText ? shortenDocumentCardStatus(statusText) : `${item.pages.length} 页`;
  pagesNode.classList.toggle("is-status", Boolean(statusText));
  if (statusText) pagesNode.title = statusText;
  else pagesNode.removeAttribute("title");
  card.querySelector(".book-author").textContent = item.author || "著者未录";
  cover.setAttribute("aria-hidden", "true");
  const coverImageSource = item.coverImageUrl || item.coverImageDataUrl || "";
  cover.classList.toggle("image-cover", Boolean(coverImageSource));
  if (coverImageSource) cover.style.setProperty("--cover-image", `url("${coverImageSource}")`);
  else cover.style.removeProperty("--cover-image");
}

function createBookCard(item, index) {
  if (!cardTemplate) {
    return document.createDocumentFragment();
  }
  const node = cardTemplate.content.cloneNode(true);
  const card = node.querySelector("article");
  const openButton = node.querySelector(".select-document");

  card.setAttribute("aria-grabbed", "false");
  fillBookCard(card, item, index);

  const openDocumentFromCard = async () => {
    if (Date.now() < suppressDocumentClickUntil || documentDragState?.phase === "dragging") {
      return;
    }

    if (isPublicLibraryDocument(item)) {
      openPublicDocumentPreview(getLiveDocument(item.id) || item, { folderId: getCurrentShelfFolderId() });
      return;
    }

    const current = getLiveDocument(item.id) || item;
    if (current.processingTask?.backendManaged && isDocumentRegistrationPending(current)) {
      if (canEditDocument(current) && current.registration?.status === "failed") {
        if (!window.confirm("登记处理失败，是否重试失败阶段？")) return;
        applyBackendProcessingDocument(current.id, await requestBackendProcessing(current.id, { method: "POST", suffix: "/retry" }));
      }
      startProcessingPolling(getLiveDocument(item.id));
    }
    const ready = getLiveDocument(item.id);
    if (!ready) return;
    selectedDocumentId = ready.id;
    ensureSelectedPage(ready);
    setReaderReturnView(document.body.dataset.page === "documents" ? "documents" : "library");
    setView("reader");
  };

  openButton.addEventListener("click", (event) => {
    event.stopPropagation();
    openDocumentFromCard();
  });
  card.addEventListener("click", () => {
    openDocumentFromCard();
  });
  card.addEventListener("pointerdown", (event) => {
    prepareDocumentDrag(event, card, item.id);
  });
  card.addEventListener("contextmenu", (event) => {
    if (documentDragState?.documentId === item.id) {
      event.preventDefault();
    }
  });

  return node;
}

// 原地刷新已经渲染出来的卡片：不替换节点，保留焦点、悬停、文本选区与已绑定的事件。
function refreshDocumentCardNode(documentId) {
  const item = getLiveDocument(documentId);
  if (!item) return false;
  const index = documents.indexOf(item);
  let updated = false;
  document.querySelectorAll(".book-card[data-document-id]").forEach((card) => {
    if (card.dataset.documentId !== documentId) return;
    fillBookCard(card, item, index);
    updated = true;
  });
  return updated;
}

// 书架搜索按文献信息过滤，标题/作者等变化可能改变命中集合，这种情况必须重排列表。
function shelfSearchActive() {
  return Boolean(getShelfSearchQuery(document.querySelector("[data-shelf-list]")));
}

function prepareDocumentDrag(event, card, itemId, kind = "document") {
  if (event.button !== 0 || !event.isPrimary) return;
  if (kind === "document" && !canEditDocument(documents.find((item) => item.id === itemId))) return;
  const listNode = card.closest(".document-list");
  if (!listNode || getShelfSearchQuery(listNode)) return;
  clearDocumentDragState();
  documentDragState = {
    phase: "pending", kind,
    documentId: kind === "document" ? itemId : null,
    folderId: kind === "folder" ? itemId : null,
    card, listNode,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    clientX: event.clientX,
    clientY: event.clientY,
    timer: window.setTimeout(startDocumentDrag, DOCUMENT_DRAG_LONG_PRESS_MS),
  };
  document.addEventListener("pointermove", handleDocumentDragMove, { passive: false });
  document.addEventListener("pointerup", finishDocumentDrag, { passive: false });
  document.addEventListener("pointercancel", finishDocumentDrag, { passive: false });
  document.addEventListener("keydown", handleDocumentDragKeydown);
}

function startDocumentDrag() {
  if (!documentDragState || documentDragState.phase !== "pending") return;
  const state = documentDragState;
  state.card.setPointerCapture?.(state.pointerId);
  const rect = state.card.getBoundingClientRect();
  const previewNode = state.card.cloneNode(true);
  previewNode.classList.add("book-drag-preview");
  previewNode.classList.remove("selected");
  previewNode.setAttribute("aria-hidden", "true");
  previewNode.style.width = `${rect.width}px`;
  previewNode.style.height = `${rect.height}px`;
  document.body.append(previewNode);
  state.previewNode = previewNode;
  state.offsetX = state.startX - rect.left;
  state.offsetY = state.startY - rect.top;
  state.phase = "dragging";
  state.card.classList.add("dragging");
  state.card.setAttribute("aria-grabbed", "true");
  state.listNode.classList.add("is-reordering");
  // 「返回上一级」对文献和文件夹都能投放（把这一项移到上层），所以不受可删除与否影响。
  setShelfParentMode(state.listNode, true);
  if (state.kind === "folder" || canEditDocument(documents.find((item) => item.id === state.documentId))) {
    setDocumentTrashMode(state.listNode, true, state.kind);
  }
  document.body.classList.add("document-drag-active");
  updateDocumentDragPreview(state.startX, state.startY);
  state.scrollFrame = window.requestAnimationFrame(scrollDocumentDrag);
}

function handleDocumentDragMove(event) {
  const state = documentDragState;
  if (!state || event.pointerId !== state.pointerId) return;
  const distance = Math.hypot(event.clientX - state.startX, event.clientY - state.startY);
  if (state.phase === "pending") {
    if (distance <= DOCUMENT_DRAG_CANCEL_DISTANCE) return;
    if (event.pointerType === "mouse") startDocumentDrag();
    else { clearDocumentDragState(); return; }
  }
  event.preventDefault();
  window.clearTimeout(state.reorderTimer);
  state.clientX = event.clientX;
  state.clientY = event.clientY;
  updateDocumentDragPreview(event.clientX, event.clientY);
  updateDocumentTrashHover(event);
  if (updateShelfDropHover(event)) return;
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".book-card[data-shelf-key]");
  if (!target || target === state.card || target.closest(".document-list") !== state.listNode) return;
  const shouldPlaceAfter = isPointerAfterCard(event, target.getBoundingClientRect());
  const reorder = () => {
    if (documentDragState === state && target.parentNode === state.listNode) {
      state.listNode.insertBefore(state.card, shouldPlaceAfter ? target.nextSibling : target);
    }
  };
  if (target.classList.contains("folder-card")) {
    // 划过文件夹边缘时仍应落到其投放区。
    state.reorderTimer = window.setTimeout(reorder, 240);
  } else {
    reorder();
  }
}

function scrollDocumentDrag() {
  const state = documentDragState;
  if (!state || state.phase !== "dragging") return;
  const stage = state.listNode.closest("[data-shelf-stage]");
  const rect = stage.getBoundingClientRect();
  const previousScroll = stage.scrollTop;
  if (state.clientX >= rect.left && state.clientX <= rect.right &&
      state.clientY >= rect.top && state.clientY <= rect.bottom) {
    if (state.clientY < rect.top + 40) stage.scrollTop -= 10;
    else if (state.clientY > rect.bottom - 40) stage.scrollTop += 10;
  }
  if (stage.scrollTop !== previousScroll) {
    window.clearTimeout(state.reorderTimer);
    const position = { clientX: state.clientX, clientY: state.clientY };
    updateShelfDropHover(position);
    updateDocumentTrashHover(position);
  }
  state.scrollFrame = window.requestAnimationFrame(scrollDocumentDrag);
}

function updateDocumentDragPreview(clientX, clientY) {
  if (!documentDragState?.previewNode) return;
  const x = clientX - documentDragState.offsetX;
  const y = clientY - documentDragState.offsetY;
  documentDragState.previewNode.style.transform = `translate3d(${x}px, ${y}px, 0) rotate(-2deg)`;
}

function isPointerAfterCard(event, rect) {
  const centerY = rect.top + rect.height / 2;
  const centerX = rect.left + rect.width / 2;
  if (Math.abs(event.clientY - centerY) > rect.height / 3) return event.clientY > centerY;
  return event.clientX > centerX;
}

function finishDocumentDrag(event) {
  const state = documentDragState;
  if (!state || event.pointerId !== state.pointerId) return;
  const wasDragging = state.phase === "dragging";
  let deletedItem = null;
  let dissolvedFolderId = null;
  let deletedFolderId = null;
  if (wasDragging) {
    event.preventDefault();
    suppressDocumentClickUntil = Date.now() + 450;
    if (event.type !== "pointercancel") {
      const dropTarget = getShelfDropTarget(event, state);
      const trash = getDocumentTrashTarget(event, state.listNode);
      const dissolve = state.kind === "folder" ? getDocumentDissolveTarget(event, state.listNode) : null;
      if (trash) {
        // 故纸堆：文献按确认流程删除；文件夹连内容一起递归删除。
        if (state.kind === "folder") deletedFolderId = state.folderId;
        else {
          const item = documents.find((entry) => entry.id === state.documentId);
          if (canEditDocument(item)) deletedItem = item;
        }
      } else if (dissolve) {
        // 解散文件夹：只删掉这一层，文献和子文件夹移到上一层。
        dissolvedFolderId = state.folderId;
      } else if (dropTarget) {
        moveShelfEntry(state.kind, state.kind === "folder" ? state.folderId : state.documentId, dropTarget.dataset.folderId || "");
      } else {
        syncShelfOrderFromList(state.listNode);
        saveShelfState();
      }
    }
  }
  clearDocumentDragState();
  if (wasDragging) renderDocumentList();
  if (deletedItem) openDeleteDocumentDialog(deletedItem);
  if (deletedFolderId && requestDeleteShelfFolder(deletedFolderId)) renderDocumentList();
  if (dissolvedFolderId && requestDissolveShelfFolder(dissolvedFolderId)) renderDocumentList();
}

function handleDocumentDragKeydown(event) {
  if (event.key !== "Escape" || !documentDragState) return;
  event.preventDefault();
  finishDocumentDrag({ type: "pointercancel", pointerId: documentDragState.pointerId, preventDefault() {} });
}

function clearDocumentDragState() {
  if (!documentDragState) return;
  window.clearTimeout(documentDragState.timer);
  window.clearTimeout(documentDragState.reorderTimer);
  window.cancelAnimationFrame?.(documentDragState.scrollFrame);
  try {
    documentDragState.card.releasePointerCapture?.(documentDragState.pointerId);
  } catch {
    // 指针被取消时浏览器可能已经释放了捕获。
  }
  documentDragState.card.classList.remove("dragging");
  documentDragState.card.setAttribute("aria-grabbed", "false");
  documentDragState.listNode.classList.remove("is-reordering");
  documentDragState.dropTarget?.classList.remove("shelf-drop-hover");
  setDocumentTrashMode(documentDragState.listNode, false);
  setShelfParentMode(documentDragState.listNode, false);
  documentDragState.previewNode?.remove();
  document.body.classList.remove("document-drag-active");
  document.removeEventListener("pointermove", handleDocumentDragMove);
  document.removeEventListener("pointerup", finishDocumentDrag);
  document.removeEventListener("pointercancel", finishDocumentDrag);
  document.removeEventListener("keydown", handleDocumentDragKeydown);
  documentDragState = null;
}

function getDocumentTrashTarget(event, listNode) {
  const target = document
    .elementFromPoint(event.clientX, event.clientY)
    ?.closest(".shelf-add-card");

  if (!target || target.closest(".document-list") !== listNode) {
    return null;
  }

  return target;
}

// 拖拽文件夹时「新建文件夹」卡片会变成「解散文件夹」，它就是解散的投放目标。
function getDocumentDissolveTarget(event, listNode) {
  const target = document
    .elementFromPoint(event.clientX, event.clientY)
    ?.closest(".shelf-create-card");

  if (!target || target.closest(".document-list") !== listNode) {
    return null;
  }

  return target;
}

function updateDocumentTrashHover(event) {
  if (!documentDragState) return;
  const state = documentDragState;
  const canDelete = state.kind === "folder" || canEditDocument(documents.find((item) => item.id === state.documentId));
  const card = state.listNode.querySelector(".shelf-add-card");
  card?.classList.toggle("trash-hover", canDelete && Boolean(getDocumentTrashTarget(event, state.listNode)));
  const dissolveCard = state.listNode.querySelector(".shelf-create-card");
  dissolveCard?.classList.toggle(
    "dissolve-hover",
    state.kind === "folder" && Boolean(getDocumentDissolveTarget(event, state.listNode)),
  );
}

// 拖拽期间切换两张卡片的第二形态：
// 新增文献 → 故纸堆（拖入即删除；文件夹则递归删除其全部内容）；
// 新建文件夹 → 解散文件夹（拖入即删掉这一层，内容上移）。只在拖文件夹时启用解散。
function setDocumentTrashMode(listNode, isActive, kind = "document") {
  const card = listNode.querySelector(".shelf-add-card");
  if (card) {
    card.classList.toggle("trash-active", isActive);
    card.classList.remove("trash-hover");
    const icon = card.querySelector(".shelf-utility-icon");
    if (icon) icon.textContent = isActive ? "×" : "＋";
    const name = card.querySelector(".folder-name");
    if (name) name.textContent = isActive ? "故纸堆" : "新增文献";
    const hint = card.querySelector("small");
    if (hint) {
      // 拖文献进去是删除，拖文件夹进去是递归删除（连里面的内容一起删）。
      hint.textContent = isActive ? (kind === "folder" ? "递归删除" : "删除") : "";
      hint.hidden = !isActive;
    }
  }
  setShelfDissolveMode(listNode, isActive && kind === "folder");
}

function openDocumentForm() {
  if (!formSheet) {
    window.location.assign(new URL("documents.html?new=1", window.location.href).href);
    return;
  }
  formSheet.dataset.shelfFolderId = (documentList || allDocumentList)?.dataset.folderId || "";
  formSheet.classList.remove("hidden");
  document.querySelector("#file-input").focus();
}

function closeDocumentForm() {
  if (registrationBatch?.status === "submitting") return;
  cancelRegistrationUpload();
  form?.reset();
  formSheet?.classList.add("hidden");
}

function renderReader() {
  if (!readerTitle || !readerPageStatus || !readerPageInput || !readerPageTotal || !readerOriginalPreview || !readerText) {
    return;
  }

  const linkRevision = resetReaderLink();
  const item = getSelectedDocument();
  // 切换文献时恢复该文献上次的工具栏卡片展开状态。
  if (typeof syncReaderSidebarDocument === "function") syncReaderSidebarDocument(item?.id || "");
  readerOriginalPreview.innerHTML = "";
  readerText.innerHTML = "";
  readerNotes.innerHTML = "";
  readerOriginalPreview.classList.remove("is-empty");
  readerText.classList.remove("is-empty");
  readerNotes.classList.add("hidden");

  if (!item) {
    if (typeof syncReaderSearch === "function") syncReaderSearch(null);
    if (typeof syncReaderVisualCatalog === "function") syncReaderVisualCatalog(null);
    if (typeof syncReaderOutline === "function") syncReaderOutline(null);
    setReaderEditing(false);
    readerTitle.textContent = "未选择文献";
    readerPageInput.value = "";
    readerPageInput.dataset.pageId = "";
    readerPageInput.disabled = true;
    readerPageInput.removeAttribute("max");
    readerPageTotal.textContent = "/ 0 页";
    readerPageStatus.setAttribute("aria-label", "未选择页");
    readerPrevPageButton.disabled = true;
    readerNextPageButton.disabled = true;
    exportDocumentPdfButton.disabled = true;
    editDocumentButton.disabled = true;
    if (typeof syncReviseDocumentButton === "function") syncReviseDocumentButton(null);
    readerOriginalPreview.classList.add("is-empty");
    readerText.classList.add("is-empty");
    readerOriginalPreview.append(readerEmptyState("请先在文献库打开一项文献"));
    readerText.append(readerEmptyState("尚无整理文本"));
    if (typeof renderReaderAnnotation === "function") {
      renderReaderAnnotation(null, null);
    }
    return;
  }

  ensureSelectedPage(item);
  const page = getSelectedPage();
  // 按页懒加载：只请求当前页正文；加载完成后如果仍停在这页就重绘一次。
  if (page && !pageTextLoaded(page) && !readerEditing) {
    const loadKey = JSON.stringify([item.id, page.id]);
    if (readerPageLoadKey !== loadKey) {
      readerPageLoadKey = loadKey;
      ensurePageText(item, page).then((loaded) => {
        if (readerPageLoadKey === loadKey) readerPageLoadKey = "";
        const current = getSelectedDocument();
        if (!current || current.id !== item.id) return;
        if (getSelectedPage()?.id !== page.id) return;
        if (readerEditing) return;
        if (!loaded) {
          readerText.textContent = "本页载入失败，请稍后重试";
          return;
        }
        renderReader();
      });
    }
  }
  if (typeof syncReaderVisualCatalog === "function") syncReaderVisualCatalog(item);
  if (typeof syncReaderOutline === "function") syncReaderOutline(item);
  const canEdit = canEditDocument(item);
  const editingPageKey = JSON.stringify([currentUser?.id, item.id, page?.id]);
  if (!canEdit || readerEditingPageKey !== editingPageKey) readerEditing = false;
  readerEditingPageKey = editingPageKey;
  if (typeof syncReaderSearch === "function") syncReaderSearch(item);
  const sortedPages = sortedDocumentPages(item);
  const pageIndex = Math.max(0, sortedPages.findIndex((entry) => entry.id === page?.id));

  readerTitle.textContent = getDocumentDisplayTitle(item);
  // 后台重绘（同步、处理进度）不能覆盖用户正在输入的页码：
  // 只有输入框未聚焦、或确实翻到了另一页时才回填，否则保留用户输入。
  const pageId = page?.id || "";
  if (document.activeElement !== readerPageInput || readerPageInput.dataset.pageId !== pageId) {
    readerPageInput.value = page ? String(pageIndex + 1) : "";
  }
  readerPageInput.dataset.pageId = pageId;
  readerPageInput.disabled = !page;
  readerPageInput.max = String(sortedPages.length);
  readerPageTotal.textContent = `/ ${sortedPages.length} 页`;
  readerPageStatus.setAttribute("aria-label", page ? `第 ${pageIndex + 1} 页，共 ${sortedPages.length} 页` : "未选择页");
  readerPrevPageButton.disabled = pageIndex <= 0;
  readerNextPageButton.disabled = pageIndex >= sortedPages.length - 1;
  // 导出会在点击时补齐整本页数据；编辑只依赖当前页正文。
  exportDocumentPdfButton.disabled = !item.pages.length;
  editDocumentButton.disabled = !page || !canEdit || !pageTextLoaded(page);
  if (typeof syncReviseDocumentButton === "function") syncReviseDocumentButton(item);

  if (typeof recordReaderProgress === "function") {
    recordReaderProgress(item, page);
  }
  const index = readerEditing ? null : getCachedReaderIndex(item, page);
  renderReaderOriginal(page, index);
  renderReaderText(page, index);
  if (!readerEditing && page && pageTextLoaded(page) && typeof loadReaderContent === "function") {
    const content = getCachedReaderContent(item, page);
    if (content) renderReaderVisualOverlay(page, content);
    else {
      const contentKey = getReaderContentKey(item, page);
      loadReaderContent(item, page).then((loaded) => {
        const selected = getSelectedDocument(), selectedPage = getSelectedPage();
        if (!loaded || readerEditing || selected?.id !== item.id || selectedPage?.id !== page.id ||
            getReaderContentKey(selected, selectedPage) !== contentKey) return;
        // 内容晚到时用户可能已经往下读了；重绘不能把正文滚回顶部。
        preserveScrollPositions([readerText, readerOriginalPreview], () => renderReader());
      });
    }
  }
  if (!readerEditing && !index && page && pageTextLoaded(page)) {
    const requestKey = getReaderIndexKey(item, page);
    loadReaderIndex(item.id, page.id).then((loaded) => {
      const selected = getSelectedDocument();
      const selectedPage = getSelectedPage();
      if (!loaded || linkRevision !== readerLinkRenderRevision || readerEditing ||
          selected?.id !== item.id || selectedPage?.id !== page.id ||
          getReaderIndexKey(selected, selectedPage) !== requestKey) return;
      // 索引晚到时同样保持阅读位置。
      preserveScrollPositions([readerText, readerOriginalPreview], () => {
        readerOriginalPreview.replaceChildren();
        readerText.replaceChildren();
        renderReaderOriginal(selectedPage, loaded);
        renderReaderText(selectedPage, loaded);
        if (typeof getCachedReaderContent === "function") {
          const content = getCachedReaderContent(selected, selectedPage);
          if (content) renderReaderVisualOverlay(selectedPage, content);
        }
      });
    });
  }
  if (typeof renderReaderAnnotation === "function") {
    renderReaderAnnotation(item, page);
  }
  applyReaderEditingState();
}

function setReaderEditing(editing) {
  const item = getSelectedDocument();
  const selectedPage = getSelectedPage();
  readerEditing = Boolean(editing && item && selectedPage && canEditDocument(item) &&
    pageTextLoaded(selectedPage));
  if (readerEditing) {
    resetReaderLink();
    // 清除句子节点再编辑，保存时始终读取普通正文。
    readerText.textContent = getPagePrimaryText(getSelectedPage());
    if (typeof clearReaderVisualSelection === "function") clearReaderVisualSelection();
    readerOriginalPreview?.querySelectorAll(".reader-visual-overlay").forEach((overlay) => overlay.remove());
    readerOriginalPreview?.querySelector(".reader-image-overlay")?.remove();
  }
  if (readerEditing && readerText?.classList.contains("is-empty")) {
    readerText.innerHTML = "";
    readerText.classList.remove("is-empty");
  }
  applyReaderEditingState();
  if (readerEditing) {
    readerText?.focus();
  }
}

function applyReaderEditingState() {
  if (!readerText || !editDocumentButton) {
    return;
  }

  readerText.contentEditable = String(readerEditing);
  readerText.classList.toggle("is-editing", readerEditing);
  const canEdit = canEditDocument(getSelectedDocument());
  if (typeof renderReaderSearchPanel === "function") renderReaderSearchPanel();
  editDocumentLabel.textContent = readerEditing ? "保存" : canEdit ? "修改" : "只读";
  editDocumentButton.setAttribute("aria-label", readerEditing ? "保存整理文本" : canEdit ? "修改整理文本" : "只读文献");
}

function appendDocumentDetailRow(container, entries, className = "") {
  const row = document.createElement("div");
  if (className) {
    row.className = className;
  }
  entries.forEach(([label, value]) => {
    const term = document.createElement("dt");
    const desc = document.createElement("dd");
    term.textContent = label;
    desc.textContent = value;
    row.append(term, desc);
  });
  container.append(row);
}

function appendDocumentAttribution(container, item) {
  const entries = [["创建者", item.creator?.username || "创建者信息不可用"]];
  if (item.modifier?.username) entries.push(["修改者", item.modifier.username]);
  appendDocumentDetailRow(container, entries, entries.length > 1 ? "metadata-pair-row" : "");
}

// 信息栏可编辑字段（创建者、修改者、处理进度等由系统维护，不在这里）
const READER_DETAIL_FIELDS = [
  { key: "title", label: "文献名", placeholder: "未识别" },
  { key: "author", label: "作者", placeholder: "未录" },
  { key: "year", label: "出版时间", placeholder: "未录" },
  { key: "publisher", label: "出版社", placeholder: "未录" },
  { key: "tags", label: "标签", placeholder: "以逗号分隔" },
];

let readerDetailEditing = false;
let readerDetailEditingDocumentId = "";
// 编辑态下已经输入、还没保存的内容。侧栏每次重绘（后台同步 / renderAll）都会重建输入框，
// 若直接读文献对象的旧值，用户正在输入的内容会被冲掉，所以用草稿回填。
let readerDetailDraft = null; // 参数结构：{ documentId, values }
// 重绘前记住焦点所在的输入框与光标位置，回填后恢复，避免同步一来光标就丢。
let readerDetailFocus = null; // 参数结构：{ documentId, key, start, end }
let readerDetailSaving = false;

// 编辑按钮只对文献所有者显示（canEditDocument 已按 ownerId 判定）。
function renderReaderDetailActions(item, canEdit, editing) {
  if (!readerDetailActions) {
    return;
  }

  readerDetailActions.innerHTML = "";
  if (!item || !canEdit) {
    return;
  }

  if (isDocumentRegistrationPending(item)) {
    const text = describeDocumentProcessingState(item.id) || item.status || "登记中";
    const status = document.createElement("span");
    status.className = "reader-detail-registration-status";
    status.setAttribute("role", "status");
    status.textContent = shortenDocumentCardStatus(text);
    status.title = text;
    readerDetailActions.append(status);
    return;
  }

  if (editing) {
    const cancelButton = document.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "ghost-link";
    cancelButton.id = "reader-detail-cancel";
    cancelButton.textContent = "取消";
    cancelButton.disabled = readerDetailSaving;
    cancelButton.addEventListener("click", () => setReaderDetailEditing(false));

    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.className = "ghost-link icon-text-button";
    saveButton.id = "reader-detail-save";
    saveButton.disabled = readerDetailSaving;
    if (readerDetailSaving) {
      saveButton.setAttribute("aria-busy", "true");
    }
    saveButton.innerHTML = `<span>${readerDetailSaving ? "保存中" : "保存"}</span>` +
      '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"></path></svg>';
    saveButton.addEventListener("click", () => saveReaderDetailEdits(item.id));

    readerDetailActions.append(cancelButton, saveButton);
    return;
  }

  const editButton = document.createElement("button");
  editButton.type = "button";
  editButton.className = "ghost-link icon-text-button";
  editButton.id = "reader-detail-edit";
  editButton.setAttribute("aria-label", "编辑文献信息");
  editButton.innerHTML =
    '<span>修改</span><svg aria-hidden="true" viewBox="0 0 24 24">' +
    '<path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"></path></svg>';
  editButton.addEventListener("click", () => setReaderDetailEditing(true));
  readerDetailActions.append(editButton);
}

// 编辑态按与只读态完全相同的顺序与行数渲染，避免切换编辑时行位置/高度跳动。
const READER_DETAIL_EDIT_ORDER = ["title", "author", "year", "publisher", "creator", "tags"];

// 重绘前把「已输入但未保存」的内容和光标位置从 DOM 里抓出来。
function captureReaderDetailDraft() {
  readerDetailFocus = null;
  if (!readerDetailEditing || !readerDetailNode || !readerDetailEditingDocumentId) {
    return;
  }

  const inputs = readerDetailNode.querySelectorAll("input[data-detail-field]");
  if (!inputs.length) {
    return;
  }

  const values =
    readerDetailDraft && readerDetailDraft.documentId === readerDetailEditingDocumentId
      ? readerDetailDraft.values
      : {};
  // 只回填用户真正改过的字段；没动过的字段继续跟随文献对象（服务端更新能正常显示）。
  inputs.forEach((input) => {
    const key = input.dataset.detailField;
    if (key && Object.hasOwn(values, key)) values[key] = input.value;
  });
  readerDetailDraft = { documentId: readerDetailEditingDocumentId, values };

  const active = document.activeElement;
  if (active && active.dataset && active.dataset.detailField) {
    readerDetailFocus = {
      documentId: readerDetailEditingDocumentId,
      key: active.dataset.detailField,
      start: active.selectionStart,
      end: active.selectionEnd,
    };
  }
}

function appendReaderDetailEditor(item) {
  const draft = readerDetailDraft && readerDetailDraft.documentId === item.id
    ? readerDetailDraft.values
    : null;

  READER_DETAIL_EDIT_ORDER.forEach((key) => {
    if (key === "creator") {
      appendDocumentAttribution(readerDetailNode, item);
      return;
    }

    const field = READER_DETAIL_FIELDS.find((entry) => entry.key === key);
    if (!field) {
      return;
    }

    const row = document.createElement("div");
    const term = document.createElement("dt");
    const desc = document.createElement("dd");
    const input = document.createElement("input");

    term.textContent = field.label;
    input.type = "text";
    input.className = "reader-detail-input";
    input.dataset.detailField = field.key;
    input.value = draft && Object.hasOwn(draft, field.key) ? draft[field.key] : item[field.key] || "";
    input.placeholder = field.placeholder;
    input.setAttribute("aria-label", field.label);
    input.addEventListener("input", () => {
      if (!readerDetailDraft || readerDetailDraft.documentId !== item.id) {
        readerDetailDraft = { documentId: item.id, values: {} };
      }
      readerDetailDraft.values[field.key] = input.value;
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        saveReaderDetailEdits(item.id);
      } else if (event.key === "Escape") {
        event.preventDefault();
        setReaderDetailEditing(false);
      }
    });

    desc.append(input);
    row.append(term, desc);
    readerDetailNode.append(row);
  });
}

function setReaderDetailEditing(editing) {
  readerDetailEditing = Boolean(editing);
  if (!readerDetailEditing) {
    // 取消 / 退出编辑态即丢弃未保存的输入。
    readerDetailDraft = null;
    readerDetailFocus = null;
  }
  renderAll();

  if (readerDetailEditing) {
    const input = readerDetailNode?.querySelector("input[data-detail-field]");
    input?.focus();
    input?.select?.();
  }
}

async function saveReaderDetailEdits(documentId) {
  if (readerDetailSaving) {
    return;
  }

  const item = getLiveDocument(documentId);
  if (!item || !canEditDocument(item)) {
    setReaderDetailEditing(false);
    return;
  }

  readerDetailNode?.querySelectorAll("input[data-detail-field]").forEach((input) => {
    const key = input.dataset.detailField;
    if (key) {
      item[key] = input.value.trim();
    }
  });

  item.updatedAt = new Date().toISOString();
  persist();
  // 输入已经写进文献对象，草稿使命结束（推送失败时重绘也会从对象里回填同样的值）。
  readerDetailDraft = null;

  // persist() 只是写本地缓存 + 600ms 后推送服务端，这里必须等推送结果再提示，
  // 否则推送失败时用户看到「已保存」，服务端却还是旧内容。
  readerDetailSaving = true;
  if (selectedDocumentId === documentId && readerDetailEditing) {
    renderReaderDetailActions(item, true, true);
  }
  let synced = false;
  try {
    synced = await flushPendingSync();
  } catch {
    synced = false;
  } finally {
    readerDetailSaving = false;
  }

  if (synced) {
    setReaderDetailEditing(false);
    showUploadToast("文献信息已保存");
    return;
  }

  // 失败：留在编辑态并明确报错；改动已在本地缓存里，会在之后的同步中重试推送。
  if (selectedDocumentId === documentId && readerDetailEditing) {
    renderReaderDetailActions(item, true, true);
  }
  showUploadToast("文献信息保存失败：尚未同步到服务器，请稍后重试", 4200);
}

// 整理文本只提交这一页；服务端是权威，回包直接覆盖本地页。
async function saveReaderPageText(documentId, pageId, text) {
  const response = await fetch(
    `${DATA_DOCUMENT_PAGES_URL}/${encodeURIComponent(documentId)}/pages/${encodeURIComponent(pageId)}/text`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    },
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof payload?.detail === "string" && payload.detail
      ? payload.detail
      : `保存失败（${response.status}）`);
  }
  if (!payload?.page?.id) {
    throw new Error("服务端未返回页面数据，请刷新后重试。");
  }
  const item = getLiveDocument(documentId);
  const page = item?.pages.find((entry) => entry.id === pageId);
  if (!item || !page) {
    throw new Error("文献已变化，请刷新后重试。");
  }
  Object.assign(page, normalizePageEntry(payload.page));
  item.updatedAt = new Date().toISOString();
  item.status = summarizeDocumentStatus(item);
  item.__pagesRevision = (Number(item.__pagesRevision) || 0) + 1;
  cacheCurrentState();
  return page;
}

function renderReaderSidebar() {
  if (!readerDetailNode) {
    return;
  }

  const item = getSelectedDocument();
  // 先把当前输入抓成草稿，再重建 DOM（否则后台同步触发的重绘会把用户输入复原成旧值）。
  captureReaderDetailDraft();
  readerDetailNode.innerHTML = "";

  if (!item) {
    readerDetailEditing = false;
    readerDetailEditingDocumentId = "";
    readerDetailDraft = null;
    readerDetailFocus = null;
    renderReaderDetailActions(null, false, false);
    readerDetailNode.append(emptyState("请先在文献库打开一本文献"));
    renderStreamProgress(null);
    return;
  }

  const canEdit = canEditDocument(item);
  // 换到别的文献时退出编辑态，避免把 A 的输入存到 B 上。
  if (readerDetailEditingDocumentId !== item.id || isDocumentRegistrationPending(item)) {
    readerDetailEditing = false;
    readerDetailEditingDocumentId = item.id;
    readerDetailDraft = null;
    readerDetailFocus = null;
  }
  const editing = readerDetailEditing && canEdit;
  renderReaderDetailActions(item, canEdit, editing);

  if (editing) {
    appendReaderDetailEditor(item);
    // 恢复重绘前的焦点与光标位置（只在重绘前确实停在某个输入框里时做）。
    if (readerDetailFocus && readerDetailFocus.documentId === item.id) {
      const target = readerDetailNode.querySelector(
        `input[data-detail-field="${readerDetailFocus.key}"]`
      );
      if (target) {
        target.focus();
        if (Number.isInteger(readerDetailFocus.start)) {
          target.setSelectionRange(readerDetailFocus.start, readerDetailFocus.end ?? readerDetailFocus.start);
        }
      }
    }
  } else {
    readerDetailFocus = null;
    const rows = [
      ["文献名", item.title || "未识别"],
      ["作者", item.author || "未录"],
      ["出版时间", item.year || "未录"],
      ["出版社", item.publisher || "未录"],
    ];
    rows.forEach(([label, value]) => appendDocumentDetailRow(readerDetailNode, [[label, value]]));
    appendDocumentAttribution(readerDetailNode, item);
    appendDocumentDetailRow(readerDetailNode, [["标签", item.tags || "未录"]]);
  }
  const visibilityRow = document.createElement("div");
  visibilityRow.className = "reader-visibility-row";
  const visibilityLabel = document.createElement("dt");
  visibilityLabel.textContent = "可见性";
  const visibilityOptions = document.createElement("div");
  visibilityOptions.className = "reader-visibility-options";
  visibilityOptions.setAttribute("role", "radiogroup");
  visibilityOptions.setAttribute("aria-label", "文献可见性");
  const currentVisibility = item.visibility === "public" ? "public" : "private";
  [
    ["private", "私密"],
    ["public", "公开"],
  ].forEach(([value, label]) => {
    const option = document.createElement("label");
    option.className = "reader-visibility-option";
    option.classList.toggle("is-disabled", !canEdit);
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = `reader-visibility-${item.id}`;
    radio.value = value;
    radio.checked = currentVisibility === value;
    radio.disabled = !canEdit;
    const optionLabel = document.createElement("span");
    optionLabel.textContent = label;
    if (canEdit) {
      radio.onchange = () => {
        item.visibility = value;
        item.updatedAt = new Date().toISOString();
        persist();
      };
    }
    option.append(radio, optionLabel);
    visibilityOptions.append(option);
  });
  const visibilityDesc = document.createElement("dd");
  visibilityDesc.append(visibilityOptions);
  visibilityRow.append(visibilityLabel, visibilityDesc);
  readerDetailNode.append(visibilityRow);
  renderStreamProgress(item);
}

function renderReaderOriginal(page, readerIndex = null) {
  const imageSource = getPageImageSource(page);

  if (!imageSource) {
    readerOriginalPreview.classList.add("is-empty");
    readerOriginalPreview.append(readerEmptyState("本页尚未放入原始资料图片"));
    return;
  }

  const image = document.createElement("img");
  image.src = imageSource;
  image.alt = page.imageName ? `第 ${page.pageNumber} 页原始资料：${page.imageName}` : `第 ${page.pageNumber} 页原始资料`;
  const frame = document.createElement("div");
  frame.className = "reader-image-frame";
  frame.append(image);
  if (readerIndex && !readerEditing) frame.append(createReaderImageOverlay(readerIndex, image));
  readerOriginalPreview.append(frame);
}

function renderReaderText(page, readerIndex = null, options = {}) {
  // 索引页还没有正文：先显示载入提示，等 ensurePageText 完成后再渲染。
  if (page && !pageTextLoaded(page)) {
    readerText.classList.remove("is-empty");
    readerText.textContent = "正在载入本页…";
    return;
  }
  const text = getPagePrimaryText(page);
  if (options.evidence !== false) showReaderEvidence(page, readerIndex);

  const content = !readerEditing && typeof getCachedReaderContent === "function"
    ? getCachedReaderContent(getSelectedDocument(), page) : null;
  const renderedContent = content && renderReaderContent(page, content, readerIndex);
  if (!text && !renderedContent) {
    readerText.classList.add("is-empty");
    readerText.append(readerEmptyState("本页尚无整理文本"));
    return;
  }

  if (renderedContent) {
    readerText.classList.remove("is-empty");
  } else if (readerIndex && !readerEditing && isReaderIndexValid(readerIndex, page)) {
    for (const sentence of readerIndex.sentences) {
      const { leading, body, trailing } = splitSentenceEdges(sentence.text);
      if (leading) readerText.append(leading);
      if (body) {
        const node = document.createElement("span");
        node.className = "reader-sentence";
        node.dataset.sentenceId = sentence.id;
        node.tabIndex = 0;
        node.textContent = body;
        readerText.append(node);
      }
      if (trailing) readerText.append(trailing);
    }
  } else {
    readerText.textContent = text;
  }

  if (!renderedContent && typeof applyReaderSearchHighlights === "function") applyReaderSearchHighlights(page);

  if (page?.notes) {
    readerNotes.textContent = page.notes;
    readerNotes.classList.remove("hidden");
  }
}

function readerEmptyState(message) {
  const node = emptyState(message);
  node.classList.add("reader-empty-state");
  return node;
}

function renderSmartEmpty() {
  if (typeof renderConversationTurns === "function") {
    renderConversationTurns();
  }
}

function clearSmartResults() {
  if (!searchResults || !chronicleResults) {
    return;
  }
  searchResults.innerHTML = "";
  chronicleResults.innerHTML = "";
  searchResults.classList.remove("empty-result-list");
  chronicleResults.classList.remove("empty-result-list");
}
