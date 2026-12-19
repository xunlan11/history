// —— 站点识别：按 URL 首段区分已发布子站（/history、/literature…）——
const SITE_PATH_SEGMENT = (location.pathname.split("/").filter(Boolean)[0] || "").toLowerCase();
const SITE_ID = SITE_PATH_SEGMENT && SITE_PATH_SEGMENT !== "html" ? SITE_PATH_SEGMENT : "history";
const HISTORY_BASE = `/${SITE_ID}`;

// 各子站品牌名（首页大标题 / 页面 <title> 后缀 / PDF 导出署名）
const SITE_TITLES = {
  history: "近代军史数智平台",
  literature: "文献库",
};
const SITE_TITLE = SITE_TITLES[SITE_ID] || SITE_ID;

// localStorage 按站点隔离；history 固定使用 modernMilitaryHistory 前缀，避免既有数据失效
const SITE_STORAGE_PREFIX = SITE_ID === "history" ? "modernMilitaryHistory" : `wenqu.${SITE_ID}`;

const STORAGE_KEY = `${SITE_STORAGE_PREFIX}.documents.schema10`;
const FONT_STORAGE_KEY = `${SITE_STORAGE_PREFIX}.font.schema4`;
const VARIANT_STORAGE_KEY = `${SITE_STORAGE_PREFIX}.variant.schema1`;
const READER_COLUMN_WIDTHS_STORAGE_KEY = `${SITE_STORAGE_PREFIX}.readerColumnWidths`;
const DATA_SCHEMA_VERSION = 9;

function endpoint(proxiedPath) {
  return `${HISTORY_BASE}/api${proxiedPath}`;
}

const PROCESSING_STAGE_KEYS = ["ocr", "variant", "punctuation", "proofreading"];

function documentProcessingUrl(documentId, suffix = "") {
  return `${DATA_PROCESSING_URL}/${encodeURIComponent(documentId)}${suffix}`;
}

