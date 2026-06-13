import { createElement, injectCSS } from "../../core/dom";

const ROOT_ID = "cc98-topic-search";
const PAGE_SIZE = 10;
const CONCURRENCY = 8;
const BATCH_DELAY = 80;

interface TopicLocation {
  topicId: string;
  page: number;
}

interface FloorRecord {
  floor: number;
  author: string;
  text: string;
  textWithoutQuotes: string;
}

interface ApiPost {
  floor?: number;
  userName?: string;
  content?: string;
  isDeleted?: boolean;
}

const STYLES = `
#${ROOT_ID} { position: fixed; right: 20px; top: 120px; z-index: 99990; font-size: 14px; }
#${ROOT_ID} * { box-sizing: border-box; }
#${ROOT_ID} .cc98-topic-search-toggle { border: 0; border-radius: 6px; padding: 9px 14px; color: #fff; background: var(--cc98-primary, #394676); cursor: pointer; box-shadow: 0 3px 12px rgba(0,0,0,.18); }
#${ROOT_ID} .cc98-topic-search-panel { width: 390px; max-height: calc(100vh - 160px); margin-top: 8px; padding: 12px; background: #fff; color: #333; border: 1px solid #ddd; border-radius: 8px; box-shadow: 0 6px 24px rgba(0,0,0,.2); display: none; }
#${ROOT_ID}.open .cc98-topic-search-panel { display: block; }
#${ROOT_ID} .cc98-topic-search-form { display: flex; gap: 8px; }
#${ROOT_ID} .cc98-topic-search-range { display: flex; align-items: center; gap: 7px; margin-top: 9px; color: #777; font-size: 12px; }
#${ROOT_ID} .cc98-topic-search-range input { width: 82px; flex: none; padding: 6px 8px; }
#${ROOT_ID} .cc98-topic-search-option { display: flex; align-items: center; gap: 6px; margin-top: 9px; color: #555; font-size: 12px; cursor: pointer; }
#${ROOT_ID} .cc98-topic-search-option input { width: auto; flex: none; }
#${ROOT_ID} input { min-width: 0; flex: 1; border: 1px solid #bbb; border-radius: 5px; padding: 8px 10px; outline: none; }
#${ROOT_ID} input:focus { border-color: var(--cc98-primary, #394676); }
#${ROOT_ID} .cc98-topic-search-submit { border: 0; border-radius: 5px; padding: 0 13px; color: #fff; background: var(--cc98-primary, #394676); cursor: pointer; }
#${ROOT_ID} .cc98-topic-search-submit:disabled { opacity: .55; cursor: default; }
#${ROOT_ID} .cc98-topic-search-status { min-height: 32px; padding: 9px 2px 6px; color: #777; font-size: 12px; }
#${ROOT_ID} .cc98-topic-search-results { max-height: calc(100vh - 275px); overflow-y: auto; border-top: 1px solid #eee; }
#${ROOT_ID} .cc98-topic-search-result { display: block; padding: 9px 5px; color: inherit; text-decoration: none; border-bottom: 1px solid #eee; }
#${ROOT_ID} .cc98-topic-search-result:hover { background: var(--cc98-primary-bg, #f0f5ff); }
#${ROOT_ID} .cc98-topic-search-meta { margin-bottom: 4px; color: var(--cc98-primary, #394676); font-weight: 600; }
#${ROOT_ID} .cc98-topic-search-snippet { color: #666; font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
#${ROOT_ID} mark { padding: 0 1px; background: #ffe58f; color: inherit; }
@media (max-width: 700px) {
  #${ROOT_ID} { right: 8px; top: 90px; }
  #${ROOT_ID} .cc98-topic-search-panel { width: calc(100vw - 16px); }
}
`;

let abortController: AbortController | null = null;

function getTopicLocation(): TopicLocation | null {
  const match = location.pathname.match(/^\/topic\/(\d+)(?:\/(\d+))?/);
  if (!match) return null;
  return { topicId: match[1], page: Number(match[2] || 1) };
}

function getPageCount(topicId: string): number {
  let maxPage = 1;
  document.querySelectorAll<HTMLAnchorElement>(`a[href*="/topic/${topicId}/"]`).forEach((link) => {
    const match = link.getAttribute("href")?.match(new RegExp(`/topic/${topicId}/(\\d+)`));
    if (match) maxPage = Math.max(maxPage, Number(match[1]));
  });
  return maxPage;
}

