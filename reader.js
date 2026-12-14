// Trình đọc PDF: cuộn liên tục, render trang khi cần, lớp chữ chọn được, OCR, tô sáng
import { PDFJS_VERSION, TESSERACT_VERSION } from "./config.js";
import { $, el, uid } from "./ui.js";
import { settings, ocrWithGemini, hasAI } from "./ai.js";

const CDN = "https://cdn.jsdelivr.net/npm";
let pdfjsPromise;
export function loadPdfjs() {
  pdfjsPromise ??= import(`${CDN}/pdfjs-dist@${PDFJS_VERSION}/legacy/build/pdf.min.mjs`).then(async (lib) => {
    // Worker tải qua Blob để tránh chặn khác nguồn (cross-origin)
    const url = `${CDN}/pdfjs-dist@${PDFJS_VERSION}/legacy/build/pdf.worker.min.mjs`;
    const blob = new Blob([`import "${url}";`], { type: "text/javascript" });
    lib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(blob);
    return lib;
  }).catch((e) => { pdfjsPromise = null; throw e; });
  return pdfjsPromise;
}

export async function openPdf(bytes) {
  const lib = await loadPdfjs();
  const base = `${CDN}/pdfjs-dist@${PDFJS_VERSION}`;
  // pdf.js chuyển quyền sở hữu buffer sang worker nên phải đưa bản sao
  return lib.getDocument({
    data: bytes.slice(), cMapUrl: `${base}/cmaps/`, cMapPacked: true,
    standardFontDataUrl: `${base}/standard_fonts/`, wasmUrl: `${base}/wasm/`
  }).promise;
}

/* ---------- OCR ---------- */
const TESS_LANG = { en: "eng", vi: "vie", zh: "chi_sim", ja: "jpn", ko: "kor", fr: "fra", de: "deu", ru: "rus" };
let worker, workerLang;
async function getWorker() {
  const lang = TESS_LANG[settings.source] || "eng";
  if (worker && workerLang === lang) return worker;
  await worker?.terminate();
  worker = null;
  const mod = await import(`${CDN}/tesseract.js@${TESSERACT_VERSION}/dist/tesseract.esm.min.js`);
  const T = mod.default || mod;
  worker = await T.createWorker(lang);
  workerLang = lang;
  return worker;
}

async function renderCanvas(page, width) {
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: width / base.width });
  const canvas = el("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvas, viewport }).promise;
  return canvas;
}

/** Nhận dạng chữ một trang. Trả về { text, words:[{t,x,y,w,h,l}] } với toạ độ theo tỉ lệ 0..1 */
export async function ocrPage(pdf, num) {
  const page = await pdf.getPage(num);
  const canvas = await renderCanvas(page, 1800);
  if (settings.ocrEngine === "gemini" && hasAI()) {
    const text = await ocrWithGemini(canvas.toDataURL("image/jpeg", 0.85).split(",")[1]);
    return { text, words: [] };
  }
  const w = await getWorker();
  const { data } = await w.recognize(canvas, {}, { blocks: true });
  const words = [];
  let line = 0;
  for (const b of data.blocks || [])
    for (const p of b.paragraphs)
      for (const l of p.lines) {
        for (const word of l.words) {
          const { x0, y0, x1, y1 } = word.bbox;
          words.push({
            t: word.text, l: line,
            x: x0 / canvas.width, y: y0 / canvas.height,
            w: (x1 - x0) / canvas.width, h: (y1 - y0) / canvas.height
          });
        }
        line++;
      }
  return { text: data.text.trim(), words };
}

/* ---------- Chọn chữ mượt ---------- */
// Khi kéo vào khe hở, trình duyệt hay nhảy sang dòng khác. Lớp "endOfContent" (user-select:none)
// lấp khe hở đó. Dựa theo selectionchange nên chạy cả khi kéo bằng tay trên điện thoại.
const chrome = Number(/\b(?:Chrome|Chromium)\/(\d+)/.exec(navigator.userAgent)?.[1] || 0);
const needsAnchor = !/Firefox/.test(navigator.userAgent) && !(chrome >= 148);
let previousRange = null;

