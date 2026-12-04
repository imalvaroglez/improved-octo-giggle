# Diagnóstico y recuperación de una publicación parcial (#684)

Este procedimiento diagnostica versiones mezcladas y prepara una decisión. La recolección es de solo lectura; el simulador usa fixtures locales. **No despliega, restaura, modifica reglas, cambia tráfico, actualiza tags ni lee datos de clientes.** Toda consulta live a recursos de producción también requiere autorización expresa de lectura; sin ella, usa artefactos de CI previamente autorizados o marca el campo `unknown`. Cualquier avance o rollback productivo requiere autorización explícita del PO y la ruta guardada de GitHub Actions. El gate #693 debe aprobar para el SHA, ventana, `GITHUB_RUN_ID` y `GITHUB_RUN_ATTEMPT` de ese intento. Una ejecución nueva requiere evidencia/autoridad nueva.

## Roles y evidencia mínima

El responsable de Release recopila el estado; Development aporta el diff y contratos; Testing independiente confirma las pruebas del SHA; solo el PO decide avance o rollback cuando el alcance implica compatibilidad, dinero o inventario. La evidencia por componente de #685 es necesaria para completar un incidente real. Si no está disponible, la clasificación es **desconocida** y se detiene la decisión.

Abre un registro de incidente con hora UTC, URL e ID de corrida, SHA candidato y SHA previamente publicado. No copies tokens, documentos, identidades de clientes ni contenido de logs con datos personales. Registra una fila por componente:

| Componente | Evidencia de estado efectivo | SHA/revisión identificada | Resultado |
|---|---|---|---|
| Frontend (deployment, alias y assets cacheados) | Run/artefacto #685, URL del deployment, estado y SHA asociado; `vercel inspect <deployment-url>` es una consulta. La compatibilidad de assets previos/candidate debe tener evidencia de CI/Preview con la pareja de versiones | SHA del bundle y destino del alias; estado cache compatible/incompatible/desconocido | `candidate`, `previous`, `other` o `unknown`; cache es un eje aparte |
| Cloud Functions | Artefacto #685: nombre, generación/revisión, tráfico y referencia de corrida; auditoría IAM efectiva cuando aplique | SHA de origen y revisión/servicio observado | `candidate`, `previous`, `other` o `unknown` |
| Firestore Rules | `node scripts/check-rules-deployed.cjs --project store-os-f7cf8` compara lo servido con el checkout; registra qué SHA se usó y el resultado | SHA del checkout comparado y hash de contenido desplegado, si #685 lo aporta | `candidate`, `previous`, `other` o `unknown` |
| Storage Rules | La misma comprobación de Rules, anotada por separado de Firestore | SHA del checkout comparado y hash de contenido desplegado, si #685 lo aporta | `candidate`, `previous`, `other` o `unknown` |
| Tags de release | `gh run view <run-id> --json databaseId,headSha,status,conclusion,jobs,url`; inspecciona los tags/summary de esa corrida | `release/<version>` y `release/last` | SHA observado o `unknown` |

El comando de reglas es de solo lectura y compara con el checkout que lo ejecuta; por sí mismo **no demuestra** que la regla desplegada corresponda a un SHA histórico. Para atribuirla, #685 debe identificar el contenido/revisión y su comparación con los archivos de ese SHA. Si el proveedor no expone una revisión, registra `unknown`, no la infieras del tag. Una respuesta HTTP no callable, 403/HTML, API sin permiso o inventario incompleto también es `unknown`; no repitas sondas contra producción. Ese productor/preflight corresponde a #683 y requiere autorización para su lectura live.

