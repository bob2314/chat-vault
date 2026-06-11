const DEFAULT_VAULT_ORIGIN = "http://localhost:5000";
const STORAGE_KEYS = {
  vaultOrigin: "chatVaultOrigin",
  lastSyncUnix: "lastSyncUnix"
};

const els = {
  vaultOrigin: document.getElementById("vaultOrigin"),
  saveOrigin: document.getElementById("saveOrigin"),
  syncChanged: document.getElementById("syncChanged"),
  openSyncPage: document.getElementById("openSyncPage"),
  resetCursor: document.getElementById("resetCursor"),
  status: document.getElementById("status"),
  summary: document.getElementById("summary")
};

function setStatus(message, tone = "neutral") {
  els.status.textContent = message;
  els.status.className = `status ${tone === "success" ? "success" : tone === "error" ? "error" : ""}`.trim();
}

function setSummary(value) {
  els.summary.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function normalizeOrigin(value) {
  const rawValue = (value || DEFAULT_VAULT_ORIGIN).trim();
  const withProtocol = /^https?:\/\//i.test(rawValue) ? rawValue : `https://${rawValue}`;
  const url = new URL(withProtocol);
  return url.origin;
}

function chromeStorageGet(keys) {
  return chrome.storage.local.get(keys);
}

function chromeStorageSet(values) {
  return chrome.storage.local.set(values);
}

async function getSettings() {
  const stored = await chromeStorageGet([STORAGE_KEYS.vaultOrigin, STORAGE_KEYS.lastSyncUnix]);
  return {
    vaultOrigin: stored[STORAGE_KEYS.vaultOrigin] || DEFAULT_VAULT_ORIGIN,
    lastSyncUnix: Number(stored[STORAGE_KEYS.lastSyncUnix] || 0)
  };
}

async function getActiveChatGptTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (isChatGptTab(tab)) {
    return tab;
  }

  const chatGptTabs = await chrome.tabs.query({
    url: ["https://chatgpt.com/*", "https://chat.openai.com/*"]
  });
  const fallbackTab = chatGptTabs.find((candidate) => candidate.active) || chatGptTabs[0];
  if (!fallbackTab?.id || !fallbackTab.url) {
    throw new Error("Open a ChatGPT tab before syncing.");
  }
  return fallbackTab;
}

function isChatGptTab(tab) {
  if (!tab?.id || !tab.url) return false;
  const url = new URL(tab.url);
  const host = url.hostname.toLowerCase();
  return host === "chatgpt.com" || host === "chat.openai.com" || host.endsWith(".chatgpt.com");
}

async function collectFromChatGpt(tabId, lastSyncUnix) {
  try {
    return await chrome.tabs.sendMessage(tabId, {
      type: "CHAT_VAULT_COLLECT_CHANGED",
      lastSyncUnix
    });
  } catch (error) {
    throw new Error(
      "Could not reach the ChatGPT content script. Refresh the ChatGPT tab, then try again."
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForConversationReady(tabId, conversationId, timeoutMs = 20000) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, {
        type: "CHAT_VAULT_CONVERSATION_READY",
        conversationId
      });
      if (response?.ok && response.ready) {
        return;
      }
    } catch {
      // Content script may still be loading after navigation.
    }
    await sleep(300);
  }

  throw new Error(`Timed out waiting for conversation ${conversationId} to load.`);
}

async function navigateChatGptConversation(tabId, conversationId) {
  const response = await sendMessageWithRetry(tabId, {
    type: "CHAT_VAULT_NAVIGATE_TO_CONVERSATION",
    conversationId
  });
  if (!response?.ok) {
    throw new Error(response?.error || "Could not navigate to conversation.");
  }
  return response;
}

async function sendMessageWithRetry(tabId, message, attempts = 8) {
  let lastError = null;
  for (let index = 0; index < attempts; index += 1) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, message);
      if (response) return response;
    } catch (error) {
      lastError = error;
    }
    await sleep(350);
  }
  throw lastError || new Error("Could not reach ChatGPT content script.");
}

async function listSummariesFromChatGpt(tabId) {
  const response = await sendMessageWithRetry(tabId, {
    type: "CHAT_VAULT_LIST_SUMMARIES"
  });
  if (!response?.ok) {
    throw new Error(response?.error || "Could not list ChatGPT conversations.");
  }
  return response;
}

function dedupeConversations(conversations) {
  const seen = new Set();
  return conversations.filter((conversation) => {
    if (!conversation?.external_id || seen.has(conversation.external_id)) return false;
    seen.add(conversation.external_id);
    return true;
  });
}

function isConversationId(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ""));
}

