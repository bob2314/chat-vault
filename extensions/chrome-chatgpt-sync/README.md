# Chat Vault GPT Sync Extension

Unpacked Chrome extension for syncing ChatGPT conversations into Chat Vault.

## Install Locally

1. Open Chrome and go to `chrome://extensions`.
2. Enable `Developer mode`.
3. Click `Load unpacked`.
4. Select this folder:
   `extensions/chrome-chatgpt-sync`
5. Pin `Chat Vault GPT Sync` from the extensions menu.

## Use

1. Open Chat Vault and sign in.
2. Open a ChatGPT tab.
3. Click the extension icon.
4. Set `Chat Vault origin`.
   - Local dev default: `http://localhost:5000`
   - Production: `https://thechatvault.com`
   - Deployed app example: `https://your-chat-vault.vercel.app`
5. For a short sync, click `Sync changed chats` in the popup.
6. For a longer page-walk sync, click `Open persistent sync page`, then run sync from that page.

The extension stores its sync cursor in Chrome extension storage. Use `Reset sync cursor` to force a rescan of listed/visible chats.

## What It Syncs

The extension first tries ChatGPT's internal conversation list endpoint. If that returns no usable rows, it falls back to visible sidebar conversations and the active chat DOM.

When the sidebar fallback finds chats but ChatGPT's detail endpoint refuses to return message payloads, the popup performs a desktop-only page walk:

1. Clicks each sidebar conversation in the active ChatGPT tab (SPA navigation, no full reload).
2. Waits for visible messages in the DOM.
3. Extracts those messages.
4. Posts the batch to Chat Vault.
5. Returns the tab to the original conversation.

Use the persistent sync page for this flow. You can switch tabs while it runs, but do not manually navigate the ChatGPT tab being used for import. Yes, it visibly drives that tab around. That is the price of working around an internal API that has chosen violence.

The extension posts normalized payloads to:

```text
POST /api/capture
```

with:

```json
{
  "source": "chatgpt-extension",
  "parser_version": "chrome-extension-v1",
  "conversations": []
}
```

## Mobile

This extension is for desktop Chrome/Chromium.

- Chrome on iPhone/iPad does not support normal Chrome extensions.
- Chrome on Android generally does not support normal Chrome extensions.
- Mobile support would require a separate implementation, such as a Safari Web Extension, native share extension, or app-side import workflow.

Yes, extremely convenient. Obviously.
