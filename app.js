import { MAX_FILE_MB } from "./config.js";
import { $, $$, el, esc, uid, toast, md, download } from "./ui.js";
import * as Store from "./store.js";
import * as AI from "./ai.js";
import { Reader, openPdf } from "./reader.js";

let store = null, books = [], vocab = [], reader = null, book = null;
let user = null, lastResult = null, batch = null, openToken = 0;

const fail = (e) => { console.error(e); toast(e?.message || String(e), "error"); };
const show = (view) => $$("[data-view]").forEach((v) => (v.hidden = v.dataset.view !== view));

/* =============== Nút Back: đóng lớp trên cùng thay vì thoát app =============== */
const layers = [];
history.replaceState({ depth: 0 }, "");
function openLayer(name, close) {
  if (layers.some((l) => l.name === name)) return;
  layers.push({ name, close });
  history.pushState({ depth: layers.length }, "");
}
function closeLayer(name) {
  const i = layers.findIndex((l) => l.name === name);
  if (i >= 0) history.go(i - layers.length); // popstate sẽ đóng giao diện
}
addEventListener("popstate", (e) => {
  const depth = e.state?.depth || 0;
  while (layers.length > depth) layers.pop().close();
});
const isNarrow = () => innerWidth <= 800;
function showSide() {
  $("#side").classList.add("open");
  $('[data-view="reader"]').classList.remove("no-side");
  if (isNarrow()) openLayer("panel", hideSide);
}
function hideSide() {
  $("#side").classList.remove("open");
  $('[data-view="reader"]').classList.add("no-side");
}
function showDialog(dialog) {
  dialog.showModal();
  openLayer(dialog.id, () => dialog.open && dialog.close());
}
function exitReader() {
  closeReader();
  $("#side").classList.remove("open");
  if (store) { show("library"); renderLibrary(); }
}

/* =============== Đăng nhập =============== */
const AUTH_ERRORS = {
  "auth/invalid-credential": "Email hoặc mật khẩu không đúng.",
  "auth/email-already-in-use": "Email này đã được đăng ký.",
  "auth/weak-password": "Mật khẩu cần ít nhất 6 ký tự.",
  "auth/invalid-email": "Email không hợp lệ.",
  "auth/popup-closed-by-user": "Bạn đã đóng cửa sổ đăng nhập.",
  "auth/unauthorized-domain": "Tên miền này chưa được thêm vào Authorized domains trong Firebase."
};
const authFail = (e) => { console.error(e); toast(AUTH_ERRORS[e.code] || e.message, "error"); };

async function enter(nextStore, nextUser) {
  store = nextStore;
  user = nextUser;
  $("#user-name").textContent = user ? user.displayName || user.email : "Dùng thử (lưu trên máy)";
  $("#btn-logout").textContent = user ? "Đăng xuất" : "Thoát";
  show("library");
  await loadLibrary().catch(fail);
}

function leave() {
  closeReader();
  store = null; user = null; books = []; vocab = [];
  show("auth");
}

async function setupAuth() {
  $("#btn-guest").onclick = () => enter(Store.localStore(), null);
  $("#btn-logout").onclick = () => (user ? Store.signOut().catch(fail) : leave());
  if (!Store.firebaseReady) {
    $("#auth-firebase").hidden = true;
    $("#auth-setup").hidden = false;
    return;
  }
  $("#btn-google").onclick = () => Store.signInGoogle().catch(authFail);
  $("#auth-form").onsubmit = (e) => {
    e.preventDefault();
    const action = e.submitter?.value === "signup" ? Store.signUpEmail : Store.signInEmail;
    action($("#email").value, $("#password").value).catch(authFail);
  };
  $("#btn-reset").onclick = () => {
    if (!$("#email").value) return toast("Nhập email trước đã.");
    Store.resetPassword($("#email").value).then(() => toast("Đã gửi email đặt lại mật khẩu.")).catch(authFail);
  };
  await Store.initFirebase((u, cloud) => (u ? enter(cloud, u) : user && leave()))
    .catch((e) => fail(new Error("Không tải được Firebase: " + e.message)));
}

/* =============== Thư viện =============== */
async function loadLibrary() {
  [books, vocab] = await Promise.all([store.list("books"), store.list("vocab")]);
  renderLibrary();
}

