# Contrato del comprobante de recuperación antes de publicar

El gate `scripts/check-production-backup-evidence.mjs` valida metadatos y firmas. No contacta Firebase, no consulta respaldos reales y no acredita por sí solo que una restauración real ocurrió. Una evidencia sintética verifica únicamente la lógica del gate.

## Fuentes protegidas

- El custodio independiente de Release emite un JSON firmado con Ed25519. CI valida `signature` mediante `STOREOS_BACKUP_EVIDENCE_PUBLIC_KEY` (variable del environment `Production`) y lee el comprobante de `STOREOS_BACKUP_EVIDENCE_JSON` (secret del mismo environment). No se guardan documentos, usuarios, objetos, hashes de datos personales ni respaldos en el repositorio.
- Una excepción es un objeto separado, firmado con una clave pública exclusiva del PO (`STOREOS_PO_EXCEPTION_PUBLIC_KEY`). Debe contener `authorizedBy: "PO"`, SHA de 40 hex, ventana exacta, motivo y `expiresAt`. CI la valida solo contra el SHA/ventana de esa ejecución; nunca sustituye la firma del custodio ni la validación periódica. Si no se publica esa clave, no se aceptan excepciones.
- La ventana GitHub Actions se identifica como `YYYY-MM-DD:<candidate SHA>` en UTC. En la vía directa Sev-1 se usa el mismo valor (`date -u +%F` más SHA). El comprobante normal acredita el estado de recuperación; CI escribe la pareja SHA/ventana que tomó la decisión.
- No se han creado ni configurado estos secretos/variables ni claves productivas. Mientras falte el comprobante o la clave pública de su custodio, toda mutación productiva por CI se bloquea. La clave del PO solo es necesaria para aceptar excepciones y su ausencia las hace fallar cerradas. Configurar el origen requiere custodio, rotación, revisión de permisos y una estrategia aprobada para Auth/Storage; este cambio no realiza esa operación.

## Campos y reglas

`version: 1`, `createdAt`, `custody`, `components` y `periodicRestoreValidation` van cubiertos por la firma del custodio.

- `custody`: `protected: true`, identidad de custodio distinta de `releaseSession` y `independentRecoveryCheck: true`.
- `components.firestore`, `.auth` y `.storage`: estrategia identificada y aprobada (`strategyId`, `strategyApproved`), `backupId`, `backupAt`, `restoreVerifiedAt` no futuro, `restoreIsolated: true`, destino aislado (`restoreTargetId`), referencia de evidencia (`restoreEvidence`) e `integrity`. Firestore exige además una programación diaria (`schedule.cadence: "daily"`) cuya última ejecución terminó correctamente, y copia dentro de 36 h. Auth/Storage necesitan `freshnessMaxAgeHours` explícito conforme a su estrategia aprobada.
- Integridad: si hay SHA-256, debe ser válido y existir comprobación independiente de disponibilidad. Si el proveedor no da hash, se exige identidad inmutable, evidencia de integridad disponible y disponibilidad comprobada de forma independiente.
- `periodicRestoreValidation` contiene una entrada por servicio, cada una con `verifiedAt`, `nextDueAt` y referencia de evidencia (`evidenceRef`); cada intervalo debe ser positivo, no exceder 30 días y no estar vencido. La evaluación económica de esa cadencia permanece pendiente antes de producción.
- Cada servicio requiere tanto la prueba inicial de restauración aislada (`restoreVerifiedAt`) como la validación periódica del mecanismo. No son evidencia intercambiable.

El job `deploy-functions` valida el contrato antes de la primera mutación Firebase; `deploy-rules` y la publicación web dependen de ese éxito. El runbook Sev-1 directo ejecuta el mismo verificador antes de `vercel deploy --prod`. No habilitar ni ejecutar despliegues para probar esta integración.
