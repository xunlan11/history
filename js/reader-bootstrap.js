(() => {
  // 修改（续传）弹窗复用首次登记的片段与脚本，所以片段必须先于 core.js 注入。
  const scripts = [
    "../js/core.js",
    "../js/auth.js",
    "../js/variant.js",
    "../js/retrieval.js",
    "../js/reader.js",
    "../js/reader-content.js",
    "../js/reader-visual-catalog.js",
    "../js/reader-outline.js",
    "../js/reader-search.js",
    "../js/shelf.js",
    "../js/documents.js",
    "../js/processing.js",
    "../js/registration.js",
    "../js/revise.js",
    "../js/service.js",
    "../js/export.js",
    "../js/main.js",
  ];

  async function start() {
    await loadHtmlFragment("#registration-fragment-slot", "partials/registration.html");
    await loadHtmlFragment("#settings-fragment-slot", "partials/settings.html");
    for (const path of scripts) {
      await loadScript(path);
    }
  }

  start().catch(showStartupError);
})();
