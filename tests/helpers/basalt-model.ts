import type { BasaltModel, BasaltModelCapabilities } from "basalt-typescript-sdk";

const EMPTY_CAPABILITIES: BasaltModelCapabilities = {
  tools: null,
  parallelTools: null,
  vision: null,
  video: null,
  reasoningEffort: null,
  systemRole: null,
  preserveReasoning: null,
};

export type BasaltModelFixture = Partial<Omit<BasaltModel, "capabilities">> & {
  id: string;
  capabilities?: Partial<BasaltModelCapabilities>;
};

export function makeBasaltModel(overrides: BasaltModelFixture): BasaltModel {
  return {
    state: "loaded",
    stateRaw: "loaded",
    stateError: null,
    asleep: false,
    contextLength: null,
    contextSource: null,
    contextConflicts: [],
    inputModalities: null,
    outputModalities: null,
    reasoning: null,
    source: null,
    ownedBy: null,
    created: null,
    parent: null,
    kv: null,
    card: null,
    elasticKvCeiling: null,
    parkedMib: null,
    running: null,
    queued: null,
    props: null,
    ...overrides,
    capabilities: {
      ...EMPTY_CAPABILITIES,
      ...overrides.capabilities,
    },
  };
}
