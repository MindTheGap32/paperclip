/**
 * Telegram Bridge Service
 *
 * Polls Telegram Bot API for agents that have telegram config in their
 * adapterConfig. When a new message arrives, wakes the agent via heartbeat
 * with the message payload so it can respond immediately.
 *
 * Per-agent config (stored in adapterConfig):
 *   telegramBotToken: string   — the bot's API token
 *   telegramChatId: string     — chat ID to listen on
 *
 * Offset tracking is per-bot-token to avoid re-processing messages.
 */

import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { logger as rootLogger } from "../middleware/logger.js";

const logger = rootLogger.child({ service: "telegram-bridge" });

interface TelegramMessage {
  update_id: number;
  message?: {
    message_id: number;
    from?: {
      id: number;
      is_bot: boolean;
      first_name?: string;
      last_name?: string;
      username?: string;
    };
    chat: {
      id: number;
      type: string;
    };
    date: number;
    text?: string;
    reply_to_message?: {
      message_id: number;
      from?: { id: number; is_bot: boolean };
      text?: string;
    };
  };
}

interface AgentTelegramBinding {
  agentId: string;
  botToken: string;
  chatId: string;
}

// Track offsets per bot token to avoid re-processing
const botOffsets = new Map<string, number>();

// Track which agents are currently running to avoid duplicate wakes
const recentlyWoken = new Map<string, number>();
const WAKE_COOLDOWN_MS = 10_000; // Don't re-wake same agent within 10s

// Track agents with active typing indicators
const activeTyping = new Map<string, { botToken: string; chatId: string }>();

function parseAgentTelegramConfig(agent: {
  id: string;
  adapterConfig: Record<string, unknown>;
}): AgentTelegramBinding | null {
  const config = agent.adapterConfig;
  const botToken =
    typeof config.telegramBotToken === "string" && config.telegramBotToken.trim().length > 0
      ? config.telegramBotToken.trim()
      : null;
  const chatId =
    typeof config.telegramChatId === "string" && config.telegramChatId.trim().length > 0
      ? config.telegramChatId.trim()
      : null;

  if (!botToken || !chatId) return null;
  return { agentId: agent.id, botToken, chatId };
}

async function sendTyping(botToken: string, chatId: string): Promise<void> {
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action: "typing" }),
    });
  } catch {
    // Typing indicator is best-effort — don't log errors
  }
}

async function fetchUpdates(
  botToken: string,
  offset?: number,
): Promise<TelegramMessage[]> {
  const params = new URLSearchParams({
    allowed_updates: JSON.stringify(["message"]),
    timeout: "0",
  });
  if (offset !== undefined) {
    params.set("offset", String(offset));
  }

  const url = `https://api.telegram.org/bot${botToken}/getUpdates?${params.toString()}`;

  try {
    const res = await fetch(url);
    if (!res.ok) {
      logger.warn({ status: res.status }, "Telegram getUpdates failed");
      return [];
    }
    const data = (await res.json()) as { ok: boolean; result?: TelegramMessage[] };
    if (!data.ok || !data.result) return [];
    return data.result;
  } catch (err) {
    logger.warn({ err }, "Telegram getUpdates network error");
    return [];
  }
}

