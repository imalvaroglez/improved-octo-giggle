export function collectEmittedEndpointIssues(
  functions: Record<string, { __endpoint?: Record<string, unknown> }>,
  contract: {
    callables: string[];
    generation: string;
    region: string;
    sourceOptions: Record<string, unknown>;
    emittedOmissions?: Record<string, { reason: string }>;
  },
): Array<{ code: string; name: string; field?: string; reason?: string }>;
