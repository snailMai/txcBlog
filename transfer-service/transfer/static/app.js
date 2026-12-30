"use strict";

import { copyImageToClipboard, MAX_COPY_BYTES } from "./image-clipboard.mjs";
import { withDeadline, readHashed, uploadBuffer } from "./transfer-io.mjs";
import { createImagePreview } from "./image-preview.mjs";

const $ = (id) => document.getElementById(id);
const BASE = document.body.dataset.base || "";
const endpoint = path => BASE + path;
const state = { csrf: "", authenticated: false, configured: false, localSetup: false,
  files: [], sending: false, preparing: false, changingPassword: false, deleting: false, kind: "all", next: null, rows: [], search: "", request: 0,
  snapshot: "", clientId: "", signature: "", toastTimer: null,
  pageSize: 5, page: 0, totalPages: 1, pageLoading: false, historyTotal: 0, latest: null, historyChanged: false, historyError: "" };
const DEVICE = /Android/i.test(navigator.userAgent) ? "Android" : /Windows/i.test(navigator.userAgent) ? "Windows" : /Mac/i.test(navigator.userAgent) ? "Mac" : "其他设备";
const QUEUE_KEY = "snail-transfer-draft-v1";
let imagePreview = null;
function previewImage(file, trigger) {
  imagePreview ||= createImagePreview({ load: async (file, signal) => {
    const response = await api(`/api/files/${file.id}/preview`, { signal });
    return response.blob();
  } });
  return imagePreview.open(file, trigger);
}
const CHUNK_SIZE = 8 * 1024 * 1024; // 旧服务未返回任务分片长度时的兼容值。
const FILE_LIMIT = 500000000;
const copyingImages = new Set();
const selectedRecords = new Set();
let sendController = null;
let renameTarget = null;
let renameBusy = false;

