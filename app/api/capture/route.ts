import { NextResponse } from "next/server";
import { z } from "zod";
import { getSessionUser } from "@/lib/auth";
import { ensureUserRecord, importConversationsForUser, recordCaptureEvent } from "@/lib/db";
import { sha256 } from "@/lib/utils";

const messageSchema = z.object({
  external_id: z.string().optional(),
  role: z.enum(["user", "assistant", "system"]),
  content: z.string().min(1),
  created_at: z.string().nullable().optional()
});

const conversationSchema = z.object({
  external_id: z.string().optional(),
  title: z.string().nullish(),
  source_url: z.string().url().optional(),
  updated_at: z.string().nullish(),
  created_at: z.string().nullish(),
  messages: z.array(messageSchema).min(1)
});

const captureSchema = z.object({
  source: z.enum(["chatgpt-bookmarklet", "chatgpt-extension"]),
  source_url: z.string().url().optional(),
  captured_at: z.string(),
  parser_version: z.string().default("bookmarklet-v1"),
  conversation: conversationSchema.optional(),
  conversations: z.array(conversationSchema).optional()
});

function normalizeRole(value: unknown): "user" | "assistant" | "system" {
  return value === "assistant" || value === "system" ? value : "user";
}

function normalizeMessages(messages: unknown) {
  if (!Array.isArray(messages)) return [];
  return messages
    .map((message) => {
      if (!message || typeof message !== "object") return null;
      const record = message as Record<string, unknown>;
      const content = String(record.content ?? "").trim();
      if (!content) return null;
      return {
        ...(typeof record.external_id === "string" ? { external_id: record.external_id } : {}),
        role: normalizeRole(record.role),
        content,
        ...(record.created_at === null || typeof record.created_at === "string"
          ? { created_at: record.created_at as string | null }
          : {})
      };
    })
    .filter((message): message is z.infer<typeof messageSchema> => Boolean(message));
}

function normalizeConversation(conversation: unknown) {
  if (!conversation || typeof conversation !== "object") return null;
  const record = conversation as Record<string, unknown>;
  const messages = normalizeMessages(record.messages);
  if (!messages.length) return null;

  let sourceUrl: string | undefined;
  if (typeof record.source_url === "string" && record.source_url.trim()) {
    try {
      sourceUrl = new URL(record.source_url).toString();
    } catch {
      sourceUrl = undefined;
    }
  }

  return {
    ...(typeof record.external_id === "string" ? { external_id: record.external_id } : {}),
    ...(typeof record.title === "string" ? { title: record.title } : {}),
    ...(sourceUrl ? { source_url: sourceUrl } : {}),
    ...(typeof record.created_at === "string" ? { created_at: record.created_at } : {}),
    ...(typeof record.updated_at === "string" ? { updated_at: record.updated_at } : {}),
    messages
  };
}

function preprocessCapturePayload(raw: unknown) {
  if (!raw || typeof raw !== "object") return raw;
  const input = raw as Record<string, unknown>;
  const conversations = Array.isArray(input.conversations)
    ? input.conversations.map(normalizeConversation).filter(Boolean)
    : undefined;
  const conversation = normalizeConversation(input.conversation);

  return {
    source: input.source,
    ...(typeof input.source_url === "string" ? { source_url: input.source_url } : {}),
    captured_at: input.captured_at,
    ...(typeof input.parser_version === "string" ? { parser_version: input.parser_version } : {}),
    ...(conversation ? { conversation } : {}),
    ...(conversations?.length ? { conversations } : {})
  };
}

export async function POST(request: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await ensureUserRecord(user);

  let rawPayload: unknown = null;
  try {
    rawPayload = await request.json();
    const parsed = captureSchema.parse(preprocessCapturePayload(rawPayload));
    const conversations = parsed.conversations?.length ? parsed.conversations : parsed.conversation ? [parsed.conversation] : [];
    if (conversations.length === 0) {
      throw new Error("Capture payload must include at least one conversation.");
    }

    const normalizedPayload = {
      conversations: conversations.map((conversation) => ({
        id: conversation.external_id,
        title: conversation.title,
        createdAt: conversation.created_at,
        updatedAt: conversation.updated_at,
        messages: conversation.messages.map((message) => ({
            role: message.role,
            content: message.content,
            createdAt: message.created_at ?? null
          }))
      }))
    };

    const contentHash = sha256(
      JSON.stringify({
        source: parsed.source,
        source_url: parsed.source_url ?? null,
        conversation_count: normalizedPayload.conversations.length,
        conversations: normalizedPayload.conversations
      })
    );

    const importResult = await importConversationsForUser(user.id, normalizedPayload, {
      source: "gpt_sync"
    });

    const status =
      importResult.created > 0
        ? "saved"
        : importResult.updated > 0
          ? "updated"
          : importResult.skipped > 0
            ? "skipped"
            : "error";

    await recordCaptureEvent(user.id, {
      source: parsed.source,
      sourceUrl: parsed.source_url ?? null,
      parserVersion: parsed.parser_version,
      capturedAt: parsed.captured_at,
      processedAt: new Date().toISOString(),
      conversationExternalId: normalizedPayload.conversations.length === 1 ? normalizedPayload.conversations[0]?.id ?? null : null,
      contentHash,
      status,
      rawPayload,
      normalizedPayload,
      resultSummary: importResult
    });

    return NextResponse.json({
      ok: true,
      status,
      ...importResult
    });
  } catch (error) {
    const zodIssues = error instanceof z.ZodError ? error.issues : null;
    if (zodIssues) {
      console.error("[capture] Zod validation failed:", JSON.stringify(zodIssues, null, 2));
    } else {
      console.error(
        "[capture] Non-Zod error:",
        error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        error instanceof Error && error.stack ? `\n${error.stack}` : ""
      );
    }
    const message =
      error instanceof z.ZodError
        ? `Invalid capture payload: ${zodIssues?.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`
        : error instanceof Error
          ? `${error.name}: ${error.message}`
          : "Capture failed.";

    const fallbackConversationExternalId =
      typeof rawPayload === "object" &&
      rawPayload &&
      typeof (rawPayload as { conversation?: { external_id?: unknown } }).conversation?.external_id === "string"
        ? (rawPayload as { conversation: { external_id: string } }).conversation.external_id
        : null;

    await recordCaptureEvent(user.id, {
      source:
        typeof rawPayload === "object" &&
        rawPayload &&
        (rawPayload as { source?: unknown }).source === "chatgpt-extension"
          ? "chatgpt-extension"
          : "chatgpt-bookmarklet",
      sourceUrl:
        typeof rawPayload === "object" && rawPayload && typeof (rawPayload as { source_url?: unknown }).source_url === "string"
          ? (rawPayload as { source_url: string }).source_url
          : null,
      parserVersion:
        typeof rawPayload === "object" && rawPayload && typeof (rawPayload as { parser_version?: unknown }).parser_version === "string"
          ? (rawPayload as { parser_version: string }).parser_version
          : "unknown",
      capturedAt: new Date().toISOString(),
      processedAt: new Date().toISOString(),
      conversationExternalId: fallbackConversationExternalId,
      contentHash: sha256(JSON.stringify(rawPayload ?? {})),
      status: error instanceof z.ZodError ? "rejected" : "error",
      rawPayload,
      resultSummary: { error: message }
    });

    return NextResponse.json({ error: message }, { status: 400 });
  }
}
