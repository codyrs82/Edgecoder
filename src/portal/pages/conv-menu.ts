// Copyright (c) 2025 EdgeCoder
// SPDX-License-Identifier: BUSL-1.1

/**
 * The chat sidebar's row menu (right-click a row or press its ⋯ button): Rename inline, Archive /
 * Restore, Delete. Plain browser JS the chat page includes in its nonce'd script; it uses that
 * script's globals (conversations, activeConvId, showArchived, api, showToast, selectConversation,
 * renderConversations, renderMessages, deleteConversation) and the shell's setPageTitle. The styles live in layout.ts (.conv-menu).
 * Split from chat.ts to keep it under the portal's 1,000-line limit.
 */
export const CONV_MENU_JS = `
    // A chat left the shown list (deleted, archived or restored): if it was open, open the next one.
    async function dropFromList(convId) {
      conversations = conversations.filter(function(c) { return c.conversationId !== convId; });
      if (activeConvId !== convId) { renderConversations(); return; }
      if (conversations.length > 0) { await selectConversation(conversations[0].conversationId); return; }
      activeConvId = null;
      setPageTitle("Chat", "");
      renderMessages([]);
      renderConversations();
    }

    async function setArchived(convId, archived) {
      try {
        await api("/portal/api/conversations/" + convId, { method: "PATCH", body: JSON.stringify({ archived: archived }) });
        await dropFromList(convId);
        showToast(archived ? "Chat archived" : "Chat restored");
      } catch (err) {
        showToast("Could not " + (archived ? "archive" : "restore") + " chat: " + String(err.message || err), true);
      }
    }

    // Inline rename in the sidebar row: Enter or leaving the field saves, Escape cancels.
    function startRename(convId) {
      var row = findConvRow(convId);
      var span = row && row.querySelector(".conv-title");
      if (!span) return;
      var conv = conversations.find(function(c) { return c.conversationId === convId; });
      var old = (conv && conv.title) || "New chat";
      var input = document.createElement("input");
      input.className = "conv-rename-input";
      input.maxLength = 200;
      input.value = old;
      input.setAttribute("aria-label", "Chat name");
      span.replaceWith(input);
      input.focus();
      input.select();
      var done = false;
      async function finish(save) {
        if (done) return;
        done = true;
        var title = input.value.trim();
        if (save && title && title !== old) {
          try {
            await api("/portal/api/conversations/" + convId, { method: "PATCH", body: JSON.stringify({ title: title }) });
            if (conv) conv.title = title;
            if (convId === activeConvId) setPageTitle(title, "");
          } catch (err) {
            showToast("Could not rename chat: " + String(err.message || err), true);
          }
        }
        renderConversations();
      }
      input.addEventListener("keydown", function(e) {
        if (e.key === "Enter") { e.preventDefault(); finish(true); }
        else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
      });
      input.addEventListener("blur", function() { finish(true); });
    }

    function findConvRow(convId) {
      var rows = document.querySelectorAll("#convList .conv-item");
      for (var i = 0; i < rows.length; i++) if (rows[i].dataset.id === convId) return rows[i];
      return null;
    }

    // Chat row menu: right-click a row or press its ⋯ button. Rename / Archive (Restore) / Delete.
    var convMenu = document.createElement("div");
    convMenu.className = "conv-menu";
    convMenu.setAttribute("role", "menu");
    convMenu.hidden = true;
    document.body.appendChild(convMenu);
    var convMenuFor = null;

    function closeConvMenu(refocus) {
      if (convMenu.hidden) return;
      convMenu.hidden = true;
      var row = convMenuFor && findConvRow(convMenuFor);
      if (row) {
        row.classList.remove("menu-open");
        if (refocus) { var b = row.querySelector(".conv-more"); if (b) b.focus(); }
      }
      convMenuFor = null;
    }

    function openConvMenu(convId, x, y) {
      closeConvMenu(false);
      convMenuFor = convId;
      convMenu.innerHTML =
        '<button type="button" role="menuitem" data-act="rename">Rename</button>' +
        '<button type="button" role="menuitem" data-act="' + (showArchived ? "restore" : "archive") + '">' + (showArchived ? "Restore" : "Archive") + "</button>" +
        "<hr>" +
        '<button type="button" role="menuitem" class="danger" data-act="delete">Delete</button>';
      convMenu.hidden = false;
      var row = findConvRow(convId);
      if (row) row.classList.add("menu-open");
      // Keep it on screen.
      var w = convMenu.offsetWidth, h = convMenu.offsetHeight;
      convMenu.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + "px";
      convMenu.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + "px";
      var first = convMenu.querySelector("button");
      if (first) first.focus();
    }

    convMenu.addEventListener("click", function(e) {
      var btn = e.target.closest("button[data-act]");
      if (!btn || !convMenuFor) return;
      var id = convMenuFor, act = btn.dataset.act;
      closeConvMenu(false);
      if (act === "rename") startRename(id);
      else if (act === "archive") setArchived(id, true);
      else if (act === "restore") setArchived(id, false);
      else if (act === "delete") deleteConversation(id);
    });

    convMenu.addEventListener("keydown", function(e) {
      var items = Array.prototype.slice.call(convMenu.querySelectorAll("button[role=menuitem]"));
      var i = items.indexOf(document.activeElement);
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeConvMenu(true); }
      else if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
      else if (e.key === "Tab") { closeConvMenu(false); }
    });

    document.addEventListener("mousedown", function(e) {
      if (!convMenu.hidden && !convMenu.contains(e.target) && !(e.target.closest && e.target.closest(".conv-more"))) closeConvMenu(false);
    });
    window.addEventListener("resize", function() { closeConvMenu(false); });
    document.getElementById("convList").addEventListener("scroll", function() { closeConvMenu(false); });

    document.getElementById("convList").addEventListener("contextmenu", function(e) {
      var item = e.target.closest(".conv-item");
      if (!item || !item.dataset.id || e.target.closest(".conv-rename-input")) return;
      e.preventDefault();
      openConvMenu(item.dataset.id, e.clientX, e.clientY);
    });

    document.getElementById("convList").addEventListener("click", function(e) {
      if (e.target.closest("#convArchiveToggle")) {
        showArchived = !showArchived;
        closeConvMenu(false);
        loadConversations();
        return;
      }
      if (e.target.closest(".conv-rename-input")) return;
      var more = e.target.closest(".conv-more");
      if (more && more.dataset.menuId) {
        e.stopPropagation();
        if (!convMenu.hidden && convMenuFor === more.dataset.menuId) { closeConvMenu(false); return; }
        var r = more.getBoundingClientRect();
        openConvMenu(more.dataset.menuId, r.left, r.bottom + 2);
        return;
      }
      var item = e.target.closest(".conv-item");
      if (item && item.dataset.id) {
        selectConversation(item.dataset.id);
      }
    });
`;