function extractFloors(doc: Document): FloorRecord[] {
  return Array.from(doc.querySelectorAll<HTMLElement>(".reply[id]"))
    .map((reply) => {
      const article = reply.querySelector<HTMLElement>(".substance article");
      const text = article?.textContent?.replace(/\s+/g, " ").trim() || "";
      const clone = article?.cloneNode(true) as HTMLElement | undefined;
      clone?.querySelectorAll("a").forEach((link) => {
        if (!link.textContent?.includes("查看原帖")) return;
        let block: HTMLElement | null = link.parentElement;
        while (block?.parentElement && block.parentElement !== clone && !block.style.backgroundColor) {
          block = block.parentElement;
        }
        if (block?.style.backgroundColor) block.remove();
      });
      return {
        floor: Number(reply.id),
        author: reply.querySelector(".userMessage-userName")?.textContent?.trim() || "未知用户",
        text,
        textWithoutQuotes: clone ? (clone.textContent?.replace(/\s+/g, " ").trim() || "") : text,
      };
    })
    .filter((item) => Number.isFinite(item.floor) && item.text.length > 0);
}

function removeUbbQuotes(content: string): string {
  const tagPattern = /\[(\/?)quote(?:=[^\]]*)?\]/gi;
  let depth = 0;
  let cursor = 0;
  let output = "";
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(content))) {
    if (depth === 0) output += content.slice(cursor, match.index);
    if (match[1]) depth = Math.max(0, depth - 1);
    else depth += 1;
    cursor = tagPattern.lastIndex;
  }
  if (depth === 0) output += content.slice(cursor);
  return output;
}

function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(`<article>${html}</article>`, "text/html");
  doc.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
  doc.querySelectorAll("img[alt]").forEach((img) => img.replaceWith(img.getAttribute("alt") || ""));
  return doc.body.textContent?.replace(/\s+/g, " ").trim() || "";
}

function getAuthorization(): string | null {
  const value = localStorage.getItem("accessToken");
  if (!value) return null;
  return value.startsWith("str-") ? value.slice(4) : value;
}

function matches(text: string, query: string): boolean {
  const tokens = query.toLocaleLowerCase().match(/[\u4e00-\u9fff]+|[a-z0-9]+/g) || [];
  const normalized = text.toLocaleLowerCase();
  return tokens.length > 0 && tokens.every((token) => normalized.includes(token));
}

function createSnippet(text: string, query: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const tokens = query.match(/[\u4e00-\u9fff]+|[a-z0-9]+/gi) || [query];
  const positions = tokens.map((token) => text.toLocaleLowerCase().indexOf(token.toLocaleLowerCase())).filter((pos) => pos >= 0);
  const start = Math.max(0, (positions.length ? Math.min(...positions) : 0) - 45);
  const excerpt = `${start > 0 ? "..." : ""}${text.slice(start, start + 150)}${start + 150 < text.length ? "..." : ""}`;
  const escaped = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).filter(Boolean);
  if (!escaped.length) {
    fragment.append(excerpt);
    return fragment;
  }
  const pattern = new RegExp(`(${escaped.join("|")})`, "gi");
  for (const part of excerpt.split(pattern)) {
    if (escaped.some((token) => token.toLocaleLowerCase() === part.toLocaleLowerCase())) {
      fragment.append(createElement("mark", {}, part));
    } else {
      fragment.append(part);
    }
  }
  return fragment;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });
}

