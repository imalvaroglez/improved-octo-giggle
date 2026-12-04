# Store OS — Lean SDLC

Este Lean SDLC rige el **desarrollo del producto**. La issue contiene el contrato y el [tablero Store OS](https://github.com/users/imalvaroglez/projects/1) registra su estado.

## Clasifica el trabajo antes de elegir el proceso

- **Gobierno y administración:** las decisiones explícitas del PO rigen de inmediato. Aplica cambios administrativos autorizados sin esperar una versión de Store OS. Si requieren archivos versionados, usa el control de cambios del repositorio; su integración no es requisito para que la decisión tenga vigencia y no implica por sí sola una liberación del producto.
- **Operación, mantenimiento e incidentes:** separa contención/recuperación inmediata, diagnóstico de causa raíz, corrección permanente y prevención. Recupera el servicio mediante acciones autorizadas, seguras, verificables y reversibles cuando corresponda; no esperes un PR de mejora si hay una vía segura. El código operativo conserva control de versiones y validaciones/revisiones proporcionales al riesgo.
- **Desarrollo del producto:** todo cambio que afecte comportamiento, interfaz, datos, reglas, seguridad o funcionamiento de Store OS sigue Development → Testing → Release, con TDD, CI, revisiones independientes y verificación de publicación.

La categoría no reduce las restricciones de seguridad, privacidad, permisos, integridad de datos ni cero costos. Si una tarea cruza categorías, aplica a cada parte su control correspondiente.

Asignación vigente: **Codex en Development; ZCode en Testing independiente; ZCode en Release mediante una sesión separada**. Conserva los horarios y el mecanismo de publicación existentes.

## Development

- Retoma historias de **En progreso**, incluidas las devueltas por Testing, y toma las de **Por iniciar** dentro del objetivo. Ordena por prioridad y dependencias. Reutiliza rama, worktree y PR si existen. Para un cambio nuevo, abre una rama desde `main`, registra responsable y worktree en la issue y muévela a En progreso.
- Para UI nueva o modificada, diseña antes la composición, jerarquía, estados y respuesta responsive. Antes del handoff, abre la aplicación, inspecciona las superficies afectadas y corrige problemas visuales observables. Puede delegar tareas especializadas cuando aporten valor; coordina responsabilidades y evita escritores concurrentes sobre los mismos archivos.
- Implementa con TDD. Observa que la prueba falla por la razón esperada, haz el cambio, comprueba que pasa y ejecuta las regresiones relacionadas. Para cambios sin comportamiento ejecutable, verifica directamente el resultado. Elige typecheck, build, reglas, E2E o Preview local según las superficies afectadas y el riesgo.
- **Definition of Done de Development.** El alcance y los criterios de la issue están implementados. Las pruebas enfocadas, las regresiones relacionadas y las comprobaciones técnicas aplicables pasan. El draft PR enlaza la issue con `Refs #N` e indica qué cambió, verificaciones y resultados, y riesgos o validaciones pendientes para Testing cuando apliquen. El commit enviado tiene CI iniciado y el worktree queda limpio. El trabajo operativo sin código registra su evidencia en el lugar operativo correspondiente y no se convierte por defecto en una entrega de producto.
- Al cumplir esa definición, Development mueve la issue a **Testing** y sigue con la siguiente. Puede abrir el draft antes para iniciar CI. El handoff no espera el resultado de CI, Code Review ni UX Review. Una autorreflexión breve, si hay un aprendizaje transferible, tampoco retrasa el handoff.
- Antes de cerrar la sesión, vuelve a consultar En progreso y Por iniciar del objetivo y sigue hasta transferir todo lo ejecutable. Consultar, diagnosticar o escribir un plan no completa una implementación. Un defecto técnico conocido requiere corrección. Solo se acepta como bloqueo una decisión reservada al PO, una dependencia externa que no pueda resolverse dentro del alcance, otra sesión verificablemente activa o un límite técnico efectivo. Deja evidencia y siguiente paso en la issue y avanza en los demás items.

## Testing independiente

- Una sesión distinta a la que implementó procesa candidatos en lote. Parte de la issue y los criterios vigentes, el diff/PR y el entorno técnico necesario. Se forma su propio juicio y deja una sola evidencia de QA por issue y SHA revisado. QA trabaja sobre el candidato sin modificar su implementación.
- En esa misma etapa reúne **Code Review, UX Review, pruebas funcionales, regresiones y verificación del CI completo**. Ajusta la profundidad al riesgo. Comprueba criterios, casos límite, persistencia, concurrencia, seguridad, aislamiento multitienda, integridad financiera y de inventario y cero costos según el cambio. Usa revisores adicionales únicamente cuando el riesgo lo justifique.
- Cuando se afecta la operación, prefiere Firebase conectado en `store-os-dev` y la tienda permanente Olivia QA para misiones de operadora, pruebas integrales y regresiones entre módulos. Olivia QA conserva datos sintéticos representativos, historial comercial y escenarios complejos reutilizables. Usa emuladores principalmente para TDD, CI, pruebas deterministas, concurrencia controlada y volumen. Ejecuta ciclos comerciales completos y comprueba sus efectos en dinero, inventario, obligaciones e historial; evalúa la tarea, sus regresiones y móvil/escritorio cuando corresponda. Mantén privacidad, compatibilidad de versiones y estructura, aislamiento de producción y cero costos. La fricción evitable significativa en el flujo principal bloquea. Justifica si UX no aplica.
- Registra en el PR los escenarios ejecutados y el resultado, los checks y el veredicto del SHA. Un defecto bloqueante comprobado devuelve la issue a **En progreso** con reproducción o evidencia. Development corrige en el PR original y Testing verifica el nuevo SHA y las comprobaciones afectadas. Mientras CI esté en curso o falte una validación requerida, la issue sigue en Testing. Si CI falla, diagnostica el resultado y aplica el mismo criterio de retorno por defecto bloqueante. **Testing** mueve a **Por liberar** tras aprobar el SHA vigente, con CI completo en verde y las validaciones explícitas satisfechas.

## Release

- Consume **Por liberar**. Verifica que la aprobación independiente y el CI correspondan al SHA vigente, que se cumplan las condiciones de seguridad, integridad de dinero e inventario y las compuertas explícitas del PO/Fer. Si cambia el SHA, Testing confirma de nuevo la evidencia afectada antes de integrar. Integra por PR a `main` bajo la autorización permanente del PO (2026-11-08).
- El candidato de `main` pasa CI completo (`build-test` y `rules-and-e2e`), paridad de reglas y release guard (versión y notas). GitHub Actions publica el candidato autorizado. Verifica la versión y el SHA de la publicación con la evidencia de la ejecución antes de registrar el release, mover la issue a **Done** y cerrarla. Usa la [ventana de liberación](docs/runbook-release-window.md) y la [plantilla para Fer](docs/releases/notas-para-fer.md). El trabajo operativo cierra con el entregable verificado.
- Conserva la [excepción Sev-1](docs/runbook-sev1-hotfix.md) bajo su autorización expresa. Un merge, un despacho o un CI verde por sí solo no prueban una publicación.

## Referencias y cierre de historias

- Los PRs enlazan historias con `Refs #N`. El workflow «PR guards» bloquea referencias de autocierre (`Closes`/`Fixes`/`Resolves` y variantes) en título, cuerpo y mensajes de commit, indicando la corrección que conserva el vínculo. Un entregable operativo verificado puede llevar la etiqueta `cierre-directo` para no bloquear.
- Integrar un PR no publica ni cierra la historia. Preview puede registrar la verificación del SHA probado; sólo Release mueve a Done y cierra al acreditar alcance, criterios, versión y SHA servidos por producción. Una publicación parcial mantiene las historias abiertas.
- Reconciliación: `node scripts/list-auto-closed.mjs --repo imalvaroglez/store-os --since AAAA-MM-DD` lista historias cerradas por referencia sin release que sirva su merge; se corrigen reabriendo, devolviendo la tarjeta a su columna y comentando la causa citando el PR, sin perder trazabilidad.

## Límites permanentes

- Auth + Firestore en toda operación administrativa. `localStorage` conserva preferencias, carrito público y borradores autenticados. Respeta aislamiento por tienda, seguridad, privacidad, integridad de dinero e inventario y cero costos.
- Desarrollo conectado, misiones de operadora, pruebas integrales/regresiones y Preview usan `store-os-dev`; Testing prefiere la tienda permanente Olivia QA con datos sintéticos reutilizables. Los emuladores usan el mismo ID con servicios en `127.0.0.1` y se priorizan para TDD, CI, determinismo, concurrencia controlada y volumen. La Preview funcional usa `npm run build` seguido de `npm run preview`. `.firebaserc` deja dev como predeterminado y los comandos Firebase indican el proyecto explícitamente.
- `store-os-f7cf8` es producción. Usa GitHub Actions para el release ordinario, sin push directo a `main` ni operaciones de datos productivos. Los datos de prueba se quedan en dev.
