// GitHub inbox: quiet, filterable notifications with per-org/repo muting and agent handoff.

const DIRECT_REASONS = new Set([
  "mention",
  "review_requested",
  "assign",
  "author",
  "comment",
]);

const REASON_LABELS = {
  mention: "Mentioned",
  review_requested: "Review requested",
  assign: "Assigned",
  author: "Author",
  comment: "Comment",
  ci_activity: "CI",
  security_alert: "Security",
  state_change: "Status",
  team_mention: "Team mention",
  subscribed: "Subscribed",
  manual: "Manual",
};

const MUTE_KEY = "muted_rules_v1";

let tab = "inbox"; // inbox | issues | direct | muted
let query = "";
let items = [];
let muted = []; // array of "org/*" or "owner/repo" (lowercase)
let selectedId = "";
let detailOpen = false;
let detailCache = {}; // notifId -> { loading, loaded, subject, comment, err }
let activeChat = null;
let loading = true;
let errorMsg = "";
let notice = "";
let noticeTimer = null;
let loadSeq = 0;

function flash(msg) {
  notice = msg;
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    notice = "";
  }, 3000);
}

function ago(iso, compact = false) {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!isFinite(ms) || ms < 0) return "";
  const s = Math.floor(ms / 1000);
  if (s < 60) return compact ? "now" : "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return compact ? `${m}m` : `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return compact ? `${h}h` : `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return compact ? `${d}d` : `${d}d ago`;
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function repoName(n) {
  return (n.repository && n.repository.full_name) || "";
}

function orgOf(repo) {
  const i = repo.indexOf("/");
  return i > 0 ? repo.slice(0, i) : "";
}

function matchingMuteRule(repo) {
  const low = (repo || "").toLowerCase();
  if (!low) return "";
  const org = orgOf(low);
  for (const r of muted) {
    if (r === low) return r;
    if (org && r === `${org}/*`) return r;
  }
  return "";
}

function isMuted(n) {
  return Boolean(matchingMuteRule(repoName(n)));
}

async function loadMuted() {
  try {
    const saved = await diri.storage.get(MUTE_KEY);
    if (Array.isArray(saved)) {
      muted = saved.filter((s) => typeof s === "string" && s.length > 0);
    }
  } catch {}
}

async function saveMuted() {
  try {
    await diri.storage.set(MUTE_KEY, muted);
  } catch {}
}

async function addMuteRule(rule) {
  const low = rule.toLowerCase();
  if (!low || muted.includes(low)) return;
  muted = [...muted, low];
  await saveMuted();
  flash(`Muted ${low}`);
  ensureValidSelection();
}

async function removeMuteRule(rule) {
  const low = rule.toLowerCase();
  muted = muted.filter((r) => r !== low);
  await saveMuted();
  if (muted.length === 0 && tab === "muted") tab = "inbox";
  flash(`Unmuted ${low}`);
  ensureValidSelection();
}

function apiPath(url) {
  if (!url || !url.startsWith("https://api.github.com/")) return "";
  return url.slice("https://api.github.com/".length);
}

function webUrl(n, det) {
  if (det && det.comment && det.comment.html_url) return det.comment.html_url;
  if (det && det.subject && det.subject.html_url) return det.subject.html_url;
  const sub = n.subject && n.subject.url;
  if (sub && sub.startsWith("https://api.github.com/repos/")) {
    return sub
      .replace("https://api.github.com/repos/", "https://github.com/")
      .replace(/\/pulls\/(\d+)$/, "/pull/$1")
      .replace(/\/commits\/([0-9a-f]+)$/, "/commit/$1");
  }
  return (n.repository && n.repository.html_url) || "https://github.com/notifications";
}

function subjectNumber(n, det) {
  if (det && det.subject && det.subject.number) return `#${det.subject.number}`;
  const sub = (n.subject && n.subject.url) || "";
  const m = sub.match(/\/(?:issues|pulls|discussions)\/(\d+)$/);
  return m ? `#${m[1]}` : "";
}

function typeLabel(n) {
  const t = (n.subject && n.subject.type) || "";
  if (t === "PullRequest") return "PR";
  if (t === "CheckSuite") return "CI";
  return t || "Update";
}

function reasonLabel(n) {
  return REASON_LABELS[n.reason] || n.reason || "";
}

