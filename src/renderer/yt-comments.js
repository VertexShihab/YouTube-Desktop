// Comments panel for the watch page: the first page by the watch page's
// continuation token, replies, and "Load more".

import { escapeHtml } from "./yt-state.js";

/** One comment (with its replies and a button to load more replies). */
export function renderComment(comment) {
  const c = comment || {};
  const avatar = Array.isArray(c.authorThumbnails) && c.authorThumbnails.length ? c.authorThumbnails[0].url : "";
  const replies = Array.isArray(c.replies) ? c.replies : [];
  const repliesHtml = replies.length
    ? `<div class="yt-replies">${replies.map((r) => renderComment(r, true)).join("")}</div>`
    : "";
  const repliesBtn =
    c.repliesContinuation && c.replyCount
      ? `<button class="yt-replies-more" data-replies-token="${escapeHtml(c.repliesContinuation)}">View ${escapeHtml(String(c.replyCount))} replies</button>`
      : c.repliesContinuation
      ? `<button class="yt-replies-more" data-replies-token="${escapeHtml(c.repliesContinuation)}">View replies</button>`
      : "";
  return (
    `<div class="yt-comment${c.isPinned ? " pinned" : ""}${c.isOwner ? " owner" : ""}">` +
    `<div class="yt-comment-avatar">${avatar ? `<img src="${escapeHtml(avatar)}" alt="" loading="lazy" />` : ""}</div>` +
    `<div class="yt-comment-body">` +
    `<div class="yt-comment-head"><strong>${escapeHtml(c.author || "")}</strong>` +
    (c.isOwner ? `<span class="yt-badge">Owner</span>` : "") +
    (c.isPinned ? `<span class="yt-badge">Pinned</span>` : "") +
    `<span class="yt-comment-time">${escapeHtml(c.publishedTime || "")}</span></div>` +
    `<div class="yt-comment-text">${escapeHtml(c.text || "")}</div>` +
    `<div class="yt-comment-actions">` +
    (c.likeCount ? `<span class="yt-comment-likes">${escapeHtml(c.likeCount)} likes</span>` : "") +
    (c.id && !c.isReply ? `<button class="yt-like-comment" data-comment-id="${escapeHtml(c.id)}">Like</button>` : "") +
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
  return `<div class="yt-comments">${p.commentCount ? `<h3 class="yt-comments-count">${escapeHtml(p.commentCount)}</h3>` : ""}${list}${more}</div>`;
}

/** Mounts the comments panel into `root`, loading pages by continuation. */
export async function mountComments(root, continuation, deps = {}) {
  const api = deps.youtube || window.youtube;
  if (!continuation) {
    root.innerHTML = `<div class="yt-comments"><div class="yt-comments-count">Comments are turned off.</div></div>`;
    return;
  }
  root.innerHTML = `<div class="yt-comments"><div class="loader">Loading comments…</div></div>`;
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
        holder.className = "yt-replies";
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
        btn.textContent = "Liked";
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