function splitFilename(name) {
  for (const suffix of [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"]) {
    if (name.length > suffix.length && name.toLowerCase().endsWith(suffix)) return [name.slice(0, -suffix.length), name.slice(-suffix.length)];
  }
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
}
function composeFilename(stem, suffix) {
  const name = stem + suffix;
  if (!stem.trim() || /[\x00-\x1f\x7f/\\<>:"|?*]/.test(stem) || /[ .]$/.test(stem)
    || Array.from(name).length > 240 || splitFilename(name)[1] !== suffix) throw new Error("文件名无效或过长");
  return name;
}
function queueStem(file) {
  const suffix = splitFilename(file.originalName || file.name)[1];
  return suffix ? file.name.slice(0, -suffix.length) : file.name;
}

async function saveFilename(id, stem, expectedName, signal) {
  const desired = composeFilename(stem, splitFilename(expectedName)[1]);
  try {
    const result = await json(`/api/uploads/${id}`, { method: "PATCH", signal, stage: "保存文件名称",
      body: JSON.stringify({ stem, expected_name: expectedName }) });
    if (result.ok !== true || result.id !== id || result.name !== desired) throw new Error("改名响应未确认");
    return result.name;
  } catch (error) {
    if (error.status && error.status < 500) throw error;
    if (signal?.aborted) throw error;
    // 超时可能已经保存，只读取当前名称核对，不自动再次 PATCH。
    try {
      const current = await json(`/api/uploads/${id}`, { signal, stage: "核对文件名称" });
      if (current.name === desired) return desired;
    } catch { /* 无法核对时仍保留结果未知。 */ }
    throw new Error("改名结果尚未确认，请刷新记录核对后再操作");
  }
}

// Only product labels are normalized. User text and filenames remain unchanged.
function formatUI(value) {
  return String(value).replace(/—+/g, "--")
    .replace(/([\u4e00-\u9fff])([A-Za-z0-9])/g, "$1 $2")
    .replace(/([A-Za-z0-9])([\u4e00-\u9fff])/g, "$1 $2")
    .replace(/([\u4e00-\u9fff])[,]/g, "$1，")
    .replace(/([\u4e00-\u9fff])[:]/g, "$1：");
}
function el(tag, cls, text, user = false) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = user ? String(text) : formatUI(text);
  return node;
}
function label(id, value) { $(id).textContent = formatUI(value); }
function resizeComposer(event) {
  const input = $("message-text");
  if (!input.clientWidth) return;
  const style = getComputedStyle(input);
  const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const line = parseFloat(style.lineHeight);
  const limit = Math.ceil(line * 8 + padding);
  const scrollTop = input.scrollTop;
  input.style.height = "auto";
  const contentHeight = input.scrollHeight;
  input.style.height = `${Math.min(limit, Math.max(Math.ceil(line + padding), contentHeight))}px`;
  input.style.overflowY = contentHeight > limit ? "auto" : "hidden";
  const editingEnd = ["input", "compositionend"].includes(event?.type) && input.selectionStart === input.selectionEnd && input.selectionEnd === input.value.length;
  input.scrollTop = contentHeight > limit ? (editingEnd ? contentHeight : scrollTop) : 0;
}
function bytes(size) {
  if (size < 1000) return `${size} B`;
  if (size < 1000000) return `${(size / 1000).toFixed(1)} KB`;
  if (size < 1000000000) return `${(size / 1000000).toFixed(1)} MB`;
  return `${(size / 1000000000).toFixed(1)} GB`;
}
function toast(message, error = false) {
  label("toast", message); $("toast").classList.toggle("error", error); $("toast").hidden = false;
  clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => { $("toast").hidden = true; }, error ? 6500 : 3200);
}
async function api(url, options = {}) {
  const headers = { ...options.headers };
  if (options.body && typeof options.body === "string") headers["Content-Type"] = "application/json";
  if (options.method && options.method !== "GET") headers["X-CSRF-Token"] = state.csrf;
  let response;
  try { response = await fetch(endpoint(url), { ...options, headers, credentials: "same-origin", cache: "no-store" }); }
  catch { throw new Error("连接中断，请检查网络或确认 Mac mini 已开机"); }
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    handleUnauthorized(response.status);
    const error = new Error(data.error || `请求未完成（${response.status}）`);
    error.status = response.status; throw error;
  }
  return response;
}
function handleUnauthorized(status) {
  if (status === 401 && state.authenticated) {
    state.authenticated = false; showAuth();
    state.rows = []; $("history-list").replaceChildren();
  }
}
async function json(url, { timeoutMs = 30_000, stage = "请求服务器", ...options } = {}) {
  return withDeadline(async signal => {
    const response = await api(url, { ...options, signal });
    try { return await response.json(); }
    catch (error) { if (error.name === "SyntaxError") throw new Error(`${stage}响应无法识别，请重试`); throw error; }
  }, { signal: options.signal, timeoutMs, stage });
}
function showAuth() {
  imagePreview?.close();
  $("rename-dialog").close(); renameTarget = null;
  $("password-dialog").close(); $("password-form").reset();
  $("confirm-dialog").close(); clearSelection();
  $("workspace").hidden = true; $("auth-screen").hidden = false;
  if (state.unified) {
    $("login-form").hidden = true;
    $("setup-hint").hidden = true;
    label("auth-description", "请使用个人工作台账号登录。");
    $("sso-login").hidden = false;
    return;
  }
  const setup = !state.configured;
  $("login-form").hidden = setup && !state.localSetup;
  $("setup-hint").hidden = !setup;
  label("auth-description", setup ? (state.localSetup ? "先设置一个密码，开启你的私人传输空间。" : "请先在 Mac mini 上通过初始化命令设置访问密码。") : "输入密码，继续在你的设备之间传送。");
  label("login-button", setup ? "设置密码并进入 ↗" : "进入传输空间 ↗");
  $("password").autocomplete = setup ? "new-password" : "current-password";
  $("password").minLength = setup ? 10 : 1;
}
async function boot() {
  try {
    const info = await json("/api/session");
    state.unified = info.unified === true;
    $("change-password-button").hidden = state.unified;
    $("sso-login").hidden = !state.unified;
    Object.assign(state, { csrf: info.csrf, authenticated: info.authenticated, configured: info.configured, localSetup: info.local_setup });
    if (state.authenticated) await showWorkspace(); else showAuth();
  } catch (error) { label("auth-description", "暂时无法连接传输空间。"); label("auth-error", error.message); }
}
async function showWorkspace() {
  $("auth-screen").hidden = true; $("workspace").hidden = false; label("device-label", `来自 ${DEVICE}`);
  resizeComposer();
  if (!state.files.length) restoreDraft();
  await Promise.all([refreshHistory({ reset: true }), refreshStats()]);
  await readSharedDraft();
  resizeComposer();
}
$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault(); $("login-button").disabled = true; label("auth-error", "");
  try {
    const password = $("password").value;
    if (!state.configured) { await json("/api/setup", { method: "POST", body: JSON.stringify({ password }) }); state.configured = true; }
    const info = await json("/api/login", { method: "POST", body: JSON.stringify({ password }) });
    state.csrf = info.csrf; state.authenticated = true; $("password").value = "";
    await showWorkspace();
  } catch (error) { label("auth-error", error.message); }
  finally { $("login-button").disabled = false; }
});
$("logout-button").addEventListener("click", async () => {
  if (state.sending) return toast("请等待当前发送完成", true);
  try {
    await json("/api/logout", { method: "POST" });
    state.authenticated = false; state.rows = []; state.signature = ""; state.files = [];
    $("message-text").value = ""; $("history-list").replaceChildren(); $("attachment-list").replaceChildren();
    resizeComposer();
    localStorage.removeItem(QUEUE_KEY);
    await clearSharedDrafts(); await boot();
  } catch (error) { toast(error.message, true); }
});

$("change-password-button").addEventListener("click", () => {
  if (state.sending) return toast("请等待当前发送完成后再修改密码", true);
  $("password-form").reset(); label("password-error", "");
  $("password-dialog").showModal(); $("current-password").focus();
});
$("password-cancel").addEventListener("click", () => $("password-dialog").close());
$("password-dialog").addEventListener("close", () => $("password-form").reset());
$("password-dialog").addEventListener("cancel", event => { if (state.changingPassword) event.preventDefault(); });
$("password-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (state.changingPassword) return;
  const newPassword = $("new-password").value;
  if (Array.from(newPassword).length < 10 || Array.from(newPassword).length > 256) return label("password-error", "新密码需要 10～256 个字符");
  if (newPassword !== $("confirm-password").value) return label("password-error", "两次新密码不一致");
  state.changingPassword = true; label("password-error", "");
  $("password-submit").disabled = true; $("password-cancel").disabled = true;
  label("password-submit", "正在保存…");
  try {
    await json("/api/password", { method: "POST", body: JSON.stringify({ current_password: $("current-password").value, new_password: newPassword, confirm_password: $("confirm-password").value }) });
    state.authenticated = false; state.rows = []; state.signature = "";
    $("history-list").replaceChildren(); $("password").value = "";
    showAuth(); await boot();
    toast("密码已修改，所有设备需使用新密码重新登录");
  } catch (error) {
    label("password-error", error.message); $("current-password").value = "";
    if (!state.authenticated) toast("登录已失效，请重新登录后再修改密码", true);
  } finally {
    state.changingPassword = false;
    $("password-submit").disabled = false; $("password-cancel").disabled = false;
    label("password-submit", "保存新密码");
  }
});