function dotColor(n) {
  if (n.reason === "security_alert" || n.reason === "ci_activity") return "bad";
  if (n.reason === "mention" || n.reason === "review_requested" || n.reason === "assign") return "warn";
  if (n.subject && n.subject.type === "Issue") return "accent";
  return "muted";
}

function cleanText(raw) {
  if (!raw) return "";
  return String(raw)
    .replace(/\r\n/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, (m) => {
      const inner = m.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "").trim();
      return inner ? `\n${inner}\n` : "";
    })
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[#>*\s]+/gm, (m) => (m.includes("#") ? "" : m))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function wrapLines(text, maxW, size, style, maxLines) {
  const out = [];
  if (!text || maxW < 40) return out;
  const paragraphs = text.split("\n");
  for (const rawPara of paragraphs) {
    const para = rawPara.trim();
    if (!para) {
      if (out.length > 0 && out[out.length - 1] !== "" && out.length < maxLines) out.push("");
      continue;
    }
    const words = para.split(/\s+/);
    let line = "";
    for (const w of words) {
      const cand = line ? `${line} ${w}` : w;
      if (!line || diri.draw.textMeasure(cand, size, style) <= maxW) {
        line = cand;
      } else {
        out.push(line);
        if (out.length >= maxLines) return out;
        line = w;
      }
    }
    if (line) {
      out.push(line);
      if (out.length >= maxLines) return out;
    }
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

function visibleItems() {
  const q = query.trim().toLowerCase();
  return items.filter((n) => {
    const m = isMuted(n);
    if (tab === "muted") {
      if (!m) return false;
    } else {
      if (m) return false;
      if (tab === "issues" && (!n.subject || n.subject.type !== "Issue")) return false;
      if (tab === "direct" && !DIRECT_REASONS.has(n.reason)) return false;
    }
    if (!q) return true;
    const title = ((n.subject && n.subject.title) || "").toLowerCase();
    const repo = repoName(n).toLowerCase();
    const reason = reasonLabel(n).toLowerCase();
    return title.includes(q) || repo.includes(q) || reason.includes(q);
  });
}

function currentItem() {
  const list = visibleItems();
  return list.find((n) => n.id === selectedId) || list[0] || null;
}

function ensureValidSelection() {
  const list = visibleItems();
  if (!list.some((n) => n.id === selectedId)) {
    selectedId = list[0] ? list[0].id : "";
    if (!selectedId) detailOpen = false;
    else loadDetail(list[0]);
  }
}

async function refreshChat() {
  try {
    activeChat = await diri.threads.active();
  } catch {
    activeChat = null;
  }
}

async function loadDetail(n, force = false) {
  if (!n || !n.id) return;
  const cached = detailCache[n.id];
  if (!force && cached && (cached.loading || cached.loaded)) return;
  const subPath = apiPath(n.subject && n.subject.url);
  const cmtPath = apiPath(n.subject && n.subject.latest_comment_url);
  if (!subPath) {
    detailCache[n.id] = { loading: false, loaded: true, subject: null, comment: null, err: "" };
    return;
  }
  detailCache[n.id] = { loading: true, loaded: false, subject: null, comment: null, err: "" };
  try {
    const subReq = diri.exec("gh", ["api", subPath]);
    const cmtReq =
      cmtPath && cmtPath !== subPath
        ? diri.exec("gh", ["api", cmtPath])
        : Promise.resolve(null);
    const [subRes, cmtRes] = await Promise.all([subReq, cmtReq]);
    const subject = subRes && subRes.code === 0 ? JSON.parse(subRes.stdout || "null") : null;
    const comment = cmtRes && cmtRes.code === 0 ? JSON.parse(cmtRes.stdout || "null") : null;
    detailCache[n.id] = {
      loading: false,
      loaded: true,
      subject,
      comment,
      err: subRes && subRes.code !== 0 ? (subRes.stderr || "").trim().split("\n")[0] : "",
    };
  } catch (e) {
    detailCache[n.id] = { loading: false, loaded: true, subject: null, comment: null, err: String(e.message || e) };
  }
}

async function loadNotifications(keepDetail = true) {
  const seq = ++loadSeq;
  loading = true;
  errorMsg = "";
  await refreshChat();
  try {
    const collected = [];
    const seen = new Set();
    for (let page = 1; page <= 3; page++) {
      const r = await diri.exec("gh", ["api", `notifications?all=false&per_page=50&page=${page}`]);
      if (seq !== loadSeq) return;
      if (r.code !== 0) {
        if (page === 1) {
          const err = (r.stderr || "").trim();
          items = [];
          if (err.includes("gh auth login") || err.includes("not logged") || err.includes("401")) {
            errorMsg = "Sign in with gh auth login in a terminal to load notifications.";
          } else {
            errorMsg = err.split("\n")[0] || "Couldn't load notifications.";
          }
          loading = false;
          return;
        }
        break;
      }
      const parsed = JSON.parse(r.stdout || "[]");
      const batch = Array.isArray(parsed) ? parsed : [];
      for (const n of batch) {
        if (n && n.id && !seen.has(n.id)) {
          seen.add(n.id);
          collected.push(n);
        }
      }
      // Keep paginating up to 3 pages if muted repos/orgs ate most of the first page.
      const unmutedCount = collected.filter((n) => !isMuted(n)).length;
      if (batch.length < 50 || unmutedCount >= 20) break;
    }
    items = collected;
    if (!keepDetail) detailCache = {};
    loading = false;
    ensureValidSelection();
    const cur = currentItem();
    if (cur) loadDetail(cur, !keepDetail);
  } catch (e) {
    if (seq !== loadSeq) return;
    items = [];
    const msg = String(e.message || e);
    errorMsg = msg.includes("isn't installed")
      ? "GitHub CLI (gh) is not installed."
      : msg;
    loading = false;
  }
}

async function markDone(n) {
  if (!n || !/^\d+$/.test(String(n.id))) return;
  const listBefore = visibleItems();
  const idx = listBefore.findIndex((x) => x.id === n.id);
  // Optimistic removal so triage feels instant.
  items = items.filter((x) => x.id !== n.id);
  const listAfter = visibleItems();
  if (listAfter.length > 0) {
    const next = listAfter[Math.min(idx, listAfter.length - 1)];
    selectedId = next.id;
    loadDetail(next);
  } else {
    selectedId = "";
    detailOpen = false;
  }
  try {
    const r = await diri.exec("gh", ["api", "-X", "PATCH", `notifications/threads/${n.id}`]);
    if (r.code !== 0) flash("Couldn't mark as done on GitHub.");
  } catch {
    flash("Couldn't mark as done on GitHub.");
  }
}

async function sendToChat(n) {
  await refreshChat();
  if (!activeChat) {
    flash("Open a chat beside this tab first.");
    return;
  }
  const det = detailCache[n.id];
  const repo = repoName(n);
  const num = subjectNumber(n, det);
  const title = (n.subject && n.subject.title) || "(untitled)";
  const lines = [
    `Look at ${typeLabel(n)} ${repo}${num ? ` ${num}` : ""}: ${title}`,
    webUrl(n, det),
  ];
  if (det && det.comment && det.comment.body) {
    const who = (det.comment.user && det.comment.user.login) || "commenter";
    lines.push("", `Latest comment (@${who}):`, cleanText(det.comment.body).slice(0, 1200));
  }
  if (det && det.subject && det.subject.body) {
    lines.push("", "Description:", cleanText(det.subject.body).slice(0, 1500));
  }
  try {
    await diri.threads.send(activeChat.id, lines.join("\n"));
    flash(`Sent to ${activeChat.title || "chat"}`);
  } catch (e) {
    flash(String(e.message || e));
  }
}

function drawHeader(w) {
  const pad = 16;
  let x = pad;
  const narrow = w < 640;

  if (narrow && detailOpen) {
    if (diri.ui.button("back", "Back", x, 9, 54, 26, "ghost")) {
      detailOpen = false;
    }
    const cur = currentItem();
    if (cur) {
      const repo = repoName(cur);
      const num = subjectNumber(cur, detailCache[cur.id]);
      const tag = num ? `${repo} ${num}` : repo;
      diri.draw.text(tag, x + 64, 15, Math.max(40, w - pad - x - 64), 12, "muted", "regular", "right");
    }
    diri.draw.rect(0, 44, w, 1, "border");
    return;
  }

  const tabs = [
    { id: "inbox", label: "Inbox" },
    { id: "issues", label: "Issues" },
    { id: "direct", label: "Direct" },
  ];
  if (muted.length > 0) tabs.push({ id: "muted", label: "Muted" });

  for (const t of tabs) {
    const tw = Math.ceil(diri.draw.textMeasure(t.label, 12.5, "regular")) + 20;
    if (diri.ui.tab(`tab:${t.id}`, t.label, x, 9, tw, 26, tab === t.id)) {
      if (tab !== t.id) {
        tab = t.id;
        ensureValidSelection();
      }
    }
    x += tw + 4;
  }

  const refW = 28;
  const refX = w - pad - refW;
  if (diri.ui.button("refresh", "", refX, 9, refW, 26, "ghost", loading)) {
    loadNotifications(false);
  }
  diri.draw.icon(refX + 7, 15, 14, "refresh-cw-01", loading ? "muted" : "secondary");

  const searchW = Math.min(200, refX - x - 12);
  if (searchW >= 100) {
    const inp = diri.ui.input("search", "Filter", refX - searchW - 8, 9, searchW, 26);
    if (inp.changed) {
      query = inp.value;
      ensureValidSelection();
    }
  }

  diri.draw.rect(0, 44, w, 1, "border");
}

function drawList(x, y, w, h, narrow) {
  const list = visibleItems();
  if (loading && items.length === 0) {
    diri.draw.text("Loading notifications…", x + 16, y + 20, w - 32, 13, "muted");
    return;
  }
  if (errorMsg) {
    diri.draw.text(errorMsg, x + 16, y + 20, w - 32, 13, "secondary");
    return;
  }

  // On the Muted tab, show active mute rules at the top so unmuting is one click even with 0 items.
  let listY = y;
  let listH = h;
  if (tab === "muted" && muted.length > 0) {
    let rx = x + 16;
    let ry = y + 10;
    const maxX = x + w - 16;
    for (const rule of muted) {
      const label = `Unmute ${rule}`;
      const bw = Math.ceil(diri.draw.textMeasure(label, 11.5, "regular")) + 20;
      if (rx + bw > maxX && rx > x + 16) {
        rx = x + 16;
        ry += 30;
      }
      if (diri.ui.button(`unmute:${rule}`, label, rx, ry, bw, 24, "outline")) {
        removeMuteRule(rule);
      }
      rx += bw + 6;
    }
    const barEnd = ry + 34;
    diri.draw.rect(x, barEnd, w, 1, "border");
    listY = barEnd + 1;
    listH = Math.max(0, h - (listY - y));
  }

  if (list.length === 0) {
    let empty = "All caught up.";
    if (query.trim()) empty = "No matching notifications.";
    else if (tab === "issues") empty = "No unread issues.";
    else if (tab === "direct") empty = "No direct mentions or review requests.";
    else if (tab === "muted") empty = "No unread notifications in muted repos.";
    diri.draw.text(empty, x + 16, listY + 20, w - 32, 13, "muted");
    return;
  }

  const rowH = 54;
  const contentH = list.length * rowH + 16;
  const top = listY + 8 - diri.ui.scroll(x, listY, w, listH, contentH);
  diri.draw.clipPush(x, listY, w, listH);

  const cur = currentItem();
  for (let i = 0; i < list.length; i++) {
    const n = list[i];
    const ry = top + i * rowH;
    if (ry + rowH < listY || ry > listY + listH) continue;
    const isSel = cur && cur.id === n.id;
    const r = diri.ui.row(`notif:${n.id}`, x + 8, ry, w - 16, rowH - 2, isSel);
    if (r & 1) {
      selectedId = n.id;
      if (narrow) detailOpen = true;
      loadDetail(n);
    }

    diri.draw.rect(x + 18, ry + 15, 7, 7, dotColor(n), 3.5);

    const hovered = Boolean(r & 2);
    const doneW = hovered ? 52 : 0;
    const when = ago(n.updated_at, true);
    const whenW = hovered ? 0 : Math.ceil(diri.draw.textMeasure(when, 11, "tabular")) + 8;
    const titleX = x + 34;
    const rightReserve = Math.max(doneW, whenW);
    const titleW = Math.max(40, w - 34 - rightReserve - 18);

    const title = (n.subject && n.subject.title) || "(untitled)";
    diri.draw.text(title, titleX, ry + 9, titleW, 13, "text", "medium");
    if (hovered) {
      if (diri.ui.button(`rowdone:${n.id}`, "Done", x + w - 16 - doneW, ry + 13, doneW, 24, "secondary")) {
        markDone(n);
      }
    } else {
      diri.draw.text(when, x + w - 16 - whenW, ry + 11, whenW, 11, "muted", "tabular", "right");
    }

    const meta = [repoName(n), typeLabel(n), reasonLabel(n)].filter(Boolean).join(" · ");
    diri.draw.text(meta, titleX, ry + 30, Math.max(40, w - 34 - (hovered ? doneW + 10 : 18)), 11.5, "muted");
  }

  diri.draw.clipPop();
}

function drawDetail(x, y, w, h) {
  const n = currentItem();
  if (!n) {
    if (!loading && !errorMsg) {
      const msg = visibleItems().length === 0 ? "" : "Select a notification.";
      if (msg) diri.draw.text(msg, x + 20, y + 20, w - 40, 13, "muted");
    }
    return;
  }

  const det = detailCache[n.id];
  const pad = 20;
  const innerW = Math.max(120, w - pad * 2);
  const repo = repoName(n);
  const org = orgOf(repo);
  const rule = matchingMuteRule(repo);

  const title = (n.subject && n.subject.title) || "(untitled)";
  const titleLines = wrapLines(title, innerW, 15, "semibold", 3);
  const commentLines =
    det && det.comment && det.comment.body
      ? wrapLines(cleanText(det.comment.body), innerW, 12.5, "regular", 14)
      : [];
  const bodyLines =
    det && det.subject && det.subject.body
      ? wrapLines(cleanText(det.subject.body), innerW, 12.5, "regular", 24)
      : [];

  let estH = 120 + titleLines.length * 22;
  if (commentLines.length) estH += 56 + commentLines.length * 19;
  if (bodyLines.length) estH += 56 + bodyLines.length * 19;
  if (det && det.loading) estH += 36;

  const top = y + 16 - diri.ui.scroll(x, y, w, h, estH);
  diri.draw.clipPush(x, y, w, h);

  let cy = top;
  const lx = x + pad;

  // Wrapped title
  for (const tl of titleLines) {
    diri.draw.text(tl, lx, cy, innerW, 15, "text", "semibold");
    cy += 22;
  }
  cy += 2;

  // Subtitle
  const num = subjectNumber(n, det);
  const stateStr =
    det && det.subject
      ? det.subject.merged
        ? "Merged"
        : det.subject.draft
          ? "Draft"
          : det.subject.state === "closed"
            ? "Closed"
            : det.subject.state === "open"
              ? "Open"
              : ""
      : "";
  const sub = [num ? `${repo} ${num}` : repo, typeLabel(n), stateStr, reasonLabel(n), ago(n.updated_at)]
    .filter(Boolean)
    .join(" · ");
  diri.draw.text(sub, lx, cy, innerW, 12, "muted");
  cy += 24;

  // Action row (wraps cleanly in narrow splits)
  const actions = [];
  if (activeChat) {
    actions.push({ id: `send:${n.id}`, label: "Send to chat", variant: "primary", onClick: () => sendToChat(n) });
  }
  actions.push({ id: `done:${n.id}`, label: "Done", variant: activeChat ? "outline" : "secondary", onClick: () => markDone(n) });
  actions.push({ id: `open:${n.id}`, label: "Open on GitHub", variant: "outline", onClick: () => diri.nav.openUrl(webUrl(n, det)) });
  if (rule) {
    actions.push({ id: `unmute-d:${n.id}`, label: `Unmute ${rule}`, variant: "ghost", onClick: () => removeMuteRule(rule) });
  } else {
    if (repo) {
      actions.push({ id: `muterepo:${n.id}`, label: "Mute repo", variant: "ghost", onClick: () => addMuteRule(repo) });
    }
    if (org) {
      actions.push({ id: `muteorg:${n.id}`, label: `Mute ${org}/*`, variant: "ghost", onClick: () => addMuteRule(`${org}/*`) });
    }
  }

  let bx = lx;
  for (const act of actions) {
    const bw = Math.ceil(diri.draw.textMeasure(act.label, 12.5, act.variant === "primary" ? "medium" : "regular")) + 24;
    if (bx + bw > lx + innerW && bx > lx) {
      bx = lx;
      cy += 34;
    }
    if (diri.ui.button(act.id, act.label, bx, cy, bw, 28, act.variant)) {
      act.onClick();
    }
    bx += bw + 8;
  }
  cy += 38;

  if (notice) {
    diri.draw.text(notice, lx, cy, innerW, 12, "secondary");
    cy += 22;
  }

  if (det && det.loading) {
    diri.ui.divider(lx, cy, innerW);
    cy += 16;
    diri.draw.text("Loading details…", lx, cy, innerW, 12, "muted");
    cy += 24;
  } else if (det && det.err) {
    diri.ui.divider(lx, cy, innerW);
    cy += 16;
    diri.draw.text(det.err, lx, cy, innerW, 12, "muted");
    cy += 24;
  }

  // Latest comment
  if (commentLines.length > 0) {
    diri.ui.divider(lx, cy, innerW);
    cy += 14;
    const who = (det.comment.user && det.comment.user.login) || "comment";
    const when = ago(det.comment.updated_at || det.comment.created_at);
    diri.draw.text("Latest comment", lx, cy, 140, 12.5, "text", "medium");
    diri.draw.text(when ? `${who} · ${when}` : who, lx + 120, cy, innerW - 120, 12, "muted", "regular", "right");
    cy += 24;
    for (const line of commentLines) {
      if (line) diri.draw.text(line, lx, cy, innerW, 12.5, "text");
      cy += line ? 19 : 10;
    }
    cy += 12;
  }

  // Issue / PR description
  if (bodyLines.length > 0) {
    diri.ui.divider(lx, cy, innerW);
    cy += 14;
    const who = (det.subject.user && det.subject.user.login) || "";
    const when = ago(det.subject.created_at);
    diri.draw.text(typeLabel(n) === "PR" ? "Pull request" : "Description", lx, cy, 140, 12.5, "text", "medium");
    if (who) {
      diri.draw.text(when ? `${who} · ${when}` : who, lx + 120, cy, innerW - 120, 12, "muted", "regular", "right");
    }
    cy += 24;
    for (const line of bodyLines) {
      if (line) diri.draw.text(line, lx, cy, innerW, 12.5, "secondary");
      cy += line ? 19 : 10;
    }
    cy += 12;
  }

  diri.draw.clipPop();
}

globalThis.plugin = {
  async init() {
    await loadMuted();
    diri.on("shown", () => loadNotifications(true));
    diri.on("threads", () => refreshChat());
    setInterval(() => {
      if (!loading) loadNotifications(true);
    }, 60000);
    await loadNotifications(false);
  },

  render(view) {
    const { w, h } = view;
    drawHeader(w);
    const bodyY = 45;
    const bodyH = Math.max(0, h - bodyY);
    const narrow = w < 640;

    if (narrow) {
      if (detailOpen) drawDetail(0, bodyY, w, bodyH);
      else drawList(0, bodyY, w, bodyH, true);
      return;
    }

    const listW = Math.round(Math.min(430, Math.max(270, w * 0.44)));
    drawList(0, bodyY, listW, bodyH, false);
    diri.draw.rect(listW, bodyY, 1, bodyH, "border");
    drawDetail(listW + 1, bodyY, w - listW - 1, bodyH);
  },

  key(ev) {
    const list = visibleItems();
    if (ev.key === "Escape" && detailOpen) {
      detailOpen = false;
      return;
    }
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      if (!list.length) return;
      const idx = Math.max(0, list.findIndex((n) => n.id === selectedId));
      const next = ev.key === "ArrowDown" ? Math.min(list.length - 1, idx + 1) : Math.max(0, idx - 1);
      selectedId = list[next].id;
      loadDetail(list[next]);
    } else if (ev.key === "Enter" && selectedId) {
      const cur = currentItem();
      if (cur) {
        detailOpen = true;
        loadDetail(cur);
      }
    } else if (ev.key === "Backspace" || ev.key === "Delete") {
      const cur = currentItem();
      if (cur) markDone(cur);
    }
  },

  paneContext() {
    const n = currentItem();
    if (!n) return "";
    const det = detailCache[n.id];
    const repo = repoName(n);
    const num = subjectNumber(n, det);
    const title = (n.subject && n.subject.title) || "(untitled)";
    const lines = [
      `GitHub ${typeLabel(n)} ${repo}${num ? ` ${num}` : ""}: ${title}`,
      `Reason: ${reasonLabel(n)} · ${webUrl(n, det)}`,
    ];
    if (det && det.comment && det.comment.body) {
      const who = (det.comment.user && det.comment.user.login) || "commenter";
      lines.push(`Latest comment (${who}): ${cleanText(det.comment.body).replace(/\s+/g, " ").slice(0, 260)}`);
    } else if (det && det.subject && det.subject.body) {
      lines.push(`Body: ${cleanText(det.subject.body).replace(/\s+/g, " ").slice(0, 260)}`);
    }
    return lines.join("\n");
  },
};
