// Pages: put pages from one or more PDFs in the order you want, drop the ones
// you don't, and make one PDF of them. The merge is pdf.js's own
// (PDFDocumentProxy.extractPages), so form fields, links and outlines come
// along, and nothing leaves the page.

import { pdfjsLib } from "./pdfjs.js";

const $ = (s) => document.querySelector(s);
const THUMB_W = 132; // CSS px
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const COLOURS = 6;

let docOptions = {};
let toast = () => {};

/** One PDF the pages come from. */
let sources = [];
/** The pages in their new order: { key, src, index }. */
let order = [];
let initialOrder = "";
let undoStack = [];
let selected = new Set();
let anchorKey = null; // where a Shift-click range starts
let focusKey = null;
let keySeq = 1;
let srcSeq = 0;
let finish = null; // resolves openPages()
let fromCurrent = false;
let busy = false;

const cards = new Map(); // page key -> card element
const isPdf = (f) => f && (f.type === "application/pdf" || /\.pdf$/i.test(f.name));

export function initPages(opts) {
  docOptions = opts.docOptions;
  toast = opts.toast;
  const dlg = $("#pagesDialog");
  $("#pagesAdd").addEventListener("click", chooseFiles);
  $("#pagesEmptyAdd").addEventListener("click", chooseFiles);
  $("#pagesInput").addEventListener("change", (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    addFiles(files);
  });
  $("#pagesClose").addEventListener("click", () => close(null));
  $("#pagesCancel").addEventListener("click", () => close(null));
  $("#pagesDone").addEventListener("click", combine);
  $("#pagesRemove").addEventListener("click", removeSelected);
  $("#pagesUndo").addEventListener("click", undo);
  // Moving without dragging: handy on a phone, or with many pages.
  $("#pagesEarlier").addEventListener("click", () => moveSelectedBy(-1));
  $("#pagesLater").addEventListener("click", () => moveSelectedBy(1));
  $("#pagesToStart").addEventListener("click", () => moveSelectedToEnd(false));
  $("#pagesToEnd").addEventListener("click", () => moveSelectedToEnd(true));
  dlg.addEventListener("cancel", (e) => {
    e.preventDefault();
    if (!$("#pagesDrag").hidden) return;
    if (selected.size) return void select([]);
    close(null);
  });
  dlg.addEventListener("keydown", onKey);
  const grid = $("#pagesGrid");
  grid.addEventListener("pointerdown", onPointerDown);
  // Touch: a swipe scrolls the grid. Once a press has turned into a drag, keep the finger for it.
  grid.addEventListener("touchmove", (e) => {
    if (drag?.armed) e.preventDefault();
  }, { passive: false });
  grid.addEventListener("contextmenu", (e) => {
    if (drag?.touch) e.preventDefault();
  });
  grid.addEventListener("focus", () => {
    if (!focusKey && order.length) setFocus(order[0].key, false);
  });
  // Dropping files on the dialog: the window's drop handler hands them to addFiles().
  dlg.addEventListener("dragover", () => dlg.classList.add("dragging"));
  dlg.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget || !dlg.contains(e.relatedTarget)) dlg.classList.remove("dragging");
  });
  dlg.addEventListener("drop", () => dlg.classList.remove("dragging"));
}

export const pagesOpen = () => $("#pagesDialog").open;

/**
 * Show the organiser.
 * @param {{ current?: { name: string, bytes: Uint8Array, password: string|null }, files?: File[] }} opts
 *   `current` is the open document (its pages come first), `files` more PDFs to add.
 * @returns {Promise<{ bytes: Uint8Array, name: string, files: number, fromCurrent: boolean }|null>}
 */
export async function openPages({ current = null, files = [] } = {}) {
  if (pagesOpen()) {
    addFiles(files);
    return null;
  }
  reset();
  fromCurrent = !!current;
  $("#pagesNote").hidden = !current?.edited;
  const dlg = $("#pagesDialog");
  dlg.showModal();
  dlg.append($("#toast")); // over the dialog, not under it
  const done = new Promise((resolve) => (finish = resolve));
  render();
  if (current) await addSource(current.name, current.bytes, current.password);
  await addFiles(files);
  initialOrder = orderSig();
  updateChrome();
  $("#pagesGrid").focus({ preventScroll: true });
  return done;
}

