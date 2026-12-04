export const AUDIT_STATUSES: Readonly<Record<string, string>>;
export function validateProjects(projects: string[], allowedProjects: string[]): string[];
export function classifyReadError(error: unknown): string;
export function sanitizeIamPolicy(policy: unknown): { status: string; bindings: Array<Record<string, unknown>> };
export function assessInvokerPolicy(policy: unknown, contract: { role: string; member: string }): Record<string, any>;
export function normalizeEffectiveFunction(functionRecord: Record<string, any>, contract: { effectiveOptions: Record<string, unknown> }): Record<string, any>;
export function compareEffectiveReports(dev: Record<string, any>, production: Record<string, any>, callableNames: string[], allowedDifferences?: Array<{ field: string; reason: string }>): Array<Record<string, any>>;
