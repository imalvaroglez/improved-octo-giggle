# Modelo operativo Lean SDLC — Store OS

La issue es el contrato de negocio. El [tablero Store OS](https://github.com/users/imalvaroglez/projects/1) registra el estado y [LOOPS.md](../LOOPS.md) define las transiciones y la evidencia. El objetivo es transferir continuamente trabajo ejecutable y concentrar la validación independiente en Testing.

## Roles

| Rol | Asignación habitual | Responsabilidad |
| --- | --- | --- |
| Product Owner (PO) | Álvaro, con Fer en las validaciones acordadas | Define intención, prioridades, reglas de negocio y compuertas explícitas. |
| Tech Lead / Product Architect | Codex | Aterriza necesidades en una issue verificable, comprueba trabajos previos y resuelve decisiones técnicas de rutina. |
| Development | ZCode | Agota la cola ejecutable de su objetivo, implementa con TDD y entrega a Testing con draft PR, comprobaciones enfocadas y CI iniciado. |
| Testing | ZCode, en sesión independiente de la implementación | Procesa candidatos en lote y reúne Code Review, UX Review, pruebas funcionales, regresiones y CI en un veredicto por issue y SHA. Convoca apoyo adicional solo por riesgo. |
| Release | ZCode, en su sesión de entrega | Comprueba aprobación, CI y compuertas, integra lo aprobado y verifica la publicación por GitHub Actions. |

Las herramientas son asignaciones preferidas. La misma entrega exige sesiones distintas de Development y Testing. Testing recibe la issue, el diff y el contexto técnico imprescindible. La decisión de QA se basa en comprobaciones propias.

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

## Continuidad y handoffs

- Development retoma En progreso y toma Por iniciar dentro del objetivo. Usa la [Definition of Done de Development](../LOOPS.md#development) y sigue con la cola mientras corre CI. Una consulta, diagnóstico o plan de implementación no basta para pasar a Testing. Registra en la issue los bloqueos verificables y sigue con el trabajo independiente.
- Testing usa la issue y el PR para registrar su evidencia. Devuelve los defectos bloqueantes a En progreso con el caso reproducible. Las correcciones viajan en el PR original. Testing promueve a Por liberar con aprobación independiente para el SHA vigente, CI completo en verde y las validaciones explícitas satisfechas.
- Release consume Por liberar y comprueba que la evidencia sigue vigente. El despliegue ordinario usa GitHub Actions con CI completo, paridad, release guard y verificación de producción. Solo la publicación verificada cierra la historia de producto.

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