function openRename(file) {
  if (renameBusy) return;
  const [stem, suffix] = splitFilename(file.name);
  renameTarget = { id: file.id, name: file.name };
  $("rename-name").value = stem; $("rename-name").maxLength = 240 - suffix.length;
  $("rename-suffix").textContent = suffix; $("rename-suffix").hidden = !suffix;
  $("rename-error").hidden = true; $("rename-error").textContent = "";
  $("rename-dialog").showModal(); $("rename-name").focus();
}
$("rename-cancel").addEventListener("click", () => $("rename-dialog").close());
$("rename-dialog").addEventListener("cancel", event => { if (renameBusy) event.preventDefault(); });
$("rename-dialog").addEventListener("close", () => { renameTarget = null; $("rename-form").reset(); });
$("rename-form").addEventListener("submit", async event => {
  event.preventDefault(); if (!renameTarget || renameBusy) return;
  const target = renameTarget;
  try { composeFilename($("rename-name").value, splitFilename(target.name)[1]); }
  catch (error) { $("rename-error").textContent = error.message; $("rename-error").hidden = false; return; }
  renameBusy = true; $("rename-save").disabled = true; $("rename-cancel").disabled = true; $("rename-name").disabled = true;
  label("rename-save", "正在保存…"); $("rename-error").hidden = true;
  try {
    await saveFilename(target.id, $("rename-name").value, target.name);
    if (renameTarget !== target || !state.authenticated) return;
    $("rename-dialog").close(); toast("文件名称已保存");
    await refreshHistory();
  } catch (error) {
    if (renameTarget === target) { $("rename-error").textContent = error.message; $("rename-error").hidden = false; }
  } finally {
    renameBusy = false; $("rename-save").disabled = false; $("rename-cancel").disabled = false; $("rename-name").disabled = false; label("rename-save", "保存名称");
  }
});