function resetLayer(layer) {
  const end = layer.querySelector(".endOfContent");
  if (end) { layer.append(end); end.style.cssText = ""; }
  layer.classList.remove("selecting");
}

function stabilizeSelection() {
  const sel = getSelection();
  const range = sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
  for (const layer of document.querySelectorAll(".textLayer, .ocrLayer")) {
    if (range?.intersectsNode(layer)) layer.classList.add("selecting");
    else if (layer.classList.contains("selecting")) resetLayer(layer);
  }
  if (!range) { previousRange = null; return; }
  if (!needsAnchor) return;
  // Safari và Chrome cũ: đặt lớp chặn ngay sau điểm đang kéo
  const fromStart = previousRange && (range.compareBoundaryPoints(Range.END_TO_END, previousRange) === 0
    || range.compareBoundaryPoints(Range.START_TO_END, previousRange) === 0);
  let anchor = fromStart ? range.startContainer : range.endContainer;
  if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode;
  if (!fromStart && range.endOffset === 0) {
    do {
      while (anchor && !anchor.previousSibling) anchor = anchor.parentNode;
      anchor = anchor?.previousSibling;
    } while (anchor && !anchor.childNodes.length);
  }
  const layer = anchor?.parentElement?.closest(".textLayer, .ocrLayer");
  const end = layer?.querySelector(".endOfContent");
  if (end && anchor !== end) {
    end.style.cssText = `width:${layer.offsetWidth}px;height:${layer.offsetHeight}px;user-select:text;-webkit-user-select:text`;
    anchor.parentElement.insertBefore(end, fromStart ? anchor : anchor.nextSibling);
  }
  previousRange = range.cloneRange();
}
document.addEventListener("selectionchange", stabilizeSelection);

// chỉ lấy khung của chữ được chọn (bỏ khung của phần tử bao ngoài)
function textRects(range) {
  const root = range.commonAncestorContainer;
  const walker = document.createTreeWalker(root.nodeType === 1 ? root : root.parentNode, NodeFilter.SHOW_TEXT);
  const rects = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    const part = document.createRange();
    part.selectNodeContents(node);
    if (node === range.startContainer) part.setStart(node, range.startOffset);
    if (node === range.endContainer) part.setEnd(node, range.endOffset);
    rects.push(...part.getClientRects());
  }
  return rects;
}

function mergeByLine(rects) {
  const out = [];
  for (const r of rects) {
    const last = out[out.length - 1];
    const sameLine = last && Math.abs((r.top + r.bottom) - (last.top + last.bottom)) < r.height
      && r.left - last.right < r.height * 2 && r.right > last.left;
    if (sameLine) {
      last.left = Math.min(last.left, r.left); last.right = Math.max(last.right, r.right);
      last.top = Math.min(last.top, r.top); last.bottom = Math.max(last.bottom, r.bottom);
      last.width = last.right - last.left; last.height = last.bottom - last.top;
    } else out.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height });
  }
  return out;
}

// khung đều cho từng dòng OCR, nới tới giữa khe với dòng trên/dưới
function lineBoxes(words) {
  const lines = new Map();
  for (const w of words) {
    const l = lines.get(w.l) || { top: 1, bottom: 0, left: 1, right: 0 };
    l.top = Math.min(l.top, w.y); l.bottom = Math.max(l.bottom, w.y + w.h);
    l.left = Math.min(l.left, w.x); l.right = Math.max(l.right, w.x + w.w);
    lines.set(w.l, l);
  }
  const list = [...lines.values()].sort((a, b) => a.top - b.top);
  list.forEach((a, i) => {
    const b = list.slice(i + 1).find((x) => x.left < a.right && x.right > a.left); // cùng cột
    if (!b) return;
    const gap = b.top - a.bottom;
    if (gap > 0 && gap < (a.bottom - a.top) * 1.5) a.bottom = b.top = a.bottom + gap / 2;
  });
  return lines;
}