function sanitizeConversationsForCapture(conversations) {
  return conversations
    .map((conversation) => {
      const messages = (conversation?.messages || [])
        .map((message) => {
          const role = message?.role === "assistant" || message?.role === "system" ? message.role : "user";
          const content = String(message?.content ?? "").trim();
          if (!content) return null;
          const normalized = { role, content };
          if (message?.external_id) normalized.external_id = String(message.external_id);
          if (message?.created_at === null || typeof message?.created_at === "string") {
            normalized.created_at = message.created_at;
          }
          return normalized;
        })
        .filter(Boolean);

      if (!messages.length) return null;

      const normalizedConversation = { messages };
      if (conversation?.external_id) normalizedConversation.external_id = String(conversation.external_id);
      if (conversation?.title) normalizedConversation.title = String(conversation.title).slice(0, 500);
      if (conversation?.created_at) normalizedConversation.created_at = String(conversation.created_at);
      if (conversation?.updated_at) normalizedConversation.updated_at = String(conversation.updated_at);
      if (conversation?.source_url) {
        try {
          normalizedConversation.source_url = new URL(String(conversation.source_url)).toString();
        } catch {
          // Skip invalid source_url rather than failing the whole batch.
        }
      }
      return normalizedConversation;
    })
    .filter(Boolean);
}

function buildCapturePayload(conversations) {
  return {
    source: "chatgpt-extension",
    source_url: "https://chatgpt.com/",
    captured_at: new Date().toISOString(),
    parser_version: "chrome-extension-v1-pagewalk",
    conversations: sanitizeConversationsForCapture(conversations)
  };
}

async function postCaptureBatches(vaultOrigin, conversations, basePayload) {
  const batchSize = 8;
  const aggregate = { imported: 0, created: 0, updated: 0, skipped: 0, provider: null, batches: 0 };

  for (let index = 0; index < conversations.length; index += batchSize) {
    const batch = conversations.slice(index, index + batchSize);
    setStatus(`Sending batch ${Math.floor(index / batchSize) + 1}/${Math.ceil(conversations.length / batchSize)} (${batch.length} chats)...`);
    const result = await postToChatVault(vaultOrigin, {
      ...basePayload,
      conversations: batch
    });
    aggregate.imported += Number(result.imported || 0);
    aggregate.created += Number(result.created || 0);
    aggregate.updated += Number(result.updated || 0);
    aggregate.skipped += Number(result.skipped || 0);
    aggregate.provider = result.provider || aggregate.provider;
    aggregate.batches += 1;
  }

  return aggregate;
}

