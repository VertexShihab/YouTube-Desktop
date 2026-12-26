// Comments panel for the watch page: the first page by the watch
// page's continuation token, replies, "Load more", plus (Feature
// 10) a post box when signed in, Top/Newest sort, and a working
// like button.
//
// Backend contract (defensive; the comment commands are landing
// backend-side): post via api.postComment({videoId, text}) or
// api.action({kind:"postComment", videoId, text}); sort via a
// per-sort continuation (deps.sortContinuations) or
// api.comments(continuation, sort); like via api.likeComment(id) or
// api.action({kind:"likeComment", commentId, videoId}) — the old
// {kind:"like", commentId} payload was wrong (the backend's "like"
// action needs a videoId and likes the video). Anything the
// backend cannot do yet is said in a toast, never faked.

import { escapeHtml, state } from "./yt-state.js";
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
    `<div class="cmt-item${c.isReply ? " reply" : ""}"${c.id ? ` data-comment-id="${escapeHtml(c.id)}"` : ""}>` +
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
    (c.id
      ? `<button type="button" class="cmt-act yt-like-comment${c.isLiked ? " on" : ""}" data-comment-id="${escapeHtml(c.id)}" aria-pressed="${!!c.isLiked}" title="Like comment">${icon("thumbUp", 14)}<span>${escapeHtml(c.likeCount || "Like")}</span></button>`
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

/** Top / Newest sort toggle (AniFam .cmt-sort pills). */
export function renderSortToggle(sort) {
  const btn = (key, label) =>
    `<button type="button" class="cmt-sort yt-comment-sort${sort === key ? " on" : ""}" data-sort="${key}" aria-pressed="${sort === key}">${label}</button>`;
  return `<span class="yt-comment-sorts" role="group" aria-label="Sort comments">${btn("top", "Top")}${btn("newest", "Newest")}</span>`;
}

/** The post box (signed in) in AniFam's composer look. */
export function renderComposer(account) {
  const name = account?.name || account?.handle || "";
  const photo = account?.photo || "";
  const initial = (name || "?").replace(/^@/, "").trim().charAt(0).toUpperCase() || "?";
  return (
    `<div class="cmt-composer yt-comment-composer">` +
    (photo
      ? `<img class="cmt-avatar" src="${escapeHtml(photo)}" alt="" loading="lazy" />`
      : `<span class="cmt-avatar fallback">${escapeHtml(initial)}</span>`) +
    `<div class="cmt-compose-main">` +
    `<textarea class="cmt-input yt-comment-input" rows="1" maxlength="10000" placeholder="Add a comment…" aria-label="Add a comment"></textarea>` +
    `<div class="cmt-tools yt-comment-tools" hidden>` +
    `<span class="grow"></span>` +
    `<button type="button" class="wp-pill yt-comment-cancel">Cancel</button>` +
    `<button type="button" class="wp-pill on yt-comment-post" disabled>Comment</button>` +
    `</div></div></div>`
  );
}

/** The action payloads for comment like/unlike (fixed shape). */
export function commentLikePayload(commentId, videoId, liked) {
  return {
    kind: liked ? "unlikeComment" : "likeComment",
    commentId,
    ...(videoId ? { videoId } : {}),
  };
}

/**
 * How a sort can be served: a dedicated continuation token for it,
 * or an api.comments that takes a sort argument (arity >= 2). The
 * current bridge takes one argument, so without a token the sort
 * is honestly unavailable instead of repainting the same page.
 */
export function sortPlan(api, sortContinuations, sort, fallbackContinuation) {
  const token = sortContinuations && sortContinuations[sort];
  if (token) return { ok: true, continuation: token, passSort: false };
  if (api && typeof api.comments === "function" && api.comments.length >= 2 && fallbackContinuation) {
    return { ok: true, continuation: fallbackContinuation, passSort: true };
  }
  if (sort === "top" && fallbackContinuation) {
    return { ok: true, continuation: fallbackContinuation, passSort: false };
  }
  return { ok: false, continuation: null, passSort: false };
}

async function postCommentVia(api, videoId, text) {
  if (typeof api.postComment === "function") return api.postComment({ videoId, text });
  if (typeof api.commentPost === "function") return api.commentPost(videoId, text);
  if (typeof api.createComment === "function") return api.createComment({ videoId, text });
  if (typeof api.action === "function") return api.action({ kind: "postComment", videoId, text });
  throw new Error("Posting comments is not available in this build yet");
}

async function likeCommentVia(api, commentId, videoId, liked) {
  if (!liked && typeof api.likeComment === "function") return api.likeComment(commentId);
  if (liked && typeof api.unlikeComment === "function") return api.unlikeComment(commentId);
  if (typeof api.action === "function") return api.action(commentLikePayload(commentId, videoId, liked));
  throw new Error("Liking comments is not available in this build yet");
}

/**
 * Mounts the comments panel into `root`, loading pages by
 * continuation. deps: { youtube, videoId, signedIn, account,
 * toast(msg), sortContinuations: {top, newest}, commentCount }
 */
export async function mountComments(root, continuation, deps = {}) {
  const api = deps.youtube || window.youtube;
  const toast = deps.toast || (() => {});
  let signedIn = deps.signedIn;
  if (signedIn == null) signedIn = !!state.signedIn;
  if (!signedIn && api && typeof api.status === "function" && deps.signedIn == null && !state.signedIn) {
    try { signedIn = !!(await api.status())?.signedIn; } catch { /* stay signed out */ }
  }
  const account = deps.account || state.account || null;
  let sort = deps.initialSort === "newest" ? "newest" : "top";
  const sortContinuations = deps.sortContinuations || {};
  if (!sortContinuations.top && continuation) sortContinuations.top = continuation;

  if (!continuation && !sortContinuations.newest) {
    root.innerHTML = `<div class="cmt"><div class="cmt-empty">Comments are turned off.</div></div>`;
    return;
  }

  root.innerHTML =
    `<div class="cmt yt-comments-panel">` +
    `<div class="cmt-topbar yt-comments-topbar">` +
    `<strong class="yt-comments-count">${escapeHtml(deps.commentCount || "Comments")}</strong>` +
    `<span class="grow"></span>${renderSortToggle(sort)}</div>` +
    (signedIn
      ? renderComposer(account)
      : `<div class="cmt-signin yt-comment-signin"><span>Sign in to comment</span></div>`) +
    `<div class="yt-comments-list"><div class="cmt-loading"><span class="spinner"></span>Loading comments…</div></div>` +
    `</div>`;

  const listEl = root.querySelector(".yt-comments-list");
  const paintSort = () => {
    root.querySelectorAll(".yt-comment-sort").forEach((b) => {
      const on = b.dataset.sort === sort;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    });
  };

  async function loadPage(plan) {
    listEl.innerHTML = `<div class="cmt-loading"><span class="spinner"></span>Loading comments…</div>`;
    const page = plan.passSort
      ? await api.comments(plan.continuation, sort)
      : await api.comments(plan.continuation);
    if (page && page.commentCount) {
      const count = root.querySelector(".yt-comments-count");
      if (count) count.textContent = page.commentCount;
    }
    // A backend that returns per-sort continuations teaches us both.
    if (page?.sortContinuations) Object.assign(sortContinuations, page.sortContinuations);
    if (page?.continuation && !sortContinuations[sort]) sortContinuations[sort] = plan.continuation;
    const comments = Array.isArray(page?.comments) ? page.comments : [];
    listEl.innerHTML =
      comments.map((c) => renderComment(c)).join("") +
      (page?.continuation
        ? `<div class="cmt-footer"><button class="yt-more" id="yt-comments-more" data-token="${escapeHtml(page.continuation)}">Load more comments</button></div>`
        : comments.length ? "" : `<div class="cmt-empty">No comments yet.</div>`);
    return page;
  }

  try {
    await loadPage(sortPlan(api, sortContinuations, sort, continuation));
  } catch (e) {
    listEl.innerHTML = `<div class="yt-error">${escapeHtml(e && e.message ? e.message : String(e))}</div>`;
  }

  // Composer behaviour.
  const input = root.querySelector(".yt-comment-input");
  const tools = root.querySelector(".yt-comment-tools");
  const postBtn = root.querySelector(".yt-comment-post");
  const cancelBtn = root.querySelector(".yt-comment-cancel");
  if (input && tools && postBtn) {
    const syncComposer = () => {
      tools.hidden = !input.value.trim() && document.activeElement !== input;
      postBtn.disabled = !input.value.trim();
      input.rows = input.value.includes("\n") ? Math.min(6, input.value.split("\n").length + 1) : 1;
    };
    input.addEventListener("focus", syncComposer);
    input.addEventListener("input", syncComposer);
    cancelBtn?.addEventListener("click", () => {
      input.value = "";
      tools.hidden = true;
      postBtn.disabled = true;
      input.blur();
    });
    postBtn.addEventListener("click", async () => {
      const text = input.value.trim();
      if (!text) return;
      postBtn.disabled = true;
      postBtn.textContent = "Posting…";
      try {
        const result = await postCommentVia(api, deps.videoId, text);
        const posted = result && typeof result === "object" && (result.text || result.id)
          ? result
          : {
              id: result?.commentId || "",
              author: account?.handle || account?.name || "You",
              authorThumbnails: account?.photo ? [{ url: account.photo }] : [],
              text,
              publishedTime: "just now",
              likeCount: "",
            };
        const holder = document.createElement("div");
        holder.innerHTML = renderComment(posted);
        const empty = listEl.querySelector(".cmt-empty");
        if (empty) empty.remove();
        listEl.prepend(holder.firstChild);
        input.value = "";
        tools.hidden = true;
        toast("Comment posted");
      } catch (e) {
        toast(`Could not post comment: ${e && e.message ? e.message : String(e)}`);
      } finally {
        postBtn.textContent = "Comment";
        postBtn.disabled = !input.value.trim();
      }
    });
  }

  // One delegated handler for sort / like / replies / load more, so
  // repaints never need rewiring.
  root.addEventListener("click", async (e) => {
    const sortBtn = e.target.closest?.(".yt-comment-sort");
    if (sortBtn) {
      const next = sortBtn.dataset.sort;
      if (next === sort) return;
      const plan = sortPlan(api, sortContinuations, next, continuation);
      if (!plan.ok) {
        toast("Newest sort is not available from the backend yet");
        return;
      }
      const prev = sort;
      sort = next;
      paintSort();
      try {
        await loadPage(plan);
      } catch (err) {
        sort = prev;
        paintSort();
        toast(`Could not load ${next === "newest" ? "newest" : "top"} comments: ${err && err.message ? err.message : String(err)}`);
      }
      return;
    }
    const likeBtn = e.target.closest?.(".yt-like-comment");
    if (likeBtn) {
      const id = likeBtn.getAttribute("data-comment-id");
      if (!id || likeBtn.disabled) return;
      const liked = likeBtn.classList.contains("on");
      likeBtn.disabled = true;
      try {
        await likeCommentVia(api, id, deps.videoId, liked);
        likeBtn.classList.toggle("on", !liked);
        likeBtn.setAttribute("aria-pressed", String(!liked));
      } catch (err) {
        toast(signedIn
          ? `Could not ${liked ? "unlike" : "like"} comment: ${err && err.message ? err.message : String(err)}`
          : "Sign in to like comments");
      } finally {
        likeBtn.disabled = false;
      }
      return;
    }
    const repliesBtn = e.target.closest?.(".yt-replies-more");
    if (repliesBtn) {
      const token = repliesBtn.getAttribute("data-replies-token");
      if (!token || repliesBtn.disabled) return;
      repliesBtn.disabled = true;
      repliesBtn.textContent = "Loading…";
      try {
        const page = await api.replies(token);
        const holder = document.createElement("div");
        holder.className = "cmt-replies";
        holder.innerHTML = (page.comments || []).map((c) => renderComment({ ...c, isReply: true })).join("");
        repliesBtn.replaceWith(holder);
      } catch {
        repliesBtn.disabled = false;
        repliesBtn.textContent = "Try again";
      }
      return;
    }
    const more = e.target.closest?.("#yt-comments-more");
    if (more) {
      const next = more.getAttribute("data-token");
      if (!next || more.disabled) return;
      more.disabled = true;
      more.textContent = "Loading…";
      try {
        const page = await api.comments(next);
        const tmp = document.createElement("div");
        tmp.innerHTML = (page.comments || []).map((c) => renderComment(c)).join("");
        const footer = more.closest(".cmt-footer") || more;
        while (tmp.firstChild) listEl.insertBefore(tmp.firstChild, footer);
        if (page.continuation) {
          more.setAttribute("data-token", page.continuation);
          more.disabled = false;
          more.textContent = "Load more comments";
        } else {
          footer.remove();
        }
      } catch {
        more.disabled = false;
        more.textContent = "Try again";
      }
    }
  });
}

/** Back-compat: older callers wired a static page; delegation in
 *  mountComments covers it now, so this is a no-op. */
export function wireComments() {}