function reset() {
  for (const s of sources) s.task?.destroy().catch(() => {});
  sources = [];
  order = [];
  undoStack = [];
  selected = new Set();
  anchorKey = focusKey = null;
  srcSeq = 0;
  cards.clear();
  $("#pagesGrid").replaceChildren();
}

function close(result) {
  if (busy) return;
  if (!result && orderSig() !== initialOrder && order.length && !confirm("Discard these page changes?")) return;
  $("#pagesDialog").close();
  document.body.append($("#toast"));
  observer.disconnect();
  reset();
  finish?.(result);
  finish = null;
}

const orderSig = () => order.map((p) => `${p.src.id}:${p.index}`).join(",");

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

async function chooseFiles() {
  if (!window.showOpenFilePicker) return void $("#pagesInput").click();
  try {
    const handles = await window.showOpenFilePicker({
      id: "paraphe-open",
      multiple: true,
      types: [{ description: "PDF document", accept: { "application/pdf": [".pdf"] } }],
    });
    await addFiles(await Promise.all(handles.map((h) => h.getFile())));
  } catch (err) {
    if (err?.name !== "AbortError") $("#pagesInput").click();
  }
}

export async function addFiles(files) {
  const pdfs = files.filter(isPdf);
  if (files.length > pdfs.length) toast(pdfs.length ? "Skipped the files that aren't PDFs." : "That isn't a PDF.");
  for (const f of pdfs) await addSource(f.name, new Uint8Array(await f.arrayBuffer()));
}

async function addSource(name, bytes, password = null) {
  // pdf.js takes ownership of the buffer it is given, so it gets a copy.
  const task = pdfjsLib.getDocument({ data: bytes.slice(), password: password ?? undefined, ...docOptions });
  const src = { id: srcSeq, letter: LETTERS[srcSeq % 26], colour: srcSeq % COLOURS, name, bytes, password, task, doc: null };
  srcSeq++;
  task.onPassword = (update, reason) => {
    const again = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD;
    const pw = prompt(again ? `Wrong password for ${name}. Try again:` : `${name} is password protected. Password:`);
    if (pw === null) task.destroy();
    else {
      src.password = pw;
      update(pw);
    }
  };
  try {
    src.doc = await task.promise;
  } catch (err) {
    if (err?.name !== "PasswordException") {
      console.warn("Pages:", err);
      toast(`Couldn't open ${name}. It may be damaged.`);
    }
    return;
  }
  if (!pagesOpen()) return void task.destroy();
  sources.push(src);
  const added = [];
  for (let i = 0; i < src.doc.numPages; i++) added.push({ key: keySeq++, src, index: i });
  if (order.length) pushUndo();
  order.push(...added);
  render();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Thumbnails are drawn when they scroll into view, one at a time. */
const queue = [];
let drawing = false;
const observer = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    observer.unobserve(e.target);
    queue.push(e.target);
  }
  drawNext();
}, { root: $("#pagesGrid"), rootMargin: "300px 0px" });

