import type { EventBus, KovraSystemEvent, NotificationConfig } from "../../core/src/index.ts";

export interface NotificationPayload {
  level: "info" | "success" | "warn" | "error";
  title: string;
  body: string;
  taskId?: string;
  meta?: Record<string, unknown>;
}

export interface NotificationSendResult {
  channels: Array<{ channel: string; ok: boolean; error?: string }>;
}

export class NotificationDispatcher {
  private config: NotificationConfig;
  private readonly bus: EventBus;
  private unsubscribe?: () => void;

  constructor(bus: EventBus, config?: NotificationConfig) {
    this.bus = bus;
    this.config = {
      enabled: config?.enabled ?? false,
      feishuWebhookUrl: config?.feishuWebhookUrl,
      telegramBotToken: config?.telegramBotToken,
      telegramChatId: config?.telegramChatId,
      genericWebhookUrl: config?.genericWebhookUrl,
      githubWebhookSecret: config?.githubWebhookSecret,
    };
  }

  getConfigSummary(): {
    enabled: boolean;
    feishuConfigured: boolean;
    telegramConfigured: boolean;
    genericWebhookConfigured: boolean;
    githubSecretConfigured: boolean;
    feishuWebhookUrl?: string;
    telegramChatId?: string;
    genericWebhookUrl?: string;
  } {
    return {
      enabled: this.config.enabled,
      feishuConfigured: Boolean(this.config.feishuWebhookUrl),
      telegramConfigured: Boolean(this.config.telegramBotToken && this.config.telegramChatId),
      genericWebhookConfigured: Boolean(this.config.genericWebhookUrl),
      githubSecretConfigured: Boolean(this.config.githubWebhookSecret),
      feishuWebhookUrl: this.config.feishuWebhookUrl,
      telegramChatId: this.config.telegramChatId,
      genericWebhookUrl: this.config.genericWebhookUrl,
    };
  }

  getRawConfig(): NotificationConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<NotificationConfig>): void {
    this.config = { ...this.config, ...patch };
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.bus.onAll((evt) => {
      if (!this.config.enabled) return;
      const mapped = mapSystemEventToNotification(evt);
      if (mapped) {
        void this.send(mapped);
      }
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  async send(payload: NotificationPayload): Promise<NotificationSendResult> {
    const channels: NotificationSendResult["channels"] = [];

    if (this.config.feishuWebhookUrl) {
      channels.push(await sendFeishu(this.config.feishuWebhookUrl, payload));
    }
    if (this.config.telegramBotToken && this.config.telegramChatId) {
      channels.push(
        await sendTelegram(this.config.telegramBotToken, this.config.telegramChatId, payload),
      );
    }
    if (this.config.genericWebhookUrl) {
      channels.push(await sendGenericWebhook(this.config.genericWebhookUrl, payload));
    }

    if (channels.length > 0) {
      this.bus.emit({
        type: "notification.sent",
        taskId: payload.taskId,
        timestamp: Date.now(),
        data: { title: payload.title, level: payload.level, channels },
      });
    }

    return { channels };
  }
}

function mapSystemEventToNotification(evt: KovraSystemEvent): NotificationPayload | undefined {
  if (evt.type === "escalation.opened") {
    return {
      level: "warn",
      title: `Kovra 需要你拍板 (${evt.taskId ?? "task"})`,
      body: `问题：${String(evt.data.question ?? "")}\n原因：${String(evt.data.reason ?? "")}`,
      taskId: evt.taskId,
      meta: evt.data,
    };
  }

  if (evt.type === "task.merged") {
    return {
      level: "success",
      title: `Kovra 已合并分支 (${evt.taskId ?? "task"})`,
      body: `分支 ${String(evt.data.sourceBranch ?? "")} → ${String(evt.data.targetBranch ?? "")} (commit ${String(evt.data.mergedCommit ?? "")})`,
      taskId: evt.taskId,
      meta: evt.data,
    };
  }

  if (evt.type === "task.status_changed") {
    const status = String(evt.data.status ?? "");
    if (status === "READY_FOR_HUMAN") {
      return {
        level: "success",
        title: `Kovra 任务可验收 (${evt.taskId ?? "task"})`,
        body: `任务已到达 READY_FOR_HUMAN 状态，可在 Web 指挥台查看 Diff 并一键合并。`,
        taskId: evt.taskId,
        meta: evt.data,
      };
    }
    if (status === "FAILED") {
      return {
        level: "error",
        title: `Kovra 任务失败 (${evt.taskId ?? "task"})`,
        body: `任务状态变为 FAILED，请查看日志或让超级大脑介入排查。`,
        taskId: evt.taskId,
        meta: evt.data,
      };
    }
  }

  if (evt.type === "watchdog.alert") {
    return {
      level: "warn",
      title: `Kovra Watchdog 容灾切换 (${evt.driverId ?? "?"})`,
      body: `任务 ${evt.taskId ?? "-"} 触发 ${String(evt.data.reason ?? "")}：${String(evt.data.detail ?? "").slice(0, 240)}`,
      taskId: evt.taskId,
      meta: evt.data,
    };
  }

  if (evt.type === "trigger.fired" && evt.data.alert === true) {
    return {
      level: "warn",
      title: `Kovra 主动巡检告警：${String(evt.data.name ?? "")}`,
      body: String(evt.data.summary ?? ""),
      meta: evt.data,
    };
  }

  return undefined;
}

async function sendFeishu(
  webhookUrl: string,
  payload: NotificationPayload,
): Promise<{ channel: string; ok: boolean; error?: string }> {
  try {
    const color =
      payload.level === "success"
        ? "green"
        : payload.level === "error"
          ? "red"
          : payload.level === "warn"
            ? "orange"
            : "blue";
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        msg_type: "interactive",
        card: {
          header: {
            template: color,
            title: { tag: "plain_text", content: payload.title },
          },
          elements: [
            {
              tag: "markdown",
              content: payload.body,
            },
          ],
        },
      }),
    });
    if (!res.ok) {
      return { channel: "feishu", ok: false, error: `HTTP ${res.status}` };
    }
    return { channel: "feishu", ok: true };
  } catch (err) {
    return { channel: "feishu", ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function sendTelegram(
  botToken: string,
  chatId: string,
  payload: NotificationPayload,
): Promise<{ channel: string; ok: boolean; error?: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: `*${payload.title}*\n\n${payload.body}`,
        parse_mode: "Markdown",
      }),
    });
    if (!res.ok) {
      return { channel: "telegram", ok: false, error: `HTTP ${res.status}` };
    }
    return { channel: "telegram", ok: true };
  } catch (err) {
    return { channel: "telegram", ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function sendGenericWebhook(
  webhookUrl: string,
  payload: NotificationPayload,
): Promise<{ channel: string; ok: boolean; error?: string }> {
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        service: "kovra",
        timestamp: Date.now(),
        ...payload,
      }),
    });
    if (!res.ok) {
      return { channel: "webhook", ok: false, error: `HTTP ${res.status}` };
    }
    return { channel: "webhook", ok: true };
  } catch (err) {
    return { channel: "webhook", ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
