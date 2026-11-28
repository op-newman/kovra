import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createLlmHandoffSummarizer,
  DriverRouter,
  EventBus,
  HandoffCompiler,
  KovraHookRegistry,
  KovraOrchestrator,
  KovraSuperBrain,
  LedgerStore,
  OpenAiCompatibleClient,
  SuperAgentRouter,
  type AgentDriver,
  type BrainChatCompleter,
  type BrainConfig,
  type KovraConfig,
  type KovraExtensionHooks,
  type NotificationConfig,
} from "../../core/src/index.ts";
import { createDefaultDrivers } from "../../drivers/src/index.ts";
import { GitWorktreeManager } from "../../worktree/src/index.ts";
import { SuperAgentEventEngine } from "./event-engine.ts";
import { NotificationDispatcher } from "./notifier.ts";

export interface CreateRuntimeOptions {
  repoPath?: string;
  dataDir?: string;
  useIsolatedWorktree?: boolean;
  drivers?: AgentDriver[];
  hooks?: KovraExtensionHooks[];
  configOverrides?: Partial<KovraConfig>;
  brainCompleter?: BrainChatCompleter;
}

export function createDefaultConfig(dataDir: string): KovraConfig {
  return {
    dataDir,
    defaultRoutingPolicy: {
      strategy: "priority",
      preferredOrder: ["codex", "claude-code", "dsh"],
      roleBindings: {
        architect: "claude-code",
        implement: "codex",
        review: "claude-code",
        fix: "codex",
        research: "dsh",
      },
      maxFailovers: 3,
      defaultCooldownSec: 600,
    },
    watchdog: {
      stallTimeoutMs: 180_000,
      loopThreshold: 4,
      defaultCooldownSec: 600,
    },
    permissionMode: "workspace-write",
    autoVerify: true,
    brain: {
      enabled: Boolean(process.env.KOVRA_BRAIN_API_KEY || process.env.OPENAI_API_KEY),
      baseUrl: process.env.KOVRA_BRAIN_BASE_URL ?? "https://api.openai.com/v1",
      apiKey: process.env.KOVRA_BRAIN_API_KEY ?? process.env.OPENAI_API_KEY ?? "",
      model: process.env.KOVRA_BRAIN_MODEL ?? "gpt-6.1-sol",
      autoCompactThreshold: 40,
      eventBatchWindowMs: 1000,
    },
    notifications: {
      enabled: false,
      feishuWebhookUrl: process.env.KOVRA_FEISHU_WEBHOOK_URL,
      telegramBotToken: process.env.KOVRA_TELEGRAM_BOT_TOKEN,
      telegramChatId: process.env.KOVRA_TELEGRAM_CHAT_ID,
      genericWebhookUrl: process.env.KOVRA_GENERIC_WEBHOOK_URL,
      githubWebhookSecret: process.env.KOVRA_GITHUB_WEBHOOK_SECRET,
    },
  };
}

export function loadOrDefaultConfig(repoPath: string, customDataDir?: string): KovraConfig {
  const dataDir = resolve(customDataDir ?? join(repoPath, ".kovra"));
  const defaults = createDefaultConfig(dataDir);
  const configPath = join(dataDir, "config.json");
  if (!existsSync(configPath)) {
    return defaults;
  }
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<KovraConfig>;
    return {
      ...defaults,
      ...raw,
      dataDir,
      defaultRoutingPolicy: {
        ...defaults.defaultRoutingPolicy,
        ...raw.defaultRoutingPolicy,
      },
      watchdog: {
        ...defaults.watchdog,
        ...raw.watchdog,
      },
      brain: {
        ...defaults.brain,
        ...raw.brain,
        baseUrl: process.env.KOVRA_BRAIN_BASE_URL ?? raw.brain?.baseUrl ?? defaults.brain.baseUrl,
        apiKey: process.env.KOVRA_BRAIN_API_KEY ?? raw.brain?.apiKey ?? defaults.brain.apiKey,
        model: process.env.KOVRA_BRAIN_MODEL ?? raw.brain?.model ?? defaults.brain.model,
      },
      notifications: {
        ...defaults.notifications,
        ...raw.notifications,
        enabled: raw.notifications?.enabled ?? defaults.notifications?.enabled ?? false,
      },
    };
  } catch {
    return defaults;
  }
}

export function saveKovraConfig(config: KovraConfig): string {
  mkdirSync(config.dataDir, { recursive: true });
  const configPath = join(config.dataDir, "config.json");
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return configPath;
}

const DEFAULT_PLAYBOOK = `# Kovra Team Playbook (Soft Guidelines for Super Brain)

These are soft preferences, not rigid workflow templates. Adapt them to the task:

- For small, localized fixes: dispatch directly to one available agent, verify, and finish.
- For complex architectural changes, auth/security edits, or tricky concurrency: use \`consult_peer\` to ask a second heterogeneous agent (e.g., Codex <-> Claude Code) to inspect the diff before finishing.
- Always run \`verify_task\` when a verification command is configured before reporting completion.
- Only \`escalate_to_human\` when requirements are genuinely ambiguous, irreversible/high-risk actions are needed, or agents disagree after trying alternatives.
`;

