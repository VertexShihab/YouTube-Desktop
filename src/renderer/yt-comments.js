// Comments panel for the watch page: the first page by the watch page's
// continuation token, replies, and "Load more".

import { escapeHtml } from "./yt-state.js";
import { icon } from "./icons.js";

/** One comment in AniFam's comment look (.cmt-item, styles.css). */
export function renderComment(comment) {
  const c = comment || {};
  const avatar = Array.isArray(c.authorThumbnails) && c.authorThumbnails.length ? c.authorThumbnails[0].url : "";
  const replies = Array.isArray(c.replies) ? c.replies : [];
  const repliesHtml = replies.length
    ? `<div class="cmt-replies">${replies.map((r) => renderComment({ ...r, isReply: true })).join("")}</div>`
    : "";
  const repliesBtn =
    c.repliesContinuation && c.replyCount
      ? `<button type="button" class="cmt-viewreplies yt-replies-more" data-replies-token="${escapeHtml(c.repliesContinuation)}">View ${escapeHtml(String(c.replyCount))} replies</button>`
      : c.repliesContinuation
      ? `<button type="button" class="cmt-viewreplies yt-replies-more" data-replies-token="${escapeHtml(c.repliesContinuation)}">View replies</button>`
      : "";
  const initial = (c.author || "?").replace(/^@/, "").trim().charAt(0).toUpperCase() || "?";
  return (
    `<div class="cmt-item${c.isReply ? " reply" : ""}">` +
    (avatar
      ? `<img class="cmt-avatar" src="${escapeHtml(avatar)}" alt="" loading="lazy" />`
      : `<span class="cmt-avatar fallback">${escapeHtml(initial)}</span>`) +
    `<div class="cmt-main">` +
    `<div class="cmt-head"><strong class="cmt-name">${escapeHtml(c.author || "")}</strong>` +
    (c.isOwner ? `<span class="cmt-rank">Owner</span>` : "") +
    (c.isPinned ? `<span class="cmt-pin">PINNED</span>` : "") +
    `<span class="cmt-time">${escapeHtml(c.publishedTime || "")}</span></div>` +
    `<div class="cmt-body">${escapeHtml(c.text || "")}</div>` +
    `<div class="cmt-acts">` +
    (c.id && !c.isReply
      ? `<button type="button" class="cmt-act yt-like-comment" data-comment-id="${escapeHtml(c.id)}">${icon("thumbUp", 14)}<span>${escapeHtml(c.likeCount || "Like")}</span></button>`
      : c.likeCount
      ? `<span class="cmt-act">${icon("thumbUp", 14)}<span>${escapeHtml(c.likeCount)}</span></span>`
      : "") +
    `</div>` +
    repliesBtn +
    repliesHtml +
    `</div></div>`
  );
}

/** Renders a comments page (list + "Load more"). */
export function renderCommentsPage(page) {
  const p = page || {};
  const comments = Array.isArray(p.comments) ? p.comments : [];
  const list = comments.map((c) => renderComment(c)).join("");
  const more = p.continuation ? `<button class="yt-more" id="yt-comments-more" data-token="${escapeHtml(p.continuation)}">Load more comments</button>` : "";
  return `<div class="cmt yt-comments">${p.commentCount ? `<div class="cmt-topbar"><strong>${escapeHtml(p.commentCount)}</strong></div>` : ""}${list}${more ? `<div class="cmt-footer">${more}</div>` : ""}</div>`;
}

/** Mounts the comments panel into `root`, loading pages by continuation. */
export async function mountComments(root, continuation, deps = {}) {
  const api = deps.youtube || window.youtube;
  if (!continuation) {
    root.innerHTML = `<div class="cmt"><div class="cmt-empty">Comments are turned off.</div></div>`;
    return;
  }
  root.innerHTML = `<div class="cmt"><div class="cmt-loading"><span class="spinner"></span>Loading comments…</div></div>`;
  try {
    const page = await api.comments(continuation);
    root.innerHTML = renderCommentsPage(page);
    wireComments(root, deps);
  } catch (e) {
    root.innerHTML = `<div class="yt-comments"><div class="yt-error">${escapeHtml(e && e.message ? e.message : String(e))}</div></div>`;
  }
}

/** Wires "load more" and replies buttons inside `root`. */
export function wireComments(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.querySelectorAll(".yt-replies-more").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const token = btn.getAttribute("data-replies-token");
      if (!token) return;
      btn.disabled = true;
      btn.textContent = "Loading…";
      try {
        const page = await api.replies(token);
        const html = (page.comments || []).map((c) => renderComment({ ...c, isReply: true })).join("");
        const holder = document.createElement("div");
        holder.className = "cmt-replies";
        holder.innerHTML = html;
        btn.replaceWith(holder);
      } catch (e) {
        btn.disabled = false;
        btn.textContent = "Try again";
      }
    });
  });
  root.querySelectorAll(".yt-like-comment").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-comment-id");
      if (!id) return;
      btn.disabled = true;
      try {
        await api.action({ kind: "like", commentId: id });
        btn.classList.add("on");
      } catch {
        btn.disabled = false;
      }
    });
  });
  const more = root.querySelector("#yt-comments-more");
  if (more) {
    more.addEventListener("click", async () => {
      const list = root.querySelector(".yt-comments");
      more.disabled = true;
      more.textContent = "Loading…";
      try {
        const next = more.getAttribute("data-token") || (deps.nextToken && deps.nextToken());
        if (!next) {
          more.remove();
          return;
        }
        const page = await api.comments(next);
        const tmp = document.createElement("div");
        tmp.innerHTML = (page.comments || []).map((c) => renderComment(c)).join("");
        while (tmp.firstChild) list.insertBefore(tmp.firstChild, more);
        if (page.continuation) {
          more.setAttribute("data-token", page.continuation);
          more.disabled = false;
          more.textContent = "Load more comments";
        } else {
          more.remove();
        }
      } catch {
        more.disabled = false;
        more.textContent = "Try again";
      }
    });
  }
}