Captura una vez la evidencia de recuperación firmada, vigente y vinculada al candidato/ventana/ejecución mediante el contrato [#693](production-backup-evidence.md). Si falta, venció o no coincide, la salida es **STOP: no hay acción productiva**. Un respaldo no prueba compatibilidad ni autoriza rollback.

## Matriz de diagnóstico y decisión

`previous` significa el SHA efectivo registrado antes de la corrida fallida; no se deduce del nombre de versión. La matriz propone qué evidencia reunir y qué decisión elevar. No concede permiso para ejecutar la acción.

| Estado verificado | Diagnóstico | Siguiente paso permitido | Límite de decisión |
|---|---|---|---|
| Functions=candidate; reglas y frontend=previous (fallo después de Functions) | Publicación parcial en Functions | Comparar contrato callable, esquemas y reglas; verificar la compatibilidad con clientes activos sin leer datos personales | Si compatible, proponer forward-fix por CI. Si incompatible, evaluar reversibilidad. PO elige; nunca reintentar deploy directamente |
| Functions y ambas reglas=candidate; frontend=previous (fallo después de Rules) | Clientes previos operan contra Functions/Rules nuevas | Revisar compatibilidad hacia atrás de reglas, callables y datos; verificar pruebas sobre el candidato | Si desconocida, HOLD. Forward-fix o rollback requieren evidencia y autorización PO |
| Todos los componentes=candidate; tag todavía=previous | Estado servido puede ser consistente; trazabilidad incompleta | Reconciliar resumen de CI, alias/frontend y evidencia por componente. Solo después, presentar la actualización del tag por la ruta autorizada | Un tag atrasado no demuestra fallo ni justifica redeploy; no cambiar tags desde diagnóstico |
| Cualquier componente=other, sin SHA, permiso insuficiente o evidencia contradictoria | Estado no reconciliado | HOLD, proteger el resumen de la corrida y pedir evidencia autorizada que falta | No inferir la versión, no mutar y no volver a sondear |
| Compatibilidad de datos/callables o assets cacheados desconocida, o #693 inválido | No existe base verificable para avanzar/retroceder | STOP | Ninguna excepción implícita; solo la excepción #693 firmada, exacta y de un único intento puede abrir su gate |

### Selección del camino

1. **Forward-fix:** elegible para proponer solo si cada SHA efectivo está probado, la compatibilidad hacia adelante/atrás y los assets cacheados está explícita, el gate #693 corresponde al mismo intento y el cambio correctivo tiene pruebas/CI. El PO autoriza; Release despacha CI desde `main` en el orden normal **Functions → Firestore/Storage Rules → frontend**. No se corrige la causa desplegando desde una estación.
2. **Rollback:** elegible para proponer solo si la incompatibilidad está demostrada, el SHA previo está identificado por componente, y el rollback no revierte escrituras/datos de forma insegura ni elimina evidencia. Revertir Functions o Rules puede afectar clientes y seguridad: Testing debe validar el candidato de recuperación y el PO debe autorizar el despacho guardado. Preparar el rollback como corrección/reversión revisada en un PR hacia `main`; no despachar un SHA histórico ni usar restauración de datos como sustituto de rollback de código/reglas. Aplicar el orden guardado del pipeline **Functions → Firestore/Storage Rules → frontend** y revalidar cada componente.
3. Si ambas rutas tienen incertidumbre o la evidencia es contradictoria, **HOLD**. Primero resolver inventario, permisos, compatibilidad y reversibilidad. Una contingencia Sev-1 conserva sus gates y su autorización específica.

## Ejercicio sintético reproducible

Desde la raíz del repositorio ejecuta `npm run test:release-recovery`. Los fixtures en `scripts/fixtures/partial-release-recovery.json` cubren fallo después de Functions, fallo después de Rules con compatibilidad desconocida, cache frontend desconocido, frontend desplegado con tag pendiente, una propuesta de forward-fix, una propuesta de rollback y evidencia #693 ausente. El simulador `scripts/partial-release-recovery.mjs` solo clasifica los SHA proporcionados y **siempre devuelve `mutationAllowed: false`**.

Resultados esperados: forward-fix pendiente de aprobación; HOLD por compatibilidad de componente desconocida; HOLD por cache desconocido; reconciliación de metadatos sin redeploy; rollback pendiente de aprobación; STOP al faltar evidencia de recuperación. Estas pruebas verifican únicamente la lógica sintética; no validan proveedores, IAM, reglas desplegadas, datos, compatibilidad real ni recuperación efectiva.

## Registro, reintento y cierre

Para cada observación conserva fuente, hora UTC, corrida, SHA y estado del componente. Separa `observed` de `hypothesis`; adjunta solo IDs/referencias protegidas. Testing registra su evidencia independiente por SHA. El PO deja decisión y autorización explícitas en la issue/ventana. Release repite un inventario completo y fresco antes de cada nuevo intento, confirma el gate #693 para el nuevo `GITHUB_RUN_ID` y `GITHUB_RUN_ATTEMPT`, verifica el resultado de CI y vuelve a comprobar frontend, Functions, Firestore Rules, Storage Rules y tags. No cierra #684 ni marca publicación completa hasta reconciliar las cinco filas.

Después del diagnóstico, elimina únicamente archivos temporales creados por esta sesión, confirma que no dejó exportaciones con datos de clientes y registra la retención de evidencias según el repositorio protegido. El procedimiento no crea recursos ni produce cargos; no hay recursos que limpiar en el ejercicio sintético.