function renderLibrary() {
  const q = $("#lib-search").value.trim().toLowerCase();
  const list = books.filter((b) => b.title.toLowerCase().includes(q))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  $("#vocab-count").textContent = vocab.length;
  const grid = $("#book-grid");
  grid.replaceChildren();
  $("#lib-empty").hidden = books.length > 0;
  for (const b of list) {
    const pct = Math.round(((b.lastPage || 1) / b.pages) * 100);
    const card = el("article", { class: "book" }, `
      <button class="cover" title="Mở sách">${b.cover ? `<img src="${esc(b.cover)}" alt="">` : "📘"}</button>
      <div class="book-info">
        <h3 title="${esc(b.title)}">${esc(b.title)}</h3>
        <p>${b.pages} trang · đang ở trang ${b.lastPage || 1}</p>
        <div class="bar"><i style="width:${pct}%"></i></div>
        <div class="book-actions">
          <button data-act="ocr" title="Nhận dạng chữ toàn bộ sách">⚙️ Xử lý OCR</button>
          <button data-act="rename" title="Đổi tên">✏️</button>
          <button data-act="delete" title="Xoá">🗑️</button>
        </div>
      </div>`);
    $(".cover", card).onclick = () => openBook(b);
    $('[data-act="ocr"]', card).onclick = () => processBook(b);
    $('[data-act="rename"]', card).onclick = async () => {
      const title = prompt("Tên sách:", b.title)?.trim();
      if (!title) return;
      b.title = title;
      await store.update(`books/${b.id}`, { title }).catch(fail);
      renderLibrary();
    };
    $('[data-act="delete"]', card).onclick = async () => {
      if (batch) return toast("Hãy đợi xử lý xong rồi xoá.");
      if (!confirm(`Xoá "${b.title}" cùng ghi chú của sách này?`)) return;
      try {
        await store.deleteBook(b);
        books = books.filter((x) => x.id !== b.id);
        renderLibrary();
      } catch (e) { fail(e); }
    };
    grid.append(card);
  }
}

function progress(text, ratio, onCancel) {
  const box = $("#progress");
  box.hidden = text == null;
  if (text == null) return;
  $("#progress-text").textContent = text;
  $("#progress-bar").style.width = `${Math.round((ratio || 0) * 100)}%`;
  $("#progress-cancel").hidden = !onCancel;
  $("#progress-cancel").onclick = onCancel || null;
}

async function upload(files) {
  for (const file of files) {
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") { toast(`${file.name} không phải PDF`, "error"); continue; }
    if (file.size > MAX_FILE_MB * 1048576) { toast(`${file.name} lớn hơn ${MAX_FILE_MB} MB`, "error"); continue; }
    const target = store, id = uid();
    let pdf;
    try {
      progress(`Đang đọc ${file.name}…`, 0.05);
      const bytes = new Uint8Array(await file.arrayBuffer());
      pdf = await openPdf(bytes);
      const page = await pdf.getPage(1);
      const vp = page.getViewport({ scale: 260 / page.getViewport({ scale: 1 }).width });
      const canvas = el("canvas");
      canvas.width = vp.width; canvas.height = vp.height;
      await page.render({ canvas, viewport: vp }).promise;
      const meta = {
        id, title: file.name.replace(/\.pdf$/i, ""), size: file.size, pages: pdf.numPages,
        cover: canvas.toDataURL("image/jpeg", 0.7), lastPage: 1, createdAt: Date.now(), updatedAt: Date.now()
      };
      progress(`Đang lưu ${file.name}…`, 0.1);
      const chunks = await target.saveFile(id, bytes, (r) => progress(`Đang lưu ${file.name}… ${Math.round(r * 100)}%`, r));
      if (chunks) meta.chunks = chunks;
      await target.set(`books/${id}`, meta);
      books.push(meta);
      renderLibrary();
      toast(`Đã thêm "${meta.title}"`);
    } catch (e) {
      fail(e);
      await target.deleteBook({ id }).catch(() => {});
    } finally {
      pdf?.loadingTask.destroy();
      progress(null);
    }
  }
}

/** Xử lý trước: OCR mọi trang scan để đọc và tìm kiếm mượt hơn */
async function processBook(b) {
  if (batch) return toast("Đang xử lý một cuốn khác.");
  const job = (batch = { stop: false });
  const cancel = () => { job.stop = true; progress("Đang dừng…", 0); };
  let r;
  try {
    progress("Đang mở sách…", 0, cancel);
    const pdf = await openPdf(await store.loadFile(b));
    r = new Reader({ container: el("div"), pdf, book: b, store, onPage() {}, onStatus() {} });
    let done = 0;
    for (let n = 1; n <= pdf.numPages && !job.stop; n++) {
      progress(`Xử lý trang ${n}/${pdf.numPages} – ${b.title}`, (n - 1) / pdf.numPages, cancel);
      const content = await (await pdf.getPage(n)).getTextContent();
      if (content.items.map((i) => i.str).join("").trim().length <= 20) { await r.runOcr(n); done++; }
    }
    toast(job.stop ? "Đã dừng. Các trang đã xử lý được giữ lại."
      : done ? `Xong! Đã nhận dạng ${done} trang scan.` : "Sách đã có sẵn chữ, không cần OCR.");
  } catch (e) { fail(e); }
  finally { r?.destroy(); batch = null; progress(null); }
}

