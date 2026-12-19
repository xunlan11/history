(() => {
  const fragmentDefinitions = [
    { slot: "#delete-fragment-slot", path: "partials/delete.html" },
    { slot: "#registration-fragment-slot", path: "partials/registration.html" },
    { slot: "#document-shelf-slot", path: "partials/shelf.html" },
  ];

  const commonScripts = [
    "../js/core.js",
    "../js/auth.js",
    "../js/variant.js",
    "../js/retrieval.js",
  ];
  const documentScripts = [
    "../js/shelf.js",
    "../js/documents.js",
    "../js/processing.js",
    "../js/registration.js",
    "../js/preparation.js",
    "../js/service.js",
    "../js/export.js",
    "../js/main.js",
  ];

  function loadFragment(definition) {
    return loadHtmlFragment(definition.slot, definition.path);
  }

  function configureDocumentShelf() {
    const slot = document.querySelector("#document-shelf-slot");
    const stage = slot?.querySelector("[data-shelf-stage]");
    const list = slot?.querySelector("[data-shelf-list]");
    if (!slot || !stage || !list) {
      throw new Error("书架片段缺少容器或列表元素");
    }

    stage.className = slot.dataset.stageClass || "shelf-stage";
    list.id = slot.dataset.listId || "document-list";
    slot.replaceWith(stage);
  }

  function setDeleteDialogTitle() {
    const slot = document.querySelector("#delete-fragment-slot");
    const title = slot?.dataset.title || "删除内容";
    const titleNode = document.querySelector("#delete-conversation-title");
    if (!titleNode) {
      throw new Error("删除确认弹窗片段缺少标题元素");
    }
    titleNode.textContent = title;
  }

  async function startApplication() {
    const page = document.body.dataset.page;
    const fragments = [...fragmentDefinitions];
    if (page === "library" || page === "documents") {
      fragments.push({ slot: "#settings-fragment-slot", path: "partials/settings.html" });
    }
    if (page === "library") {
      fragments.push(
        { slot: "#reference-documents-fragment-slot", path: "partials/reference.html" },
        { slot: "#share-fragment-slot", path: "partials/share.html" },
      );
    }
    await Promise.all(fragments.map(loadFragment));
    configureDocumentShelf();
    setDeleteDialogTitle();

    const scripts = [...commonScripts];
    if (document.body.dataset.page === "library") {
      scripts.push("../js/accounts.js", "../js/conversations.js");
    }
    scripts.push(...documentScripts);
    for (const path of scripts) {
      await loadScript(path);
    }
  }

  startApplication().catch(showStartupError);
})();