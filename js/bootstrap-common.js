async function loadHtmlFragment(slotSelector, path) {
  const slot = document.querySelector(slotSelector);
  if (!slot) throw new Error(`页面缺少片段插槽：${slotSelector}`);
  const url = new URL(path, document.baseURI);
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`公共片段加载失败：${url.pathname}（${response.status}）`);
  slot.innerHTML = await response.text();
  return slot;
}

function loadScript(path) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL(path, document.baseURI).href;
    script.async = false;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`应用脚本加载失败：${path}`));
    document.body.append(script);
  });
}

function showStartupError(error) {
  console.error(error);
  const node = document.createElement("p");
  node.className = "startup-error";
  node.textContent = "页面组件加载失败，请刷新后重试。";
  document.body.append(node);
}