/* =============== Trình đọc =============== */
async function openBook(b) {
  const token = ++openToken;
  openLayer("reader", exitReader); // phải gọi ngay trong lần chạm của người dùng
  try {
    progress("Đang mở sách…", 0.1);
    const bytes = await store.loadFile(b, (r) => progress(`Đang tải sách… ${Math.round(r * 100)}%`, r));
    if (!bytes) throw new Error("Không tìm thấy file sách.");
    const pdf = await openPdf(bytes);
    if (token !== openToken) return;
    book = b;
    show("reader");
    $("#book-title").textContent = b.title;
    $("#page-total").textContent = pdf.numPages;
    $("#result").innerHTML = HINT;
    $("#page-translation").innerHTML = "";
    $("#ai-output").innerHTML = "";
    $("#search-results").innerHTML = "";
    lastResult = null;
    reader = new Reader({
      container: $("#viewer"), pdf, book: b, store, onPage,
      onStatus: (msg, type) => { if (type === "error") return toast(msg, "error"); $("#status").textContent = msg; }
    });
    reader.onShowText = (n, text) => showResult(`Bản chữ trang ${n}`, `<div class="selectable">${esc(text).replace(/\n/g, "<br>")}</div>`);
    await reader.init();
    reader.goto(b.lastPage || 1);
    renderNotes();
    renderOutline(pdf).catch(() => {});
  } catch (e) { fail(e); closeLayer("reader"); }
  finally { progress(null); }
}

let saveTimer, pendingSave = null;
function flushSave() {
  clearTimeout(saveTimer);
  const job = pendingSave;
  pendingSave = null;
  job?.();
}
function onPage(n) {
  $("#page-input").value = n;
  if (!isTouch()) hidePopups();
  if (!book) return;
  const b = book, s = store;
  b.lastPage = n;
  b.updatedAt = Date.now();
  clearTimeout(saveTimer);
  pendingSave = () => s.update(`books/${b.id}`, { lastPage: n, updatedAt: b.updatedAt }).catch(() => {});
  saveTimer = setTimeout(flushSave, 1500);
}

function closeReader() {
  openToken++;
  flushSave(); // lưu ngay, tránh ghi muộn làm "sống lại" sách vừa xoá
  if (reader) { reader.destroy(); reader = null; }
  book = null;
  speechSynthesis?.cancel();
  hidePopups();
}

async function renderOutline(pdf) {
  const box = $("#outline");
  box.innerHTML = "";
  const outline = await pdf.getOutline();
  if (!outline?.length) { box.innerHTML = `<p class="muted">Sách này không có mục lục.</p>`; return; }
  const add = (items, depth) => {
    for (const item of items) {
      const b = el("button", { class: "toc", style: `padding-left:${12 + depth * 14}px` });
      b.textContent = item.title;
      b.onclick = async () => {
        try {
          const dest = typeof item.dest === "string" ? await pdf.getDestination(item.dest) : item.dest;
          if (!dest) return;
          const index = typeof dest[0] === "object" ? await pdf.getPageIndex(dest[0]) : dest[0];
          reader.goto(index + 1);
        } catch (e) { fail(e); }
      };
      box.append(b);
      if (depth < 2) add(item.items || [], depth + 1);
    }
  };
  add(outline, 0);
}

/* =============== Chọn chữ & dịch =============== */
const HINT = `<div class="hint"><b>Nhấn đúp</b> vào một từ để tra nghĩa.<br><b>Bôi đen</b> một câu hoặc đoạn để dịch, giải thích, tô sáng.</div>`;
let selection = null;

const isTouch = () => matchMedia("(pointer: coarse)").matches;
function hidePopups() { $("#sel-bar").hidden = true; }