function createReaderNode(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const DATA_PROCESSING_URL = endpoint("/data/api/documents");
const DOCUMENT_PREPARATION_URL = endpoint("/data/api/documents/preparation");
const OCR_SERVICE_URL = endpoint("/ocr/ocr");
const OCR_STREAM_SERVICE_URL = endpoint("/ocr/ocr/stream");
const OCR_HEALTH_URL = endpoint("/ocr/health");
const EMBEDDING_HEALTH_URL = endpoint("/data/api/embedding/health");
const DATA_BOOTSTRAP_URL = endpoint("/data/api/bootstrap");
const DATA_CHANGES_URL = endpoint("/data/api/changes");
// 长轮询：有变化、超时或断开才返回，返回体与 /changes 一致。
const DATA_CHANGES_WAIT_URL = endpoint("/data/api/changes/wait");
const DATA_DOCUMENT_PAGES_URL = endpoint("/data/api/documents");
const DATA_PUSH_URL = endpoint("/data/api/sync/push");
const DATA_SHELF_URL = endpoint("/data/api/shelf");
const DOCUMENT_ANNOTATION_API_URL = endpoint("/data/api/documents");
const CONVERSATION_FILE_UPLOAD_URL = endpoint("/data/api/conversation-files/upload");
const CONVERSATION_FILE_API_URL = endpoint("/data/api/conversation-files");
const CONVERSATION_SHARE_API_URL = endpoint("/data/api/conversation-shares");
const LLM_SERVICE_URL = endpoint("/llm/llm");
const LLM_HEALTH_URL = endpoint("/llm/health");
const VERSION_STATUS_URL = endpoint("/version/version");
const VERSION_UPDATE_URL = endpoint("/version/update");
const VARIANT_API_URL = endpoint("/data/api/variant");

// —— 运行时品牌（本文件在各页 body 末尾最先加载，可安全访问上方 DOM）——
// 首页“大标题”元素用 id="home-site-title" 标记，随站点显示对应名称；
// 非 /history 子站把页面 <title> 中的默认品牌名替换为当前站点名。
const homeSiteTitle = document.getElementById("home-site-title");
if (homeSiteTitle) {
  homeSiteTitle.textContent = SITE_TITLE;
}
if (SITE_ID !== "history") {
  let nextTitle = document.title.replace(/近代军史数智平台/g, SITE_TITLE);
  if (nextTitle === `${SITE_TITLE} · ${SITE_TITLE}`) {
    nextTitle = SITE_TITLE;
  }
  document.title = nextTitle;
}

// —— 平台更新广播：任一页面执行「更新」发布后，全平台已打开的页面一起强制刷新 ——
// 机制：发布页写入 localStorage 信号，其它页通过 storage 事件立即刷新；标签页重新可见/
// 获得焦点时再比对一次信号，避免后台标签页错过事件。sessionStorage 记录本页已处理的信号，
// 防止刷新后循环触发。（信号按域名共享，故 /history 与 /literature 会同时刷新。）
const PLATFORM_RELOAD_KEY = "wenqu.platform.reload";
const PLATFORM_RELOAD_ACK_KEY = "wenqu.platform.reload.acked";

function acknowledgedReloadSignal() {
  try {
    return sessionStorage.getItem(PLATFORM_RELOAD_ACK_KEY);
  } catch (_) {
    return null;
  }
}

function acknowledgeReloadSignal(signal) {
  try {
    sessionStorage.setItem(PLATFORM_RELOAD_ACK_KEY, signal);
  } catch (_) {
    /* 隐私模式等存储不可用时忽略 */
  }
}

function applyPlatformReloadSignal(force = false) {
  let signal = null;
  try {
    signal = localStorage.getItem(PLATFORM_RELOAD_KEY);
  } catch (_) {
    return;
  }
  if (!signal) {
    return;
  }
  if (!force && acknowledgedReloadSignal() === signal) {
    return;
  }
  // 有未保存编辑/上传时不能强刷；不确认信号，之后 focus 或版本轮询会再处理。
  if (typeof versionRefreshBlocked === "function" && versionRefreshBlocked()) {
    return;
  }
  acknowledgeReloadSignal(signal);
  reloadWithFreshAssets();
}

// 发布完成后调用：标记本页已处理，并通知其它页面刷新
function broadcastPlatformReload() {
  const signal = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  acknowledgeReloadSignal(signal);
  try {
    localStorage.setItem(PLATFORM_RELOAD_KEY, signal);
  } catch (_) {
    /* 存储不可用时仅本页刷新 */
  }
}

// 普通 reload() 只强制主文档回源，styles.css / js/*.js 仍可能吃 HTTP 缓存
// （服务端漏配 Cache-Control 时尤其明显，表现成「部分页面看着没更新」）。
// 这里先用 cache:"reload" 把本页引用的同源资源重新拉一遍（顺带刷新缓存条目），
// 再刷新页面，等价于 Ctrl+F5，不依赖服务端响应头。
let platformReloadInFlight = false;

async function reloadWithFreshAssets() {
  if (platformReloadInFlight) {
    return;
  }
  platformReloadInFlight = true;
  const urls = new Set([location.href]);
  for (const node of document.querySelectorAll('link[rel="stylesheet"][href], script[src]')) {
    const url = node.href || node.src;
    if (url) {
      urls.add(url);
    }
  }
  const sameOrigin = [...urls].filter((url) => url.startsWith(`${location.origin}/`));
  await Promise.allSettled(sameOrigin.map((url) => fetch(url, { cache: "reload" })));
  window.location.reload();
}

window.addEventListener("storage", (event) => {
  if (event.key === PLATFORM_RELOAD_KEY) {
    applyPlatformReloadSignal(true);
  }
});
window.addEventListener("focus", () => applyPlatformReloadSignal());
window.addEventListener("pageshow", () => applyPlatformReloadSignal());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    applyPlatformReloadSignal();
  }
});
function newId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }

  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function formatDateTime(date) {
  const parts = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ];
  const time = [
    String(date.getHours()).padStart(2, "0"),
    String(date.getMinutes()).padStart(2, "0"),
  ].join(":");

  return `${parts.join("-")} ${time}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    const map = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };
    return map[char];
  });
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function emptyState(message) {
  const node = document.createElement("div");
  node.className = "empty-state";
  node.textContent = message;
  return node;
}

function renderResultState(container, message) {
  container.innerHTML = "";
  container.classList.add("empty-result-list");
  const empty = emptyState(message);
  empty.classList.add("result-empty");
  container.append(empty);
}

// 「无相关材料」是判定结果而非需要提示的异常：零命中的空列表、寒暄式回答
// 已经说明了情况，再补一行文字只会让用户以为出错。其余警告照常显示。
const HIDDEN_WARNING_TEXTS = new Set(["文献库中未检索到与问题足够相关的材料"]);

function formatWarnings(warnings) {
  const visible = (Array.isArray(warnings) ? warnings : [])
    .map((warning) => String(warning).trim())
    .filter((warning) => warning && !HIDDEN_WARNING_TEXTS.has(warning));
  if (!visible.length) return document.createDocumentFragment();
  const node = document.createElement("p");
  node.className = "meta-line";
  node.textContent = `提示：${visible.join("；")}`;
  return node;
}

function buildSnippet(text, query) {
  const haystack = text || "";
  const index = haystack.toLowerCase().indexOf(query.toLowerCase());
  if (index === -1) {
    return "";
  }

  const start = Math.max(0, index - 36);
  const end = Math.min(haystack.length, index + query.length + 72);
  return `${start > 0 ? "..." : ""}${haystack.slice(start, end)}${end < haystack.length ? "..." : ""}`;
}

function highlight(text, query) {
  const escaped = escapeRegExp(query);
  return escapeHtml(text).replace(new RegExp(escaped, "gi"), (match) => `<mark>${match}</mark>`);
}

function scoreTextRelevance(text, query) {
  const terms = String(query || "")
    .toLowerCase()
    .split(/[\s,，、；;]+/)
    .map((term) => term.trim())
    .filter(Boolean);
  const normalizedText = String(text || "").toLowerCase();
  return terms.reduce((score, term) => score + (normalizedText.includes(term) ? 3 : 0), 1);
}
const form = document.querySelector("#document-form");
const formSheet = document.querySelector("#document-form-sheet");
const documentList = document.querySelector("#document-list");
const documentCount = document.querySelector("#document-count");
const allDocumentList = document.querySelector("#all-document-list");
const allDocumentCount = document.querySelector("#all-document-count");
const readerTitle = document.querySelector("#reader-title");
const readerPageStatus = document.querySelector("#reader-page-status");
const readerPageInput = document.querySelector("#reader-page-input");
const readerPageTotal = document.querySelector("#reader-page-total");
const readerLayout = document.querySelector("#reader-layout");
const readerSidebarStack = document.querySelector("#reader-sidebar-stack");
const readerSidebarToggle = document.querySelector("#reader-sidebar-toggle");
const readerCompare = document.querySelector("#reader-compare");
const readerOriginalPanel = document.querySelector("#reader-original-panel");
const readerOriginalPreview = document.querySelector("#reader-original-preview");
const readerText = document.querySelector("#reader-text");
const readerNotes = document.querySelector("#reader-notes");
const readerAnnotationPanel = document.querySelector("#reader-annotation-panel");
const readerAnnotation = document.querySelector("#reader-annotation");
const readerAnnotationStatus = document.querySelector("#reader-annotation-status");
const readerOriginalToggle = document.querySelector("#reader-original-toggle");
const readerAnnotationToggle = document.querySelector("#reader-annotation-toggle");
const readerPrevPageButton = document.querySelector("#reader-prev-page");
const readerNextPageButton = document.querySelector("#reader-next-page");
const readerBackButton = document.querySelector("#reader-back");
const exportDocumentPdfButton = document.querySelector("#export-document-pdf");
const editDocumentButton = document.querySelector("#edit-document");
const editDocumentLabel = document.querySelector("#edit-document-label");
const readerDetailNode = document.querySelector("#reader-document-detail");
const readerDetailActions = document.querySelector("#reader-detail-actions");
const streamProgress = document.querySelector("#reader-stream-progress");
const searchInput = document.querySelector("#search-input");
const searchResults = document.querySelector("#search-results");
const chronicleTopic = document.querySelector("#chronicle-topic");
const chronicleResults = document.querySelector("#chronicle-results");
const cardTemplate = document.querySelector("#document-card-template");
const versionServiceStatus = document.querySelector("#version-service-status");
const versionUpdateButton = document.querySelector("#version-update-button");
const ocrServiceStatus = document.querySelector("#ocr-service-status");
const embeddingServiceStatus = document.querySelector("#embedding-service-status");
const llmServiceStatus = document.querySelector("#llm-service-status");
const conversationList = document.querySelector("#conversation-list");
const newConversationButton = document.querySelector("#new-conversation");
const chatTitle = document.querySelector("#chat-title");
const chatTitleInput = document.querySelector("#chat-title-input");
const editChatTitleButton = document.querySelector("#edit-chat-title");
const chatHint = document.querySelector("#chat-hint");
const messageFeed = document.querySelector("#message-feed");
const deleteConversationDialog = document.querySelector("#delete-conversation-dialog");
const deleteConversationTitle = document.querySelector("#delete-conversation-title");
const deleteConversationMessage = document.querySelector("#delete-conversation-message");
const cancelDeleteConversation = document.querySelector("#cancel-delete-conversation");
const confirmDeleteConversation = document.querySelector("#confirm-delete-conversation");
const openReferenceDocumentsButton = document.querySelector("#open-reference-documents");
const referenceDocumentCount = document.querySelector("#reference-document-count");
const referenceDocumentChips = document.querySelector("#reference-document-chips");
const referenceScopeStatus = document.querySelector("#reference-scope-status");
const referenceDocumentDialog = document.querySelector("#reference-document-dialog");
const referenceDocumentSearch = document.querySelector("#reference-document-search");
const referenceDocumentList = document.querySelector("#reference-document-list");
const referenceSelectionSummary = document.querySelector("#reference-selection-summary");
const closeReferenceDocumentsButton = document.querySelector("#close-reference-documents");
const cancelReferenceDocumentsButton = document.querySelector("#cancel-reference-documents");
const confirmReferenceDocumentsButton = document.querySelector("#confirm-reference-documents");
const uploadConversationFilesButton = document.querySelector("#upload-conversation-files");
const conversationFileInput = document.querySelector("#conversation-file-input");
const conversationAttachmentChips = document.querySelector("#conversation-attachment-chips");
const conversationAttachmentStatus = document.querySelector("#conversation-attachment-status");
const conversationShareEditor = document.querySelector("#conversation-share-editor");
const closeConversationShareButton = document.querySelector("#close-conversation-share");
const conversationShareSelection = document.querySelector("#conversation-share-selection");
const conversationShareCount = document.querySelector("#conversation-share-count");
const selectAllConversationShareButton = document.querySelector("#select-all-conversation-share");
const saveConversationShareButton = document.querySelector("#save-conversation-share");
const deleteConversationShareButton = document.querySelector("#delete-conversation-share");
const conversationShareLink = document.querySelector("#conversation-share-link");
const fontOptionButtons = document.querySelectorAll("[data-font-option]");
const variantOptionButtons = document.querySelectorAll("[data-variant-option]");
const openSettingsButton = document.querySelector("#open-settings");
const settingsDialog = document.querySelector("#settings-dialog");
const closeSettingsButton = document.querySelector("#close-settings");
const DOCUMENT_COVER_VARIANT_COUNT = 6;
const CONVERSATION_STORAGE_KEY_PREFIX = `${SITE_STORAGE_PREFIX}.conversations.schema10`;
const SYNC_CURSOR_STORAGE_KEY = `${SITE_STORAGE_PREFIX}.syncCursor.schema10`;
const CHANGE_CURSOR_STORAGE_KEY = `${SITE_STORAGE_PREFIX}.changeCursor.schema10`;
const SYNC_DIRTY_STORAGE_KEY = `${SITE_STORAGE_PREFIX}.syncDirty.schema10`;
const SHELF_DIRTY_STORAGE_KEY = `${SITE_STORAGE_PREFIX}.shelfDirty.schema1`;
const DELETED_DOCUMENT_IDS_STORAGE_KEY = `${SITE_STORAGE_PREFIX}.deletedDocuments.schema10`;
const DELETED_CONVERSATION_IDS_STORAGE_KEY_PREFIX = `${SITE_STORAGE_PREFIX}.deletedConversations.schema10`;
// 待向数据端确认的“删除文献 → 终止处理”请求（成功后从队列里移除）
const PENDING_PROCESSING_CANCELS_KEY = `${SITE_STORAGE_PREFIX}.processingCancels.schema10`;


function getConversationStorageKey() {
  const userId = currentUser?.id;
  return userId ? `${CONVERSATION_STORAGE_KEY_PREFIX}.user-${userId}` : "";
}

function getDeletedConversationStorageKey() {
  const userId = currentUser?.id;
  return userId ? `${DELETED_CONVERSATION_IDS_STORAGE_KEY_PREFIX}.user-${userId}` : "";
}
// 长轮询：服务端最多挂起 REALTIME_WAIT_SECONDS 秒；连续失败时临时退回普通轮询。
const REALTIME_WAIT_SECONDS = 20;
const REALTIME_RETRY_BASE_MS = 2000;
const REALTIME_RETRY_MAX_MS = 30000;
const REALTIME_FALLBACK_INTERVAL_MS = 30000;
const REALTIME_FALLBACK_DURATION_MS = 60000;

// 处理链路：串行 / 并行 / 大串小并（分块）。数据里没有 mode 时按串行解释。
// 注意：这两个常量与 clampChunkSize 会被 normalizeDocuments() 在脚本加载时（下方
// `let documents = normalizeDocuments(...)`）立刻调用，必须声明在它之前，
// 否则缓存里有文献时整页 TDZ 报错（ReferenceError），页面直接「死住」。
const PROCESSING_CHUNK_SIZE_DEFAULT = 3;
const PROCESSING_CHUNK_SIZE_MAX = 10;

function normalizeProcessingMode(value) {
  return value === "parallel" || value === "chunked" ? value : "serial";
}

// 块大小与后端保持一致：1..10，默认 3。
function clampChunkSize(value) {
  const size = Math.round(Number(value));
  if (!Number.isFinite(size) || size <= 0) return PROCESSING_CHUNK_SIZE_DEFAULT;
  return Math.min(PROCESSING_CHUNK_SIZE_MAX, Math.max(1, size));
}

let documents = normalizeDocuments(loadCachedDocuments());
let selectedDocumentId = documents[0]?.id || null;
let selectedPageId = documents[0]?.pages?.[0]?.id || null;
let conversations = [];
let selectedConversationId = null;
let syncCursor = localStorage.getItem(SYNC_CURSOR_STORAGE_KEY) || "";
let syncChangeCursor = localStorage.getItem(CHANGE_CURSOR_STORAGE_KEY) || "";
let syncReady = false;
// 脏标记跨页面保留：若本地改动尚未成功推送就发生跳转（如登记后进入阅读页），
// 下一页加载时会先把本地快照推送上去，而不是直接拉取服务端快照覆盖本地。
let syncDirty = localStorage.getItem(SYNC_DIRTY_STORAGE_KEY) === "1";
let syncPushTimer = null;
let syncPushInFlight = null;
let syncPullInFlight = null;
let syncRevision = 0;
// 书架（文件夹与排序）有自己的保存通道：拖拽只提交书架 JSON，不重传文献与对话。
// 脏标记跨页面保留，且按账号分存：换账号后不会把上一个账号的未同步状态推到新账号的书架上。
let shelfDirty = false;
let shelfDirtyUserId = null;
let shelfPushTimer = null;
let shelfPushInFlight = null;
let shelfRevision = 0;
let shelfPushFailureNotified = false;

function getShelfDirtyKey() {
  const userId = currentUser?.id;
  return userId ? `${SHELF_DIRTY_STORAGE_KEY}.user-${userId}` : "";
}

// 当前账号是否有尚未保存到服务端的书架改动（首次访问时从 localStorage 恢复）。
function isShelfDirty() {
  const userId = String(currentUser?.id || "");
  if (userId !== shelfDirtyUserId) {
    shelfDirtyUserId = userId;
    const key = getShelfDirtyKey();
    shelfDirty = Boolean(key) && localStorage.getItem(key) === "1";
  }
  return shelfDirty;
}

function setShelfDirty(value) {
  shelfDirty = Boolean(value);
  shelfDirtyUserId = String(currentUser?.id || "");
  const key = getShelfDirtyKey();
  if (!key) return;
  if (shelfDirty) localStorage.setItem(key, "1");
  else localStorage.removeItem(key);
}
let deletedDocumentIds = loadCachedIdSet(DELETED_DOCUMENT_IDS_STORAGE_KEY);
let deletedConversationIds = new Set();

function loadCachedDocuments() {
  try {
    const items = JSON.parse(localStorage.getItem(STORAGE_KEY)) || [];
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

function createRegistrationState() {
  return { status: "pending", stage: "archive", metadata: "pending", error: "", completedAt: "" };
}

function normalizeRegistration(value) {
  if (!value || typeof value !== "object") return null;
  const state = createRegistrationState();
  if (["pending", "running", "waiting", "failed", "completed"].includes(value.status)) state.status = value.status;
  if (["archive", "metadata", "submit", "completed"].includes(value.stage)) state.stage = value.stage;
  if (["pending", "completed", "skipped"].includes(value.metadata)) state.metadata = value.metadata;
  state.error = typeof value.error === "string" ? value.error : "";
  state.completedAt = typeof value.completedAt === "string" ? value.completedAt : "";
  return state;
}

function isDocumentRegistrationPending(item) {
  return Boolean(item?.registration && item.registration.status !== "completed");
}

function normalizePageEntry(page) {
  return {
    id: page.id,
    pageNumber: Number(page.pageNumber),
    ocrText: page.ocrText || "",
    normalizedText: page.normalizedText || "",
    punctuationDraftText: page.punctuationDraftText || "",
    punctuatedText: page.punctuatedText || "",
    notes: page.notes || "",
    status: page.status || "待整理",
    imageDataUrl: page.imageDataUrl || "",
    imageUrl: page.imageUrl || "",
    imageName: page.imageName || "",
    imageFile: page.imageFile || null,
    imageHash: page.imageHash || "",
    imageMimeType: page.imageMimeType || "",
    imageSize: Number(page.imageSize) || 0,
    ocr: normalizeStoredOcr(page.ocr),
    visuals: Array.isArray(page.visuals) ? page.visuals : [],
    visualsExtracted: page.visualsExtracted === true,
    processingRevision: Number(page.processingRevision) || 0,
    readerIndexStatus: page.readerIndexStatus || "",
    readerIndexRevision: Number(page.readerIndexRevision) || 0,
    readerIndexTextHash: page.readerIndexTextHash || "",
    readerIndexUpdatedAt: page.readerIndexUpdatedAt || "",
    stageStatus: page.stageStatus || {},
    ocrDone: page.ocrDone === true,
    variantDone: page.variantDone === true,
    punctuationDone: page.punctuationDone === true,
    proofreadingDone: page.proofreadingDone === true,
    failureStage: page.failureStage || "",
    failureMessage: page.failureMessage || "",
    updatedAt: page.updatedAt || "",
    hasText: page.hasText === true || Boolean(page.ocrText || page.punctuatedText),
    textLength: Number(page.textLength) || 0,
    hasProcessedText: page.hasProcessedText === true || Boolean(page.punctuatedText),
    // 索引页没有正文；按页懒加载成功后置为 true（完整页默认就是 true）。
    // 缓存里的索引页可能缺少 __textLoaded，用 hasText 但没有正文来识别。
    __textLoaded: page.__textLoaded !== undefined
      ? page.__textLoaded !== false
      : !(page.hasText === true && !page.ocrText && !page.punctuatedText),
  };
}

function normalizeDocumentMeta(item, fallbackIndex = 0) {
  return {
    id: item.id,
    title: item.title || "",
    author: item.author || "",
    year: item.year || "",
    publisher: item.publisher || "",
    creator: item.creator && item.creator.username ? { username: String(item.creator.username) } : null,
    modifier: item.modifier?.username ? { username: String(item.modifier.username) } : null,
    ownerId: item.ownerId ?? null,
    canEdit: item.canEdit === true,
    tags: item.tags || "",
    visibility: item.visibility === "public" ? "public" : "private",
    fileName: item.fileName || "",
    fileType: item.fileType || "unknown",
    fileSize: Number(item.fileSize) || 0,
    filePath: item.filePath || "",
    fileUrl: item.fileUrl || "",
    fileHash: item.fileHash || "",
    fileMimeType: item.fileMimeType || "",
    sourceFile: item.sourceFile || null,
    registration: normalizeRegistration(item.registration),
    processingMode: normalizeProcessingMode(item.processingMode),
    processingChunkSize: clampChunkSize(item.processingChunkSize),
    metadataStatus: item.metadataStatus || "待自动识别",
    coverImageDataUrl: item.coverImageDataUrl || "",
    coverImageUrl: item.coverImageUrl || "",
    coverImageFile: item.coverImageFile || null,
    coverVariant: normalizeCoverVariant(item.coverVariant, fallbackIndex),
    processingTask: normalizeProcessingTask(item.processingTask),
    createdAt: item.createdAt || "",
    updatedAt: item.updatedAt || "",
    status: item.status || "待整理",
    __pagesLoaded: item.__pagesLoaded !== false,
  };
}

function normalizeDocuments(items) {
  return items
    .filter((item) => item?.id && Array.isArray(item.pages))
    .map((item, index) => {
      const normalized = {
        ...normalizeDocumentMeta(item, index),
        pages: item.pages
          .filter((page) => page?.id)
          .map(normalizePageEntry)
          .sort((a, b) => a.pageNumber - b.pageNumber),
      };

      normalized.status = summarizeDocumentStatus(normalized);
      return normalized;
    });
}
function loadCachedIdSet(key) {
  try {
    const values = JSON.parse(localStorage.getItem(key)) || [];
    return new Set(values.map((value) => String(value)).filter(Boolean));
  } catch {
    return new Set();
  }
}

function normalizeCoverVariant(value, fallbackIndex = 0) {
  const variant = Number(value);

  if (
    Number.isInteger(variant) &&
    variant >= 0 &&
    variant < DOCUMENT_COVER_VARIANT_COUNT
  ) {
    return variant;
  }

  return Math.abs(fallbackIndex) % DOCUMENT_COVER_VARIANT_COUNT;
}

function getNextDocumentCoverVariant() {
  return documents.length % DOCUMENT_COVER_VARIANT_COUNT;
}

function persist() {
  persistDocumentsCache();
  scheduleServerPush();
}

// 大文献正文全部驻留内存时可达几十 MB，整库序列化既卡主线程又会超出配额：
// 页数超过阈值就只缓存索引；超过 localStorage 能承载的规模时直接不缓存。
const DOCUMENT_CACHE_FULL_PAGE_LIMIT = 400;
const DOCUMENT_CACHE_INDEX_PAGE_LIMIT = 2000;

function documentCacheEntries(indexOnly) {
  return documents.map((item) => (indexOnly
    ? { ...item, __pagesLoaded: false, pages: (item.pages || []).map(pageIndexOnly) }
    : item));
}

function persistDocumentsCache() {
  const totalPages = documents.reduce((total, item) => total + (item.pages?.length || 0), 0);
  if (totalPages > DOCUMENT_CACHE_INDEX_PAGE_LIMIT) {
    // 整个库的页索引已超出 localStorage 配额，写进去只会白白卡住主线程。
    localStorage.removeItem(STORAGE_KEY);
    return;
  }
  const indexOnly = totalPages > DOCUMENT_CACHE_FULL_PAGE_LIMIT;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(documentCacheEntries(indexOnly)));
  } catch (error) {
    // 配额不足时只存索引，正文在下次打开文献时按需重新获取。
    if (indexOnly) {
      localStorage.removeItem(STORAGE_KEY);
      return;
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(documentCacheEntries(true)));
    } catch (fallbackError) {
      localStorage.removeItem(STORAGE_KEY);
    }
  }
}

function pageIndexOnly(page) {
  const {
    ocrText, normalizedText, punctuationDraftText, punctuatedText, visuals,
    outlineItems, punctuationDraftOutline, ocr,
    ...rest
  } = page;
  const text = punctuatedText || ocrText || "";
  // 缓存降级成索引时必须标记正文未加载，否则下次打开会把空正文当成已加载。
  return { ...rest, hasText: Boolean(text), textLength: text.length, __textLoaded: false };
}

function loadCachedConversations() {
  const storageKey = getConversationStorageKey();
  if (!storageKey) return [];
  try {
    const items = JSON.parse(localStorage.getItem(storageKey)) || [];
    return normalizeConversations(items);
  } catch {
    return [];
  }
}

function persistConversations() {
  persistConversationsCache();
  scheduleServerPush();
}

// 对话里保存着检索证据，长对话可达数 MB；缓存只用于首屏占位，超出配额时裁掉旧证据再存。
const CONVERSATION_CACHE_EVIDENCE_LIMIT = 40;

function compactConversationForCache(item) {
  return {
    ...item,
    turns: (item.turns || []).map((turn) => {
      if (!turn?.request?.body || !Array.isArray(turn.request.body.evidence)) return turn;
      if (turn.request.body.evidence.length <= CONVERSATION_CACHE_EVIDENCE_LIMIT) return turn;
      return {
        ...turn,
        request: {
          ...turn.request,
          body: {
            ...turn.request.body,
            evidence: turn.request.body.evidence.slice(0, CONVERSATION_CACHE_EVIDENCE_LIMIT),
          },
        },
      };
    }),
  };
}

function persistConversationsCache() {
  const storageKey = getConversationStorageKey();
  if (!storageKey) return;
  const needsCompact = conversations.some((item) => (item.turns || [])
    .some((turn) => (turn?.request?.body?.evidence?.length || 0) > CONVERSATION_CACHE_EVIDENCE_LIMIT));
  try {
    localStorage.setItem(storageKey, JSON.stringify(
      needsCompact ? conversations.map(compactConversationForCache) : conversations,
    ));
  } catch (error) {
    if (!needsCompact) {
      try {
        localStorage.setItem(storageKey, JSON.stringify(conversations.map(compactConversationForCache)));
        return;
      } catch (fallbackError) {
        // 继续走下面的兜底清理。
      }
    }
    localStorage.removeItem(storageKey);
  }
}

function cacheCurrentState() {
  persistDocumentsCache();
  persistConversationsCache();
  persistDeletedIdCache();
  cacheShelfState();
}

// 服务端增量可能每秒到达多次；大文献整库序列化很贵，合并成一次写缓存，
// 页面隐藏/关闭前再补一次，避免拖慢主线程。
let currentStateCacheTimer = 0;
const CURRENT_STATE_CACHE_DELAY_MS = 5000;

function scheduleCurrentStateCache() {
  if (currentStateCacheTimer) return;
  currentStateCacheTimer = window.setTimeout(() => {
    currentStateCacheTimer = 0;
    cacheCurrentState();
  }, CURRENT_STATE_CACHE_DELAY_MS);
}

window.addEventListener("pagehide", () => {
  if (!currentStateCacheTimer) return;
  window.clearTimeout(currentStateCacheTimer);
  currentStateCacheTimer = 0;
  cacheCurrentState();
});

function persistDeletedIdCache() {
  localStorage.setItem(DELETED_DOCUMENT_IDS_STORAGE_KEY, JSON.stringify(Array.from(deletedDocumentIds)));
  const conversationStorageKey = getDeletedConversationStorageKey();
  if (conversationStorageKey) localStorage.setItem(conversationStorageKey, JSON.stringify(Array.from(deletedConversationIds)));
}

function applyServerState(payload) {
  if (payload.schemaVersion !== DATA_SCHEMA_VERSION) {
    throw new Error(`Data schema mismatch: expected ${DATA_SCHEMA_VERSION}, received ${payload.schemaVersion}`);
  }

  // 全量状态也会替换文档对象，页内容版本必须接着旧对象递增：
  // 派生缓存用这个版本号作键，版本回退会命中过期结果。
  const previousPageRevisions = new Map(documents.map((item) => [item.id, Number(item.__pagesRevision) || 0]));
  const nextDocuments = normalizeDocuments(payload.documents || []);
  for (const item of nextDocuments) {
    item.__pagesRevision = (previousPageRevisions.get(item.id) || 0) + 1;
  }
  const nextConversations = normalizeConversations(payload.conversations || []);

  documents = nextDocuments;
  conversations = nextConversations;
  if (Object.hasOwn(payload, "shelf") && !isShelfDirty()) applyShelfState(payload.shelf);

  reconcileCurrentSelection();

  syncCursor = String(payload.syncCursor || "");
  localStorage.setItem(SYNC_CURSOR_STORAGE_KEY, syncCursor);
  if (Object.hasOwn(payload, "changeCursor")) {
    syncChangeCursor = String(payload.changeCursor || "");
    localStorage.setItem(CHANGE_CURSOR_STORAGE_KEY, syncChangeCursor);
  }
  cacheCurrentState();
}

// 卡片签名：只包含 createBookCard 会画出来的字段，不含处理进度文字。
function documentCardSignature(item) {
  return JSON.stringify([
    getDocumentDisplayTitle(item),
    item?.author || "",
    item?.year || "",
    item?.publisher || "",
    item?.tags || "",
    item?.pages?.length || 0,
    normalizeCoverVariant(item?.coverVariant, 0),
    item?.coverImageUrl || "",
    String(item?.coverImageDataUrl || "").length,
    canEditDocument(item),
    item?.visibility || "private",
    item?.ownerId ?? null,
  ]);
}

// 进度签名：处理任务与登记状态决定卡片上的进度文字。
function documentStatusSignature(item) {
  return JSON.stringify([item?.status || "", item?.registration || null, item?.processingTask || null]);
}

function createServerDelta() {
  return {
    changed: false,
    shelf: false,
    documents: new Map(),
    documentsAdded: new Set(),
    documentsRemoved: new Set(),
    pages: new Map(),
    conversations: new Set(),
    conversationsAdded: new Set(),
    conversationsRemoved: new Set(),
    selectionChanged: false,
  };
}

function markDocumentDelta(delta, documentId) {
  let entry = delta.documents.get(documentId);
  if (!entry) {
    entry = { card: false, status: false };
    delta.documents.set(documentId, entry);
  }
  return entry;
}

function markPageDelta(delta, documentId, pageId) {
  let ids = delta.pages.get(documentId);
  if (!ids) {
    ids = new Set();
    delta.pages.set(documentId, ids);
  }
  if (pageId) ids.add(pageId);
}

// 增量合并：按 id 替换变化的文档元数据与页，不动未变化的页正文。
// 返回的 delta 描述界面哪些部分真的需要刷新，用于只更新变化处，而不是整页重绘。
function applyServerChanges(payload) {
  const documentsById = new Map();
  const documentIndexById = new Map();
  documents.forEach((item, index) => {
    documentsById.set(item.id, item);
    documentIndexById.set(item.id, index);
  });
  const pagePositions = new Map();
  const delta = createServerDelta();
  const previousSelection = [selectedDocumentId, selectedPageId, selectedConversationId];

  // 同一次增量里可能带上千个页，位置表只在首次用到时建一次，避免逐页重扫整本文献。
  function positionsFor(document) {
    let positions = pagePositions.get(document.id);
    if (!positions) {
      positions = new Map(document.pages.map((page, index) => [page.id, index]));
      pagePositions.set(document.id, positions);
    }
    return positions;
  }

  for (const raw of payload.documents || []) {
    if (!raw?.id) continue;
    const existing = documentsById.get(String(raw.id));
    // 已有文献沿用它在列表里的序号：coverVariant 的缺省值由序号决定，
    // 用 documents.length 兜底会让每次增量把没有封面变体的旧文献误判成换封面。
    const existingIndex = documentIndexById.get(String(raw.id));
    const meta = normalizeDocumentMeta(raw, existingIndex === undefined ? documents.length : existingIndex);
    if (existing) {
      const pages = existing.pages;
      const pagesLoaded = existing.__pagesLoaded;
      const beforeCard = documentCardSignature(existing);
      const beforeStatus = documentStatusSignature(existing);
      Object.assign(existing, meta, { pages, __pagesLoaded: pagesLoaded });
      existing.status = summarizeDocumentStatus(existing);
      const entry = markDocumentDelta(delta, meta.id);
      if (documentCardSignature(existing) !== beforeCard) entry.card = true;
      else if (documentStatusSignature(existing) !== beforeStatus) entry.status = true;
    } else {
      const created = { ...meta, pages: [] };
      created.status = summarizeDocumentStatus(created);
      documents.push(created);
      documentsById.set(created.id, created);
      delta.documentsAdded.add(created.id);
      markDocumentDelta(delta, created.id).card = true;
    }
    delta.changed = true;
  }

  const pagesChanged = new Set();
  const pagesInserted = new Set();
  for (const entry of payload.pages || []) {
    const documentId = String(entry?.documentId || "");
    const target = documentsById.get(documentId);
    if (!target || !entry?.page?.id) continue;
    const page = normalizePageEntry(entry.page);
    const positions = positionsFor(target);
    const index = positions.get(page.id);
    if (index === undefined) {
      positions.set(page.id, target.pages.length);
      target.pages.push(page);
      pagesInserted.add(target);
    } else {
      target.pages[index] = page;
    }
    pagesChanged.add(target);
    markPageDelta(delta, target.id, page.id);
    delta.changed = true;
  }
  // 批量更新的页统一只算一次状态。只有真的插入新页时才重排：
  // 大文献页数很多，逐次排序会拖慢主线程，而内容更新不会改变页序。
  for (const target of pagesChanged) {
    if (pagesInserted.has(target)) target.pages.sort((a, b) => a.pageNumber - b.pageNumber);
    target.status = summarizeDocumentStatus(target);
    // 页内容版本：目录/图表/检索用它判断是否需要重算，避免逐页扫描或比对正文。
    target.__pagesRevision = (Number(target.__pagesRevision) || 0) + 1;
  }

  for (const id of payload.removed?.documents || []) {
    const index = documents.findIndex((item) => item.id === id);
    if (index >= 0) {
      documents.splice(index, 1);
      documentsById.delete(id);
      delta.documentsRemoved.add(id);
      delta.documents.delete(id);
      delta.changed = true;
    }
  }

  const removedPages = new Set(payload.removed?.pages || []);
  if (removedPages.size) {
    for (const document of documents) {
      const kept = document.pages.filter((page) => !removedPages.has(page.id));
      if (kept.length === document.pages.length) continue;
      for (const page of document.pages) {
        if (removedPages.has(page.id)) markPageDelta(delta, document.id, page.id);
      }
      document.pages = kept;
      document.status = summarizeDocumentStatus(document);
      document.__pagesRevision = (Number(document.__pagesRevision) || 0) + 1;
      delta.changed = true;
    }
  }

  const conversationsById = new Map(conversations.map((item) => [item.id, item]));
  for (const raw of payload.conversations || []) {
    if (!raw?.id) continue;
    const normalized = normalizeConversations([raw])[0];
    if (!normalized) continue;
    const existing = conversationsById.get(normalized.id);
    if (existing) {
      const before = JSON.stringify(existing);
      Object.assign(existing, normalized);
      if (JSON.stringify(existing) !== before) {
        delta.conversations.add(normalized.id);
        delta.changed = true;
      }
    } else {
      conversations.push(normalized);
      conversationsById.set(normalized.id, normalized);
      delta.conversationsAdded.add(normalized.id);
      delta.changed = true;
    }
  }
  for (const id of payload.removed?.conversations || []) {
    const index = conversations.findIndex((item) => item.id === id);
    if (index >= 0) {
      conversations.splice(index, 1);
      conversationsById.delete(id);
      delta.conversationsRemoved.add(id);
      delta.changed = true;
    }
  }

  if (payload.shelf && !isShelfDirty()) {
    const beforeShelf = JSON.stringify(getShelfState());
    applyShelfState(payload.shelf);
    if (JSON.stringify(getShelfState()) !== beforeShelf) {
      delta.shelf = true;
      delta.changed = true;
    }
  }

  reconcileCurrentSelection();

  delta.selectionChanged = previousSelection[0] !== selectedDocumentId ||
    previousSelection[1] !== selectedPageId ||
    previousSelection[2] !== selectedConversationId;

  syncChangeCursor = String(payload.cursor || syncChangeCursor);
  localStorage.setItem(CHANGE_CURSOR_STORAGE_KEY, syncChangeCursor);
  if (delta.changed) scheduleCurrentStateCache();
  return delta;
}

// —— 增量到达后的界面刷新 ——
// 原则：只刷新真正变化的部分；用户正在拖拽、编辑、输入法组合、选中文字或按着鼠标时，
// 先把变更攒起来，等操作结束再补，避免重绘打断正在进行的操作。
let pendingServerDelta = null;
let pendingServerDeltaTimer = 0;
// 后台请求要求整体重绘（重建快照/游标重置/断线恢复）时挂在这里；
// 用户正在操作就先等，操作结束再补。
let pendingFullRender = false;
let compositionDepth = 0;
let pointerDownDepth = 0;

// 会被后台重绘替换的交互区域：焦点或选区落在其中时都不能动 DOM。
const INTERACTIVE_REGIONS =
  "[data-shelf-stage], .conversation-list, .message-scroll, .smart-actions, " +
  "#reference-document-chips, #conversation-attachment-chips, " +
  ".reader-text, .reader-notes, .reader-original-preview, .reader-sidebar, .reader-page-jump";

document.addEventListener("compositionstart", () => { compositionDepth += 1; });
document.addEventListener("compositionend", () => {
  compositionDepth = Math.max(0, compositionDepth - 1);
  flushPendingServerDelta();
});
document.addEventListener("pointerdown", () => { pointerDownDepth += 1; }, true);
document.addEventListener("pointerup", () => {
  pointerDownDepth = Math.max(0, pointerDownDepth - 1);
  flushPendingServerDelta();
}, true);
document.addEventListener("pointercancel", () => {
  pointerDownDepth = 0;
  flushPendingServerDelta();
}, true);
window.addEventListener("blur", () => { pointerDownDepth = 0; });
document.addEventListener("selectionchange", () => {
  if (pendingServerDelta || pendingFullRender) window.setTimeout(flushPendingServerDelta, 0);
});

function mergeServerDelta(target, source) {
  target.changed = target.changed || source.changed;
  target.shelf = target.shelf || source.shelf;
  target.selectionChanged = target.selectionChanged || source.selectionChanged;
  source.documentsAdded.forEach((id) => target.documentsAdded.add(id));
  source.documentsRemoved.forEach((id) => target.documentsRemoved.add(id));
  source.conversations.forEach((id) => target.conversations.add(id));
  source.conversationsAdded.forEach((id) => target.conversationsAdded.add(id));
  source.conversationsRemoved.forEach((id) => target.conversationsRemoved.add(id));
  source.documents.forEach((entry, id) => {
    const current = markDocumentDelta(target, id);
    current.card = current.card || entry.card;
    current.status = current.status || entry.status;
  });
  source.pages.forEach((ids, documentId) => {
    ids.forEach((pageId) => markPageDelta(target, documentId, pageId));
  });
  return target;
}

function pendingServerDeltaIsEmpty(delta) {
  if (!delta) return true;
  // 只有数据变了、但界面上没有任何可见部分需要更新时（例如仅正文/备注变化），不必刷新。
  return !delta.shelf && !delta.selectionChanged &&
    !delta.documents.size && !delta.documentsAdded.size && !delta.documentsRemoved.size &&
    !delta.pages.size && !delta.conversations.size && !delta.conversationsAdded.size &&
    !delta.conversationsRemoved.size;
}

function selectionWithin(selector) {
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  const node = selection.anchorNode;
  const element = node?.nodeType === 1 ? node : node?.parentElement;
  return Boolean(element?.closest?.(selector));
}

function focusWithin(selector) {
  const active = document.activeElement;
  return Boolean(active && active !== document.body && active.closest?.(selector));
}

function hasActiveEditor() {
  if (readerEditing || readerDetailEditing || chatTitleEditingId) return true;
  if (typeof conversationPromptEditor !== "undefined" && conversationPromptEditor) return true;
  if (typeof conversationShareEditingId !== "undefined" && conversationShareEditingId) return true;
  return Boolean(documentDragState);
}

// 用户此刻是否正在操作页面；任何后台重绘都必须等它结束。
function isUserInteractionActive() {
  if (pointerDownDepth > 0 || compositionDepth > 0) return true;
  if (document.querySelector("dialog[open]")) return true;
  if (hasActiveEditor()) return true;
  return focusWithin(INTERACTIVE_REGIONS) || selectionWithin(INTERACTIVE_REGIONS);
}

function startPendingServerDeltaTimer() {
  if (pendingServerDeltaTimer) return;
  pendingServerDeltaTimer = window.setInterval(flushPendingServerDelta, 400);
}

function stopPendingServerDeltaTimer() {
  if (!pendingServerDeltaTimer) return;
  window.clearInterval(pendingServerDeltaTimer);
  pendingServerDeltaTimer = 0;
}

// 后台请求要求整体重绘时走这里：用户正在操作就先挂起，操作结束再补。
function renderAllWhenIdle() {
  if (isUserInteractionActive()) {
    pendingFullRender = true;
    startPendingServerDeltaTimer();
    return;
  }
  renderAll();
}

// 重绘前后保留所有滚动容器的位置，避免重建时被浏览器夹回顶部。
function preserveScrollPositions(nodes, render) {
  const positions = nodes
    .filter(Boolean)
    .map((node) => ({ node, top: node.scrollTop, left: node.scrollLeft }));
  render();
  for (const entry of positions) {
    entry.node.scrollTop = entry.top;
    entry.node.scrollLeft = entry.left;
  }
}

// 某个区域此刻是否正在被操作：按着鼠标、输入法组合、拖拽、编辑或选中该区域里的文字。
function regionIsBusy(region) {
  if (pointerDownDepth > 0 || compositionDepth > 0) return true;
  // 任何模态弹窗打开时，先不重绘背后的页面。
  if (document.querySelector("dialog[open]")) return true;
  if (region === "shelf") {
    if (documentDragState) return true;
    return selectionWithin("[data-shelf-stage]");
  }
  if (region === "conversationList") {
    return focusWithin(".conversation-list") || selectionWithin(".conversation-list");
  }
  if (region === "feed") {
    if (chatTitleEditingId) return true;
    if (typeof conversationPromptEditor !== "undefined" && conversationPromptEditor) return true;
    if (typeof conversationShareEditingId !== "undefined" && conversationShareEditingId) return true;
    return focusWithin(".message-scroll, .smart-actions, #reference-document-chips, #conversation-attachment-chips") ||
      selectionWithin(".message-scroll");
  }
  if (region === "reader") {
    if (readerEditing || readerDetailEditing) return true;
    const selector = ".reader-text, .reader-notes, .reader-original-preview, .reader-sidebar, .reader-page-jump";
    return focusWithin(selector) || selectionWithin(selector);
  }
  return false;
}

function requeueServerDelta(delta) {
  if (pendingServerDeltaIsEmpty(delta)) return;
  pendingServerDelta = mergeServerDelta(pendingServerDelta || createServerDelta(), delta);
  startPendingServerDeltaTimer();
}

function requeueDocumentParts(delta, { includeShelf = false } = {}) {
  const next = createServerDelta();
  if (includeShelf) next.shelf = delta.shelf;
  delta.documents.forEach((entry, id) => {
    const target = markDocumentDelta(next, id);
    target.card = entry.card;
    target.status = entry.status;
  });
  delta.documentsAdded.forEach((id) => next.documentsAdded.add(id));
  delta.documentsRemoved.forEach((id) => next.documentsRemoved.add(id));
  requeueServerDelta(next);
}

function requeueConversationParts(delta) {
  const next = createServerDelta();
  delta.conversations.forEach((id) => next.conversations.add(id));
  delta.conversationsAdded.forEach((id) => next.conversationsAdded.add(id));
  delta.conversationsRemoved.forEach((id) => next.conversationsRemoved.add(id));
  requeueServerDelta(next);
}

function requeuePageParts(delta) {
  const next = createServerDelta();
  delta.pages.forEach((ids, documentId) => ids.forEach((pageId) => markPageDelta(next, documentId, pageId)));
  delta.documents.forEach((entry, id) => {
    if (entry.card) markDocumentDelta(next, id).card = true;
  });
  delta.documentsRemoved.forEach((id) => next.documentsRemoved.add(id));
  requeueServerDelta(next);
}

function refreshAfterServerChanges(delta) {
  if (pendingServerDeltaIsEmpty(delta)) return;
  requeueServerDelta(delta);
  flushPendingServerDelta();
}

function flushPendingServerDelta() {
  if (!pendingServerDelta && !pendingFullRender) {
    stopPendingServerDeltaTimer();
    return;
  }
  // 整体重绘优先级最高：它本来就会覆盖所有增量。
  if (pendingFullRender) {
    if (isUserInteractionActive()) {
      startPendingServerDeltaTimer();
      return;
    }
    pendingFullRender = false;
    pendingServerDelta = null;
    renderAll();
    renderSmartModeButtons();
    stopPendingServerDeltaTimer();
    return;
  }
  const delta = pendingServerDelta;
  pendingServerDelta = null;
  applyServerRefresh(delta);
  if (!pendingServerDelta && !pendingFullRender) stopPendingServerDeltaTimer();
}

function applyServerRefresh(delta) {
  const pageName = document.body?.dataset?.page || "";
  const selected = getSelectedDocument();
  const activeId = typeof selectedConversationId === "string" ? selectedConversationId : "";

  // 选中项被服务端调整（例如文献被删除）时状态牵连较多；等用户手头操作结束再整体重绘。
  if (delta.selectionChanged) {
    if (isUserInteractionActive()) {
      requeueServerDelta(delta);
      return;
    }
    renderAll();
    renderSmartModeButtons();
    return;
  }

  const cardChanged = [...delta.documents.values()].some((entry) => entry.card);
  const shelfStructureChanged = delta.shelf || delta.documentsAdded.size || delta.documentsRemoved.size;
  const shelfNeedsRebuild = shelfStructureChanged ||
    (cardChanged && shelfSearchActive());
  const hasDocumentUpdates = delta.documents.size || shelfStructureChanged;

  if (hasDocumentUpdates) {
    if (shelfNeedsRebuild) {
      if (regionIsBusy("shelf") || focusWithin("[data-shelf-stage]")) {
        requeueDocumentParts(delta, { includeShelf: true });
      } else {
        renderDocumentList();
      }
    } else if (regionIsBusy("shelf")) {
      // 进度/可见字段都能原地更新，但按着鼠标或选中卡片文字时先等一下，避免打断操作。
      requeueDocumentParts(delta);
    } else {
      for (const [documentId, entry] of delta.documents) {
        if (entry.card) {
          refreshDocumentCardNode(documentId);
        } else if (entry.status) {
          refreshDocumentCardStatusIndicators(documentId);
        }
      }
    }
  }

  const conversationStructureChanged = delta.conversations.size ||
    delta.conversationsAdded.size || delta.conversationsRemoved.size;
  if (conversationStructureChanged) {
    if (regionIsBusy("conversationList")) requeueConversationParts(delta);
    else renderConversationList();
  }

  const activeChanged = Boolean(activeId) && (
    delta.conversations.has(activeId) ||
    delta.conversationsAdded.has(activeId) ||
    delta.conversationsRemoved.has(activeId)
  );
  if (activeChanged) {
    if (regionIsBusy("feed")) {
      const next = createServerDelta();
      next.conversations.add(activeId);
      requeueServerDelta(next);
    } else {
      renderActiveConversation();
      if (typeof renderReferenceDocuments === "function") renderReferenceDocuments();
      if (typeof renderConversationAttachments === "function") renderConversationAttachments();
      renderSmartModeButtons();
    }
  }

  const editingReader = readerEditing;
  if (selected && pageName === "reader") {
    const cardEntry = delta.documents.get(selected.id);
    const changedPages = delta.pages.get(selected.id);
    const visiblePageChanged = Boolean(changedPages && selectedPageId && changedPages.has(selectedPageId));
    if (visiblePageChanged || cardEntry?.card || delta.documentsRemoved.has(selected.id)) {
      if (editingReader || regionIsBusy("reader")) {
        // 编辑中不能替换正文；等编辑结束（计时器会继续重试）再刷新。
        requeuePageParts(delta);
      } else {
        // 原地更新正文，保留阅读位置：正文容器自身就是滚动容器。
        preserveScrollPositions(
          [
            document.querySelector("#reader-text"),
            document.querySelector("#reader-original-preview"),
            document.querySelector("#reader-notes"),
          ],
          () => {
            renderReader();
            renderReaderSidebar();
          },
        );
      }
    }
  }
}

const documentPagesLoading = new Map();

// 进度轮询返回的是页索引：服务端非空字段优先，空值时保留本地已加载的正文。
function mergeDocumentUpdate(previous, incoming) {
  if (!previous || !incoming) return incoming || previous;
  if (incoming.__pagesLoaded !== false) return incoming;
  if (!incoming.pages || !incoming.pages.length) {
    return { ...previous, ...incoming, pages: previous.pages, __pagesLoaded: previous.__pagesLoaded };
  }
  // 索引模式的响应不带正文：本地已经加载过正文的页要保留正文，只更新状态字段；
  // 否则处理轮询每次都会把阅读中的这一页打回「未加载」，然后反复重新拉取。
  const previousLoaded = previous.__pagesLoaded !== false;
  const localPages = new Map((previous.pages || []).map((page) => [page.id, page]));
  const pages = (incoming.pages || []).map((page) => {
    const local = localPages.get(page.id);
    if (!local) return page;
    if (!previousLoaded && local.__textLoaded === false) return page;
    return {
      ...local,
      ...page,
      ocrText: page.ocrText || local.ocrText,
      normalizedText: page.normalizedText || local.normalizedText,
      punctuationDraftText: page.punctuationDraftText || local.punctuationDraftText,
      punctuatedText: page.punctuatedText || local.punctuatedText,
      notes: page.notes || local.notes,
      visuals: Array.isArray(page.visuals) && page.visuals.length ? page.visuals : local.visuals,
      imageHash: local.imageHash || page.imageHash,
      readerIndexTextHash: local.readerIndexTextHash || page.readerIndexTextHash,
      readerIndexRevision: page.readerIndexRevision || local.readerIndexRevision,
      readerIndexStatus: page.readerIndexStatus || local.readerIndexStatus,
      readerIndexUpdatedAt: page.readerIndexUpdatedAt || local.readerIndexUpdatedAt,
      hasText: page.hasText || local.hasText,
      hasProcessedText: page.hasProcessedText || local.hasProcessedText,
      __textLoaded: local.__textLoaded !== false || page.__textLoaded !== false,
    };
  });
  return { ...previous, ...incoming, pages, __pagesLoaded: previous.__pagesLoaded };
}

function documentPagesReady(document) {
  return !document || document.__pagesLoaded !== false;
}

// 单页正文是否已经加载。索引模式下所有页默认未加载，阅读器按页拉取。
function pageTextLoaded(page) {
  return Boolean(page) && page.__textLoaded !== false;
}

// 页数组正常已经按页码有序；只有发现乱序时才复制排序，避免大文献每次渲染都 O(P log P)。
function sortedDocumentPages(item) {
  const pages = item?.pages || [];
  for (let index = 1; index < pages.length; index += 1) {
    if (Number(pages[index - 1].pageNumber) > Number(pages[index].pageNumber)) {
      return pages.slice().sort((a, b) => a.pageNumber - b.pageNumber);
    }
  }
  return pages;
}

const pageTextRequests = new Map();

// 拉取单页正文（含资源地址）并写回当前文献对象；同一页并发请求会复用同一个 Promise。
async function ensurePageText(item, page) {
  if (!item?.id || !page?.id) return null;
  if (pageTextLoaded(page)) return page;
  const documentId = item.id;
  const pageId = page.id;
  const key = `${documentId}\u0000${pageId}`;
  if (pageTextRequests.has(key)) return pageTextRequests.get(key);
  const promise = fetch(
    `${DATA_DOCUMENT_PAGES_URL}/${encodeURIComponent(documentId)}/pages/${encodeURIComponent(pageId)}`,
    { cache: "no-store" },
  )
    .then((response) => (response.ok ? response.json() : null))
    .then((payload) => {
      const live = getLiveDocument(documentId);
      const livePage = live?.pages.find((entry) => entry.id === pageId);
      if (!livePage || !payload?.page?.id) return null;
      // 请求期间可能已有更新的增量写入这页；本地有正文时保留本地，避免用旧响应覆盖。
      if (livePage.__textLoaded !== false || getPagePrimaryText(livePage)) {
        livePage.__textLoaded = true;
        return livePage;
      }
      Object.assign(livePage, normalizePageEntry(payload.page), { __textLoaded: true });
      return livePage;
    })
    .catch(() => null)
    .finally(() => {
      pageTextRequests.delete(key);
    });
  pageTextRequests.set(key, promise);
  return promise;
}

// 首屏只下发页索引；打开文献时拉整本页正文（含图表数据）。
async function ensureDocumentPages(documentId) {
  const document = documents.find((item) => item.id === documentId);
  if (!document || documentPagesReady(document)) {
    return true;
  }
  if (documentPagesLoading.has(documentId)) {
    return documentPagesLoading.get(documentId);
  }

  const beforePageIds = new Set((document.pages || []).map((page) => page.id));
  const promise = fetch(`${DATA_DOCUMENT_PAGES_URL}/${encodeURIComponent(documentId)}/pages`)
    .then((response) => {
      if (!response.ok) {
        throw new Error(`Pages failed: ${response.status}`);
      }
      return response.json();
    })
    .then((payload) => {
      const target = documents.find((item) => item.id === documentId);
      if (!target || !Array.isArray(payload?.pages)) {
        return false;
      }
      const incoming = payload.pages
        .filter((page) => page?.id)
        .map(normalizePageEntry)
        .sort((a, b) => a.pageNumber - b.pageNumber);
      if (incoming.length) {
        // 请求期间可能有增量把某些页更新/删除了：保留本地较新的页，避免被旧快照覆盖。
        const currentPages = target.pages || [];
        const localById = new Map(currentPages.map((page) => [page.id, page]));
        const currentIds = new Set(currentPages.map((page) => page.id));
        const removedDuringFetch = new Set(
          Array.from(beforePageIds).filter((pageId) => !currentIds.has(pageId)),
        );
        const incomingIds = new Set(incoming.map((page) => page.id));
        const merged = incoming
          .filter((page) => !removedDuringFetch.has(page.id))
          .map((page) => {
            const local = localById.get(page.id);
            const localRevision = Number(local?.processingRevision || 0);
            const incomingRevision = Number(page.processingRevision || 0);
            if (local && localRevision > incomingRevision) return local;
            return { ...page, __textLoaded: true };
          });
        for (const local of localById.values()) {
          if (!incomingIds.has(local.id)) merged.push(local);
        }
        target.pages = merged.sort((a, b) => a.pageNumber - b.pageNumber);
      }
      target.__pagesLoaded = true;
      target.__pagesRevision = (Number(target.__pagesRevision) || 0) + 1;
      target.status = summarizeDocumentStatus(target);
      cacheCurrentState();
      return true;
    })
    .catch(() => false)
    .finally(() => {
      documentPagesLoading.delete(documentId);
    });

  documentPagesLoading.set(documentId, promise);
  return promise;
}

function normalizeConversations(items) {
  return items
    .filter((item) => item?.id)
    .map((item) => ({
      id: item.id,
      ownerId: item.ownerId || null,
      title: item.title || "新对话",
      mode: item.mode || "chat",
      locked: Boolean(item.locked || item.result || item.turns?.length),
      referenceDocumentIds: normalizeReferenceDocumentIds(item.referenceDocumentIds),
      attachments: normalizeConversationAttachments(item.attachments),
      share: normalizeConversationShare(item.share),
      result: normalizeConversationResult(item.result),
      turns: normalizeConversationTurns(item.turns, item.id),
      createdAt: item.createdAt || "",
      updatedAt: item.updatedAt || "",
    }));
}

function normalizeReferenceDocumentIds(values) {
  if (!Array.isArray(values)) {
    return [];
  }

  return Array.from(new Set(values.map((value) => String(value).trim()).filter(Boolean)));
}

function normalizeConversationResult(value) {
  if (!value || typeof value !== "object" || !value.mode) {
    return null;
  }

  return {
    mode: String(value.mode),
    prompt: String(value.prompt || ""),
    payload: value.payload && typeof value.payload === "object" ? value.payload : {},
    warnings: Array.isArray(value.warnings) ? value.warnings.map(String) : [],
    sourceDocumentIds: normalizeReferenceDocumentIds(value.sourceDocumentIds),
    generatedAt: value.generatedAt || "",
  };
}

function normalizeConversationTurns(values, conversationId) {
  const items = Array.isArray(values) ? values.slice() : [];
  return items.filter((turn) => turn?.id).map((turn) => {
    const running = typeof isConversationTurnRunning === "function" &&
      isConversationTurnRunning(conversationId, turn.id);
    const interrupted = turn.status === "pending" && !running;
    return {
      id: String(turn.id),
      mode: turn.mode || "chat",
      prompt: String(turn.prompt || ""),
      status: interrupted ? "failed" : turn.status || "completed",
      error: interrupted ? "上次回答已中断，请点击重新生成。" : String(turn.error || ""),
      request: turn.request && typeof turn.request.body === "object" ? turn.request : null,
      result: normalizeConversationResult(turn.result),
      createdAt: turn.createdAt || "",
      updatedAt: turn.updatedAt || "",
    };
  });
}

function normalizeConversationShare(value) {
  if (!value || typeof value !== "object" || !value.token) {
    return null;
  }
  return {
    token: String(value.token),
    selectedTurnIds: Array.isArray(value.selectedTurnIds)
      ? Array.from(new Set(value.selectedTurnIds.map((item) => String(item).trim()).filter(Boolean)))
      : [],
    active: value.active !== false,
    updatedAt: value.updatedAt || "",
  };
}
function normalizeConversationAttachments(values) {
  if (!Array.isArray(values)) {
    return [];
  }

  const seen = new Set();
  return values
    .filter((item) => item?.id && !seen.has(item.id) && seen.add(item.id))
    .map((item) => ({
      id: String(item.id),
      fileName: item.fileName || "未命名文件",
      fileType: item.fileType || "application/octet-stream",
      fileSize: Number(item.fileSize) || 0,
      fileUrl: item.fileUrl || "",
      filePath: item.filePath || "",
      fileHash: item.fileHash || "",
      kind: item.kind || "document",
      extractedText: String(item.extractedText || "").slice(0, 60000),
      status: item.status || "uploading",
      warnings: Array.isArray(item.warnings) ? item.warnings.map(String).filter(Boolean) : [],
      createdAt: item.createdAt || "",
      updatedAt: item.updatedAt || "",
    }));
}

async function initializeServerData() {
  if (currentUser?.id) {
    conversations = loadCachedConversations();
    selectedConversationId = conversations[0]?.id || null;
    deletedConversationIds = loadCachedIdSet(getDeletedConversationStorageKey());
  }
  try {
    const response = await fetch(DATA_BOOTSTRAP_URL, { headers: { "X-Pages-Mode": "index" } });
    if (!response.ok) {
      throw new Error(`Bootstrap failed: ${response.status}`);
    }

    const payload = await response.json();
    syncReady = true;
    if (syncDirty) {
      await pushServerSnapshot();
      if (isShelfDirty()) await pushShelfState();
      // 书架与整库快照各自独立：本地书架没有未同步改动时，直接采用服务端的书架。
      else if (payload.shelf) applyShelfState(payload.shelf);
      return true;
    }

    applyServerState(payload);
    syncDirty = false;
    // 书架有未同步改动时服务端快照里的书架会被跳过，这里把本地书架补推上去。
    if (isShelfDirty()) await pushShelfState();
    return true;
  } catch (error) {
    syncReady = false;
    return false;
  }
}

function scheduleServerPush() {
  syncDirty = true;
  localStorage.setItem(SYNC_DIRTY_STORAGE_KEY, "1");
  syncRevision += 1;
  persistDeletedIdCache();

  if (!syncReady) {
    return;
  }

  window.clearTimeout(syncPushTimer);
  syncPushTimer = window.setTimeout(() => {
    pushServerSnapshot();
  }, 600);
}

async function pushServerSnapshot() {
  if (!syncReady) {
    return false;
  }

  if (syncPushInFlight) {
    return syncPushInFlight;
  }

  const pushedRevision = syncRevision;
  // 整库快照只提交文献与对话；书架另走 PUT /api/shelf，避免一次快照推送把书架改成某个页面的快照版本。
  // 页索引未加载正文的文献不随快照上传页列表（服务端按 __pagesLoaded=false 跳过页写入）。
  const pushedDocuments = documents.map((item) => (
    item && item.__pagesLoaded === false ? { ...item, pages: [] } : item
  ));
  const payload = {
    schemaVersion: DATA_SCHEMA_VERSION,
    documents: pushedDocuments,
    conversations,
    deletedDocumentIds: Array.from(deletedDocumentIds),
    deletedConversationIds: Array.from(deletedConversationIds),
  };

  syncPushInFlight = fetch(DATA_PUSH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  })
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`Push failed: ${response.status}`);
      }

      const result = await response.json();
      syncCursor = String(result.syncCursor || syncCursor);
      localStorage.setItem(SYNC_CURSOR_STORAGE_KEY, syncCursor);
      if (!syncChangeCursor && result.changeCursor) {
        syncChangeCursor = String(result.changeCursor);
        localStorage.setItem(CHANGE_CURSOR_STORAGE_KEY, syncChangeCursor);
      }

      if (syncRevision === pushedRevision) {
        syncDirty = false;
        localStorage.removeItem(SYNC_DIRTY_STORAGE_KEY);
        deletedDocumentIds.clear();
        deletedConversationIds.clear();
        cacheCurrentState();
      } else {
        scheduleServerPush();
      }

      return true;
    })
    .catch(() => false)
    .finally(() => {
      syncPushInFlight = null;
    });

  return syncPushInFlight;
}

// 书架单独保存：只提交文件夹与排序（几 KB），不重传文献与对话。
function scheduleShelfPush() {
  setShelfDirty(true);
  shelfRevision += 1;

  if (!syncReady) {
    return;
  }

  window.clearTimeout(shelfPushTimer);
  shelfPushTimer = window.setTimeout(() => {
    pushShelfState();
  }, 600);
}

// 服务端会按当前账号拥有的文献重新规范化书架；与本地不一致时以服务端为准。
function applyShelfServerEcho(value) {
  if (!value || isShelfDirty()) return;
  const next = normalizeShelfState(value);
  if (JSON.stringify(next) === JSON.stringify(getShelfState())) return;
  applyShelfState(next);
  renderDocumentList();
}

async function pushShelfState() {
  if (!syncReady) {
    return false;
  }

  if (shelfPushInFlight) {
    return shelfPushInFlight;
  }

  const pushedRevision = shelfRevision;
  shelfPushInFlight = fetch(DATA_SHELF_URL, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ shelf: getShelfState() }),
  })
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`Shelf push failed: ${response.status}`);
      }

      const result = await response.json().catch(() => ({}));
      shelfPushFailureNotified = false;
      if (shelfRevision === pushedRevision) {
        setShelfDirty(false);
        applyShelfServerEcho(result.shelf);
      } else {
        scheduleShelfPush();
      }

      return true;
    })
    .catch(() => {
      if (!shelfPushFailureNotified) {
        shelfPushFailureNotified = true;
        window.showUploadToast?.("文件夹移动尚未同步到服务器，稍后会自动重试", 3600);
      }
      return false;
    })
    .finally(() => {
      shelfPushInFlight = null;
    });

  return shelfPushInFlight;
}

// 立即把本地改动推送到服务端并等待完成（取消防抖）。
// 用于跳转前确保数据已落服务端，避免下一页拉取快照时覆盖本地未同步内容。
// 注意：pushServerSnapshot() 在有在途请求时会直接返回那个请求（它带的可能是旧快照），
// 所以这里要循环推到「确实没有新改动」为止，否则刚落库的任务号/原件地址会被旧快照覆盖。
async function flushPendingSync() {
  window.clearTimeout(syncPushTimer);
  syncPushTimer = null;
  window.clearTimeout(shelfPushTimer);
  shelfPushTimer = null;

  let shelfPushed = false;
  if (isShelfDirty()) {
    shelfPushed = (await pushShelfState()) || shelfPushed;
  }

  if (!syncReady || !syncDirty) {
    return shelfPushed;
  }

  let pushed = false;
  for (let attempt = 0; attempt < 5 && syncDirty; attempt += 1) {
    window.clearTimeout(syncPushTimer);
    syncPushTimer = null;
    pushed = (await pushServerSnapshot()) || pushed;
  }
  return pushed;
}

function sleepMs(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

// 拉一次增量：wait=true 时由服务端挂起，最多 REALTIME_WAIT_SECONDS 秒，有变化立即返回。
async function pullServerChanges({ wait = false } = {}) {
  // 书架脏时照常拉取文献/对话，只是 applyServerState / applyServerChanges 会跳过服务端书架。
  if (!syncReady || syncDirty || syncPullInFlight) {
    return { ok: false, skipped: true };
  }

  // 没有增量游标时退回整库加载：首次、存储被清空、或后端尚未提供增量接口。
  if (!syncChangeCursor) {
    const restored = await initializeServerData();
    if (restored) {
      renderAllWhenIdle();
      renderSmartModeButtons();
    }
    return { ok: restored };
  }

  const requestedRevision = syncRevision;
  const url = wait
    ? `${DATA_CHANGES_WAIT_URL}?since=${encodeURIComponent(syncChangeCursor)}&timeout=${REALTIME_WAIT_SECONDS}`
    : `${DATA_CHANGES_URL}?since=${encodeURIComponent(syncChangeCursor)}`;
  syncPullInFlight = fetch(url, { headers: { "X-Pages-Mode": "index" } })
    .then(async (response) => {
      if (!response.ok) {
        throw new Error(`Sync failed: ${response.status}`);
      }

      const payload = await response.json();
      if (syncDirty || syncRevision !== requestedRevision) return { ok: true, deferred: true };
      if (payload.reset) {
        const restored = await initializeServerData();
        if (restored) {
          renderAllWhenIdle();
          renderSmartModeButtons();
        }
        return { ok: restored, reset: true };
      }

      const delta = applyServerChanges(payload);
      refreshAfterServerChanges(delta);
      return { ok: true, changed: delta.changed };
    })
    .catch(() => ({ ok: false }))
    .finally(() => {
      syncPullInFlight = null;
    });

  return syncPullInFlight;
}

let realtimeSyncStarted = false;

function startPeriodicSync() {
  if (realtimeSyncStarted) return;
  realtimeSyncStarted = true;
  realtimeSyncLoop();

  // 切回页面时立即补一次同步，不必等长轮询的下一轮超时。
  const kick = () => {
    if (!document.hidden) pullServerChanges({ wait: false });
  };
  window.addEventListener("focus", kick);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) kick();
  });
}

async function realtimeSyncLoop() {
  let failures = 0;
  let fallbackUntil = 0;

  while (realtimeSyncStarted) {
    try {
      if (!syncReady) {
        const connected = await initializeServerData();
        if (connected) {
          renderAllWhenIdle();
          renderSmartModeButtons();
        }
        await sleepMs(3000);
        continue;
      }

      // 之前没推上去的改动在这里补推，不必等用户下一次操作。
      if (syncDirty || isShelfDirty()) {
        await flushPendingSync();
        if (isShelfDirty()) await pushShelfState();
        await sleepMs(1500);
        continue;
      }

      // 长轮询连续失败时暂时退回普通轮询，避免服务端缺少该端点时反复重试。
      const wait = Date.now() >= fallbackUntil;
      const result = await pullServerChanges({ wait });
      if (result.skipped) {
        await sleepMs(500);
        continue;
      }
      if (result.ok) {
        failures = 0;
        if (!wait) await sleepMs(REALTIME_FALLBACK_INTERVAL_MS);
        continue;
      }

      failures += 1;
      if (failures >= 3) {
        failures = 0;
        fallbackUntil = Date.now() + REALTIME_FALLBACK_DURATION_MS;
        await sleepMs(REALTIME_FALLBACK_INTERVAL_MS);
        continue;
      }
      await sleepMs(Math.min(REALTIME_RETRY_MAX_MS, REALTIME_RETRY_BASE_MS * 2 ** (failures - 1)));
    } catch (error) {
      // 单次异常不应让同步循环退出。
      await sleepMs(5000);
    }
  }
}

function getSelectedConversation() {
  return conversations.find((item) => item.id === selectedConversationId) || null;
}

function createConversation(title = "新对话", mode = "chat") {
  const conversation = {
    id: newId(),
    ownerId: currentUser?.id || null,
    title,
    mode,
    locked: false,
    referenceDocumentIds: [],
    attachments: [],
    share: null,
    result: null,
    turns: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  conversations.unshift(conversation);
  selectedConversationId = conversation.id;
  persistConversations();
  return conversation;
}

function upsertConversationFromPrompt(prompt, mode, target = getSelectedConversation()) {
  const conversation = target || createConversation(prompt || "新对话", mode);
  if (!conversation.turns?.length) conversation.title = prompt || "新对话";
  conversation.mode = mode;
  conversation.locked = true;
  conversation.updatedAt = new Date().toISOString();
  conversations = [conversation, ...conversations.filter((item) => item.id !== conversation.id)];
  persistConversations();
  return conversation;
}

function setDraftConversationMode(mode) {
  const conversation = getSelectedConversation();

  if (!conversation || conversation.locked) {
    return false;
  }

  conversation.mode = mode;
  conversation.updatedAt = new Date().toISOString();
  persistConversations();
  return true;
}

function setConversationReferenceDocumentIds(values, conversation = getSelectedConversation()) {
  if (!conversation) {
    return false;
  }

  conversation.referenceDocumentIds = normalizeReferenceDocumentIds(values);
  conversation.updatedAt = new Date().toISOString();
  persistConversations();
  return true;
}

function getConversationReferenceDocumentIds(conversation = getSelectedConversation()) {
  return normalizeReferenceDocumentIds(conversation?.referenceDocumentIds);
}

function getConversationAttachments(conversation = getSelectedConversation()) {
  return normalizeConversationAttachments(conversation?.attachments);
}

function addConversationAttachment(attachment, conversation = getSelectedConversation()) {
  if (!conversation?.id || !attachment?.id) {
    return false;
  }
  conversation.attachments = normalizeConversationAttachments([
    ...(conversation.attachments || []),
    attachment,
  ]);
  conversation.updatedAt = new Date().toISOString();
  persistConversations();
  return true;
}

function updateConversationAttachment(attachmentId, changes, conversation = getSelectedConversation()) {
  if (!conversation?.id) {
    return null;
  }
  const attachment = (conversation.attachments || []).find((item) => item.id === attachmentId);
  if (!attachment) {
    return null;
  }
  Object.assign(attachment, changes, { updatedAt: new Date().toISOString() });
  conversation.attachments = normalizeConversationAttachments(conversation.attachments);
  conversation.updatedAt = new Date().toISOString();
  persistConversations();
  return conversation.attachments.find((item) => item.id === attachmentId) || null;
}

function removeConversationAttachment(attachmentId, conversation = getSelectedConversation()) {
  if (!conversation?.id) {
    return false;
  }
  const nextAttachments = (conversation.attachments || []).filter((item) => item.id !== attachmentId);
  if (nextAttachments.length === (conversation.attachments || []).length) {
    return false;
  }
  conversation.attachments = normalizeConversationAttachments(nextAttachments);
  conversation.updatedAt = new Date().toISOString();
  persistConversations();
  return true;
}

function deleteConversation(id) {
  const index = conversations.findIndex((item) => item.id === id);

  if (index === -1) {
    return;
  }

  if (typeof conversationTurnRequests !== "undefined") conversationTurnRequests.delete(id);
  conversations.splice(index, 1);
  deletedConversationIds.add(id);

  if (selectedConversationId === id) {
    selectedConversationId = conversations[index]?.id || conversations[index - 1]?.id || null;
  }

  persistConversations();
}

function deleteDocument(id) {
  const index = documents.findIndex((item) => item.id === id);

  if (index === -1 || !canEditDocument(documents[index])) {
    return;
  }

  documents.splice(index, 1);
  deletedDocumentIds.add(id);

  if (selectedDocumentId === id) {
    const nextDocument = documents[index] || documents[index - 1] || null;
    selectedDocumentId = nextDocument?.id || null;
    selectedPageId = nextDocument?.pages?.[0]?.id || null;
  }

  cancelDocumentProcessing(id);
  stopProcessingPolling(id);
  persist();
}

// 删除文献时让 OCR 服务终止它的任务并清掉缓存（原件 + 逐页图），
// 否则那个任务会一直占着唯一的处理槽，后面的文献排不进来。
// 待取消的 id 记在 localStorage 里，请求失败或页面提前关闭时下次打开页面补发，直到服务端确认。
function cancelDocumentProcessing(documentId) {
  if (!documentId) {
    return;
  }

  const pending = loadPendingProcessingCancels();
  pending.add(documentId);
  savePendingProcessingCancels(pending);
  void flushProcessingCancel(documentId);
}

function loadPendingProcessingCancels() {
  try {
    const values = JSON.parse(localStorage.getItem(PENDING_PROCESSING_CANCELS_KEY)) || [];
    return new Set(values.map((value) => String(value)).filter(Boolean));
  } catch (error) {
    return new Set();
  }
}

function savePendingProcessingCancels(ids) {
  localStorage.setItem(PENDING_PROCESSING_CANCELS_KEY, JSON.stringify(Array.from(ids)));
}

async function flushProcessingCancel(documentId) {
  try {
    const response = await fetch(
      documentProcessingUrl(documentId, "/processing"),
      { method: "DELETE", keepalive: true },
    );
    if (!response.ok) {
      return false;
    }
  } catch (error) {
    return false;
  }

  const pending = loadPendingProcessingCancels();
  if (pending.delete(documentId)) {
    savePendingProcessingCancels(pending);
  }
  return true;
}

// 页面每次启动补发一遍未确认的取消请求（幂等，服务端查不到就是空操作）。
async function flushPendingProcessingCancels() {
  const pending = Array.from(loadPendingProcessingCancels());
  for (const documentId of pending) {
    await flushProcessingCancel(documentId);
  }
}

function getDocumentDisplayTitle(item) {
  return item?.title || item?.fileName || "未命名文献";
}

function resolveDocumentSource(source) {
  const item = source.documentId
    ? documents.find((documentItem) => documentItem.id === source.documentId)
    : documents.find((documentItem) => {
        return getDocumentDisplayTitle(documentItem) === source.title || documentItem.title === source.title;
      });
  if (!item) {
    return null;
  }

  const page = source.pageId
    ? item.pages.find((pageItem) => pageItem.id === source.pageId)
    : item.pages.find((pageItem) => pageItem.pageNumber === Number(source.pageNumber));
  return { item, page: page || null };
}

function createPage(pageNumber) {
  return {
    id: newId(),
    pageNumber,
    ocrText: "",
    punctuatedText: "",
    notes: "",
    status: "待整理",
    imageDataUrl: "",
    imageUrl: "",
    imageName: "",
    ocr: null,
    updatedAt: "",
  };
}
function getSelectedDocument() {
  return documents.find((item) => item.id === selectedDocumentId) || null;
}

// 服务端快照同步（applyServerState）会整体替换 documents 里的对象，
// 所以任何 await 之后要写回文献时必须用 id 重新取当前实例，否则改动会落到已被丢弃的旧对象上。
function getLiveDocument(documentId) {
  return documents.find((item) => item.id === documentId) || null;
}

function canEditDocument(item) {
  if (!item?.canEdit || !currentUser || item.ownerId === null || item.ownerId === undefined) {
    return false;
  }
  return String(item.ownerId) === String(currentUser.id);
}

function getSelectedPage() {
  const item = getSelectedDocument();
  if (!item) {
    return null;
  }

  return item.pages.find((page) => page.id === selectedPageId) || item.pages[0] || null;
}

function ensureSelectedPage(item) {
  if (!item.pages.length) {
    if (!canEditDocument(item)) {
      selectedPageId = null;
      return;
    }
    const page = createPage(1);
    item.pages.push(page);
    selectedPageId = page.id;
  }

  if (!item.pages.some((page) => page.id === selectedPageId)) {
    selectedPageId = item.pages[0].id;
  }
}

function summarizeDocumentStatus(item) {
  if (item?.processingTask?.backendManaged) return item.processingTask.status || item.status || "排队中";
  if (isDocumentRegistrationPending(item)) {
    if (item.registration.status === "failed") return "登记未完成";
    return "登记中";
  }
  if (item.pages.every((page) => !hasPageText(page))) {
    return "待整理";
  }

  if (item.pages.some((page) => page.status === "正在生成整理稿")) {
    return "正在生成整理稿";
  }

  return "已保存文字";
}


// 页图片地址：优先用服务端地址（跨页面/跨设备都有效）。
// `blob:` 只在创建它的那个页面里有效，上传页 createObjectURL 出来的地址存进快照后必然失效，
// 所以遇到 blob: 一律忽略，避免阅读页/导出里出现裂图。
function getPageImageSource(page) {
  const imageUrl = String(page?.imageUrl || "").trim();
  if (imageUrl) {
    return imageUrl;
  }

  const dataUrl = String(page?.imageDataUrl || "").trim();
  if (!dataUrl || dataUrl.startsWith("blob:")) {
    return "";
  }
  return dataUrl;
}

function reconcileCurrentSelection() {
  selectedDocumentId = documents.some((item) => item.id === selectedDocumentId)
    ? selectedDocumentId
    : documents[0]?.id || null;
  const selectedDocument = getSelectedDocument();
  selectedPageId = selectedDocument?.pages?.some((page) => page.id === selectedPageId)
    ? selectedPageId
    : selectedDocument?.pages?.[0]?.id || null;
  selectedConversationId = conversations.some((item) => item.id === selectedConversationId)
    ? selectedConversationId
    : conversations[0]?.id || null;
}

function hasPageText(page) {
  if (!page) return false;
  if (page.hasText === true) return true;
  return Boolean(page.ocrText || page.punctuatedText);
}

function getPagePrimaryText(page) {
  return page?.punctuatedText || page?.ocrText || "";
}

function getPageProcessedText(page) {
  return page?.punctuatedText || "";
}

function normalizeStageProgress(value, total = 0) {
  const source = value && typeof value === "object" ? value : {};
  return Object.fromEntries(PROCESSING_STAGE_KEYS.map((stage) => {
    const entry = source[stage] || {};
    return [stage, {
      done: Math.min(Number(total) || 0, Math.max(0, Number(entry.done) || 0)),
      total: Number(entry.total) || Number(total) || 0,
    }];
  }));
}
// OCR 进度的百分比表示实际步骤完成比例；区域数是模型实际识别完成量。
function normalizeOcrProgressDetail(value) {
  if (!value || typeof value !== "object") return null;
  const count = (key) => Math.max(0, Math.floor(Number(value[key]) || 0));
  return {
    stage: String(value.stage || ""), status: String(value.status || ""),
    basis: String(value.basis || ""), unit: String(value.unit || ""),
    completed: count("completed"), total: count("total"),
    completedSteps: count("completedSteps"), totalSteps: count("totalSteps"),
    pageNumber: count("pageNumber"), pageTotal: count("pageTotal"),
  };
}

function describeOcrProgressDetail(detail, includePage = false) {
  if (!detail) return "";
  const parts = [];
  if (includePage && detail.pageNumber > 0 && detail.pageTotal > 0) {
    parts.push(`候选页 ${detail.pageNumber}/${detail.pageTotal}`);
  }
  if (detail.stage) parts.push(detail.stage);
  if (detail.unit === "文字区域" && detail.total > 0) {
    parts.push(`${Math.min(detail.completed, detail.total)}/${detail.total} 个文字区域`);
  }
  return parts.join(" · ");
}

// 单页阶段任务的实时进度（调度器内存快照，只在 /processing 轮询里出现）。
function normalizeStagePages(value) {
  const source = value && typeof value === "object" ? value : {};
  return Object.fromEntries(PROCESSING_STAGE_KEYS.map((stage) => {
    const entry = source[stage];
    if (!entry || typeof entry !== "object") return [stage, null];
    return [stage, {
      pageNumber: Number(entry.pageNumber) || 0,
      percent: Math.min(100, Math.max(0, Number(entry.percent) || 0)),
      detail: normalizeOcrProgressDetail(entry.detail),
    }];
  }));
}
// 登记阶段的实时进度（候选页 OCR 含页内计数、元数据识别流式），同样只在 /processing 里出现。
function normalizeRegistrationProgress(value) {
  if (!value || typeof value !== "object") return null;
  return {
    stage: String(value.stage || ""),
    percent: Math.min(100, Math.max(0, Number(value.percent) || 0)),
    detail: normalizeOcrProgressDetail(value.detail),
  };
}

function normalizeProcessingTask(task) {
  if (!task) {
    return null;
  }

  return {
    id: task.id,
    backendManaged: task.backendManaged === true,
    mode: normalizeProcessingMode(task.mode),
    chunkSize: clampChunkSize(task.chunkSize),
    revision: Number(task.revision) || 0,
    metadataSnapshot: task.metadataSnapshot || null,
    activeStages: task.activeStages || {},
    stageProgress: normalizeStageProgress(task.stageProgress, task.totalPages),
    stagePages: normalizeStagePages(task.stagePages),
    registrationProgress: normalizeRegistrationProgress(task.registrationProgress),
    finalizedPages: Number(task.finalizedPages) || 0,
    failedPages: Array.isArray(task.failedPages) ? task.failedPages : [],
    queueSequence: Number(task.queueSequence) || 0,
    pausedForRegistration: task.pausedForRegistration === true,
    status: task.status || "提交中",
    createdAt: task.createdAt || "",
    submittedAt: task.submittedAt || "",
    finishedAt: task.finishedAt || "",
    remoteTaskId: task.remoteTaskId || "",
    totalPages: Number(task.totalPages) || 0,
    completedPages: Number(task.completedPages) || 0,
    currentPage: Number(task.currentPage) || 0,
    currentPageStage: task.currentPageStage || "",
    currentPageProgress: Number(task.currentPageProgress) || 0,
    sourceFileName: task.sourceFileName || "",
    serviceUrl: task.serviceUrl || DATA_PROCESSING_URL,
    message: task.message || "",
  };
}

// 只保留 OCR 摘要字段，避免大型版面坐标数据占用 localStorage。
function normalizeStoredOcr(ocr) {
  if (!ocr) {
    return null;
  }

  return {
    confidence: ocr.confidence ?? null,
    engine: ocr.engine || "识别服务",
    width: ocr.width ?? null,
    height: ocr.height ?? null,
    warnings: Array.isArray(ocr.warnings) ? ocr.warnings : [],
  };
}