/* ---------- Reader ---------- */
export class Reader {
  constructor({ container, pdf, book, store, onPage, onStatus }) {
    Object.assign(this, { container, pdf, book, store, onPage, onStatus });
    this.zoom = 1;
    this.current = 1;
    this.pages = [];
    this.textCache = new Map();
    this.ocrCache = new Map();
    this.ocrPending = new Map();
    this.highlights = [];
    this.ocrQueue = Promise.resolve();
    this.alive = true;
  }

  async init() {
    this.highlights = await this.store.list(`books/${this.book.id}/highlights`);
    const first = await this.pdf.getPage(1);
    const vp = first.getViewport({ scale: 1 });
    this.baseSize = { w: vp.width, h: vp.height };
    this.fitScale = this.computeFit();
    this.container.innerHTML = "";
    for (let n = 1; n <= this.pdf.numPages; n++) {
      const div = el("div", { class: "page", "data-page": n });
      this.container.append(div);
      this.pages.push({ n, div, size: this.baseSize, state: 0 });
      this.sizePage(this.pages[n - 1]);
    }
    this.visible = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const p = this.pages[e.target.dataset.page - 1];
        if (e.isIntersecting) this.renderPage(p); else this.unrender(p);
      }
    }, { root: this.container, rootMargin: "900px 0px" });
    this.pages.forEach((p) => this.visible.observe(p.div));
    this.onScroll = () => {
      const mid = this.container.scrollTop + this.container.clientHeight / 3;
      let n = this.current;
      while (n > 1 && this.pages[n - 1].div.offsetTop > mid) n--;
      while (n < this.pages.length && this.pages[n].div.offsetTop <= mid) n++;
      if (n !== this.current) { this.current = n; this.onPage(n); }
    };
    this.container.addEventListener("scroll", this.onScroll, { passive: true });
    // xoay máy / đổi cỡ cửa sổ -> tính lại "vừa màn hình"
    this.resizer = new ResizeObserver(() => {
      if (Math.abs(this.computeFit() - this.fitScale) > 0.005) this.setZoom(this.zoom, undefined, undefined, true);
    });
    this.resizer.observe(this.container);
  }

  computeFit() {
    const width = this.container.clientWidth;
    if (!width) return this.fitScale || 1;
    return Math.min(1.6, Math.max(0.2, (width - 24) / this.baseSize.w));
  }

  get scale() { return this.fitScale * this.zoom; }

  sizePage(p) {
    p.div.style.width = `${p.size.w * this.scale}px`;
    p.div.style.height = `${p.size.h * this.scale}px`;
    p.div.style.setProperty("--total-scale-factor", this.scale);
    p.div.style.setProperty("--scale-factor", this.scale);
    p.div.style.setProperty("--scale-round-x", "1px");
    p.div.style.setProperty("--scale-round-y", "1px");
  }

  async drawCanvas(p, page) {
    const viewport = page.getViewport({ scale: this.scale });
    const limit = matchMedia("(pointer: coarse)").matches ? 4e6 : 8e6; // số điểm ảnh tối đa
    const dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(limit / (viewport.width * viewport.height)));
    const canvas = el("canvas");
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    p.task = page.render({ canvas, viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
    await p.task.promise;
    return canvas;
  }

  // Vẽ lại cho nét sau khi zoom: hình cũ vẫn hiển thị cho tới khi hình mới xong
  async redraw(p) {
    const draw = (p.draw = (p.draw || 0) + 1);
    p.task?.cancel();
    try {
      const canvas = await this.drawCanvas(p, await this.pdf.getPage(p.n));
      if (this.alive && p.ready && p.draw === draw) p.div.querySelector("canvas")?.replaceWith(canvas);
    } catch (e) {
      if (e?.name !== "RenderingCancelledException") console.error(e);
    }
  }

  async renderPage(p) {
    if (p.state || !this.alive) return;
    p.state = 1;
    const gen = (p.gen = (p.gen || 0) + 1);
    const stale = () => !this.alive || p.gen !== gen;
    try {
      const lib = await loadPdfjs();
      const page = await this.pdf.getPage(p.n);
      if (stale()) return;
      const viewport = page.getViewport({ scale: this.scale });
      const base = page.getViewport({ scale: 1 });
      p.size = { w: base.width, h: base.height };
      this.sizePage(p);
      const canvas = await this.drawCanvas(p, page);
      if (stale()) return;
      p.div.replaceChildren(canvas, el("div", { class: "hl-layer" }));
      p.ready = true;
      // nếu đã zoom trong lúc đang vẽ thì vẽ lại đúng cỡ
      if (viewport.scale !== this.scale) this.redraw(p);
      this.paintHighlights(p.n);

      const content = await page.getTextContent();
      if (stale()) return;
      const native = content.items.map((i) => i.str + (i.hasEOL ? "\n" : "")).join("").trim();
      if (native.length > 20) {
        const layer = el("div", { class: "textLayer" });
        p.div.append(layer);
        await new lib.TextLayer({ textContentSource: content, container: layer, viewport }).render();
        if (stale()) return;
        layer.append(el("div", { class: "endOfContent" }));
        this.textCache.set(p.n, native);
      } else {
        await this.attachOcr(p, stale);
      }
    } catch (e) {
      if (e?.name !== "RenderingCancelledException" && !stale()) {
        console.error(e);
        p.state = 0;
      }
    }
  }

  unrender(p) {
    if (!p.state) return;
    p.gen++;
    p.draw = (p.draw || 0) + 1;
    p.task?.cancel();
    p.state = 0;
    p.ready = false;
    p.div.replaceChildren();
  }

  async attachOcr(p, stale) {
    let data = await this.getCachedOcr(p.n);
    if (!data) {
      if (stale()) return;
      if (!settings.autoOcr) return this.ocrButton(p);
      try { data = await this.runOcr(p.n, stale); }
      catch (e) { console.error(e); if (!stale()) this.ocrButton(p, "OCR lỗi – thử lại"); return; }
    }
    if (data && !stale()) this.paintOcr(p, data);
  }

  ocrButton(p, label = "🔍 Nhận dạng chữ trang này (OCR)") {
    p.div.querySelector(".ocr-btn")?.remove();
    const b = el("button", { class: "ocr-btn" });
    b.textContent = label;
    b.onclick = async () => {
      b.disabled = true;
      b.textContent = "Đang nhận dạng…";
      try {
        const data = await this.runOcr(p.n);
        b.remove();
        this.paintOcr(p, data);
      } catch (e) {
        console.error(e);
        b.disabled = false;
        b.textContent = "OCR lỗi – thử lại";
        this.onStatus(e.message || "Không tải được bộ OCR", "error");
      }
    };
    p.div.append(b);
  }

  async getCachedOcr(n) {
    if (this.ocrCache.has(n)) return this.ocrCache.get(n);
    const d = await this.store.get(`books/${this.book.id}/ocr/${n}`);
    if (!d) return null;
    const data = { text: d.text, words: JSON.parse(d.words || "[]") };
    this.ocrCache.set(n, data);
    return data;
  }

  // OCR tuần tự từng trang để không treo trình duyệt
  runOcr(n, skip) {
    if (this.ocrPending.has(n)) return this.ocrPending.get(n);
    const job = this.ocrQueue.then(async () => {
      const cached = await this.getCachedOcr(n);
      if (cached) return cached;
      if (!this.alive || skip?.()) return null;
      this.onStatus(`Đang nhận dạng chữ trang ${n}…`);
      const data = await ocrPage(this.pdf, n);
      this.ocrCache.set(n, data);
      await this.store.set(`books/${this.book.id}/ocr/${n}`, { text: data.text, words: JSON.stringify(data.words) });
      this.onStatus("");
      return data;
    });
    this.ocrQueue = job.catch(() => this.onStatus(""));
    this.ocrPending.set(n, job);
    job.finally(() => this.ocrPending.delete(n)).catch(() => {});
    return job;
  }

  paintOcr(p, data) {
    this.textCache.set(p.n, data.text);
    p.div.querySelector(".ocrLayer")?.remove();
    p.div.querySelector(".ocr-btn")?.remove();
    if (!data.words.length) {
      // Gemini OCR không có toạ độ -> hiện nút mở bản chữ
      const b = el("button", { class: "ocr-btn" });
      b.textContent = "📝 Xem bản chữ của trang";
      b.onclick = () => this.onShowText?.(p.n, data.text);
      p.div.append(b);
      return;
    }
    const layer = el("div", { class: "ocrLayer" });
    p.div.append(layer);
    const w = p.size.w * this.scale;
    const lines = lineBoxes(data.words);
    const spans = data.words.map((word, i) => {
      const s = el("span");
      const next = data.words[i + 1];
      const sameLine = next && next.l === word.l;
      const { top, bottom } = lines.get(word.l);
      // khoảng cách tới từ kế tiếp thuộc về từ này (trừ khi là khe giữa hai cột)
      const joined = sameLine && next.x > word.x && next.x - (word.x + word.w) < (bottom - top) * 2;
      const width = joined ? next.x - word.x : word.w;
      const height = (bottom - top) * p.size.h;
      s.textContent = word.t + (sameLine ? " " : "");
      Object.assign(s.style, {
        left: `${word.x * 100}%`, top: `${top * 100}%`, height: `${(bottom - top) * 100}%`,
        fontSize: `calc(var(--total-scale-factor) * ${height * 0.75}px)`,
        lineHeight: `calc(var(--total-scale-factor) * ${height}px)`
      });
      layer.append(s);
      if (next && !sameLine) layer.append(el("br"));
      return [s, width * w];
    });
    layer.append(el("div", { class: "endOfContent" }));
    // co giãn chữ ẩn cho khớp bề rộng chữ trên ảnh (đo hết rồi mới ghi)
    const widths = spans.map(([s]) => s.offsetWidth);
    spans.forEach(([s, target], i) => { if (widths[i]) s.style.transform = `scaleX(${target / widths[i]})`; });
  }

  /** Lấy chữ của một trang (chữ gốc, nếu là bản scan thì OCR) */
  async pageText(n) {
    if (this.textCache.get(n)) return this.textCache.get(n);
    const page = await this.pdf.getPage(n);
    const content = await page.getTextContent();
    let text = content.items.map((i) => i.str + (i.hasEOL ? "\n" : "")).join("").trim();
    if (text.length <= 20) text = (await this.runOcr(n))?.text || "";
    this.textCache.set(n, text);
    return text;
  }

  goto(n) {
    n = Math.min(this.pages.length, Math.max(1, Math.round(n) || 1));
    this.container.scrollTop = this.pages[n - 1].div.offsetTop - 12;
    this.current = n;
    this.onPage(n);
  }

  // (ax, ay): điểm trên khung nhìn được giữ nguyên vị trí khi phóng to. zoom = 1 là vừa màn hình
  setZoom(z, ax = this.container.clientWidth / 2, ay = this.container.clientHeight / 3, refit = false) {
    const zoom = Math.min(4, Math.max(1, z));
    if (zoom === this.zoom && !refit) return;
    const box = this.container;
    const x = box.scrollLeft + ax, y = box.scrollTop + ay;
    const anchor = this.pageAt(y);
    const fx = (x - anchor.div.offsetLeft) / anchor.div.offsetWidth;
    const fy = (y - anchor.div.offsetTop) / anchor.div.offsetHeight;
    this.zoom = zoom;
    this.fitScale = this.computeFit();
    for (const p of this.pages) this.sizePage(p); // hình và chữ cũ được kéo giãn ngay
    box.scrollLeft = anchor.div.offsetLeft + fx * anchor.div.offsetWidth - ax;
    box.scrollTop = anchor.div.offsetTop + fy * anchor.div.offsetHeight - ay;
    clearTimeout(this.sharpen);
    this.sharpen = setTimeout(() => {
      for (const p of this.pages) {
        if (p.ready) this.redraw(p);
        else if (p.state) {
          this.unrender(p);
          this.visible.unobserve(p.div);
          this.visible.observe(p.div);
        }
      }
    }, 180);
  }

  // trang chứa toạ độ y (tìm nhị phân, sách nhiều trang vẫn nhanh)
  pageAt(y) {
    let lo = 0, hi = this.pages.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pages[mid].div.offsetTop <= y) lo = mid; else hi = mid - 1;
    }
    return this.pages[lo];
  }

  /* ---------- Tô sáng ---------- */
  selectionRects() {
    const sel = getSelection();
    if (!sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const start = range.startContainer.parentElement?.closest(".page");
    if (!start) return null;
    const box = start.getBoundingClientRect();
    const rects = mergeByLine(textRects(range)
      .filter((r) => r.width > 1 && r.height > 1 && r.top >= box.top - 2 && r.bottom <= box.bottom + 2))
      .map((r) => ({
        x: (r.left - box.left) / box.width, y: (r.top - box.top) / box.height,
        w: (r.right - r.left) / box.width, h: (r.bottom - r.top) / box.height
      }));
    return { page: Number(start.dataset.page), rects };
  }

  async addHighlight({ page, rects, text, color, note = "" }) {
    const h = { id: uid(), page, rects, text, color, note, createdAt: Date.now() };
    await this.store.set(`books/${this.book.id}/highlights/${h.id}`, h);
    this.highlights.push(h);
    this.paintHighlights(page);
    return h;
  }

  async removeHighlight(id) {
    const h = this.highlights.find((x) => x.id === id);
    if (!h) return;
    await this.store.remove(`books/${this.book.id}/highlights/${id}`);
    this.highlights = this.highlights.filter((x) => x.id !== id);
    this.paintHighlights(h.page);
  }

  paintHighlights(n) {
    const layer = $(".hl-layer", this.pages[n - 1]?.div ?? this.container);
    if (!layer) return;
    layer.replaceChildren();
    for (const h of this.highlights.filter((x) => x.page === n))
      for (const r of h.rects) {
        const d = el("div", { class: `hl ${h.color}` });
        Object.assign(d.style, { left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` });
        layer.append(d);
      }
  }

  async search(query, onProgress) {
    const q = query.toLowerCase();
    const hits = [];
    for (let n = 1; n <= this.pdf.numPages && this.alive; n++) {
      let text = this.textCache.get(n) || (await this.getCachedOcr(n))?.text;
      if (!text) {
        const content = await (await this.pdf.getPage(n)).getTextContent();
        text = content.items.map((i) => i.str).join(" ");
      }
      const flat = text.replace(/\s+/g, " ");
      const i = flat.toLowerCase().indexOf(q);
      if (i >= 0) hits.push({ page: n, snippet: flat.slice(Math.max(0, i - 40), i + q.length + 60) });
      onProgress?.(n / this.pdf.numPages);
    }
    return hits;
  }

  destroy() {
    this.alive = false;
    this.visible?.disconnect();
    this.resizer?.disconnect();
    clearTimeout(this.sharpen);
    this.container.removeEventListener("scroll", this.onScroll);
    this.pages.forEach((p) => p.task?.cancel());
    this.container.innerHTML = "";
    this.pdf.loadingTask?.destroy();
  }
}
