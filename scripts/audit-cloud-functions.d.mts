type AuditStatus = string;
type GcloudRead = (args: string[]) => { status: string; value?: unknown; reason?: string };

export function auditProject(project: string, read?: GcloudRead): {
  project: string;
  status: AuditStatus;
  inventoryStatus?: AuditStatus;
  functions: Record<string, { status: AuditStatus; [key: string]: unknown }>;
  outsideContract: Array<Record<string, unknown>>;
  [key: string]: unknown;
};

export function isIncomplete(projectReport: {
  status: AuditStatus;
  inventoryStatus?: AuditStatus;
  functions?: Record<string, { status: AuditStatus }>;
}): boolean;
