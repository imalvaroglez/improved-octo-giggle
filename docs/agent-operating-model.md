# Modelo operativo Lean SDLC — Store OS

La issue es el contrato de negocio. El [tablero Store OS](https://github.com/users/imalvaroglez/projects/1) registra el estado y [LOOPS.md](../LOOPS.md) define las transiciones y la evidencia del desarrollo de producto.

## Clasificación y vigencia — decisión del PO, 2 de diciembre de 2026

Antes de elegir el proceso, distingue **gobierno/administración**, **operación/mantenimiento/incidentes** y **desarrollo del producto**. Las decisiones explícitas del PO sobre gobierno rigen de inmediato. Los archivos versionados usan el control de cambios del repositorio, pero una integración o release de la aplicación no es condición para aplicarlas. En incidentes, separa contención/recuperación inmediata, diagnóstico, corrección permanente y prevención; no detengas una recuperación segura y autorizada por esperar un PR de mejora. El código de herramientas operativas conserva control de versiones y pruebas/revisiones proporcionales al riesgo. Solo desarrollo de producto sigue automáticamente el Lean SDLC completo. Seguridad, privacidad, permisos, integridad de datos y cero costos rigen en las tres categorías. Ningún rol o sesión puede leer o escribir datos de producción; Release puede comprobar solo metadatos de despliegue como versión, identidad y SHA.

## Roles

| Rol | Asignación habitual | Responsabilidad |
| --- | --- | --- |
| Product Owner (PO) | Álvaro, con Fer en las validaciones acordadas | Define intención, prioridades, reglas de negocio y compuertas explícitas. |
| Tech Lead / Product Architect | Codex | Aterriza necesidades en una issue verificable, comprueba trabajos previos y resuelve decisiones técnicas de rutina. |
| Development | Codex | Diseña la solución operativa y visual, implementa con TDD, inspecciona la interfaz antes del handoff y entrega con draft PR, comprobaciones enfocadas y CI iniciado. |
| Revisión de Código | Revisor independiente de solo lectura | Revisa el diff y SHA exactos por bugs, regresiones, reglas de negocio, seguridad, integridad y pruebas insuficientes; entrega hallazgos reproducibles. No implementa ni hereda la conclusión del autor. |
| Testing | ZCode, en sesión independiente de Development | Coordina pruebas funcionales/regresión, misión de operadora y evidencia por issue/SHA. Code y UX son revisores read-only distintos entre sí y de Development; cada uno recibe issue, candidato y contexto necesario, sin conclusiones del autor ni hallazgos del otro. Si no puede mantenerse la independencia, se bloquea. Testing no implementa el candidato. |
| Release | ZCode, en una sesión separada | Comprueba aprobación de Testing, CI y compuertas, integra lo aprobado y verifica la publicación por GitHub Actions. |

## Gobierno de modelos y recursos

**Decisión del PO, 4 de diciembre de 2026.**

Antes de crear una sesión, chat o agente, busca primero una sesión existente que pueda asumir la tarea. La configuración efectiva de cada delegación, incluidos los agentes secundarios, no puede superar al delegador en modelo ni esfuerzo de razonamiento y debe conservar velocidad normal. No uses GPT-6.2 Sol ni un modelo superior, no elijas esfuerzo mayor que el de la sesión actual y no habilites aceleración —incluido 1.5x— ni consumo de créditos adicionales sin autorización expresa del PO. Si no puedes verificar la configuración efectiva, no crees la sesión o agente.

Por defecto, las delegaciones heredan el modelo y esfuerzo del padre; elimina overrides explícitos que puedan aumentarlos. No presupongas que dos familias de modelos tienen un orden equivalente: si la plataforma no permite garantizar el límite, usa una sesión existente o trabaja en la sesión actual. Al detectar sesiones creadas con una configuración que incumple esta regla, identifica quién las creó y detén solo las ejecuciones innecesarias después de conservar su trabajo y evidencia.

El PO fija para esta sesión el techo operativo actual en **GPT-6 Luna, esfuerzo medio, velocidad normal**. Cualquier excepción o cambio de ese techo requiere autorización expresa del PO y aplica solo al alcance autorizado. Esta política rige Development, Testing, Release y todos sus agentes secundarios.

## Autorización del Lean SDLC ordinario

Una solicitud de trabajo autoriza los pasos ordinarios necesarios para completarla: commits, pushes a ramas de trabajo, creación/actualización de PRs y ejecuciones de CI mediante workflows existentes. No se pide aprobación por cada paso; evita pushes y ejecuciones redundantes. Esto no autoriza crear/reactivar sesiones ni enviarles instrucciones, elevar modelo/esfuerzo/velocidad, contratar servicios nuevos, ampliar capacidad facturable o usar recursos extraordinarios. Tampoco elimina revisiones independientes ni compuertas de Testing y Release. Merge y producción se rigen por la autoridad permanente de Release, sus gates y cualquier restricción específica del PO para la tarea.

Estas asignaciones indican roles, no modelos ni versiones fijos, y están sujetas a la política de recursos anterior. La misma entrega exige sesiones distintas de Development, Testing y Release. Las reglas de coordinación y handoff están en [Continuidad y handoffs](#continuidad-y-handoffs). Code es read-only y lo revisa una persona/sesión distinta de UX; UX se ejecuta en Testing mediante la misión de operadora, por una persona/sesión distinta de Code y Development. Cada revisor recibe su handoff por separado y no ve conclusiones del autor ni hallazgos del otro.

La asignación o activación de cada revisor corresponde al PO. Si no hay revisores independientes disponibles o no puede preservarse el contexto separado, deja Code/UX pendiente y bloquea aprobación; no presentes dos perspectivas de la misma persona/agente como revisiones independientes.

## Entornos de Testing

Para misiones de operadora, pruebas integrales y regresiones entre módulos, Testing prefiere Firebase conectado en `store-os-dev` y la tienda permanente Olivia QA, preparada con datos sintéticos representativos, historial comercial y escenarios complejos reutilizables. Los emuladores se reservan principalmente para TDD, CI, pruebas deterministas, concurrencia controlada y pruebas de volumen. La validación recorre ciclos comerciales completos y verifica efectos en dinero, inventario, obligaciones e historial. Conserva privacidad, aislamiento de producción, compatibilidad de versiones y estructura entre ambientes y cero costos; ningún dato sintético se copia a producción.

Las consultas del tablero y de GitHub deben paginar resultados completos: GraphQL hasta `hasNextPage=false`, REST con `--paginate` o enlaces `Link`. Para `gh project item-list`, fija `--limit` con `items.totalCount` de `gh project view` y coteja el total devuelto; una respuesta truncada o que alcance el límite no acredita una consulta completa. Descubre los IDs actuales desde la API antes de usarlos.

## Contrato de entrega en la issue

El Tech Lead debe escribir o refinar la issue hasta que una sesión nueva de desarrollo **y otra de QA**, sin haber participado en el descubrimiento, puedan trabajar correctamente sin reconstruir la conversación original.

La profundidad es **proporcional al riesgo y tamaño**: no convertir un ajuste trivial en una ceremonia. Para cambios relevantes, el cuerpo de la issue debe dejar explícitos:

1. **Intención de negocio:** quién opera, qué intenta lograr, por qué importa y cuál es el resultado observable.
2. **Estado actual y recorrido objetivo:** pasos antes/después, acción principal, información requerida, excepciones y continuidad del contexto. Considerar operación habitual y volumen realista.
3. **Reglas del dominio y datos:** definiciones, fórmulas, estados, permisos, origen de verdad, validaciones, efectos secundarios y casos límite. Señalar explícitamente lo que falta decidir; no inventar valores.
4. **Contrato de interfaz si aplica:** distribución y jerarquía concretas (filas/columnas, etiquetas, importes, acciones), estados vacío/carga/error, móvil/escritorio, accesibilidad y ejemplos suficientes para reproducir la intención visual. No dejar la experiencia a interpretaciones genéricas de "hacerlo intuitivo" o "más compacto".
5. **Criterios de aceptación verificables:** escenarios normales, negativos, regresiones y datos representativos. Separar resultado esperado de sugerencias de implementación; precisar evidencia esperada en QA.
6. **Restricciones y alcance:** dependencias, no objetivos, seguridad, aislamiento multitienda, dinero/inventario, Firestore, costos, migración y consecuencias sobre datos existentes cuando corresponda.
7. **Puertas de decisión:** qué ya resolvió el PO, qué sigue pendiente, si Fer debe validar algo, y qué condición bloquea desarrollo, merge o publicación.

Si la issue es pequeña, basta el conjunto mínimo de objetivo, regla/resultado esperado y casos de aceptación inequívocos. La **spec de archivo** continúa siendo excepcional para arquitectura o reglas de negocio y debe viajar en el mismo PR del código cuando aplique; no se crea un PR documental por cada feedback. Los estados y el significado de `Testing`, `Por liberar` y `Done` son los del tablero/LOOPS vigentes.

Antes de escribir UI, Development define composición, jerarquía, estados y recomposición responsive; antes de Testing, abre la aplicación, inspecciona las superficies afectadas y corrige problemas visuales observables. Los patrones concretos reutilizables viven en [la guía de diseño](DESIGN.md).

## Continuidad y handoffs

- Development retoma En progreso y toma Por iniciar dentro del objetivo. Usa la [Definition of Done de Development](../LOOPS.md#development) y sigue con la cola mientras corre CI. Una consulta, diagnóstico o plan de implementación no basta para pasar a Testing. Registra en la issue los bloqueos verificables y sigue con el trabajo independiente.
- **Handoff a Testing:** tras DoD, mueve el item de GitHub Projects a Testing y publica handoffs individuales en issue y PR con SHA exacto, criterios, diff/contexto técnico imprescindible y evidencia ejecutada/pendiente; no incluyas conclusiones del autor. Si no hay sesión de Testing disponible, deja estado y handoffs preparados y continúa el trabajo ejecutable propio. No crees/reactives ni envíes instrucciones a otra sesión sin autorización expresa del PO; respeta cierres y rechazos.
- Testing usa la issue y el PR para registrar su evidencia. Devuelve los defectos bloqueantes a En progreso con el caso reproducible. Las correcciones viajan en el PR original. Testing promueve a Por liberar con aprobación independiente para el SHA vigente, CI completo en verde y las validaciones explícitas satisfechas.
- Release consume Por liberar y comprueba que la evidencia sigue vigente. El despliegue ordinario usa GitHub Actions con CI completo, paridad, release guard y verificación de producción. Solo la publicación verificada cierra la historia de producto.

## Cierre de cambios y worktrees

Al comenzar y antes de entregar, comprueba `git status --short --untracked-files=all` y conserva los cambios ajenos. Usa una rama desde `main`, cambios atómicos con mensajes Conventional Commits y sin trailer `Co-Authored-By`. Guarda capturas y evidencia temporal fuera del árbol de código. Si queda trabajo sin commit, deja en issue/PR qué falta, quién lo retoma y la ruta del worktree; si el PR sigue activo, conserva el worktree limpio. Retira worktrees solo después de confirmar que commits, cambios y archivos locales necesarios están a salvo; ante una ruta desaparecida, usa primero `git worktree prune --dry-run --verbose`. En la entrega indica si el worktree queda limpio y conservado, retirado o con trabajo pendiente documentado.

## Memoria técnica y reflexiones editoriales (acuerdo del PO, 2026-11-18)

El MCP `store-os-memory` de Codex/ZCode sirve ante todo para **continuidad y aprendizaje técnico**. Como uso secundario, las reflexiones pueden aportar material a una bitácora profesional **personal** del PO en X (Twitter). No es una tarea de marketing, ni un requisito adicional para dar por terminada una issue.

- **Cuándo registrar:** solo si surge una decisión de arquitectura con alternativas reales, un experimento, un error corregido, un incidente con lección transferible, una mejora de calidad/UX o una hipótesis refutada. Evitar notas repetitivas, logros triviales y conclusiones prematuras.
- **Qué registrar:** fecha, proyecto y rol que observó el hecho; contexto/problema, opciones consideradas, decisión y motivo, evidencia verificable (issue/PR/test/commit cuando corresponda), resultado efectivamente observado, incertidumbres y aprendizaje reutilizable. Separar hechos comprobados de expectativas. Puede identificarse como `candidato editorial — pendiente de revisión`, usando texto o etiquetas compatibles con el servidor, sin suponer un esquema o API que no exista.
- **Cómo preservar el trabajo:** usar el `store-os-memory` ya configurado, **si está disponible y autorizado para esos datos**. No presuponer que las instancias de Codex y ZCode apuntan al mismo almacenamiento: verificarlo antes de depender de memoria compartida. Si falla, no bloquear el desarrollo, QA ni release. La memoria no sustituye el contrato de la issue, evidencia de PR, pruebas ni tablero.
- **Independencia del QA:** las reflexiones del implementador acerca de la entrega en revisión **no se pasan como contexto al QA independiente** ni a quienes Testing convoque como apoyo. El QA puede documentar después sus hallazgos propios, manteniendo la distinción entre evidencia y opinión.
- **Seguridad y privacidad:** no introducir en reflexiones destinadas a reutilización editorial secretos, credenciales, tokens, información personal de clientas o terceros, importes o estrategias comerciales privadas, datos productivos, vulnerabilidades no divulgadas, detalles internos del empleador (incluido IBM), clientes o arquitectura no pública. La memoria privada **no implica permiso de publicación**. Cuando un aprendizaje parta de información sensible, abstraerlo hasta un principio general no identificable; si no es posible, no marcarlo como candidato.
- **Selección editorial:** aproximadamente **cada 2–3 días**, y solo cuando haya material relevante, se podrán seleccionar aprendizajes y preparar hasta **tres propuestas** de publicaciones personales en primera persona. Preferir problema → decisión/experimento → resultado verificable → lección. No atribuirse acciones no ejecutadas ni inventar métricas; diferenciar proyectos personales de trabajo profesional. Cualquier referencia a IBM será a alto nivel, a título personal y sujeta a sus políticas aplicables.
- **Control humano:** preparar borradores **no equivale a publicar**. Ningún agente enviará publicaciones, conectará cuentas sociales, expondrá memorias o compartirá contenido externamente sin autorización expresa del PO para el contenido concreto. El PO revisa redacción, exactitud y confidencialidad antes de publicar.

Esta práctica es **no bloqueante y subordinada al flujo operativo**: las reflexiones son breves y no condicionan el handoff, la aprobación ni el release.

Las reflexiones también pueden registrar causas transferibles de estancamiento administrativo o fallas de instrucciones; distinguir evidencia de hipótesis y no guardar datos sensibles. La gobernanza de modelos no se modifica al crear una reflexión o asignar un rol.