function place(node, rect) {
  node.hidden = false;
  const w = node.offsetWidth, h = node.offsetHeight;
  node.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, rect.left + rect.width / 2 - w / 2))}px`;
  node.style.top = `${rect.top - h - 8 > 60 ? rect.top - h - 8 : Math.min(innerHeight - h - 8, rect.bottom + 8)}px`;
}

function cleanSelection(text) {
  return text.replace(/(\p{L})-\n(\p{Ll})/gu, "$1$2").replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
}

function captureSelection() {
  const sel = getSelection();
  if (!reader || !sel.rangeCount || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  // trên điện thoại điểm bắt đầu vùng chọn có thể là phần tử chứ không phải chữ
  const node = range.startContainer;
  const layer = (node.nodeType === 1 ? node : node.parentElement)?.closest(".textLayer, .ocrLayer, .selectable");
  if (!layer) return null;
  const text = cleanSelection(sel.toString());
  if (!text) return null;
  const context = cleanSelection(layer.textContent);
  const at = context.indexOf(text);
  return {
    text, rect: range.getBoundingClientRect(), place: reader.selectionRects(),
    context: at < 0 ? text : context.slice(Math.max(0, at - 200), at + text.length + 200)
  };
}

function selectWordAt(x, y) {
  const pos = document.caretPositionFromPoint?.(x, y);
  const legacy = pos ? null : document.caretRangeFromPoint?.(x, y);
  const node = pos ? pos.offsetNode : legacy?.startContainer;
  const offset = pos ? pos.offset : legacy?.startOffset;
  if (node?.nodeType !== Node.TEXT_NODE || !node.parentElement.closest(".textLayer, .ocrLayer")) return;
  const text = node.textContent;
  const isWord = (c) => c !== undefined && /[\p{L}\p{M}\p{N}'’-]/u.test(c);
  let start = offset, end = offset;
  while (isWord(text[start - 1])) start--;
  while (isWord(text[end])) end++;
  if (start === end) return;
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
}

function setTab(name) {
  $$(".tabs button[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $$("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== name));
}
function openPanel(tab) {
  setTab(tab);
  showSide();
}

function showResult(title, html) {
  openPanel("translate");
  $("#result").innerHTML = `<h4>${esc(title)}</h4>${html}`;
}

let requestId = 0;
async function runResult(title, sourceHtml, work) {
  const id = ++requestId;
  showResult(title, `${sourceHtml}<div class="loading">Đang xử lý…</div>`);
  try {
    const html = await work();
    if (id === requestId) showResult(title, sourceHtml + html);
  } catch (e) {
    if (id === requestId) showResult(title, `${sourceHtml}<p class="error">${esc(e.message)}</p>`);
  }
}

const speakBtn = (text) => `<button class="mini" data-speak="${esc(text)}">🔊 Nghe</button>`;

const noteHtml = (note) => (note ? `<p class="callout">⚠️ ${esc(note)}</p>` : "");

// nút nâng cấp bản dịch nhanh bằng AI
let retryWithAI = null;
const aiButton = (isAI) => (!isAI && AI.hasAI() ? `<button class="mini" data-do="ai">✨ Dịch bằng AI</button>` : "");

function translateText(sel, ai) {
  retryWithAI = () => translateText(sel, true);
  lastResult = null;
  runResult("Bản dịch", `<blockquote>${esc(sel.text)}</blockquote>${speakBtn(sel.text)}`, async () => {
    const { text: out, note, ai: isAI } = await AI.translate(sel.text, { ai });
    lastResult = { term: sel.text, meaning: out, context: sel.context, page: sel.place?.page };
    return `${noteHtml(note)}<div class="translation">${md(out)}</div><div class="row"><button class="mini" data-do="copy">📋 Chép bản dịch</button><button class="mini" data-do="save">⭐ Lưu vào sổ từ</button>${aiButton(isAI)}</div>`;
  });
}

function lookup(sel, ai) {
  retryWithAI = () => lookup(sel, true);
  lastResult = null;
  const word = sel.text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (!word) return;
  runResult("Tra từ", `<div class="word">${esc(word)}</div>${speakBtn(word)}`, async () => {
    const r = await AI.lookupWord(word, sel.context, { ai });
    lastResult = { term: word, meaning: r.meaning, ipa: r.ipa || "", context: sel.context, page: sel.place?.page };
    return `${noteHtml(r.note)}<p class="muted">${esc([r.ipa, r.pos].filter(Boolean).join(" · "))}</p>
      <div class="translation"><p>${esc(r.meaning)}</p></div>
      ${r.others?.length ? `<p class="muted">Nghĩa khác: ${esc([].concat(r.others).join("; "))}</p>` : ""}
      ${r.example ? `<blockquote>${esc(r.example)}${r.example_translation ? `<br><em>${esc(r.example_translation)}</em>` : ""}</blockquote>` : ""}
      <button class="mini" data-do="save">⭐ Lưu vào sổ từ</button> ${aiButton(r.ai)}`;
  });
}

function speak(text) {
  if (!window.speechSynthesis) return toast("Trình duyệt không hỗ trợ đọc thành tiếng.");
  speechSynthesis.cancel();
  const voice = { en: "en-US", vi: "vi-VN", zh: "zh-CN", ja: "ja-JP", ko: "ko-KR", fr: "fr-FR", de: "de-DE", ru: "ru-RU" }[AI.settings.source];
  // cắt nhỏ vì một số trình duyệt ngắt giữa chừng khi đoạn quá dài
  for (const part of text.match(/[^.!?。！？]+[.!?。！？]*/g) || [text]) {
    const u = new SpeechSynthesisUtterance(part);
    u.lang = voice;
    u.rate = Number($("#rate").value);
    speechSynthesis.speak(u);
  }
}

async function saveVocab(item) {
  if (vocab.some((v) => v.term.toLowerCase() === item.term.toLowerCase())) return toast("Đã có trong sổ từ.");
  const v = {
    id: uid(), term: item.term, meaning: item.meaning, ipa: item.ipa || "", context: item.context || "",
    bookId: book?.id || "", page: item.page || 0, level: 0, due: Date.now(), createdAt: Date.now()
  };
  await store.set(`vocab/${v.id}`, v);
  vocab.push(v);
  toast("Đã lưu vào sổ từ ⭐");
  renderLibraryCount();
}
const renderLibraryCount = () => ($("#vocab-count").textContent = vocab.length);

async function highlight(color, note = "") {
  if (!selection?.place?.rects.length) return toast("Chỉ tô sáng được chữ trên trang sách.");
  await reader.addHighlight({ ...selection.place, text: selection.text, color, note });
  getSelection().removeAllRanges();
  hidePopups();
  renderNotes();
}

function renderNotes() {
  const box = $("#notes");
  const list = [...(reader?.highlights || [])].sort((a, b) => a.page - b.page || a.createdAt - b.createdAt);
  box.innerHTML = list.length ? "" : `<p class="muted">Chưa có ghi chú. Bôi đen chữ rồi chọn màu để tô sáng.</p>`;
  for (const h of list) {
    const item = el("div", { class: `note ${h.color}` }, `
      <button class="link">Trang ${h.page}</button><button class="mini" title="Xoá">✕</button>
      <p>${esc(h.text)}</p>${h.note ? `<p class="muted">📝 ${esc(h.note)}</p>` : ""}`);
    $(".link", item).onclick = () => reader.goto(h.page);
    $(".mini", item).onclick = () => reader.removeHighlight(h.id).then(renderNotes).catch(fail);
    box.append(item);
  }
}

function exportNotes() {
  if (!reader?.highlights.length) return toast("Chưa có ghi chú nào.");
  const lines = [...reader.highlights].sort((a, b) => a.page - b.page)
    .map((h) => `- (tr. ${h.page}) ${h.text}${h.note ? `\n  > ${h.note}` : ""}`);
  download(`${book.title} - ghi chu.md`, `# ${book.title}\n\n${lines.join("\n")}\n`, "text/markdown");
}