export function initKovraWorkspace(repoPath: string, customDataDir?: string): {
  configPath: string;
  playbookPath: string;
  config: KovraConfig;
} {
  const dataDir = resolve(customDataDir ?? join(repoPath, ".kovra"));
  mkdirSync(dataDir, { recursive: true });
  const config = createDefaultConfig(dataDir);
  const configPath = join(dataDir, "config.json");
  if (!existsSync(configPath)) {
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  }
  const playbookPath = join(dataDir, "playbook.md");
  if (!existsSync(playbookPath)) {
    writeFileSync(playbookPath, DEFAULT_PLAYBOOK, "utf8");
  }
  return { configPath, playbookPath, config };
}

export interface KovraRuntime {
  repoPath: string;
  config: KovraConfig;
  ledger: LedgerStore;
  router: DriverRouter;
  workspace: GitWorktreeManager;
  bus: EventBus;
  orchestrator: KovraOrchestrator;
  superRouter: SuperAgentRouter;
  brain: KovraSuperBrain;
  notifier: NotificationDispatcher;
  eventEngine: SuperAgentEventEngine;
  updateBrainConfig: (patch: Partial<BrainConfig>) => void;
  updateNotificationConfig: (patch: Partial<NotificationConfig>) => void;
  close: () => void;
}

export function createKovraRuntime(options: CreateRuntimeOptions = {}): KovraRuntime {
  const repoPath = resolve(options.repoPath ?? process.cwd());
  const baseConfig = loadOrDefaultConfig(repoPath, options.dataDir);
  const config: KovraConfig = {
    ...baseConfig,
    ...options.configOverrides,
    defaultRoutingPolicy: {
      ...baseConfig.defaultRoutingPolicy,
      ...options.configOverrides?.defaultRoutingPolicy,
    },
    watchdog: {
      ...baseConfig.watchdog,
      ...options.configOverrides?.watchdog,
    },
    brain: {
      ...baseConfig.brain,
      ...options.configOverrides?.brain,
    },
  };

  mkdirSync(config.dataDir, { recursive: true });
  const dbPath = join(config.dataDir, "kovra.db");
  const ledger = new LedgerStore(dbPath);
  const drivers = options.drivers ?? createDefaultDrivers();
  const router = new DriverRouter(ledger, drivers);
  const workspace = new GitWorktreeManager({
    worktreesRoot: join(config.dataDir, "worktrees"),
    useIsolatedWorktree: options.useIsolatedWorktree ?? true,
  });
  const bus = new EventBus(1000);
  const handoffCompiler = new HandoffCompiler(
    createLlmHandoffSummarizer(() => {
      if (options.brainCompleter) {
        return options.brainCompleter;
      }
      if (config.brain.enabled && config.brain.baseUrl && config.brain.apiKey && config.brain.model) {
        const client = new OpenAiCompatibleClient({
          baseUrl: config.brain.baseUrl,
          apiKey: config.brain.apiKey,
          model: config.brain.model,
          timeoutMs: 15_000,
        });
        return (params) => client.chatCompletion(params);
      }
      return undefined;
    }),
  );

  const hooks = new KovraHookRegistry();
  for (const ext of options.hooks ?? []) {
    hooks.register(ext);
  }

  const orchestrator = new KovraOrchestrator({
    ledger,
    router,
    workspace,
    bus,
    handoffCompiler,
    hooks,
    config,
  });
  const superRouter = new SuperAgentRouter(orchestrator);
  const brain = new KovraSuperBrain({
    orchestrator,
    repoPath,
    config: config.brain,
    completer: options.brainCompleter,
  });
  const notifier = new NotificationDispatcher(bus, config.notifications);
  const eventEngine = new SuperAgentEventEngine({
    ledger,
    workspace,
    brain,
    bus,
    repoPath,
  });

  const updateBrainConfig = (patch: Partial<BrainConfig>): void => {
    config.brain = { ...config.brain, ...patch };
    brain.updateConfig(config.brain);
    saveKovraConfig(config);
  };

  const updateNotificationConfig = (patch: Partial<NotificationConfig>): void => {
    config.notifications = {
      enabled: config.notifications?.enabled ?? false,
      ...config.notifications,
      ...patch,
    };
    notifier.updateConfig(config.notifications);
    saveKovraConfig(config);
  };

  return {
    repoPath,
    config,
    ledger,
    router,
    workspace,
    bus,
    orchestrator,
    superRouter,
    brain,
    notifier,
    eventEngine,
    updateBrainConfig,
    updateNotificationConfig,
    close: () => {
      eventEngine.stop();
      notifier.stop();
      for (const drv of router.list()) {
        try {
          void drv.dispose?.();
        } catch {
          // ignore driver dispose errors
        }
      }
      ledger.close();
    },
  };
}