async function fingerprint(file) {
  return (await readHashed(new Blob([`${file.name}:${file.size}:`, file.slice(0, 65536), file.slice(Math.max(0, file.size - 65536))]))).hash;
}
function rememberDraft() {
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(state.files.filter(f => f.id).map(({ id, name, originalName, serverName, size, fingerprint: fp }) => ({ id, name, originalName, serverName, size, fingerprint: fp })))); }
  catch { toast("浏览器无法保存续传信息，请保持当前页面打开", true); }
}
function restoreDraft() {
  try {
    const items = JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
    if (Array.isArray(items)) state.files = items.filter(f => /^[a-f0-9]{32}$/.test(f.id) && typeof f.name === "string" && typeof f.size === "number").slice(0, 20).map(f => ({ ...f,
      originalName: typeof f.originalName === "string" ? f.originalName : f.name,
      serverName: typeof f.serverName === "string" ? f.serverName : f.name,
      status: "请重新选择原文件以继续", progress: 0, file: null }));
  } catch { state.files = []; }
  renderQueue();
}
async function addFiles(files) {
  if (state.sending) return toast("正在发送，请稍后添加文件", true);
  if (state.preparing) return toast("正在读取文件信息，请稍候", true);
  state.preparing = true; $("send-button").disabled = true; $("choose-files").disabled = true;
  label("choose-files", "正在读取文件…");
  try { for (const file of files) {
    if (file.size > FILE_LIMIT) { toast(`“${file.name}”超过单文件 500 MB 上限`, true); continue; }
    const fp = await fingerprint(file);
    const previous = state.files.find(f => f.fingerprint === fp && !f.file);
    if (previous) { previous.file = file; previous.status = "已重新选择，发送时继续上传"; previous.error = false; }
    else {
      if (state.files.length >= 20) { toast("一次最多发送 20 个附件", true); break; }
      state.files.push({ file, name: file.name, originalName: file.name, size: file.size, fingerprint: fp, progress: 0, status: "待发送", id: null });
    }
  } }
  finally {
    state.preparing = false; $("send-button").disabled = state.sending; $("choose-files").disabled = state.sending;
    label("choose-files", "＋ 添加文件"); renderQueue();
  }
}
function renderQueue() {
  const fragment = document.createDocumentFragment();
  for (const file of state.files) {
    const card = el("div", "attachment");
    const info = el("div", "attachment-info"); info.append(el("span", "attachment-name", `原名：${file.originalName || file.name}`, true), el("span", `attachment-status${file.error ? " error" : ""}`, `${bytes(file.size)} · ${file.status}`));
    const field = el("label", "filename-field"); field.append(el("span", "filename-label", "文件名称"));
    const row = el("span", "filename-row"), input = el("input", "filename-input");
    const suffix = splitFilename(file.originalName || file.name)[1];
    input.type = "text"; input.value = queueStem(file); input.maxLength = 240 - suffix.length; input.disabled = state.sending;
    input.addEventListener("input", () => { file.name = input.value + suffix; rememberDraft(); });
    const fixedSuffix = el("span", "filename-suffix", suffix, true); fixedSuffix.hidden = !suffix;
    row.append(input, fixedSuffix); field.append(row); info.append(field);
    const remove = el("button", "", "×"); remove.type = "button"; remove.setAttribute("aria-label", `移除 ${file.name}`); remove.disabled = state.sending;
    remove.addEventListener("click", async () => {
      remove.disabled = true;
      try { if (file.id) await json(`/api/uploads/${file.id}`, { method: "DELETE" }); }
      catch (error) { if (![404, 409].includes(error.status)) { toast(error.message, true); remove.disabled = false; return; } }
      state.files = state.files.filter(item => item !== file); rememberDraft(); renderQueue(); refreshStats().catch(() => {});
    });
    card.append(info, remove);
    if (file.progress > 0) { const progress = el("progress"); progress.max = 100; progress.value = file.progress; progress.setAttribute("aria-label", "上传进度"); card.append(progress); }
    fragment.append(card);
  }
  $("attachment-list").replaceChildren(fragment);
}
async function upload(file, signal, allowCommitted) {
  const statusLabel = value => { file.status = value; renderQueue(); };
  let status;
  if (file.id) {
    statusLabel("正在核对续传进度");
    try { status = await json(`/api/uploads/${file.id}`, { signal, stage: "核对续传进度" }); }
    catch (error) { if (error.status !== 404) throw error; file.id = null; }
  }
  if (status && file.name !== status.name) {
    statusLabel("正在保存文件名称");
    const saved = await saveFilename(file.id, queueStem(file), file.serverName || status.name, signal);
    status.name = saved; file.serverName = saved; rememberDraft();
  }
  if (status?.message_id) {
    if (allowCommitted) return;
    throw new Error("该附件已经发送，请查看传输记录，再移除待发送附件");
  }
  if (status?.state === "ready") { file.progress = 100; statusLabel("文件已保存，等待提交记录"); return; }
  if (!file.file) throw new Error(`请重新选择“${file.name}”后再发送`);
  if (!file.id) {
    statusLabel("正在创建上传任务");
    const original = file.originalName || file.name;
    status = await json("/api/uploads", { method: "POST", signal, stage: "创建上传任务", body: JSON.stringify({ name: original,
      ...(file.name !== original ? { stem: queueStem(file) } : {}), size: file.size, fingerprint: file.fingerprint }) });
    file.id = status.id; file.serverName = status.name; rememberDraft();
    if (file.name !== status.name) throw new Error("上传任务名称未确认，请刷新后核对");
  }
  const chunkSize = status.chunk_size ?? CHUNK_SIZE;
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > CHUNK_SIZE)
    throw new Error("服务器分片参数无效，请刷新后重试");
  const chunks = Math.ceil(file.size / chunkSize);
  for (let index = 0; index < chunks; index++) {
    const block = file.file.slice(index * chunkSize, Math.min(file.size, (index + 1) * chunkSize));
    const { buffer, hash } = await readHashed(block, { signal, onStage: stage => statusLabel(`${stage}（第 ${index + 1}／${chunks} 片）`) });
    if (status.chunks[String(index)] && status.chunks[String(index)] !== hash) throw new Error("选择的文件与已上传内容不一致，请移除后重新添加");
    if (status.state !== "ready" && !status.chunks[String(index)]) {
      for (let attempt = 0; ; attempt++) {
        try {
          statusLabel(`正在上传第 ${index + 1}／${chunks} 片`);
          await uploadBuffer(endpoint(`/api/uploads/${file.id}/chunks/${index}`), buffer, { signal, csrf: state.csrf, hash,
            onProgress: loaded => {
              file.progress = Math.min(99, Math.round((index * chunkSize + loaded) / file.size * 100));
              statusLabel(loaded >= buffer.byteLength ? "分片已传出，等待服务器确认" : `上传中 ${file.progress}%`);
            } });
          break;
        } catch (error) {
          handleUnauthorized(error.status);
          if (signal.aborted || error.cancelled) throw error;
          if (error.status && error.status < 500 && error.status !== 422 && !error.retryable) throw error;
          statusLabel("上传未获确认，正在核对服务器进度");
          status = await json(`/api/uploads/${file.id}`, { signal, stage: "核对上传结果" });
          if (status.chunks[String(index)] === hash) break;
          if (status.chunks[String(index)]) throw new Error("服务器分片与所选文件不一致，请移除后重新添加");
          if (attempt >= 2) throw error;
          statusLabel(`网络不稳定，准备第 ${attempt + 1} 次重试`);
        }
      }
    }
    file.progress = Math.round(((index + 1) / Math.max(1, chunks)) * 100);
    file.status = `上传中 ${file.progress}%`; renderQueue();
  }
  file.status = "正在校验并保存"; renderQueue();
  await json(`/api/uploads/${file.id}/complete`, { method: "POST", signal, timeoutMs: 90_000, stage: "服务器校验并保存" });
  file.progress = 100; file.status = "上传完成，正在提交记录"; renderQueue();
}
$("choose-files").addEventListener("click", () => $("file-picker").click());
$("message-text").addEventListener("input", resizeComposer);
$("message-text").addEventListener("compositionend", resizeComposer);
window.addEventListener("resize", resizeComposer);
$("file-picker").addEventListener("change", async event => {
  try { await addFiles(Array.from(event.target.files)); } catch (error) { toast(error.message, true); }
  event.target.value = "";
});
$("message-text").addEventListener("paste", async event => {
  const files = Array.from(event.clipboardData?.files || []);
  if (files.length) { event.preventDefault(); try { await addFiles(files); } catch (error) { toast(error.message, true); } }
});
$("message-text").addEventListener("keydown", event => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); $("send-button").click(); }
});
let dragDepth = 0;
window.addEventListener("dragenter", event => { if (state.authenticated && event.dataTransfer.types.includes("Files")) { event.preventDefault(); dragDepth++; $("drop-overlay").hidden = false; } });
window.addEventListener("dragleave", () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $("drop-overlay").hidden = true; });
window.addEventListener("dragover", event => { if (state.authenticated) event.preventDefault(); });
window.addEventListener("drop", async event => {
  if (!state.authenticated) return;
  event.preventDefault(); dragDepth = 0; $("drop-overlay").hidden = true;
  try { await addFiles(Array.from(event.dataTransfer.files)); } catch (error) { toast(error.message, true); }
});
$("send-button").addEventListener("click", async () => {
  if (state.sending || state.preparing) return;
  const text = $("message-text").value;
  if (!text.trim() && !state.files.length) return toast("请输入文字或添加文件", true);
  try { for (const file of state.files) if (file.name !== (file.originalName || file.name)) composeFilename(queueStem(file), splitFilename(file.originalName || file.name)[1]); }
  catch (error) { return toast(error.message, true); }
  state.sending = true; $("send-button").disabled = true; $("choose-files").disabled = true; $("message-text").disabled = true;
  label("send-label", "正在发送…"); $("send-button").setAttribute("aria-busy", "true");
  sendController = new AbortController();
  const signal = sendController.signal;
  $("cancel-send").hidden = false;
  const retrySnapshot = state.clientId && state.snapshot === JSON.stringify({ text, ids: state.files.map(file => file.id) });
  let submitting = false;
  try {
    for (const file of state.files) {
      try { file.error = false; await upload(file, signal, retrySnapshot); }
      catch (error) { file.status = error.message; file.error = true; renderQueue(); throw error; }
    }
    const ids = state.files.map(file => file.id);
    const snapshot = JSON.stringify({ text, ids });
    if (state.snapshot !== snapshot) { state.snapshot = snapshot; state.clientId = crypto.randomUUID().replaceAll("-", ""); }
    submitting = true;
    for (const file of state.files) { file.status = "正在提交传输记录"; } renderQueue();
    await json("/api/messages", { method: "POST", signal, stage: "提交记录（结果可能已保存）", body: JSON.stringify({ client_id: state.clientId, text, device: DEVICE, files: ids }) });
    state.files = []; state.snapshot = ""; state.clientId = ""; $("message-text").value = "";
    resizeComposer();
    rememberDraft(); renderQueue(); toast("已保存，其他设备打开后即可查看");
    refreshHistory({ reset: true }); refreshStats().catch(() => connected(false));
  } catch (error) {
    if (submitting) {
      for (const file of state.files) { file.status = "记录提交结果待确认，可点击发送核对重试"; file.error = true; } renderQueue();
      toast("提交结果尚未确认，内容可能已保存；再次发送会沿用原标识核对重试", true);
    } else toast(error.message, true);
  }
  finally { state.sending = false; sendController = null; $("cancel-send").hidden = true; $("send-button").disabled = false; $("send-button").setAttribute("aria-busy", "false"); $("choose-files").disabled = false; $("message-text").disabled = false; label("send-label", "发送"); renderQueue(); }
});
$("cancel-send").addEventListener("click", () => sendController?.abort());
window.addEventListener("beforeunload", event => { if (state.sending) { event.preventDefault(); event.returnValue = ""; } });