/* =============== Dịch cả trang & trợ lý =============== */
async function translatePage(ai = AI.usesAI()) {
  const r = reader, b = book, n = r.current, out = $("#page-translation");
  const path = `books/${b.id}/translations/${n}`;
  const render = (t, note, isAI) => {
    out.innerHTML = `<h4>Bản dịch trang ${n}</h4>${noteHtml(note)}<div class="translation">${md(t)}</div>${aiButton(isAI)}`;
    const upgrade = $('[data-do="ai"]', out);
    if (upgrade) upgrade.onclick = () => translatePage(true);
  };
  out.innerHTML = `<div class="loading">Đang dịch trang ${n}…</div>`;
  try {
    const saved = await store.get(path);
    const savedAI = saved?.engine !== "fast";
    if (saved?.target === AI.settings.target && (savedAI || !ai)) return render(saved.text, "", savedAI);
    const text = await r.pageText(n);
    if (!text) throw new Error("Trang này không có chữ để dịch.");
    const result = await AI.translate(text.replace(/(\p{L})-\n(\p{Ll})/gu, "$1$2"), { ai });
    // bản dịch máy tạm thời không lưu, để lần sau dịch lại bằng Gemini
    if (!result.note) await store.set(path, { text: result.text, target: AI.settings.target, engine: result.ai ? "ai" : "fast" });
    if (reader === r) render(result.text, result.note, result.ai);
  } catch (e) { out.innerHTML = `<p class="error">${esc(e.message)}</p>`; }
}

async function assistant(kind) {
  const out = $("#ai-output"), r = reader;
  if (!AI.hasAI()) {
    out.innerHTML = `<p class="error">Trợ lý học tập cần Gemini API key (có gói miễn phí). Bấm ⚙️ để thêm.</p>`;
    return;
  }
  const question = $("#question").value.trim();
  if (kind === "ask" && !question) return toast("Nhập câu hỏi trước đã.");
  out.innerHTML = `<div class="loading">Đang suy nghĩ…</div>`;
  try {
    const text = await r.pageText(r.current);
    if (!text) throw new Error("Trang này không có chữ.");
    const answer = kind === "ask" ? await AI.ask(question, text) : await AI[kind](text);
    if (reader === r) out.innerHTML = md(answer);
  } catch (e) { out.innerHTML = `<p class="error">${esc(e.message)}</p>`; }
}

async function searchBook(e) {
  e.preventDefault();
  const q = $("#search-input").value.trim();
  if (!q || !reader) return;
  const out = $("#search-results"), r = reader;
  out.innerHTML = `<div class="loading">Đang tìm…</div>`;
  try {
    const hits = await r.search(q);
    if (reader !== r) return;
    out.innerHTML = hits.length ? `<p class="muted">${hits.length} trang có kết quả</p>` : `<p class="muted">Không tìm thấy. Sách scan cần được "Xử lý OCR" trước.</p>`;
    for (const h of hits) {
      const b = el("button", { class: "toc" }, `<b>Trang ${h.page}</b><br><span class="muted">…${esc(h.snippet)}…</span>`);
      b.onclick = () => r.goto(h.page);
      out.append(b);
    }
  } catch (err) { fail(err); }
}

/* =============== Sổ từ & ôn tập =============== */
const DAYS = [0, 1, 3, 7, 14, 30, 90];
let queue = [];

