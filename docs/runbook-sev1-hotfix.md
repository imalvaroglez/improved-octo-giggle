# Runbook: vía urgente Sev-1 (contención, hotfix y verificación)

La vía urgente restablece una operación crítica durante un Sev-1, manteniendo el mismo gate productivo de GitHub Actions que usa la ventana ordinaria. El PO declara el incidente y autoriza explícitamente la publicación; no existe bypass directo desde una estación local. La vía ordinaria y el reuso de CI de #227 siguen disponibles.

## 1. Declarar el incidente

Solo el PO declara un Sev-1. Umbral: corrupción/pérdida activa de datos
financieros o existencias, cobro o saldo indebido causando operaciones
incorrectas, exposición de datos, o bloqueo de una operación crítica de venta o atención sin
alternativa segura. Un fallo visual es urgente pero no Sev-1 por sí mismo.

Al declarar: una sola issue (la del incidente), un responsable de la
contención, y pausa de features nuevas mientras exista daño activo.

## 2. Contener primero (paralelo al diagnóstico)

- **Contención específica del flujo inseguro** si es más rápida que un release
  (p. ej. deshabilitar el paso afectado). Preferible cuando existe.
- **Rollback de Vercel** solo como contención de la APP: un rollback NO revierte
  Firestore, reglas ni operaciones monetarias — cualquier reparación de datos es
  un cambio separado, exacto y autorizado. La versión inmediatamente anterior
  puede contener el mismo defecto: no presumirla segura.
- Respaldos: verificar el backup reciente ANTES de cualquier reparación.

## 3. El hotfix y su release

### Vía Sev-1 por GitHub Actions (parche de aplicación)

**Alcance exclusivo: parches de aplicación.** La excepción no incluye desplegar reglas de Firestore ni índices (requieren su ruta separada con CI completo y paridad verificada del desplegado) ni reparar datos (requieren alcance exacto, respaldo verificado y una autorización expresa separada del PO).

1. Identifica el despliegue activo, su SHA y el ID de despliegue para rollback. Crea una rama de hotfix desde la punta de `main` y registra en la issue quién declaró el Sev-1 y quién autorizó la publicación productiva, con fecha/hora de cada decisión, operación bloqueada y resultado esperado. No publiques un parche que solo exista en el commit histórico de producción.
2. Reproduce el fallo con datos sintéticos en local. Aplica el cambio mínimo y comprueba que la regresión falla antes y pasa después. Usa emulador si el flujo toca Auth, Firestore, cobros o existencias. Si el fallo no se reproduce, registra qué evidencia falta y elige una contención que puedas verificar.
3. Comprueba que el parche es compatible con las reglas, índices y esquema que ya están en producción. Si necesita cambiar alguno, usa el flujo de CI correspondiente. No leas ni escribas datos de producción desde desarrollo.
4. Integra el parche mínimo mediante PR y revisión humana. Espera CI completo en verde para el SHA integrado en `main`; registra ese SHA y confirma que `main` no avanzó antes del despacho. La ruta Sev-1 puede reutilizar ese CI exacto mediante `ci.yml` desde `main` con `release_production=true` y `sev1_reuse_ci=true`. Si `main` avanzó, evalúa el nuevo SHA: no afirmes que el candidato sigue siendo el ya probado. **Toda publicación pasa por GitHub Actions.** Cron de ventana, despacho manual y Sev-1 convergen en `deploy-functions`; el verificador #693 debe aprobar antes de la primera mutación Firebase. Reglas y web dependen de ese éxito. Ausencia, expiración o firma inválida detiene toda la cadena. No ejecutes `firebase deploy`, `vercel deploy --prod` ni `vercel promote` desde una estación local. Una excepción de #693 debe limitarse a un componente e intento y seguir el procedimiento firmado del contrato; el reintento conserva `run_id` con `gh run rerun <run_id>` y necesita nueva autorización para el intento siguiente.

5. Comprueba la versión en el dominio público y pide a la operadora que reintente su tarea conservando el borrador. Si la comprobación falla, vuelve al despliegue previo identificado y registra el resultado.
6. Registra SHA integrado/liberado, versión, despliegue y evidencia. La integración sucede antes de publicar y sigue las revisiones del repositorio; conserva el despliegue previo identificado para rollback.

Ejemplo: #391, versión 1.15.3. Se reprodujo el rechazo al sustituir colores de una ficha borrada, se publicó sobre la 1.15.1 y la operadora pudo guardar el pedido existente.

### Reuso de CI cuando el commit exacto ya está probado

1. Prepara un PR mínimo desde `main`: parche + regresión exacta del incidente +
   **versión incrementada y notas** (el release guard sigue vigente en la vía
   Sev-1 — no se omite; vive en `deploy-functions`, la primera mutación de
   producción de un release). Merge con revisión humana.