async function pageWalkVisibleChats(tab, lastSyncUnix) {
  const originalUrl = tab.url;
  await chrome.tabs.update(tab.id, { active: true });
  const listed = await listSummariesFromChatGpt(tab.id);
  const endpointUsesTimestamps = listed.endpoint !== "sidebar-dom";
  const candidateSummaries = endpointUsesTimestamps
    ? (listed.summaries || []).filter((summary) => Number(summary?.update_time || 0) > lastSyncUnix)
    : (listed.summaries || []);
  const invalidSummaryCount = candidateSummaries.filter((summary) => !isConversationId(summary?.id)).length;
  const summaries = candidateSummaries.filter((summary) => isConversationId(summary?.id)).slice(0, 40);
  const conversations = [];
  const failures = [];

  for (let index = 0; index < summaries.length; index += 1) {
    const summary = summaries[index];
    if (!summary?.id) continue;
    setStatus(`Opening chat ${index + 1}/${summaries.length}: ${summary.title || summary.id}`);

    try {
      await chrome.tabs.update(tab.id, { active: true });
      await navigateChatGptConversation(tab.id, summary.id);
      await waitForConversationReady(tab.id, summary.id);
      await sleep(300);

      const collected = await sendMessageWithRetry(tab.id, {
        type: "CHAT_VAULT_COLLECT_ACTIVE"
      }).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));

      if (collected?.ok && collected.conversation) {
        conversations.push(collected.conversation);
      } else {
        failures.push({
          id: summary.id,
          title: summary.title,
          error: collected?.error || "Could not collect conversation."
        });
      }
    } catch (error) {
      failures.push({
        id: summary.id,
        title: summary.title,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  if (originalUrl) {
    setStatus("Returning to original ChatGPT tab...");
    try {
      const originalMatch = originalUrl.match(/\/c\/([0-9a-f-]{36})/i);
      if (originalMatch?.[1]) {
        await navigateChatGptConversation(tab.id, originalMatch[1]);
        await waitForConversationReady(tab.id, originalMatch[1], 12000).catch(() => undefined);
      }
    } catch {
      // Best effort restore only.
    }
  }

  const uniqueConversations = dedupeConversations(conversations);
  const cursorMaxUpdatedUnix = failures.length === 0 ? Math.floor(Date.now() / 1000) : lastSyncUnix;
  const summary = {
    last_sync_unix: lastSyncUnix,
    total_summaries_seen: (listed.summaries || []).length,
    list_endpoint: `${listed.endpoint || "unknown"} + tab-pagewalk`,
    changed_summary_count: candidateSummaries.length,
    invalid_summary_count: invalidSummaryCount,
    sent_conversation_count: uniqueConversations.length,
    current_conversation_fallback: false,
    detail_fetch_success_count: uniqueConversations.length,
    detail_fetch_failed_count: failures.length,
    no_message_count: failures.length,
    unimported_changed_count: failures.length,
    cursor_capped_by_unimported: failures.length > 0,
    page_walk: true
  };

  return {
    payload: uniqueConversations.length ? buildCapturePayload(uniqueConversations) : null,
    cursorMaxUpdatedUnix,
    summary,
    failures
  };
}

async function postToChatVault(vaultOrigin, payload) {
  const response = await fetch(`${vaultOrigin}/api/capture`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(payload)
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!response.ok) {
    const authHint =
      response.status === 401
        ? " Open Chat Vault in a tab and sign in, then retry."
        : "";
    throw new Error(`${data.error || `Chat Vault returned ${response.status}`}.${authHint}`);
  }
  return data;
}

async function load() {
  const settings = await getSettings();
  els.vaultOrigin.value = settings.vaultOrigin;
  setSummary({
    lastSyncUnix: settings.lastSyncUnix || null,
    lastSyncAt: settings.lastSyncUnix ? new Date(settings.lastSyncUnix * 1000).toLocaleString() : null
  });
}

async function saveOrigin() {
  try {
    const vaultOrigin = normalizeOrigin(els.vaultOrigin.value);
    await chromeStorageSet({ [STORAGE_KEYS.vaultOrigin]: vaultOrigin });
    els.vaultOrigin.value = vaultOrigin;
    setStatus("Chat Vault origin saved.", "success");
  } catch {
    setStatus("Enter a valid Chat Vault origin.", "error");
  }
}

async function openSyncPage() {
  const url = chrome.runtime.getURL("sync.html");
  await chrome.tabs.create({ url });
}

async function syncChanged() {
  els.syncChanged.disabled = true;
  els.resetCursor.disabled = true;
  try {
    const settings = await getSettings();
    const vaultOrigin = normalizeOrigin(els.vaultOrigin.value || settings.vaultOrigin);
    await chromeStorageSet({ [STORAGE_KEYS.vaultOrigin]: vaultOrigin });

    setStatus("Scanning ChatGPT conversations...");
    const tab = await getActiveChatGptTab();
    const syncPayload = await pageWalkVisibleChats(tab, settings.lastSyncUnix);

    if (!syncPayload.payload) {
      setStatus("No changed conversations found.", "success");
      setSummary(syncPayload.summary || {});
      return;
    }

    const conversations = syncPayload.payload.conversations;
    if (!conversations.length) {
      throw new Error("No importable conversations after sanitization.");
    }

    const result = await postCaptureBatches(vaultOrigin, conversations, {
      source: syncPayload.payload.source,
      source_url: syncPayload.payload.source_url,
      captured_at: syncPayload.payload.captured_at,
      parser_version: syncPayload.payload.parser_version
    });
    const nextCursor = Number(syncPayload.cursorMaxUpdatedUnix || syncPayload.payload.cursor_max_updated_unix || 0);
    if (nextCursor > 0) {
      await chromeStorageSet({ [STORAGE_KEYS.lastSyncUnix]: nextCursor });
    }

    setStatus("Sync complete.", "success");
    setSummary({
      import: {
        imported: result.imported,
        created: result.created,
        updated: result.updated,
        skipped: result.skipped,
        provider: result.provider
      },
      sync: syncPayload.summary,
      nextCursor,
      nextCursorAt: nextCursor ? new Date(nextCursor * 1000).toLocaleString() : null
    });
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "Sync failed.", "error");
  } finally {
    els.syncChanged.disabled = false;
    els.resetCursor.disabled = false;
  }
}

async function resetCursor() {
  await chromeStorageSet({ [STORAGE_KEYS.lastSyncUnix]: 0 });
  setStatus("Sync cursor reset. Next sync will rescan visible/listed chats.", "success");
  setSummary({ lastSyncUnix: null, reset: true });
}

document.addEventListener("DOMContentLoaded", () => {
  void load();
  els.saveOrigin.addEventListener("click", () => void saveOrigin());
  els.syncChanged.addEventListener("click", () => void syncChanged());
  els.openSyncPage?.addEventListener("click", () => void openSyncPage());
  els.resetCursor.addEventListener("click", () => void resetCursor());
});