function renderVocab() {
  const q = $("#vocab-search").value.trim().toLowerCase();
  const list = vocab.filter((v) => `${v.term} ${v.meaning}`.toLowerCase().includes(q)).sort((a, b) => b.createdAt - a.createdAt);
  const due = vocab.filter((v) => v.due <= Date.now()).length;
  $("#btn-review").textContent = `🧠 Ôn tập (${due})`;
  const box = $("#vocab-list");
  box.innerHTML = list.length ? "" : `<p class="muted">Chưa có từ nào.</p>`;
  for (const v of list) {
    const row = el("div", { class: "vocab-row" }, `
      <div><b>${esc(v.term)}</b> <span class="muted">${esc(v.ipa)}</span><p>${esc(v.meaning)}</p></div>
      <div><button class="mini" data-speak="${esc(v.term)}">🔊</button><button class="mini" data-del>🗑️</button></div>`);
    $("[data-del]", row).onclick = async () => {
      await store.remove(`vocab/${v.id}`).catch(fail);
      vocab = vocab.filter((x) => x.id !== v.id);
      renderVocab(); renderLibraryCount();
    };
    box.append(row);
  }
}

function nextCard() {
  const box = $("#card");
  box.hidden = false;
  const v = queue[0];
  if (!v) { box.innerHTML = `<p>🎉 Đã ôn xong!</p>`; renderVocab(); return; }
  box.innerHTML = `<p class="muted">Còn ${queue.length} thẻ</p><div class="word">${esc(v.term)}</div>
    <button class="mini" data-speak="${esc(v.term)}">🔊</button>
    <div class="answer" hidden><p>${esc(v.meaning)}</p><p class="muted">${esc(v.context)}</p>
      <button data-grade="0">😵 Quên</button> <button class="primary" data-grade="1">😎 Nhớ</button></div>
    <button class="primary" data-flip>Xem nghĩa</button>`;
  $("[data-flip]", box).onclick = (e) => { $(".answer", box).hidden = false; e.target.remove(); };
  $$("[data-grade]", box).forEach((b) => (b.onclick = async () => {
    const ok = b.dataset.grade === "1";
    v.level = ok ? Math.min(v.level + 1, DAYS.length - 1) : 0;
    v.due = ok ? Date.now() + DAYS[v.level] * 86400000 : Date.now();
    queue.shift();
    if (!ok) queue.push(v);
    await store.set(`vocab/${v.id}`, v).catch(fail);
    nextCard();
  }));
}

/* =============== Cài đặt & sự kiện =============== */
function openSettings() {
  const s = AI.settings, f = $("#settings-form");
  for (const name of ["key", "model", "source", "target", "ocrEngine", "translator"]) f.elements[name].value = s[name];
  f.elements.autoOcr.checked = s.autoOcr;
  showDialog($("#settings"));
}

/** Chụm 2 ngón / Ctrl + lăn chuột: chỉ phóng to tài liệu, thanh công cụ đứng yên */
function bindZoomGestures(viewer) {
  let pinch = null;
  const distance = ([a, b]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  viewer.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 2 || !reader) return;
    const box = viewer.getBoundingClientRect();
    const x = (e.touches[0].clientX + e.touches[1].clientX) / 2 - box.left;
    const y = (e.touches[0].clientY + e.touches[1].clientY) / 2 - box.top;
    // đo một lần lúc bắt đầu, chỉ biến đổi những trang đang nhìn thấy
    const cx = viewer.scrollLeft + x, cy = viewer.scrollTop + y;
    const from = viewer.scrollTop - viewer.clientHeight, to = viewer.scrollTop + 2 * viewer.clientHeight;
    const pages = [];
    for (let p = reader.pageAt(from); p && p.div.offsetTop < to; p = reader.pages[p.n]) {
      p.div.style.transformOrigin = `${cx - p.div.offsetLeft}px ${cy - p.div.offsetTop}px`;
      p.div.style.willChange = "transform";
      pages.push(p.div);
    }
    pinch = { start: distance(e.touches), ratio: 1, x, y, pages, frame: 0 };
    getSelection().removeAllRanges();
    hidePopups();
  }, { passive: true });
  viewer.addEventListener("touchmove", (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const z = reader.zoom;
    pinch.ratio = Math.min(4 / z, Math.max(1 / z, distance(e.touches) / pinch.start));
    // tối đa một lần cập nhật cho mỗi khung hình
    pinch.frame ||= requestAnimationFrame(() => {
      if (!pinch) return;
      pinch.frame = 0;
      for (const div of pinch.pages) div.style.transform = `scale(${pinch.ratio})`;
    });
  }, { passive: false });
  const end = () => {
    if (!pinch) return;
    const { ratio, x, y, pages, frame } = pinch;
    pinch = null;
    cancelAnimationFrame(frame);
    for (const div of pages) div.style.transform = div.style.transformOrigin = div.style.willChange = "";
    reader?.setZoom(reader.zoom * ratio, x, y);
  };
  viewer.addEventListener("touchend", end);
  viewer.addEventListener("touchcancel", end);

  let wheel = 0;
  viewer.addEventListener("wheel", (e) => {
    if (!e.ctrlKey || !reader) return;
    e.preventDefault();
    wheel += e.deltaY;
    if (Math.abs(wheel) < 30) return;
    const box = viewer.getBoundingClientRect();
    reader.setZoom(reader.zoom * (wheel < 0 ? 1.1 : 1 / 1.1), e.clientX - box.left, e.clientY - box.top);
    wheel = 0;
  }, { passive: false });
  // Safari iOS: chặn phóng to cả trang khi đang đọc
  document.addEventListener("gesturestart", (e) => { if (reader) e.preventDefault(); }, { passive: false });
}