2. Un revisor humano integra el PR. Esperar el CI del push integrado (`build-test` + `rules-and-e2e`) y registrar el SHA.
3. Confirmar que `main` sigue en ese SHA y despachar la vía Sev-1:

   ```bash
   gh workflow run ci.yml --ref main -f release_production=true -f sev1_reuse_ci=true
   ```

4. Verificar que la corrida y la publicación refieren al SHA aprobado. Si otra integración movió `main`, detener la publicación y volver a evaluar el nuevo SHA y su CI; nunca se publica un árbol que no corresponda al parche revisado.

### Qué hace `sev1_reuse_ci` (y qué no)

- `sev1-verify` corre `scripts/check-sev1-ci-reuse.cjs`, que **falla cerrado**
  y solo aprueba el reuso si, para el commit exacto despachado:
  - es la punta actual de `origin/main`;
  - existe una corrida completada y exitosa del workflow CI con evento `push`
    para ese SHA; y
  - esa corrida tiene los jobs `build-test` y `rules-and-e2e` en `success`
    (un push solo-documentación da run verde SIN esas suites: no cuenta).
- Aprobado el reuso, `build-test` y `rules-and-e2e` se saltan y el release
  continúa: `deploy-functions` (con release guard), `deploy-rules` (paridad) y
  `deploy` (producción).
- Rechazado el reuso (SHA distinto, CI inexistente o fallido, corrida de PR,
  SHA no-punta), el release **no ocurre**: corre las suites o despacha desde la
  punta tras integrar el hotfix.
- Sin `sev1_reuse_ci`, el despacho corre TODO como siempre — la vía normal no
  cambia en nada.

## 4. Verificar y cerrar

- Versión servida (`<meta name="store-os-version">` en la URL de producción),
  actualización de PWA y recorrido crítico (sin perder capturas en curso).
- Señal verificable de que el error cesó (la métrica del incidente).
- Registrar en la issue: tiempos (declaración→contención, aprobación→disponibilidad),
  SHA liberado, versión y evidencia de verificación.

## 5. Casos de prueba a partir de respaldos

Usa el respaldo cifrado y verificado solo como referencia local autorizada. Antes de preparar un fixture, anota qué relaciones provocan el fallo (por ejemplo, un pedido que apunta a una ficha eliminada y dos fichas nuevas). Reconstruye esas relaciones con IDs, nombres, claves, fechas e importes sintéticos. Conserva las condiciones de negocio que afectan la reproducción, como cantidad, estado, variante y existencia; excluye nombres reales, contactos, cuentas, notas, imágenes, referencias privadas y credenciales.

Revisa los campos del fixture con una lista de lo que se necesita para la prueba. Comprueba que reproduce el rechazo y que el parche lo resuelve en `store-os-dev` con servicios en localhost. Solo el fixture sintético y su prueba van a Git o CI. El respaldo y sus extractos permanecen fuera de Git, CI y servicios externos.

## 6. Ensayo (a ejecutar tras integrar este cambio)

Ensayar en dev con incidentes sintéticos, sin tocar producción:

1. **Guarda pura**: `node scripts/check-sev1-ci-reuse.cjs --self-test` (9 casos:
   camino verde, push doc-only, suite fallida, corrida de PR, SHA no-punta,
   SHA de otro commit, SHA malformado, sin corridas, jobs de otra corrida).
2. **Rechazos del guard en vivo**: despachar `sev1_reuse_ci=true` con un SHA
   sin CI verde (p. ej. recién empujado) → `sev1-verify` debe fallar y NO
   ejecutarse `deploy`/`deploy-rules`.
3. **Aprobación**: tras un push con CI verde, despacho Sev-1 → medir el tiempo
   de aprobación→disponibilidad contra el despacho normal (~12 min de suites
   ahorrados).
4. **Vía normal intacta**: un push normal y un despacho `release_production`
   sin `sev1_reuse_ci` deben correr ambas suites como hoy.
5. **Destino Firebase cruzado**: confirmar que la vía Sev-1 no evade el guard
   de entorno — `check-env.cjs` corre dentro del `vercel build` del deploy con
   los secrets del environment Production, independiente de las suites
   saltadas; un bundle apuntando a `store-os-dev` no puede pasar a producción
   por ninguna vía.
6. Retorno compatible: ensayar el flujo de rollback de Vercel en el entorno de
   preview (elegibilidad del plan, sin contratar nada).

## Fuentes

- Workflow vigente: `.github/workflows/ci.yml`
- Guard: `scripts/check-sev1-ci-reuse.cjs`
- Vercel instant rollback: https://vercel.com/docs/instant-rollback
- Uso seguro de Actions: https://docs.github.com/en/actions/reference/security/secure-use