async function drawNext() {
  if (drawing) return;
  drawing = true;
  while (queue.length) {
    const card = queue.shift();
    const page = card.isConnected && card.pgPage;
    if (!page || card.drawn) continue;
    card.drawn = true;
    try {
      const pdfPage = await page.src.doc.getPage(page.index + 1);
      const base = pdfPage.getViewport({ scale: 1 });
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = pdfPage.getViewport({ scale: (THUMB_W * dpr) / base.width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      await pdfPage.render({ canvas, viewport, annotationMode: pdfjsLib.AnnotationMode.ENABLE_FORMS }).promise;
      const thumb = card.querySelector(".pg-thumb");
      thumb.style.aspectRatio = `${base.width} / ${base.height}`;
      thumb.replaceChildren(canvas);
      pdfPage.cleanup();
    } catch (err) {
      console.warn("Pages: thumbnail", err);
    }
  }
  drawing = false;
}

function cardFor(p) {
  let card = cards.get(p.key);
  if (card) return card;
  card = document.createElement("div");
  card.className = "pg-card";
  card.setAttribute("role", "option");
  card.dataset.key = p.key;
  card.pgPage = p;
  const thumb = document.createElement("div");
  thumb.className = "pg-thumb";
  const label = document.createElement("span");
  label.className = "pg-label";
  const badge = document.createElement("i");
  badge.className = `pg-src c${p.src.colour}`;
  badge.textContent = p.src.letter;
  badge.title = p.src.name;
  label.append(badge, document.createTextNode(String(p.index + 1)));
  const x = document.createElement("button");
  x.type = "button";
  x.className = "pg-x";
  x.tabIndex = -1;
  x.title = "Remove this page";
  x.setAttribute("aria-label", "Remove this page");
  x.textContent = "✕";
  card.append(thumb, label, x);
  cards.set(p.key, card);
  return card;
}

function render() {
  const grid = $("#pagesGrid");
  const live = new Set(order.map((p) => p.key));
  // Removed pages keep their card (and thumbnail) for Undo.
  for (const [key, card] of cards) {
    if (!live.has(key) && card.isConnected) {
      observer.unobserve(card);
      card.remove();
    }
  }
  for (const k of selected) if (!live.has(k)) selected.delete(k);
  if (focusKey && !live.has(focusKey)) focusKey = null;
  const many = new Set(order.map((p) => p.src)).size > 1 || sources.length > 1;
  grid.classList.toggle("many", many);
  // Re-append in order: moves only what moved, keeps drawn thumbnails.
  order.forEach((p, i) => {
    const card = cardFor(p);
    if (grid.children[i] !== card) {
      grid.insertBefore(card, grid.children[i] || null);
      if (!card.drawn) observer.observe(card);
    }
    const sel = selected.has(p.key);
    card.classList.toggle("sel", sel);
    card.setAttribute("aria-selected", String(sel));
    card.setAttribute("aria-label", `Page ${i + 1}: ${many ? `${p.src.name}, ` : ""}page ${p.index + 1}`);
    card.id = `pg-${p.key}`;
  });
  grid.setAttribute("aria-activedescendant", focusKey ? `pg-${focusKey}` : "");
  for (const c of grid.querySelectorAll(".pg-card.focus")) c.classList.remove("focus");
  if (focusKey) cards.get(focusKey)?.classList.add("focus");
  renderFiles();
  updateChrome();
}

function renderFiles() {
  const used = new Map();
  for (const p of order) used.set(p.src, (used.get(p.src) || 0) + 1);
  const chips = sources.filter((s) => used.has(s)).map((s) => {
    const chip = document.createElement("span");
    chip.className = "pg-file";
    chip.title = s.name;
    const badge = document.createElement("i");
    badge.className = `pg-src c${s.colour}`;
    badge.textContent = s.letter;
    const name = document.createElement("span");
    name.className = "pg-file-name";
    name.textContent = s.name.replace(/\.pdf$/i, "");
    chip.append(badge, name);
    return chip;
  });
  $("#pagesFiles").replaceChildren(...(chips.length > 1 ? chips : []));
}

function updateChrome() {
  const files = new Set(order.map((p) => p.src)).size;
  const n = order.length;
  $("#pagesEmpty").hidden = n > 0 || (fromCurrent && !sources.length);
  $("#pagesAdd").hidden = !$("#pagesEmpty").hidden; // one Add PDFs at a time
  $("#pagesStatus").textContent = !n ? "" :
    `${n} page${n === 1 ? "" : "s"}${files > 1 ? ` from ${files} files` : ""}${selected.size ? `, ${selected.size} selected` : ""}`;
  $("#pagesRemove").disabled = !selected.size;
  const first = order.findIndex((p) => selected.has(p.key));
  const last = order.findLastIndex((p) => selected.has(p.key));
  const atStart = first === -1 || last === selected.size - 1; // already the first pages, in a block
  const atEnd = first === -1 || first === n - selected.size;
  $("#pagesToStart").disabled = $("#pagesEarlier").disabled = atStart;
  $("#pagesToEnd").disabled = $("#pagesLater").disabled = atEnd;
  $("#pagesUndo").disabled = !undoStack.length;
  const done = $("#pagesDone");
  done.disabled = !n || busy;
  done.textContent = files > 1 ? "Combine" : "Done";
}

// ---------------------------------------------------------------------------
// Editing: select, remove, move, undo
// ---------------------------------------------------------------------------

function pushUndo() {
  undoStack.push(order.slice());
  if (undoStack.length > 100) undoStack.shift();
}

function undo() {
  const prev = undoStack.pop();
  if (!prev) return;
  order = prev;
  render();
}

function select(keys) {
  selected = new Set(keys);
  render();
}

function setFocus(key, scroll = true) {
  focusKey = key;
  render();
  if (scroll) cards.get(key)?.scrollIntoView({ block: "nearest" });
}

function removeSelected() {
  if (!selected.size) return;
  pushUndo();
  const at = order.findIndex((p) => selected.has(p.key));
  order = order.filter((p) => !selected.has(p.key));
  selected.clear();
  const next = order[Math.min(at, order.length - 1)];
  focusKey = next?.key ?? null;
  render();
}

/** Move the selected pages so they start at position `to` of the remaining pages. */
function moveSelectedTo(to) {
  const moving = order.filter((p) => selected.has(p.key));
  const rest = order.filter((p) => !selected.has(p.key));
  to = Math.max(0, Math.min(to, rest.length));
  const next = [...rest.slice(0, to), ...moving, ...rest.slice(to)];
  if (next.every((p, i) => p === order[i])) return;
  pushUndo();
  order = next;
  render();
}

function moveSelectedBy(delta) {
  if (!selected.size) return;
  const rest = order.filter((p) => !selected.has(p.key));
  const first = order.findIndex((p) => selected.has(p.key));
  // Index in `rest` of the page just before the selection.
  const before = order.slice(0, first).filter((p) => !selected.has(p.key)).length;
  moveSelectedTo(Math.max(0, Math.min(rest.length, before + delta)));
  cards.get(focusKey)?.scrollIntoView({ block: "nearest" });
}

function moveSelectedToEnd(toEnd) {
  if (!selected.size) return;
  moveSelectedTo(toEnd ? order.length : 0);
  const keys = order.filter((p) => selected.has(p.key)).map((p) => p.key);
  cards.get(toEnd ? keys.at(-1) : keys[0])?.scrollIntoView({ block: "nearest" });
}

function clickCard(key, e) {
  const mod = e.ctrlKey || e.metaKey;
  if (e.shiftKey && anchorKey && order.some((p) => p.key === anchorKey)) {
    const a = order.findIndex((p) => p.key === anchorKey);
    const b = order.findIndex((p) => p.key === key);
    const range = order.slice(Math.min(a, b), Math.max(a, b) + 1).map((p) => p.key);
    selected = new Set(mod ? [...selected, ...range] : range);
  } else if (mod) {
    if (selected.has(key)) selected.delete(key);
    else selected.add(key);
    anchorKey = key;
  } else {
    selected = new Set([key]);
    anchorKey = key;
  }
  focusKey = key;
  render();
}

/** Cards per row, to move focus up and down. */
function columns() {
  const grid = $("#pagesGrid");
  const first = grid.children[0];
  if (!first) return 1;
  const top = first.offsetTop;
  let n = 0;
  for (const c of grid.children) {
    if (c.offsetTop !== top) break;
    n++;
  }
  return Math.max(1, n);
}

function onKey(e) {
  if (busy) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key;
  if (mod && k.toLowerCase() === "o") {
    e.preventDefault();
    return void chooseFiles();
  }
  if (mod && k.toLowerCase() === "z") {
    e.preventDefault();
    return void undo();
  }
  if (mod && k === "Enter") {
    e.preventDefault();
    return void combine();
  }
  if (e.target.closest?.("button") && (k === "Enter" || k === " ")) return;
  if (mod && k.toLowerCase() === "a") {
    e.preventDefault();
    return void select(order.map((p) => p.key));
  }
  if (k === "Delete" || k === "Backspace") {
    e.preventDefault();
    return void removeSelected();
  }
  const i = order.findIndex((p) => p.key === focusKey);
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns(), ArrowDown: columns() }[k];
  if (step && e.altKey) {
    e.preventDefault();
    if (!selected.size && focusKey) selected = new Set([focusKey]);
    return void moveSelectedBy(step);
  }
  let target = null;
  if (step) target = order[Math.max(0, Math.min(order.length - 1, (i < 0 ? 0 : i + step)))];
  else if (k === "Home") target = order[0];
  else if (k === "End") target = order[order.length - 1];
  if (target) {
    e.preventDefault();
    if (e.shiftKey) {
      clickCard(target.key, { shiftKey: true, ctrlKey: false, metaKey: false });
      cards.get(target.key)?.scrollIntoView({ block: "nearest" });
    } else if (mod) {
      setFocus(target.key);
    } else {
      anchorKey = target.key;
      selected = new Set([target.key]);
      setFocus(target.key);
    }
    return;
  }
  if (k === " " && focusKey) {
    e.preventDefault();
    clickCard(focusKey, { ctrlKey: true });
  }
}

// ---------------------------------------------------------------------------
// Dragging pages to a new place
// ---------------------------------------------------------------------------

let drag = null;
// On touch, a page is dragged after holding it this long; a quicker swipe scrolls.
const HOLD_MS = 350;

function onPointerDown(e) {
  if (e.button !== 0 || busy) return;
  const card = e.target.closest(".pg-card");
  if (!card) {
    if (e.target === $("#pagesGrid")) select([]);
    return;
  }
  const key = Number(card.dataset.key);
  if (e.target.closest(".pg-x")) {
    e.preventDefault();
    selected = new Set([key]);
    removeSelected();
    return;
  }
  if (e.pointerType === "touch") {
    // Nothing is selected yet: this may be the start of a swipe. A tap selects on release.
    drag = { key, x: e.clientX, y: e.clientY, started: false, keep: false, pointerId: e.pointerId, touch: true, armed: false };
    drag.timer = setTimeout(() => {
      if (!drag || drag.started) return;
      drag.armed = true;
      if (!selected.has(key)) selected = new Set([key]);
      focusKey = key;
      render();
      for (const k of selected) cards.get(k)?.classList.add("lifted");
    }, HOLD_MS);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", endDrag);
    return;
  }
  // A plain press on a selected page keeps the selection, so the group can be dragged.
  const keep = selected.has(key) && !e.shiftKey && !e.ctrlKey && !e.metaKey;
  if (!keep) clickCard(key, e);
  else {
    focusKey = key;
    render();
  }
  $("#pagesGrid").focus({ preventScroll: true });
  drag = { key, x: e.clientX, y: e.clientY, started: false, keep, pointerId: e.pointerId };
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", endDrag);
}

function onPointerMove(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  if (!drag.started) {
    const moved = Math.hypot(e.clientX - drag.x, e.clientY - drag.y);
    if (drag.touch && !drag.armed) {
      if (moved > 10) endDrag(); // a swipe: let the grid scroll
      return;
    }
    if (moved < 6) return;
    drag.started = true;
    if (!selected.has(drag.key)) selected = new Set([drag.key]);
    render();
    const ghost = $("#pagesDrag");
    const src = cards.get(drag.key);
    const canvas = src.querySelector("canvas");
    const img = document.createElement("canvas");
    img.width = canvas?.width || 1;
    img.height = canvas?.height || 1;
    if (canvas) img.getContext("2d").drawImage(canvas, 0, 0);
    ghost.replaceChildren(img);
    if (selected.size > 1) {
      const count = document.createElement("span");
      count.className = "pg-count";
      count.textContent = String(selected.size);
      ghost.append(count);
    }
    ghost.hidden = false;
    $("#pagesGrid").classList.add("dragging");
    for (const k of selected) cards.get(k)?.classList.add("lifted");
  }
  const ghost = $("#pagesDrag");
  ghost.style.transform = `translate(${e.clientX + 8}px, ${e.clientY + 8}px)`;
  drag.to = dropIndex(e.clientX, e.clientY);
  autoScroll(e.clientY);
}

/** Where the pages would land: an index into the pages that aren't moving. */
function dropIndex(x, y) {
  const marker = $("#pagesMarker");
  const rest = order.filter((p) => !selected.has(p.key));
  let best = null;
  for (let i = 0; i < rest.length; i++) {
    const r = cards.get(rest[i].key).getBoundingClientRect();
    if (y < r.top - 8 || y > r.bottom + 8) continue;
    const mid = r.left + r.width / 2;
    if (x < mid) { best = { i, r, side: "left" }; break; }
    best = { i: i + 1, r, side: "right" };
  }
  if (!best) {
    // Above the first row or below the last.
    const firstRect = rest.length && cards.get(rest[0].key).getBoundingClientRect();
    if (!rest.length || y < firstRect.top) best = rest.length ? { i: 0, r: firstRect, side: "left" } : null;
    else {
      const last = cards.get(rest[rest.length - 1].key).getBoundingClientRect();
      best = { i: rest.length, r: last, side: "right" };
    }
  }
  if (!best) {
    marker.hidden = true;
    return 0;
  }
  const gx = best.side === "left" ? best.r.left - 7 : best.r.right + 5;
  marker.style.transform = `translate(${gx}px, ${best.r.top}px)`;
  marker.style.height = `${best.r.height}px`;
  marker.hidden = false;
  return best.i;
}

let scrollTimer = 0;
function autoScroll(y) {
  const grid = $("#pagesGrid");
  const r = grid.getBoundingClientRect();
  const speed = y < r.top + 40 ? -12 : y > r.bottom - 40 ? 12 : 0;
  clearInterval(scrollTimer);
  if (speed) scrollTimer = setInterval(() => (grid.scrollTop += speed), 16);
}

function onPointerUp(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  if (drag.started) {
    if (drag.to !== undefined) moveSelectedTo(drag.to);
  } else if (drag.touch && !drag.armed) {
    // A tap adds the page to the selection or takes it out, since there's no Ctrl to hold.
    clickCard(drag.key, { ctrlKey: true });
  } else if (drag.keep) {
    clickCard(drag.key, e); // a plain click on a selected page selects only it
  }
  endDrag();
}

function endDrag() {
  clearInterval(scrollTimer);
  clearTimeout(drag?.timer);
  window.removeEventListener("pointermove", onPointerMove);
  window.removeEventListener("pointerup", onPointerUp);
  window.removeEventListener("pointercancel", endDrag);
  drag = null;
  $("#pagesDrag").hidden = true;
  $("#pagesDrag").replaceChildren();
  $("#pagesMarker").hidden = true;
  $("#pagesGrid").classList.remove("dragging");
  for (const c of cards.values()) c.classList.remove("lifted");
}

// ---------------------------------------------------------------------------
// Making the PDF
// ---------------------------------------------------------------------------

async function combine() {
  if (busy || !order.length) return;
  busy = true;
  updateChrome();
  $("#pagesDone").textContent = "Working…";
  try {
    // One entry per source: its pages, and where each goes. A page used twice
    // would need a second entry, but the organiser can't duplicate pages.
    const infos = [];
    for (const src of sources) {
      const slots = [];
      order.forEach((p, i) => {
        if (p.src === src) slots.push([p.index, i]);
      });
      if (!slots.length) continue;
      slots.sort((a, b) => a[0] - b[0]);
      infos.push({
        document: src.bytes.slice(),
        password: src.password ?? undefined,
        includePages: slots.map((s) => s[0]),
        pageIndices: slots.map((s) => s[1]),
      });
    }
    const bytes = await sources[0].doc.extractPages(infos);
    if (!bytes?.length) throw new Error("extractPages returned nothing");
    const used = sources.filter((s) => order.some((p) => p.src === s));
    const name = used.length > 1 ? "Combined.pdf" : used[0].name;
    busy = false;
    close({ bytes, name, files: used.length, fromCurrent });
  } catch (err) {
    console.error(err);
    console.warn("Pages:", err);
    toast("Couldn't make the PDF.");
    busy = false;
    updateChrome();
  }
}
