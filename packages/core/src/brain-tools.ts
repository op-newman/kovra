import type { OpenAiToolDefinition } from "./openai-client.ts";

export const VERIFY_SHELL = process.platform === "win32" ? "cmd.exe" : "sh";

export const BRAIN_TOOLS: OpenAiToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "create_and_dispatch_task",
      description:
        "Create an engineering task on a registered project and run a coding worker asynchronously. Use only for real repository work (coding, debugging, codebase research/review); answer general chat directly.",
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "Brief, concrete task goal and hard scope boundaries (2–4 plain sentences)." },
          projectId: {
            type: "string",
            description: "Target project ID or name. Defaults to the conversation's focused project or sole registered project.",
          },
          driverId: {
            type: "string",
            description: "Optional preferred driver ('codex', 'claude-code', 'dsh'). Omit for automatic routing.",
          },
          role: {
            type: "string",
            enum: ["architect", "implement", "fix", "research", "review"],
            description: "Worker role. Defaults to 'implement'.",
          },
          workspaceMode: {
            type: "string",
            enum: ["local-readonly", "local-inplace", "isolated"],
            description: "Optional override. Omit to let Kovra's workspace policy choose automatically.",
          },
          detached: {
            type: "boolean",
            description: "Optional override for isolated worktrees (defaults to policy).",
          },
          reuseTaskId: {
            type: "string",
            description: "Optional existing task ID whose workspace should be reused.",
          },
          verifyCommand: {
            type: "string",
            description: `Optional verification command executed from the task's worktree root via ${VERIFY_SHELL} (for subdirectories, target them from the root, e.g. 'npm --prefix <dir> test'). Providing verifyCommand on research/review auto-isolates onto a detached worktree so tests run safely without touching the main working tree.`,
          },
          acceptanceCriteria: {
            type: "array",
            items: { type: "string" },
            description: "Concrete acceptance criteria the worker must satisfy.",
          },
        },
        required: ["goal"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_task_dag",
      description:
        "Split a multi-module goal into a dependency-aware Task DAG. Independent nodes run in parallel, integrate serially into a shared parent branch, and unlock downstream nodes automatically.",
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "Overall parent goal." },
          projectId: {
            type: "string",
            description: "Target project ID or name. Defaults to the conversation's focused project or sole registered project.",
          },
          acceptanceCriteria: {
            type: "array", items: { type: "string" },
            description: "Shared parent acceptance criteria propagated to all child workers.",
          },
          verifyCommand: {
            type: "string",
            description: `Optional full integration verification command executed from the parent worktree root via ${VERIFY_SHELL} after all subtasks merge.`,
          },
          maxParallel: {
            type: "integer",
            description: "Max concurrent subtasks (default 2, max 8).",
          },
          nodes: {
            type: "array",
            description: "Subtask nodes with optional dependency keys.",
            items: {
              type: "object",
              properties: {
                key: { type: "string", description: "Short unique node key (e.g. 'schema', 'api', 'tests')." },
                goal: { type: "string", description: "Self-contained subtask goal." },
                dependsOn: {
                  type: "array",
                  items: { type: "string" },
                  description: "Upstream node keys that must integrate first.",
                },
                driverId: { type: "string" },
                role: { type: "string", enum: ["architect", "implement", "fix", "research", "review"] },
                verifyCommand: { type: "string" },
                acceptanceCriteria: { type: "array", items: { type: "string" } },
              },
              required: ["key", "goal"],
            },
          },
        },
        required: ["goal", "nodes"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "dispatch_worker",
      description: "Asynchronously run a follow-up worker turn on an existing task's workspace.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          instruction: { type: "string", description: "Focused instruction for this follow-up run." },
          driverId: { type: "string", description: "Optional explicit driver id." },
          role: { type: "string", enum: ["architect", "implement", "fix", "research", "review"] },
        },
        required: ["taskId", "instruction"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "handoff_task",
      description: "Compile a structured handoff brief and transfer an existing task asynchronously to another agent.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          toDriver: { type: "string", description: "Optional target driver id; omits to auto-pick a different healthy driver." },
          nextStepInstruction: { type: "string", description: "Guidance for the receiving agent." },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "consult_peer",
      description:
        "Read-only technical consultation or review with a peer agent against a task's live diff (no file edits). Set async=true for deeper reviews.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          question: { type: "string", description: "Specific technical question or review request." },
          driverId: { type: "string", description: "Optional peer driver id; defaults to a different driver from the last author." },
          async: { type: "boolean", description: "Run asynchronously in background and wake up Brain on completion." },
        },
        required: ["taskId", "question"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "verify_task",
      description: `Run an objective verification command (tests/build/lint) from a task's worktree root via ${VERIFY_SHELL} and return pass/fail output.`,
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          command: {
            type: "string",
            description: `Optional command override run from the worktree root via ${VERIFY_SHELL}; uses task's verifyCommand if omitted.`,
          },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "escalate_to_human",
      description: "Pause a task in WAITING_APPROVAL when human judgment is genuinely required.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          question: { type: "string" },
          reason: { type: "string" },
          options: { type: "array", items: { type: "string" } },
        },
        required: ["taskId", "question", "reason"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_task",
      description: "Read a task's status, runs, decisions, dead-ends, consultations, and live workspace diff.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_run_output",
      description: "Read the un-truncated summary of a worker run (up to 16000 chars; defaults to latest run).",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          runId: { type: "string", description: "Optional run id; defaults to latest run." },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_task",
      description: "Stop a running background task and terminate its worker process.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "recall_memory",
      description:
        "Search long-term memories, past task decisions, dead-ends, historical tasks, and other conversations on demand (Chain of Recall step 1). Returns concise index cards with refId/taskId/sessionId for optional drill-down.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keywords, symbols, file names, error snippets, or topic to search.",
          },
          types: {
            type: "array",
            items: { type: "string", enum: ["memory", "decision", "dead_end", "task", "conversation"] },
            description: "Optional source filter; defaults to searching all sources.",
          },
          scope: {
            type: "string",
            enum: ["repo", "global", "all"],
            description: "Scope filter (default 'all', prioritizing the active project).",
          },
          limit: {
            type: "integer",
            description: "Max hits to return (default 8, max 20).",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_session_excerpt",
      description:
        "Read messages around a matched sequence number from another conversation session (Chain of Recall step 2 for conversation hits).",
      parameters: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          aroundSeq: { type: "integer", description: "Optional messageSeq from recall_memory; defaults to latest turns." },
          radius: { type: "integer", description: "Messages before/after aroundSeq (default 4, max 10)." },
        },
        required: ["sessionId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_repo_memory",
      description:
        "Save or update a durable repository convention, pitfall, or user preference (upserts by key). Set pinned=true only for core always-on rules.",
      parameters: {
        type: "object",
        properties: {
          key: { type: "string", description: "Short stable identifier (e.g. 'windows-verify-shell', 'no-lodash')." },
          content: { type: "string" },
          scope: { type: "string", enum: ["repo", "global"] },
          pinned: {
            type: "boolean",
            description: "Pin to always-on hot memory in system prompt (reserve for high-priority rules; default false).",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Optional search tags.",
          },
        },
        required: ["key", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_memory",
      description: "Delete an outdated or incorrect memory entry by id or key.",
      parameters: {
        type: "object",
        properties: {
          idOrKey: { type: "string" },
        },
        required: ["idOrKey"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_run_diff",
      description: "Inspect the workspace diff produced by a single worker run.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          runId: { type: "string", description: "Optional run id; defaults to latest run." },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "rollback_task_checkpoint",
      description: "Restore a task's workspace to an earlier run's checkpoint and record discarded runs as dead-ends.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          targetRunId: { type: "string", description: "Run ID whose checkpoint should be restored." },
          mode: {
            type: "string",
            enum: ["after", "before"],
            description: "'after' (default) restores post-run state; 'before' restores pre-run state.",
          },
          reason: { type: "string", description: "Why the later attempt is being rolled back." },
        },
        required: ["taskId", "targetRunId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "apply_to_local",
      description: "Apply an isolated task's changes onto the local main working tree with an undo checkpoint.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_branch_from_workspace",
      description: "Promote a detached-HEAD isolated workspace to a named Git branch.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          branchName: { type: "string", description: "Optional branch name (defaults to kovra/<taskId>)." },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "clear_driver_cooldown",
      description: "Clear an active rate-limit cooldown for a driver.",
      parameters: {
        type: "object",
        properties: {
          driverId: { type: "string" },
        },
        required: ["driverId"],
      },
    },
  },
];
