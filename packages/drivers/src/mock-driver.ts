import type {
  AgentDriver,
  DriverHealth,
  DriverProfile,
  NormalizedAgentEvent,
  WorkerRunInput,
} from "../../core/src/index.ts";

export type MockRunHandler = (
  input: WorkerRunInput,
) => AsyncIterable<NormalizedAgentEvent> | Iterable<NormalizedAgentEvent>;

export class MockDriver implements AgentDriver {
  readonly profile: DriverProfile;
  private readonly handler: MockRunHandler;
  private available: boolean;
  readonly receivedPrompts: string[] = [];

  constructor(options: {
    id: string;
    displayName?: string;
    costTier?: 1 | 2 | 3;
    qualityTier?: 1 | 2 | 3;
    strengths?: DriverProfile["strengths"];
    available?: boolean;
    handler: MockRunHandler;
  }) {
    this.profile = {
      id: options.id,
      displayName: options.displayName ?? `Mock (${options.id})`,
      protocol: "mock",
      costTier: options.costTier ?? 1,
      qualityTier: options.qualityTier ?? 2,
      strengths: options.strengths ?? ["implement", "review", "fix"],
    };
    this.available = options.available ?? true;
    this.handler = options.handler;
  }

  setAvailable(value: boolean): void {
    this.available = value;
  }

  async probeHealth(): Promise<DriverHealth> {
    return {
      driverId: this.profile.id,
      available: this.available,
      protocol: "mock",
      version: "mock-1.0.0",
      reason: this.available ? undefined : "Mock driver disabled",
    };
  }

  async *startRun(input: WorkerRunInput): AsyncIterable<NormalizedAgentEvent> {
    this.receivedPrompts.push(input.prompt);
    const iterable = this.handler(input);
    for await (const event of iterable) {
      if (input.signal.aborted) break;
      yield event;
    }
  }
}