async function loadPage(topicId: string, page: number, currentPage: number, signal: AbortSignal): Promise<FloorRecord[]> {
  if (page === currentPage) return extractFloors(document);
  const authorization = getAuthorization();
  if (!authorization) throw new Error("未找到登录令牌，请刷新页面后重试");
  const from = (page - 1) * PAGE_SIZE;
  const response = await fetch(`https://api.cc98.org/Topic/${topicId}/post?from=${from}&size=${PAGE_SIZE}`, {
    headers: { Authorization: authorization },
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const posts = await response.json() as ApiPost[];
  const floors = posts.map((post, index) => {
    const content = post.content || "";
    return {
      floor: Number(post.floor || from + index + 1),
      author: post.userName?.trim() || (post.isDeleted ? "已删除" : "匿名用户"),
      text: htmlToText(content),
      textWithoutQuotes: htmlToText(removeUbbQuotes(content)),
    };
  }).filter((post) => post.text.length > 0);
  if (!floors.length) throw new Error("页面中没有找到楼层");
  return floors;
}

function buildUI(): void {
  document.getElementById(ROOT_ID)?.remove();
  const topic = getTopicLocation();
  if (!topic) return;

  const root = createElement("div", { id: ROOT_ID });
  const toggle = createElement("button", { className: "cc98-topic-search-toggle", type: "button" }, "楼内搜索");
  const panel = createElement("div", { className: "cc98-topic-search-panel" });
  const form = createElement("form", { className: "cc98-topic-search-form" });
  const input = createElement("input", { type: "search", placeholder: "搜索本帖全部楼层，如：欢迎", autocomplete: "off" });
  const submit = createElement("button", { className: "cc98-topic-search-submit", type: "submit" }, "搜索");
  const range = createElement("div", { className: "cc98-topic-search-range" });
  const startFloorInput = createElement("input", { type: "number", min: "1", placeholder: "第 1 楼", "aria-label": "起始楼层" });
  const endFloorInput = createElement("input", { type: "number", min: "1", placeholder: "最后一楼", "aria-label": "结束楼层" });
  range.append("楼层范围", startFloorInput, "至", endFloorInput, "（留空为整帖）");
  const quoteOption = createElement("label", { className: "cc98-topic-search-option" });
  const includeQuotesInput = createElement("input", { type: "checkbox" });
  quoteOption.append(includeQuotesInput, "包含引用内容");
  const status = createElement("div", { className: "cc98-topic-search-status" }, "输入关键词后搜索整帖");
  const results = createElement("div", { className: "cc98-topic-search-results" });
  form.append(input, submit);
  panel.append(form, range, quoteOption, status, results);
  root.append(toggle, panel);
  document.body.appendChild(root);

  toggle.addEventListener("click", () => {
    root.classList.toggle("open");
    if (root.classList.contains("open")) input.focus();
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const query = input.value.trim();
    if (!query) return;
    const includeQuotes = includeQuotesInput.checked;

    const latestMaxFloor = getPageCount(topic.topicId) * PAGE_SIZE;
    const requestedStart = startFloorInput.value.trim() ? Math.floor(Number(startFloorInput.value)) : 1;
    const requestedEnd = endFloorInput.value.trim() ? Math.floor(Number(endFloorInput.value)) : latestMaxFloor;
    if (!Number.isFinite(requestedStart) || !Number.isFinite(requestedEnd) || requestedStart < 1 || requestedEnd < requestedStart) {
      status.textContent = "楼层范围无效，请输入类似 1 至 100";
      return;
    }
    if (requestedStart > latestMaxFloor) {
      status.textContent = `帖子目前没有第 ${requestedStart} 楼`;
      return;
    }
    const startFloor = requestedStart;
    const endFloor = Math.min(requestedEnd, latestMaxFloor);

    abortController?.abort();
    abortController = new AbortController();
    const { signal } = abortController;
    const firstPage = Math.ceil(startFloor / PAGE_SIZE);
    const lastPage = Math.ceil(endFloor / PAGE_SIZE);
    const pages = Array.from({ length: lastPage - firstPage + 1 }, (_, index) => firstPage + index);
    const matched: FloorRecord[] = [];
    const failedPages: number[] = [];
    results.innerHTML = "";
    submit.setAttribute("disabled", "disabled");

    try {
      let completed = 0;
      for (let offset = 0; offset < pages.length; offset += CONCURRENCY) {
        const batch = pages.slice(offset, offset + CONCURRENCY);
        status.textContent = `正在搜索 ${startFloor}-${endFloor} 楼：${completed}/${pages.length} 页，已找到 ${matched.length} 楼...`;
        const batchResults = await Promise.all(batch.map(async (page) => {
          try {
            return await loadPage(topic.topicId, page, topic.page, signal);
          } catch (error) {
            if (signal.aborted) throw error;
            failedPages.push(page);
            return [];
          }
        }));
        for (const floors of batchResults) {
          matched.push(...floors.filter((floor) => {
            const searchableText = includeQuotes ? floor.text : floor.textWithoutQuotes;
            return floor.floor >= startFloor && floor.floor <= endFloor && matches(`${floor.author} ${searchableText}`, query);
          }));
        }
        completed += batch.length;
        if (completed < pages.length) await delay(BATCH_DELAY, signal);
      }

      matched.sort((a, b) => a.floor - b.floor);
      for (const item of matched) {
        const page = Math.max(1, Math.ceil(item.floor / PAGE_SIZE));
        const displayedText = includeQuotes ? item.text : item.textWithoutQuotes;
        const row = createElement("a", {
          className: "cc98-topic-search-result",
          href: `/topic/${topic.topicId}/${page}#${item.floor}`,
        });
        row.append(
          createElement("div", { className: "cc98-topic-search-meta" }, `${item.floor} 楼 · ${item.author}`),
          createElement("div", { className: "cc98-topic-search-snippet" }, createSnippet(displayedText, query)),
        );
        results.appendChild(row);
      }
      const failure = failedPages.length ? `，${failedPages.length} 页读取失败` : "";
      status.textContent = matched.length
        ? `${startFloor}-${endFloor} 楼中共找到 ${matched.length} 个楼层${failure}`
        : `${startFloor}-${endFloor} 楼中没有找到“${query}”${failure}`;
    } catch (error) {
      if (signal.aborted) status.textContent = "已取消上一次搜索";
      else status.textContent = `搜索失败：${error instanceof Error ? error.message : "未知错误"}`;
    } finally {
      submit.removeAttribute("disabled");
    }
  });
}

export function initTopicSearchFeature(): void {
  injectCSS(STYLES);
  buildUI();

  let lastUrl = location.href;
  let rebuildTimer: ReturnType<typeof setTimeout> | null = null;

  const handleUrlChange = (): void => {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    abortController?.abort();
    document.getElementById(ROOT_ID)?.remove();
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(buildUI, 150);
  };

  window.addEventListener("cc98-url-change", handleUrlChange);
  window.addEventListener("popstate", handleUrlChange);
  setInterval(handleUrlChange, 250);
}