function connected(ok) {
  $("connection-dot").className = `status-dot ${ok ? "online" : "offline"}`;
  label("connection-label", ok ? "已连接" : "连接中断");
}
async function refreshStats() {
  const info = await json("/api/stats");
  label("total-count", String(info.count)); label("storage-percent", `${Math.min(100, Math.round(info.used / info.quota * 100))}%`);
  $("storage-progress").value = info.used / info.quota * 100;
  label("storage-label", `${bytes(info.used)} / ${bytes(info.quota)}`);
  $("reserved-label").hidden = !info.reserved; label("reserved-label", `含待发送文件预留 ${bytes(info.reserved)}`);
  const warning = info.used / info.quota >= 0.9;
  $("composer-warning").hidden = !warning;
  label("composer-warning", warning ? "存储空间即将用满，请先备份并删除不需要的内容" : "");
}
function pageItems(current, total) {
  if (total <= 9) return Array.from({ length: total }, (_, index) => index + 1);
  if (current <= 4) return [1, 2, 3, 4, 5, "…", total - 1, total];
  if (current >= total - 3) return [1, 2, "…", total - 4, total - 3, total - 2, total - 1, total];
  return [1, 2, "…", current - 2, current - 1, current, current + 1, current + 2, "…", total - 1, total];
}
function updatePagination() {
  const busy = state.pageLoading || state.deleting;
  const totalPages = Math.max(1, state.totalPages || Math.ceil(state.historyTotal / state.pageSize));
  const currentPage = Math.min(state.page + 1, totalPages);
  $("page-size").value = String(state.pageSize); $("page-size").disabled = busy;
  $("previous-page").disabled = busy || currentPage === 1;
  $("next-page").disabled = busy || currentPage === totalPages;
  $("page-jump").disabled = busy; $("jump-page").disabled = busy;
  $("page-jump").max = String(totalPages);
  if (document.activeElement !== $("page-jump")) $("page-jump").value = String(currentPage);
  const numbers = pageItems(currentPage, totalPages).map(item => {
    if (item === "…") { const ellipsis = el("span", "page-ellipsis", "…"); ellipsis.setAttribute("aria-hidden", "true"); return ellipsis; }
    const button = el("button", `secondary page-number${item === currentPage ? " active" : ""}`, String(item));
    button.type = "button"; button.dataset.page = String(item); button.disabled = busy || item === currentPage;
    button.setAttribute("aria-label", `第 ${item} 页`);
    if (item === currentPage) button.setAttribute("aria-current", "page");
    button.addEventListener("click", () => { if (!state.pageLoading && !state.deleting && item - 1 !== state.page) return refreshHistory({ page: item - 1 }); });
    return button;
  });
  $("page-numbers").replaceChildren(...numbers);
  $("history-updated").hidden = !state.historyChanged; $("history-updated").disabled = busy;
  $("search").disabled = state.deleting;
  const total = `${state.search || state.kind !== "all" ? "匹配" : "共"} ${state.historyTotal} 条`;
  label("pagination-total", total); label("records-caption", total);
  $("history-list").setAttribute("aria-busy", String(state.pageLoading));
  updateSelection();
}
async function refreshHistory({ page = state.page, reset = false, quiet = false } = {}) {
  if (quiet && (state.pageLoading || $("confirm-dialog").open || $("rename-dialog").open)) return;
  if (reset) {
    clearTimeout(searchTimer); page = 0;
    Object.assign(state, { page: 0, totalPages: 1, next: null, rows: [], signature: "", latest: null, historyTotal: 0, historyChanged: false, historyError: "" });
  }
  if (page < 0) return;
  const query = new URLSearchParams({ q: state.search, kind: state.kind, page_size: String(state.pageSize), page: String(page + 1) });
  const ticket = ++state.request;
  if (!quiet) { selectedRecords.clear(); state.pageLoading = true; state.historyError = ""; }
  if (reset) renderHistory();
  updatePagination();
  try {
    const data = await json(`/api/messages?${query}`);
    if (ticket !== state.request) return;
    const signature = JSON.stringify(data.messages);
    const totalPages = Number.isInteger(data.total_pages) ? data.total_pages : Math.max(1, Math.ceil(data.total / state.pageSize));
    if (quiet && (state.page > 0 || selectedRecords.size)) {
      state.historyChanged ||= signature !== state.signature || data.latest !== state.latest || data.total !== state.historyTotal;
      state.historyTotal = data.total; state.totalPages = totalPages; updatePagination(); connected(true); return;
    }
    if (!data.messages.length && page > 0 && data.total > 0 && data.page === undefined) {
      return await refreshHistory({ page: page - 1 });
    }
    page = Number.isInteger(data.page) ? data.page - 1 : page;
    if (!data.total) page = 0;
    state.page = page; state.totalPages = totalPages;
    state.rows = data.messages; state.next = data.next; state.historyTotal = data.total; state.latest = data.latest; state.historyChanged = false;
    state.historyError = "";
    if (signature !== state.signature) { state.signature = signature; renderHistory(); }
    connected(true);
  } catch (error) {
    if (ticket !== state.request) return;
    connected(false);
    if (!quiet) { state.historyError = error.message; if (reset) { state.rows = []; state.signature = ""; } toast(error.message, true); }
  } finally {
    if (ticket === state.request) {
      if (!quiet) { state.pageLoading = false; if (!state.rows.length) renderHistory(); }
      updatePagination();
    }
  }
}
function textWithLinks(text) {
  const node = el("div", "record-text");
  let offset = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'，。！？；）]+/g)) {
    node.append(document.createTextNode(text.slice(offset, match.index)));
    const link = el("a", "", match[0], true); link.href = match[0]; link.target = "_blank"; link.rel = "noreferrer noopener"; node.append(link);
    offset = match.index + match[0].length;
  }
  node.append(document.createTextNode(text.slice(offset))); return node;
}
function imageCopyButton(file) {
  const button = el("button", "copy-image-button", copyingImages.has(file.id) ? "复制中…" : "复制图片");
  button.type = "button";
  button.dataset.fileId = file.id;
  button.disabled = copyingImages.has(file.id);
  button.setAttribute("aria-busy", String(button.disabled));
  button.setAttribute("aria-label", `复制图片：${file.name}`);
  button.addEventListener("click", async () => {
    if (copyingImages.has(file.id)) return;
    copyingImages.add(file.id);
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.textContent = formatUI("复制中…");
    try {
      await copyImageToClipboard(async signal => {
        if (file.size > MAX_COPY_BYTES) throw new Error("图片超过 50 MiB，请下载原图后使用");
        const response = await api(`/api/files/${file.id}/preview`, { signal });
        return response.blob();
      });
      toast(file.mime === "image/gif" ? "图片首帧已复制，可在支持图片的输入框粘贴" : "图片已复制，可在支持图片的输入框粘贴");
    } catch (error) { toast(error.message, true); }
    finally {
      copyingImages.delete(file.id);
      // Polling may replace the card while the original image is being loaded.
      for (const current of document.querySelectorAll(`.copy-image-button[data-file-id="${file.id}"]`)) {
        current.disabled = false; current.setAttribute("aria-busy", "false"); current.textContent = formatUI("复制图片");
      }
    }
  });
  return button;
}
function renderHistory() {
  const visibleIds = new Set(state.rows.map(record => record.id));
  for (const id of selectedRecords) if (!visibleIds.has(id)) selectedRecords.delete(id);
  const fragment = document.createDocumentFragment();
  if (!state.rows.length) {
    const title = state.pageLoading ? "正在读取记录…" : state.historyError ? "记录暂时无法加载" : state.search || state.kind !== "all" ? "没有找到符合条件的记录" : "第一段内容，从这里出发";
    const hint = state.pageLoading ? "请稍候。" : state.historyError ? "请刷新后重试。" : state.search || state.kind !== "all" ? "换个关键词或筛选条件试试。" : "发送一段文字或一张图片，另一台设备就能看见。";
    const empty = el("div", "empty"); empty.append(el("div", "empty-symbol", "↔"), el("strong", "", title), el("p", "", hint)); fragment.append(empty);
  }
  for (const record of state.rows) {
    const card = el("article", "record");
    const top = el("div", "record-top");
    const select = el("input", "record-checkbox"); select.type = "checkbox";
    select.dataset.recordId = record.id; select.checked = selectedRecords.has(record.id); select.disabled = state.deleting;
    const summary = record.text || record.files.map(file => file.name).join("、");
    select.setAttribute("aria-label", `选择记录：${summary.slice(0, 60)}`);
    select.addEventListener("change", () => {
      if (select.checked && selectedRecords.size >= 1000) { select.checked = false; return toast("一次最多选择 1000 条记录", true); }
      if (select.checked) selectedRecords.add(record.id); else selectedRecords.delete(record.id);
      updateSelection();
    });
    const meta = el("div", "record-meta");
    meta.append(select);
    const time = new Date(record.created * 1000);
    meta.append(el("span", "record-device", `来自 ${record.device}`));
    // 状态位保留给非终态（如保存失败、待确认）；当前记录均为已保存，不逐条渲染固定徽章。
    if (record.state && record.state !== "saved") meta.append(el("span", "", record.state));
    // 同年记录用短格式，跨年记录带年份；悬停显示完整日期。
    const sameYear = time.getFullYear() === new Date().getFullYear();
    const stamp = el("time", "record-time", new Intl.DateTimeFormat("zh-CN", sameYear
      ? { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }
      : { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(time));
    stamp.dateTime = time.toISOString();
    stamp.title = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(time);
    meta.append(stamp);
    const actions = el("div", "record-actions");
    if (record.text) {
      const copy = el("button", "", "复制文字"); copy.type = "button";
      copy.addEventListener("click", async () => { try { await navigator.clipboard.writeText(record.text); toast("已复制"); } catch { toast("复制受浏览器限制，请选中文字手动复制", true); } }); actions.append(copy);
    }
    for (const file of record.files) {
      const group = el("div", "record-file-actions");
      if (record.files.length > 1) {
        const name = el("span", "record-action-name", file.name, true); name.title = file.name; group.append(name);
      }
      if (file.mime.startsWith("image/")) group.append(imageCopyButton(file));
      const rename = el("button", "rename-file-button", "重命名"); rename.type = "button";
      rename.setAttribute("aria-label", `重命名：${file.name}`); rename.addEventListener("click", () => openRename(file)); group.append(rename);
      const download = el("a", "download", "下载"); download.href = endpoint(`/api/files/${file.id}/download`);
      download.setAttribute("aria-label", `下载 ${file.name}`); group.append(download); actions.append(group);
    }
    const remove = el("button", "record-delete", "删除记录"); remove.type = "button";
    remove.addEventListener("click", () => confirmDelete([record.id])); actions.append(remove);
    top.append(meta, actions);
    card.append(top);
    if (record.text) card.append(textWithLinks(record.text));
    if (record.files.length) {
      const grid = el("div", "file-grid");
      for (const file of record.files) {
        const item = el("div", "file-card");
        if (file.thumb_size) {
          const preview = el("button", "image-link"); preview.type = "button"; preview.setAttribute("aria-label", `查看原图：${file.name}`);
          preview.addEventListener("click", () => previewImage(file, preview));
          const image = el("img"); image.src = endpoint(`/api/files/${file.id}/thumbnail`); image.alt = file.name; image.loading = "lazy"; preview.append(image); item.append(preview);
        }
        const info = el("div", "file-info");
        const ext = file.name.includes(".") ? file.name.split(".").pop().slice(0, 4).toUpperCase() : "FILE";
        info.append(el("span", "file-type", ext, true));
        const detail = el("div", "file-detail"); const name = el("span", "file-name", file.name, true); name.title = file.name;
        detail.append(name, el("span", "file-size", bytes(file.size))); info.append(detail);
        item.append(info);
        grid.append(item);
      }
      card.append(grid);
    }
    fragment.append(card);
  }
  $("history-list").replaceChildren(fragment);
  updateSelection();
}
function updateSelection() {
  $("batch-actions").hidden = !state.rows.length;
  const count = selectedRecords.size;
  label("selected-count", `已选 ${count} 条`);
  $("batch-delete-button").disabled = !count || state.deleting || state.pageLoading;
  const all = $("select-all-records");
  all.checked = !!state.rows.length && state.rows.every(record => selectedRecords.has(record.id));
  all.indeterminate = count > 0 && !all.checked; all.disabled = state.deleting || state.pageLoading;
  for (const box of document.querySelectorAll(".record-checkbox")) {
    box.checked = selectedRecords.has(box.dataset.recordId); box.disabled = state.deleting || state.pageLoading;
  }
}
function clearSelection() { selectedRecords.clear(); updateSelection(); }
$("select-all-records").addEventListener("change", event => {
  selectedRecords.clear();
  if (event.target.checked) for (const record of state.rows) selectedRecords.add(record.id);
  updateSelection();
});
$("batch-delete-button").addEventListener("click", () => {
  if (selectedRecords.size) confirmDelete([...selectedRecords], true);
});
let deletingIds = [], deletingBatch = false;
function confirmDelete(ids, batch = false) {
  if (state.deleting || state.pageLoading) return;
  deletingIds = [...ids]; deletingBatch = batch;
  label("confirm-title", batch ? `删除选中的 ${ids.length} 条记录？` : "删除这条记录？");
  $("confirm-dialog").showModal();
}
$("confirm-cancel").addEventListener("click", () => $("confirm-dialog").close());
$("confirm-dialog").addEventListener("cancel", event => { if (state.deleting) event.preventDefault(); });
$("confirm-ok").addEventListener("click", async () => {
  if (state.deleting || !deletingIds.length) return;
  const ids = [...deletingIds];
  state.deleting = true; $("confirm-ok").disabled = true; $("confirm-cancel").disabled = true;
  label("confirm-ok", "正在删除…"); updatePagination();
  try {
    if (deletingBatch) await json("/api/messages", { method: "DELETE", body: JSON.stringify({ ids }) });
    else await json(`/api/messages/${ids[0]}`, { method: "DELETE" });
    ++state.request;
    for (const id of ids) selectedRecords.delete(id);
    state.rows = state.rows.filter(record => !ids.includes(record.id));
    state.signature = JSON.stringify(state.rows); renderHistory();
    $("confirm-dialog").close();
    toast("所选记录及服务器附件已删除");
    await Promise.all([refreshHistory(), refreshStats()]);
  }
  catch (error) { toast(error.message, true); }
  finally { state.deleting = false; $("confirm-ok").disabled = false; $("confirm-cancel").disabled = false; label("confirm-ok", "删除"); updatePagination(); }
});
document.querySelectorAll("[data-kind]").forEach(button => button.addEventListener("click", () => {
  if (state.deleting) return;
  state.kind = button.dataset.kind;
  document.querySelectorAll("[data-kind]").forEach(b => { b.classList.toggle("active", b === button); b.setAttribute("aria-pressed", String(b === button)); }); refreshHistory({ reset: true });
}));
let searchTimer;
$("search").addEventListener("input", () => {
  if (state.deleting) return;
  state.search = $("search").value; ++state.request; state.pageLoading = true; selectedRecords.clear(); updatePagination(); clearTimeout(searchTimer);
  searchTimer = setTimeout(() => refreshHistory({ reset: true }), 250);
});
function refreshFirstPage() { if (!state.deleting) { refreshHistory({ reset: true }); refreshStats().catch(error => toast(error.message, true)); } }
$("refresh-button").addEventListener("click", refreshFirstPage);
$("history-updated").addEventListener("click", refreshFirstPage);
$("all-records").addEventListener("click", () => { $("search").value = ""; state.search = ""; document.querySelector('[data-kind="all"]').click(); });
$("previous-page").addEventListener("click", () => { if (!state.pageLoading && !state.deleting && state.page > 0) return refreshHistory({ page: state.page - 1 }); });
$("next-page").addEventListener("click", () => { if (!state.pageLoading && !state.deleting && state.page + 1 < state.totalPages) return refreshHistory({ page: state.page + 1 }); });
function jumpToPage() {
  if (state.pageLoading || state.deleting) return;
  const input = $("page-jump"), value = input.value.trim();
  const totalPages = Math.max(1, state.totalPages || Math.ceil(state.historyTotal / state.pageSize));
  const page = /^[1-9][0-9]*$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(page) || page < 1 || page > totalPages) {
    input.value = String(state.page + 1);
    toast(totalPages > 1 ? `请输入 1～${totalPages} 的页码` : "当前只有 1 页", true); return;
  }
  if (page - 1 !== state.page) return refreshHistory({ page: page - 1 });
}
$("jump-page").addEventListener("click", jumpToPage);
$("page-jump").addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); jumpToPage(); } });
$("page-size").addEventListener("change", () => {
  if (state.deleting) return;
  const size = Number($("page-size").value);
  if (![5, 10, 20].includes(size)) { updatePagination(); return; }
  state.pageSize = size; return refreshHistory({ reset: true });
});
$("backup-button").addEventListener("click", () => {
  // Let the browser stream the archive to disk instead of buffering a large Blob.
  const form = el("form"); form.method = "POST"; form.action = endpoint("/api/backup"); form.target = "_blank"; form.rel = "noopener";
  const token = el("input"); token.type = "hidden"; token.name = "csrf"; token.value = state.csrf;
  form.append(token); document.body.append(form); form.submit(); form.remove();
  toast("已请求导出完整备份，生成后由浏览器下载；导出期间请稍候再发送");
});

