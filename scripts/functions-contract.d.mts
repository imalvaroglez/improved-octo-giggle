export interface CallableContract {
  callables: string[];
  sourceOptions: Record<string, unknown>;
  [key: string]: unknown;
}

export interface CallableContractIssue {
  code: string;
  name: string;
  message?: string;
}

export function collectCallableContractIssues(input: {
  contract: CallableContract;
  entrySource: string;
  readModule: (module: string) => string;
}): CallableContractIssue[];