/* =============== Cài đặt như app (PWA) =============== */
let installPrompt = null;
function setupPwa() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(console.warn);
  const buttons = $$("[data-do='install']");
  const installed = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  buttons.forEach((b) => (b.hidden = Boolean(installed)));
  addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; });
  addEventListener("appinstalled", () => { buttons.forEach((b) => (b.hidden = true)); toast("Đã cài Lexio"); });
  buttons.forEach((b) => (b.onclick = async () => {
    if (installPrompt) {
      installPrompt.prompt();
      await installPrompt.userChoice;
      installPrompt = null;
      return;
    }
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
    alert(ios
      ? "Cài trên iPhone/iPad:\n1. Mở trang này bằng Safari\n2. Bấm nút Chia sẻ (ô vuông có mũi tên lên)\n3. Chọn “Thêm vào MH chính”"
      : "Cài trên Android:\n1. Mở trang này bằng Chrome (không dùng trình duyệt trong Zalo/Facebook)\n2. Bấm menu ⋮\n3. Chọn “Cài đặt ứng dụng” hoặc “Thêm vào màn hình chính”");
  }));
}

function bind() {
  const options = Object.entries(AI.LANGS).map(([k, v]) => `<option value="${k}">${v}</option>`).join("");
  $$("select.langs").forEach((s) => (s.innerHTML = options));
  $("#settings-form").onsubmit = (e) => {
    if (e.submitter?.value !== "save") return;
    const f = e.target.elements;
    AI.saveSettings({
      key: f.key.value.trim(), model: f.model.value.trim() || "gemini-flash-latest",
      source: f.source.value, target: f.target.value, ocrEngine: f.ocrEngine.value, translator: f.translator.value, autoOcr: f.autoOcr.checked
    });
    toast("Đã lưu cài đặt");
  };

  const theme = (t) => {
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem("doctrans.theme", t); } catch {}
  };
  let saved = "";
  try { saved = localStorage.getItem("doctrans.theme") || ""; } catch {}
  theme(saved || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
  $$("[data-do='theme']").forEach((b) => (b.onclick = () => theme(document.documentElement.dataset.theme === "dark" ? "light" : "dark")));
  $$("[data-do='settings']").forEach((b) => (b.onclick = openSettings));

  // Thư viện
  $("#file-input").onchange = (e) => { upload([...e.target.files]); e.target.value = ""; };
  const lib = $('[data-view="library"]');
  lib.ondragover = (e) => { e.preventDefault(); lib.classList.add("drag"); };
  lib.ondragleave = (e) => { if (!lib.contains(e.relatedTarget)) lib.classList.remove("drag"); };
  lib.ondrop = (e) => { e.preventDefault(); lib.classList.remove("drag"); upload([...e.dataTransfer.files]); };
  $("#lib-search").oninput = renderLibrary;
  $("#btn-vocab").onclick = () => { $("#card").hidden = true; renderVocab(); showDialog($("#vocab")); };
  $("#vocab-search").oninput = renderVocab;
  $("#btn-review").onclick = () => {
    queue = vocab.filter((v) => v.due <= Date.now()).sort(() => Math.random() - 0.5);
    nextCard();
  };
  $("#btn-export").onclick = () => {
    if (!vocab.length) return toast("Sổ từ đang trống.");
    const cell = (s) => `"${String(s ?? "").replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"`;
    download("so-tu-vung.csv", "﻿" + [["Từ", "Phiên âm", "Nghĩa", "Ngữ cảnh"], ...vocab.map((v) => [v.term, v.ipa, v.meaning, v.context])]
      .map((r) => r.map(cell).join(",")).join("\n"), "text/csv");
  };

  // Trình đọc
  $("#btn-back").onclick = () => closeLayer("reader");
  $$("dialog").forEach((d) => d.addEventListener("close", () => closeLayer(d.id)));
  $("#btn-prev").onclick = () => reader?.goto(reader.current - 1);
  $("#btn-next").onclick = () => reader?.goto(reader.current + 1);
  $("#page-input").onchange = (e) => reader?.goto(Number(e.target.value));
  $("#btn-zoom-in").onclick = () => reader?.setZoom(reader.zoom + 0.15);
  $("#btn-zoom-out").onclick = () => reader?.setZoom(reader.zoom - 0.15);
  $("#paper").onchange = (e) => ($("#viewer").dataset.paper = e.target.value);
  $("#btn-side").onclick = () => {
    const hidden = isNarrow() ? !$("#side").classList.contains("open") : $('[data-view="reader"]').classList.contains("no-side");
    if (hidden) showSide();
    else if (isNarrow()) closeLayer("panel");
    else hideSide();
  };
  $("#side-close").onclick = () => (layers.some((l) => l.name === "panel") ? closeLayer("panel") : hideSide());
  $$(".tabs button[data-tab]").forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));
  $("#btn-translate-page").onclick = () => reader && translatePage();
  $$("[data-ai]").forEach((b) => (b.onclick = () => reader && assistant(b.dataset.ai)));
  $("#search-form").onsubmit = searchBook;
  $("#btn-read-page").onclick = async () => { try { speak(await reader.pageText(reader.current)); } catch (e) { fail(e); } };
  $("#btn-stop").onclick = () => speechSynthesis?.cancel();
  $("#btn-export-notes").onclick = exportNotes;

  // Chọn chữ: chuột, cảm ứng và bàn phím
  let timer;
  const onSelect = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const s = captureSelection();
      if (s) { selection = s; place($("#sel-bar"), s.rect); }
      // cảm ứng: chạm vào nút có thể làm mất vùng chọn, nên giữ thanh công cụ lại
      else if (!isTouch()) hidePopups();
    }, 250);
  };
  document.addEventListener("selectionchange", onSelect);
  $("#viewer").addEventListener("dblclick", (e) => {
    // Trên điện thoại, chạm đúp không tự chọn từ -> tự chọn từ tại điểm chạm
    if (getSelection().isCollapsed) selectWordAt(e.clientX, e.clientY);
    const s = captureSelection();
    if (s && s.text.split(" ").length <= 3) { selection = s; lookup(s); }
  });
  // cảm ứng: chỉ đóng khi chạm ra ngoài vùng chữ đã chọn (không tính thao tác cuộn)
  $("#viewer").addEventListener("click", (e) => {
    if (!getSelection().isCollapsed) return;
    if (isTouch()) hidePopups();
    // điện thoại: chạm khoảng trống trên sách để đóng bảng công cụ (chạm vào chữ thì không)
    if (isNarrow() && $("#side").classList.contains("open") && !e.target.closest("button, .textLayer span, .ocrLayer span")) {
      if (layers.some((l) => l.name === "panel")) closeLayer("panel"); else hideSide();
    }
  });
  $("#sel-bar").onpointerdown = (e) => e.preventDefault(); // giữ vùng chọn khi bấm nút
  $("#sel-bar").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b || !selection) return;
    const { sel: act, color } = b.dataset;
    if (color) return highlight(color).catch(fail);
    if (act === "close") getSelection().removeAllRanges();
    if (act === "translate") translateText(selection);
    if (act === "lookup") lookup(selection);
    if (act === "explain") {
      const s = selection;
      runResult("Giải thích", `<blockquote>${esc(s.text)}</blockquote>`, async () => `<div>${md(await AI.explain(s.text))}</div>`);
    }
    if (act === "note") {
      const note = prompt("Ghi chú cho đoạn này:");
      if (note) highlight("yellow", note.trim()).catch(fail);
    }
    if (act === "speak") speak(selection.text);
    if (act === "copy") navigator.clipboard.writeText(selection.text).then(() => toast("Đã chép"));
    hidePopups();
  };

  document.addEventListener("click", (e) => {
    const say = e.target.closest("[data-speak]");
    if (say) speak(say.dataset.speak);
    const act = e.target.closest("#result [data-do]")?.dataset.do;
    if (act === "ai") retryWithAI?.();
    if (act === "save" && lastResult) saveVocab(lastResult).catch(fail);
    if (act === "copy" && lastResult) navigator.clipboard.writeText(lastResult.meaning).then(() => toast("Đã chép"));
  });
  $("#viewer").addEventListener("scroll", () => { if (!isTouch()) hidePopups(); }, { passive: true });
  bindZoomGestures($("#viewer"));

  document.addEventListener("keydown", (e) => {
    if (!reader || e.target.closest("input, textarea, select, dialog")) return;
    if (e.key === "ArrowLeft") reader.goto(reader.current - 1);
    else if (e.key === "ArrowRight") reader.goto(reader.current + 1);
    else if (e.key === "+" || e.key === "=") reader.setZoom(reader.zoom + 0.15);
    else if (e.key === "-") reader.setZoom(reader.zoom - 0.15);
    else if (e.key === "Escape") { hidePopups(); getSelection().removeAllRanges(); }
    else if (e.key.toLowerCase() === "t" && selection && !getSelection().isCollapsed) translateText(selection);
  });
}

bind();
setupPwa();
show("auth");
setupAuth();