export function telegramBridgeService(
  db: Db,
  heartbeat: {
    wakeup: (
      agentId: string,
      opts: {
        source?: "timer" | "assignment" | "on_demand" | "automation";
        triggerDetail?: "manual" | "ping" | "callback" | "system";
        reason?: string | null;
        payload?: Record<string, unknown> | null;
        contextSnapshot?: Record<string, unknown>;
      },
    ) => Promise<unknown>;
  },
) {
  async function poll() {
    // 0. Refresh typing indicators for agents still running
    if (activeTyping.size > 0) {
      const typingAgentIds = [...activeTyping.keys()];
      const typingAgents = await db
        .select({ id: agents.id, status: agents.status })
        .from(agents);
      const statusMap = new Map(typingAgents.map((a) => [a.id, a.status]));

      for (const agentId of typingAgentIds) {
        const status = statusMap.get(agentId);
        if (status === "running") {
          const info = activeTyping.get(agentId)!;
          void sendTyping(info.botToken, info.chatId);
        } else {
          activeTyping.delete(agentId);
        }
      }
    }

    // 1. Find all agents with telegram config
    const allAgents = await db.select().from(agents);
    const bindings: AgentTelegramBinding[] = [];

    for (const agent of allAgents) {
      if (agent.status === "paused" || agent.status === "archived") continue;
      const binding = parseAgentTelegramConfig(agent);
      if (binding) bindings.push(binding);
    }

    if (bindings.length === 0) return;

    // 2. Group by bot token (multiple agents could share a bot, or each has their own)
    const tokenToBindings = new Map<string, AgentTelegramBinding[]>();
    for (const b of bindings) {
      const list = tokenToBindings.get(b.botToken) ?? [];
      list.push(b);
      tokenToBindings.set(b.botToken, list);
    }

    // 3. Poll each bot token
    for (const [botToken, tokenBindings] of tokenToBindings) {
      const offset = botOffsets.get(botToken);
      const updates = await fetchUpdates(botToken, offset);
      if (updates.length === 0) continue;

      // Advance offset past all received updates
      let maxUpdateId = offset ?? 0;
      for (const u of updates) {
        if (u.update_id >= maxUpdateId) maxUpdateId = u.update_id + 1;
      }
      botOffsets.set(botToken, maxUpdateId);

      // Build chatId → agent lookup
      const chatToAgent = new Map<string, AgentTelegramBinding>();
      for (const b of tokenBindings) {
        chatToAgent.set(b.chatId, b);
      }

      // 4. Route messages to agents
      for (const update of updates) {
        const msg = update.message;
        if (!msg || !msg.text) continue;
        // Skip messages from bots
        if (msg.from?.is_bot) continue;

        const chatId = String(msg.chat.id);
        const binding = chatToAgent.get(chatId);
        if (!binding) continue;

        // Check wake cooldown
        const lastWake = recentlyWoken.get(binding.agentId) ?? 0;
        const now = Date.now();
        if (now - lastWake < WAKE_COOLDOWN_MS) {
          logger.debug(
            { agentId: binding.agentId, cooldownRemaining: WAKE_COOLDOWN_MS - (now - lastWake) },
            "Skipping telegram wake — cooldown active",
          );
          continue;
        }

        // 5. Wake the agent
        const senderName = [msg.from?.first_name, msg.from?.last_name]
          .filter(Boolean)
          .join(" ") || "Unknown";

        logger.info(
          {
            agentId: binding.agentId,
            chatId,
            from: senderName,
            textLength: msg.text.length,
          },
          "Telegram message received — waking agent",
        );

        recentlyWoken.set(binding.agentId, now);
        activeTyping.set(binding.agentId, { botToken: binding.botToken, chatId });
        void sendTyping(binding.botToken, chatId);

        try {
          await heartbeat.wakeup(binding.agentId, {
            source: "automation",
            triggerDetail: "callback",
            reason: "telegram_message",
            payload: {
              telegramMessageId: msg.message_id,
              telegramChatId: chatId,
              telegramSenderId: msg.from?.id,
              telegramSenderName: senderName,
              telegramSenderUsername: msg.from?.username ?? null,
              telegramText: msg.text,
              telegramDate: msg.date,
              telegramReplyToText: msg.reply_to_message?.text ?? null,
            },
            contextSnapshot: {
              wakeReason: "telegram_message",
              telegramMessageText: msg.text,
              telegramSenderName: senderName,
            },
          });
        } catch (err) {
          logger.warn(
            { err, agentId: binding.agentId },
            "Failed to wake agent for telegram message",
          );
        }
      }
    }
  }

  return { poll };
}
