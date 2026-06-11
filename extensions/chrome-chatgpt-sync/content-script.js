(() => {
  const PARSER_VERSION = "chrome-extension-v1";
  const LIST_PAGE_SIZE = 100;

  function isChatGptHost() {
    const host = window.location.hostname.toLowerCase();
    return host === "chatgpt.com" || host === "chat.openai.com" || host.endsWith(".chatgpt.com");
  }

  function timestampToUnix(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value > 100000000000 ? Math.floor(value / 1000) : Math.floor(value);
    }
    if (typeof value === "string" && value.trim()) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) {
        return numeric > 100000000000 ? Math.floor(numeric / 1000) : Math.floor(numeric);
      }
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
    }
    return 0;
  }

  function isoFromUnix(value) {
    return value ? new Date(value * 1000).toISOString() : new Date().toISOString();
  }

  function extractText(content) {
    if (!content) return "";
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
      return content.map(extractText).filter(Boolean).join("\n").trim();
    }
    if (typeof content === "object") {
      const parts = Array.isArray(content.parts) ? content.parts : [];
      const text = typeof content.text === "string" ? content.text : "";
      const nested = [content.content, ...parts].map(extractText).filter(Boolean);
      return [text, ...nested].filter(Boolean).join("\n").trim();
    }
    return "";
  }

  function roleFromAuthor(author) {
    const role = typeof author === "string" ? author : author?.role;
    return role === "assistant" || role === "system" ? role : "user";
  }

  function currentConversationId() {
    const match = window.location.pathname.match(/\/c\/([a-zA-Z0-9-]+)/);
    return match ? match[1] : null;
  }

  function isConversationId(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ""));
  }

  function currentConversationTitle() {
    const fromSidebar = Array.from(document.querySelectorAll('a[href*="/c/"]')).find((anchor) => {
      const href = anchor.getAttribute("href") || "";
      return currentConversationId() && href.includes(`/c/${currentConversationId()}`);
    });
    const title = (fromSidebar?.innerText || document.querySelector("h1")?.textContent || document.title || "")
      .replace(/\s*[-–]\s*ChatGPT\s*$/i, "")
      .trim();
    return title || "ChatGPT conversation";
  }

  function extractVisibleMessagesFromDom() {
    return Array.from(document.querySelectorAll("[data-message-author-role]"))
      .map((node) => {
        const roleRaw = node.getAttribute("data-message-author-role") || "user";
        const role = roleRaw === "assistant" || roleRaw === "system" ? roleRaw : "user";
        const content = (node.innerText || "").trim();
        return { role, content, created_at: null };
      })
      .filter((message) => message.content.length > 0);
  }

  function itemsFromListPayload(data) {
    if (Array.isArray(data?.items)) return data.items;
    if (Array.isArray(data?.conversations)) return data.conversations;
    if (Array.isArray(data?.data)) return data.data;
    if (Array.isArray(data)) return data;
    const arrays = [];
    const seen = new Set();
    const visit = (value, path, depth) => {
      if (!value || typeof value !== "object" || seen.has(value) || depth > 5) return;
      seen.add(value);
      if (Array.isArray(value)) {
        const conversationLikeCount = value.filter((item) => normalizeSummary(item, path)).length;
        if (conversationLikeCount > 0) {
          arrays.push({ path, value, conversationLikeCount });
        }
        return;
      }
      for (const [key, child] of Object.entries(value)) {
        visit(child, path ? `${path}.${key}` : key, depth + 1);
      }
    };
    visit(data, "", 0);
    arrays.sort((a, b) => b.conversationLikeCount - a.conversationLikeCount);
    if (arrays[0]) return arrays[0].value;
    return [];
  }

  function payloadShape(data) {
    if (Array.isArray(data)) return "array";
    if (!data || typeof data !== "object") return typeof data;
    return Object.keys(data).slice(0, 12).join(",") || "object-no-keys";
  }

  function normalizeSummary(item, source) {
    if (!item || typeof item !== "object") return null;
    const id = item.id || item.conversation_id || item.conversationId;
    if (!isConversationId(id)) return null;
    return {
      id,
      title: item.title || item.name || "ChatGPT conversation",
      create_time: item.create_time || item.created_at || item.createdAt || 0,
      update_time: item.update_time || item.updated_at || item.updatedAt || item.create_time || 0,
      source
    };
  }

  function dedupeSummaries(summaries) {
    const seen = new Set();
    return summaries.filter((summary) => {
      if (!summary?.id || seen.has(summary.id)) return false;
      seen.add(summary.id);
      return true;
    });
  }

  async function fetchJson(url) {
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) {
      return { ok: false, status: response.status, data: null };
    }
    return { ok: true, status: response.status, data: await response.json() };
  }

  async function listFromBackendApi() {
    const summaries = [];
    let offset = 0;
    let endpoint = "backend-api/conversations?offset&limit&order";
    let shape = "unknown";

    while (true) {
      const url = `${window.location.origin}/backend-api/conversations?offset=${offset}&limit=${LIST_PAGE_SIZE}&order=updated`;
      const result = await fetchJson(url);
      if (!result.ok) {
        return { summaries, endpoint, ok: false, status: result.status, shape };
      }
      shape = payloadShape(result.data);
      const items = itemsFromListPayload(result.data);
      if (!items.length) break;
      summaries.push(...items.map((item) => normalizeSummary(item, endpoint)).filter(Boolean));
      if (items.length < LIST_PAGE_SIZE) break;
      offset += LIST_PAGE_SIZE;
    }

    if (!summaries.length) {
      const endpointWithoutOffset = "backend-api/conversations?limit";
      const result = await fetchJson(`${window.location.origin}/backend-api/conversations?limit=${LIST_PAGE_SIZE}`);
      if (result.ok) {
        shape = payloadShape(result.data);
        const items = itemsFromListPayload(result.data);
        if (items.length) {
          endpoint = endpointWithoutOffset;
          summaries.push(...items.map((item) => normalizeSummary(item, endpoint)).filter(Boolean));
        }
      }
    }

    return { summaries: dedupeSummaries(summaries), endpoint, ok: true, status: 200, shape };
  }

  function listFromSidebarDom() {
    const candidates = [
      ...Array.from(document.querySelectorAll('a[href*="/c/"]')),
      ...Array.from(document.querySelectorAll('[data-testid], [aria-label], [role="link"], [role="treeitem"]'))
    ];
    const summaries = candidates
      .map((node) => {
        const href = node.getAttribute("href") || node.querySelector?.('a[href*="/c/"]')?.getAttribute("href") || "";
        const explicitId = node.getAttribute("data-testid") || node.getAttribute("data-id") || "";
        const match = `${href} ${explicitId}`.match(/\/c\/([a-zA-Z0-9-]+)|conversation-([a-zA-Z0-9-]+)/);
        const id = match?.[1] || match?.[2];
        if (!isConversationId(id)) return null;
        const title = (node.innerText || node.textContent || node.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ");
        return {
          id,
          title: title || "ChatGPT conversation",
          create_time: 0,
          update_time: Math.floor(Date.now() / 1000),
          source: "sidebar-dom"
        };
      })
      .filter(Boolean);

    return dedupeSummaries(summaries);
  }

  async function listConversationSummaries() {
    const apiResult = await listFromBackendApi();
    if (apiResult.summaries.length > 0) return apiResult;

    const sidebarSummaries = listFromSidebarDom();
    if (sidebarSummaries.length > 0) {
      return {
        summaries: sidebarSummaries,
        endpoint: "sidebar-dom",
        ok: true,
        status: 200
      };
    }

    return apiResult;
  }

  async function fetchConversation(id) {
    const result = await fetchJson(`${window.location.origin}/backend-api/conversation/${id}`);
    return result.ok && result.data && typeof result.data === "object" ? result.data : null;
  }

  async function waitForVisibleMessages(timeoutMs = 12000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      const messages = extractVisibleMessagesFromDom();
      if (messages.length > 0) return messages;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return extractVisibleMessagesFromDom();
  }

  function conversationReadyState(expectedId) {
    const currentId = currentConversationId();
    const messages = extractVisibleMessagesFromDom();
    return {
      ready: isConversationId(expectedId) && currentId === expectedId && messages.length > 0,
      currentId,
      messageCount: messages.length
    };
  }

  function findSidebarLink(conversationId) {
    return (
      Array.from(document.querySelectorAll('a[href*="/c/"]')).find((link) => {
        const href = link.getAttribute("href") || "";
        return href.includes(`/c/${conversationId}`);
      }) || null
    );
  }

  async function navigateToConversation(conversationId) {
    if (!isConversationId(conversationId)) {
      throw new Error("Invalid conversation id.");
    }
    if (currentConversationId() === conversationId) {
      return { method: "already-active", navigated: true };
    }

    const sidebarLink = findSidebarLink(conversationId);
    if (sidebarLink) {
      sidebarLink.scrollIntoView({ block: "nearest" });
      sidebarLink.click();
      return { method: "sidebar-click", navigated: true };
    }

    const targetPath = `/c/${conversationId}`;
    window.history.pushState({}, "", targetPath);
    window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
    return { method: "history-push", navigated: true };
  }

  function messagesFromDetail(detail) {
    if (!detail || typeof detail !== "object") return [];
    const mapping = detail.mapping && typeof detail.mapping === "object" ? detail.mapping : null;
    if (mapping) {
      return Object.values(mapping)
        .map((node) => node?.message)
        .filter(Boolean)
        .sort((a, b) => timestampToUnix(a?.create_time) - timestampToUnix(b?.create_time))
        .map((message) => {
          const content = extractText(message.content);
          return {
            role: roleFromAuthor(message.author),
            content,
            created_at: message.create_time ? isoFromUnix(timestampToUnix(message.create_time)) : null
          };
        })
        .filter((message) => message.content.length > 0);
    }

    const rawMessages = Array.isArray(detail.messages)
      ? detail.messages
      : Array.isArray(detail.conversation?.messages)
        ? detail.conversation.messages
        : [];

    return rawMessages
      .map((message) => {
        const role = message.role || message.author?.role || "user";
        const content = extractText(message.content || message.text || message.parts);
        return {
          role: role === "assistant" || role === "system" ? role : "user",
          content,
          created_at: message.created_at || message.createdAt || null
        };
      })
      .filter((message) => message.content.length > 0);
  }

  async function collectChangedConversations(input) {
    if (!isChatGptHost()) {
      throw new Error("Open a ChatGPT tab before syncing.");
    }

    const lastSyncUnix = Number(input?.lastSyncUnix || 0);
    const listResult = await listConversationSummaries();
    const summaries = listResult.summaries;
    const endpointUsesTimestamps = listResult.endpoint !== "sidebar-dom";
    const incrementalCandidates = endpointUsesTimestamps
      ? summaries.filter((item) => timestampToUnix(item.update_time) > lastSyncUnix)
      : summaries;

    const currentId = currentConversationId();
    const changedSummaries = [...incrementalCandidates];
    let usedCurrentConversationFallback = false;
    if (changedSummaries.length === 0 && currentId) {
      changedSummaries.push({ id: currentId, title: document.title.replace(/\s*[-–]\s*ChatGPT\s*$/i, "") || "ChatGPT conversation", update_time: Date.now(), source: "current-dom" });
      usedCurrentConversationFallback = true;
    }

    if (!changedSummaries.length) {
      return {
        payload: null,
        cursorMaxUpdatedUnix: lastSyncUnix,
        summary: {
          last_sync_unix: lastSyncUnix,
          list_endpoint: listResult.endpoint,
          list_response_shape: listResult.shape,
          total_summaries_seen: summaries.length,
          changed_summary_count: 0,
          sent_conversation_count: 0,
          current_conversation_fallback: false,
          detail_fetch_success_count: 0,
          detail_fetch_failed_count: 0,
          no_message_count: 0,
          unimported_changed_count: 0,
          cursor_capped_by_unimported: false
        }
      };
    }

    const normalizedConversations = [];
    let detailFetchSuccessCount = 0;
    let detailFetchFailedCount = 0;
    let noMessageCount = 0;
    let unimportedChangedCount = 0;
    let earliestUnimportedUpdatedUnix = 0;

    const rememberUnimported = (summary) => {
      const updated = timestampToUnix(summary?.update_time);
      unimportedChangedCount += 1;
      if (updated > lastSyncUnix && (!earliestUnimportedUpdatedUnix || updated < earliestUnimportedUpdatedUnix)) {
        earliestUnimportedUpdatedUnix = updated;
      }
    };

    for (const summary of changedSummaries) {
      if (!summary?.id) {
        rememberUnimported(summary);
        continue;
      }

      const detail = await fetchConversation(summary.id);
      if (detail) detailFetchSuccessCount += 1;
      else detailFetchFailedCount += 1;

      const isCurrent = currentId === summary.id;
      const domMessages = isCurrent ? extractVisibleMessagesFromDom() : [];
      const detailMessages = messagesFromDetail(detail);
      const messages = detailMessages.length ? detailMessages : domMessages;

      if (!messages.length) {
        noMessageCount += 1;
        rememberUnimported(summary);
        continue;
      }

      const createdUnix = timestampToUnix(summary.create_time || detail?.create_time || detail?.created_at);
      const updatedUnix =
        timestampToUnix(summary.update_time || detail?.update_time || detail?.updated_at) ||
        createdUnix ||
        Math.floor(Date.now() / 1000);

      normalizedConversations.push({
        external_id: `chatgpt-${summary.id}`,
        title: (summary.title || detail?.title || "ChatGPT conversation").trim(),
        source_url: `https://chatgpt.com/c/${summary.id}`,
        created_at: isoFromUnix(createdUnix),
        updated_at: isoFromUnix(updatedUnix),
        messages
      });
    }

    const importedMaxUpdatedUnix = normalizedConversations.reduce((max, conversation) => {
      const candidate = timestampToUnix(conversation.updated_at);
      return candidate > max ? candidate : max;
    }, lastSyncUnix);
    const cursorMaxUpdatedUnix =
      earliestUnimportedUpdatedUnix > lastSyncUnix
        ? Math.min(importedMaxUpdatedUnix, earliestUnimportedUpdatedUnix - 1)
        : importedMaxUpdatedUnix || Math.floor(Date.now() / 1000);

    const summary = {
      last_sync_unix: lastSyncUnix,
      total_summaries_seen: summaries.length,
      list_endpoint: listResult.endpoint,
      list_response_shape: listResult.shape,
      changed_summary_count: incrementalCandidates.length,
      sent_conversation_count: normalizedConversations.length,
      current_conversation_fallback: usedCurrentConversationFallback,
      detail_fetch_success_count: detailFetchSuccessCount,
      detail_fetch_failed_count: detailFetchFailedCount,
      no_message_count: noMessageCount,
      unimported_changed_count: unimportedChangedCount,
      cursor_capped_by_unimported: earliestUnimportedUpdatedUnix > lastSyncUnix
    };

    if (!normalizedConversations.length) {
      return { payload: null, cursorMaxUpdatedUnix, summary };
    }

    return {
      payload: {
        source: "chatgpt-extension",
        source_url: window.location.href,
        captured_at: new Date().toISOString(),
        parser_version: PARSER_VERSION,
        conversations: normalizedConversations,
        cursor_max_updated_unix: cursorMaxUpdatedUnix,
        sync_summary: summary
      },
      cursorMaxUpdatedUnix,
      summary
    };
  }

  async function collectActiveConversation() {
    if (!isChatGptHost()) {
      throw new Error("Open a ChatGPT conversation before collecting.");
    }
    const id = currentConversationId();
    if (!id) {
      throw new Error("Current ChatGPT URL is not a conversation URL.");
    }

    const messages = await waitForVisibleMessages();
    if (!messages.length) {
      throw new Error("No messages found on the active conversation.");
    }

    const nowUnix = Math.floor(Date.now() / 1000);

    return {
      external_id: `chatgpt-${id}`,
      title: currentConversationTitle(),
      source_url: `https://chatgpt.com/c/${id}`,
      created_at: isoFromUnix(nowUnix),
      updated_at: isoFromUnix(nowUnix),
      messages
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "CHAT_VAULT_COLLECT_CHANGED") {
      collectChangedConversations(message)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      return true;
    }
    if (message?.type === "CHAT_VAULT_LIST_SUMMARIES") {
      listConversationSummaries()
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      return true;
    }
    if (message?.type === "CHAT_VAULT_COLLECT_ACTIVE") {
      collectActiveConversation()
        .then((conversation) => sendResponse({ ok: true, conversation }))
        .catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      return true;
    }
    if (message?.type === "CHAT_VAULT_CONVERSATION_READY") {
      sendResponse({ ok: true, ...conversationReadyState(message?.conversationId) });
      return true;
    }
    if (message?.type === "CHAT_VAULT_NAVIGATE_TO_CONVERSATION") {
      navigateToConversation(message?.conversationId)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      return true;
    }
    return false;
  });
})();