function shareDB() {
  return new Promise((resolve, reject) => { const request = indexedDB.open("snail-transfer-shares", 1); request.onupgradeneeded = () => request.result.createObjectStore("drafts", { keyPath: "id" }); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
}
async function clearSharedDrafts() {
  const db = await shareDB();
  await new Promise((resolve, reject) => { const tx = db.transaction("drafts", "readwrite"); tx.objectStore("drafts").clear(); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); db.close();
}
async function readSharedDraft() {
  const params = new URLSearchParams(location.search);
  if (params.has("share_error")) { toast("分享内容暂存失败，请打开应用后手动选择文件", true); history.replaceState(null, "", endpoint("/")); }
  const id = params.get("share"); if (!id) return;
  try {
    const db = await shareDB();
    const draft = await new Promise((resolve, reject) => { const req = db.transaction("drafts").objectStore("drafts").get(id); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
    if (!draft) { db.close(); throw new Error("分享草稿不存在，请重新分享"); }
    if (Date.now() - draft.created > 48 * 3600000) { db.close(); throw new Error("分享草稿已过期，请重新分享"); }
    if (draft.text) $("message-text").value = [$("message-text").value, draft.text].filter(Boolean).join("\n");
    await addFiles(draft.files || []);
    await new Promise((resolve, reject) => { const tx = db.transaction("drafts", "readwrite"); tx.objectStore("drafts").delete(id); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); db.close();
    toast("已接收分享内容，确认后点击发送");
  } catch (error) { toast(error.message, true); }
  history.replaceState(null, "", endpoint("/"));
}
if ("serviceWorker" in navigator) navigator.serviceWorker.register(endpoint("/sw.js"), { scope: endpoint("/") }).catch(() => { /* Browser upload remains available without installation. */ });
setInterval(() => { if (state.authenticated && !document.hidden && !state.sending && !state.deleting && !$("confirm-dialog").open) { refreshHistory({ quiet: true }); refreshStats().catch(() => connected(false)); } }, 5000);
document.addEventListener("visibilitychange", () => { if (!document.hidden && state.authenticated) { resizeComposer(); refreshHistory({ quiet: true }); } });
boot();
