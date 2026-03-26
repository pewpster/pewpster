import axios from "axios";
import { AlertPayload } from "../../types";
import { logger } from "./logger";

export async function sendAlert(alert: AlertPayload): Promise<void> {
  const tasks: Promise<void>[] = [];

  if (process.env.DISCORD_WEBHOOK_URL) {
    tasks.push(sendDiscordAlert(alert));
  }

  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    tasks.push(sendTelegramAlert(alert));
  }

  if (tasks.length === 0) {
    logger.debug("No alert webhooks configured, skipping notification", {
      alert: alert.title,
    });
    return;
  }

  await Promise.allSettled(tasks);
}

async function sendDiscordAlert(alert: AlertPayload): Promise<void> {
  const colorMap: Record<AlertPayload["severity"], number> = {
    info: 0x3498db,
    warning: 0xf39c12,
    critical: 0xe74c3c,
  };

  const payload = {
    embeds: [
      {
        title: `[${alert.severity.toUpperCase()}] ${alert.title}`,
        description: alert.message,
        color: colorMap[alert.severity],
        timestamp: new Date(alert.timestamp).toISOString(),
        fields: alert.data
          ? Object.entries(alert.data).map(([name, value]) => ({
              name,
              value: String(value),
              inline: true,
            }))
          : [],
        footer: { text: "BearShield Vault Bot" },
      },
    ],
  };

  try {
    await axios.post(process.env.DISCORD_WEBHOOK_URL!, payload, {
      timeout: 5000,
    });
  } catch (err) {
    logger.error("Failed to send Discord alert", {
      error: (err as Error).message,
    });
  }
}

async function sendTelegramAlert(alert: AlertPayload): Promise<void> {
  const emoji: Record<AlertPayload["severity"], string> = {
    info: "ℹ️",
    warning: "⚠️",
    critical: "🚨",
  };

  const dataStr = alert.data
    ? "\n\n" +
      Object.entries(alert.data)
        .map(([k, v]) => `  ${k}: ${v}`)
        .join("\n")
    : "";

  const text =
    `${emoji[alert.severity]} *BearShield* — ${alert.title}\n` +
    `${alert.message}${dataStr}`;

  try {
    await axios.post(
      `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        chat_id: process.env.TELEGRAM_CHAT_ID,
        text,
        parse_mode: "Markdown",
      },
      { timeout: 5000 }
    );
  } catch (err) {
    logger.error("Failed to send Telegram alert", {
      error: (err as Error).message,
    });
  }
}
