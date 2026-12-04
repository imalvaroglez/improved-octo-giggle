# CLAUDE.md

Guía para trabajar en Store OS. Lee esto antes de empezar.

@LOOPS.md

## Clasificación del trabajo — decisión del PO, 2 de diciembre de 2026

Antes de elegir el proceso, clasifica la tarea:

- **Gobierno y administración:** políticas, instrucciones, automatizaciones, tablero, refinamiento y decisiones. Las decisiones explícitas del PO rigen de inmediato. Aplica los cambios autorizados directamente; los archivos versionados siguen el control de cambios del repositorio, sin esperar su integración para aplicar la decisión ni convertirlos automáticamente en una liberación del producto.
- **Operación, mantenimiento e incidentes:** respaldos, recuperación, permisos, infraestructura y continuidad. Separa contención/recuperación inmediata, diagnóstico, corrección permanente y prevención. Prioriza una recuperación autorizada, segura, verificable y reversible cuando corresponda; no la retrases por un PR de mejora. El código de herramientas operativas mantiene control de versiones, pruebas y revisiones proporcionales al riesgo.
- **Desarrollo del producto:** cambios que afectan comportamiento, interfaz, datos, reglas, seguridad o funcionamiento de Store OS. Sigue el Lean SDLC completo descrito abajo. La clasificación administrativa no permite eludir sus controles cuando el cambio también afecta el producto.

En todas las categorías conserva seguridad, privacidad, permisos, integridad de datos y dinero, y cero costos. No se hacen escrituras de datos productivos desde tareas de desarrollo.

## Lean SDLC de producto

**Development** diseña e implementa con TDD y entrega a Testing el trabajo ejecutable de **En progreso** y **Por iniciar** dentro de su objetivo. Para UI define antes la composición, jerarquía, estados y respuesta responsive; antes del handoff inspecciona las superficies afectadas y corrige problemas visibles. **Testing**, en una sesión distinta, valida el candidato exacto y reúne pruebas funcionales, regresiones, CI y la evidencia de revisiones independientes de Código y UX. **Release**, en otra sesión, verifica las aprobaciones, el CI completo, las compuertas aplicables y la publicación. El procedimiento y la Definition of Done de Development viven en [LOOPS.md](LOOPS.md).

Asignación preferida vigente: **Codex en Development; ZCode en Testing independiente; ZCode en Release, en una sesión separada**. Las herramientas no fijan modelos ni versiones y la separación de sesiones se conserva. El [modelo operativo](docs/agent-operating-model.md) describe el contrato de la issue y los roles.

## Flujo de entrega y tablero

Para cambios de producto: un cambio = una rama desde `main` = un draft PR. La issue aprobada contiene el objetivo, las reglas, el recorrido, los criterios verificables y las decisiones pendientes. La spec de archivo es excepcional y viaja con el cambio. Antes de tomar trabajo, revisa la issue, las dependencias y los PRs previos. Registra responsable, rama y worktree al tomarlo. Corrige en el PR existente. Los cambios administrativos versionados usan el mecanismo de control de cambios del repositorio, pero no requieren una liberación de la aplicación por defecto. Nunca inventes reglas de dinero, inventario, accesos o privacidad.

El [README del tablero Store OS](https://github.com/users/imalvaroglez/projects/1) gobierna la cola. Usa el Status nativo: **Pendientes → Por iniciar → En progreso → Testing → Por liberar → Done**. Development mueve a Testing al cumplir su Definition of Done. Testing devuelve bloqueantes a En progreso y promueve aprobados a Por liberar. Release registra la publicación verificada y cierra la historia. Los defectos posteriores se trabajan en issues nuevas. Usa `gh project` / `gh issue` para consultar y actualizar el tablero.

Al dar de alta cualquier issue, es criterio obligatorio verificar su pertenencia efectiva al tablero Store OS (Project #1) mediante consulta posterior, **incluso cuando exista automatización nativa de alta**. Si no aparece incorporada, agrégala explícitamente con `gh project item-add` (sin duplicados), asigna los campos nativos correspondientes (`Status`, `Prioridad` y `Tipo`, dejando en `Pendientes` lo que requiera refinamiento o decisión del PO) y vuelve a consultar para confirmar que los workflows nativos del proyecto no sobrescribieron el estado.

Las consultas de Projects, issues, PRs, ejecuciones y jobs deben recorrer todas las páginas. En GraphQL sigue `pageInfo.endCursor` hasta `hasNextPage=false`; en REST usa `--paginate` o sigue `Link`. `gh project item-list` limita por defecto a 30: fija `--limit` según `items.totalCount` de `gh project view` y comprueba que el número devuelto coincida. Si la respuesta alcanza un límite o los conteos difieren, trátala como incompleta y continúa la paginación; no informes un resultado completo. Descubre IDs y campos desde la respuesta actual.

La autorización permanente del PO (2026-11-08) para merge y liberación requiere aprobación independiente, CI completo en verde, compuertas explícitas, release guard (versión y notas) y verificación de producción por GitHub Actions. Todo merge se hace por PR. El trabajo de desarrollo excluye operaciones sobre datos productivos.

## Memoria técnica y reflexiones editoriales

Si surge un aprendizaje significativo, deja una reflexión breve en `store-os-memory` cuando esté disponible: decisión, evidencia, resultado observado y lección. Identifica el material editorial como candidato pendiente de aprobación. La reflexión es no bloqueante y queda fuera del contexto de Testing. Protege secretos, datos de clientas y detalles privados del negocio, IBM y sus clientes. Toda publicación requiere autorización del PO. Consulta el [protocolo existente](docs/agent-operating-model.md#memoria-técnica-y-reflexiones-editoriales).

## Qué es Store OS

PWA **cloud-first**, **mobile-first** y **100% en español (México)** para administrar tiendas pequeñas. Firebase Auth y Firestore respaldan la administración. Multitienda, dos tipos de tienda (Bajo pedido / Inventario y precios). Ver [`README.md`](README.md) y [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

Stack: **React 18 + TypeScript + Vite + Tailwind + Firebase**, PWA. `localStorage` se reserva para preferencias, carrito público y borradores asociados a una persona autenticada; nunca sustituye la persistencia administrativa.

## Comandos

```bash
npm run dev            # desarrollo (5173) — Firebase store-os-dev o emuladores locales
npm run build          # tsc --noEmit + vite build
npm run typecheck      # tsc --noEmit
npm run test           # vitest (unit + design-system gate)
npm run test:rules     # pruebas de firestore.rules contra el emulador (G-P01/G-P02/G-P05/G-P06)
npm run e2e            # playwright frontend (smoke + responsive + theme, móvil + escritorio)
npm run e2e:firebase   # pruebas contra el emulador Firebase (requiere `npm run emulators`)
npm run emulators      # Auth + Firestore + Storage + Functions emuladores en localhost
npm run preview        # build de producción
```

En Development, ejecuta las pruebas enfocadas, las regresiones relacionadas y las comprobaciones técnicas acordes al riesgo. El draft PR inicia CI. Testing verifica el CI completo antes de promover a Por liberar. Los comandos de arriba se eligen según el cambio.

## Validación de Preview

Para validar la interfaz, las rutas y el flujo público usa el build de producción local: `npm run build` y después `npm run preview` en localhost. Para esta PWA estática de Vite, ese servidor local es la referencia de Preview; no detengas una entrega esperando una Preview externa de Vercel. Si Vercel falla por credenciales o configuración, repórtalo aparte de la validación funcional.

## Promoción de Preview a producción

`store-os-dev` es el único destino para desarrollo, pruebas y Preview. `store-os-f7cf8` es producción y normalmente recibe releases vía CI — ejecutados por una persona o por el agente bajo la autorización permanente del PO (2026-11-08), con CI completo en verde, aprobación de Testing independiente y release guard. En la vía normal se libera el commit revisado e integrado en `main`. Si una validación o reparación actualiza proyecciones públicas en dev, documenta el paso equivalente para la liberación. Nunca copies el seed ni datos sintéticos de dev a producción.

**Excepción Sev-1 (declarada por el PO; ver [runbook](docs/runbook-sev1-hotfix.md)):** si el PO autoriza expresamente la vía directa, se puede publicar un parche acotado de la aplicación sobre el commit que sirve producción sin esperar CI global ni merge. Requiere reproducción y prueba enfocada, build, versión y notas, comprobación del despliegue y registro del commit para incorporar el arreglo a `main`. La vía directa es exclusivamente para parches de aplicación: reglas Firestore o índices requieren su ruta separada con CI y paridad, y toda reparación de datos requiere alcance exacto, respaldo verificado y autorización expresa separada. Si el commit exacto de `main` ya pasó ambas suites, también se puede usar `sev1_reuse_ci=true` para evitar repetirlas. La vía normal conserva sus compuertas.

## Regla de Firebase

- Los únicos IDs de proyecto Firebase permitidos en el repositorio son `store-os-dev` y `store-os-f7cf8`; cualquier otro destino bloquea el cambio.
- Todo desarrollo conectado, prueba contra emuladores y Preview usa el ID `store-os-dev`.
- Los emuladores usan ese mismo ID y el bucket de dev, pero todos sus servicios apuntan a `127.0.0.1`; no se crea otro proyecto ni namespace para el trabajo local.
- Para misiones de operadora, pruebas integrales y regresiones entre módulos, Testing prefiere Firebase conectado en `store-os-dev` y la tienda permanente Olivia QA, con datos sintéticos representativos, historial comercial y escenarios complejos reutilizables. Los emuladores se reservan principalmente para TDD, CI, pruebas deterministas, concurrencia controlada y volumen. Testing recorre ciclos comerciales completos y comprueba efectos en dinero, inventario, obligaciones e historial.
- Mantén privacidad, aislamiento absoluto de producción, compatibilidad de versiones y estructura entre ambientes, y cero costos. Los datos de Olivia QA son sintéticos y permanecen en dev; nunca siembres, copies ni operes datos de prueba en producción.
- `.firebaserc` deja `store-os-dev` como proyecto predeterminado. Todo comando Firebase que permita elegir proyecto debe indicar el destino explícitamente; los comandos de desarrollo apuntan a `store-os-dev`.
- Producción (`store-os-f7cf8`) recibe releases vía CI, salvo la excepción Sev-1 documentada. El trabajo de desarrollo nunca ejecuta operaciones de datos contra producción.

## Regla permanente de arquitectura administrativa

- Toda operación administrativa requiere Firebase Auth y Firestore. No agregar ni restaurar persistencia administrativa alternativa en `localStorage`, acceso sin sesión ni datos de tienda operativos en el navegador.
- Si Firebase no está configurado o falla, mostrar un error explícito y no aparentar éxito ni cambiar a otro almacenamiento.
- Se conservan el carrito público, preferencias de tienda y tema, borradores de pedido asociados al UID y la infraestructura PWA. El storefront público sigue siendo anónimo y lee las proyecciones públicas Firebase.
- El panel administrativo requiere una sesión de Firebase Auth y guarda sus datos en Firestore. Si Auth o Firebase fallan, se muestra un error; nunca se abre un almacén local.
- La erradicación de la persistencia administrativa local (Fase B) ya está integrada (PR #111); su spec y criterios viven en `docs/superpowers/specs/2026-10-30-eradicate-local-mode-design.md`.

## Registros confirmados y correcciones auditables

- Los registros operativos confirmados se corrigen mediante operaciones auditables vinculadas al original, no destruyendo ni reescribiendo sus hechos históricos. La regla aplica a compras, pedidos, inventario, puntos de venta, cobros y cierres mensuales.
- Una corrección conserva motivo, responsable, fechas efectiva y de registro, vínculo al original y diferencias exactas. Las proyecciones pueden actualizarse sólo atómicamente con la evidencia correctiva, con permisos, aislamiento por tienda, idempotencia y conservación de existencias e importes.
- Esta regla no autoriza por sí sola una corrección ni define elegibilidad, dinero, existencias o permisos; cada dominio conserva sus políticas y compuertas. Contrato técnico: `docs/ARCHITECTURE.md`, sección «Registros confirmados y correcciones auditables».

## Arquitectura (lo esencial)

- **Auth + roles:** `src/app/firebase/`. Email/password + Google; `super_admin` solo por los correos de plataforma (`admin@store.os`, `imalvaroglez@gmail.com`); los demás `member`. Las rutas administrativas requieren sesión; las rutas públicas del catálogo no.
- **Cloud:** Firestore en colecciones raíz (`users`, `stores`, `products`, `customers`, `orders`, además de compras, gastos, cierres y proyecciones públicas — ver `firestore.rules`; las reglas de venta viven como campos de tienda y categoría) + membresía (`memberUids`, `ownerUid`, `pendingInvites`). Reglas en `firestore.rules` (super-admin + miembros por tienda). El adaptador `firestoreData.ts` acota lecturas a las tiendas accesibles.
- **Estado:** `StoreProvider` mantiene el estado administrativo en memoria y lo sincroniza con Firestore. `localStorage` conserva únicamente preferencias, carrito público y borradores asociados a una persona autenticada.
- **Selector de tienda:** "¿Quién opera hoy?" (`StorePickerScreen`) tras iniciar sesión; "Cambiar tienda" regresa a él. Gestión completa (renombrar / cambiar tipo / WhatsApp / miembros / eliminar) en `StoreSettingsScreen`.
- **Sistema de diseño:** todo en `src/design-system/`, importado desde el barrel `index.ts`. Gate de cumplimiento: falla si `src/features/**` o `src/app/**` usan `<button>`/`<select>`/`<input>` crudos (excepción: `ErrorBoundary`).
- **Temas:** `src/design-system/theme/`. Cada tema define tokens (color, tipografía, radios, sombras, **movimiento**). `ThemeProvider` los inyecta en `<html data-theme>`. Per-usuario, persiste en `localStorage` → perfil Firestore.
- **Routing:** router de historia mínimo (`src/lib/router.ts` + `src/app/router.ts`), sin dependencias. La ruta pública `/catalogo/:slug` consulta las proyecciones `publicStores`/`publicProducts` con lectura anónima; las rutas administrativas requieren sesión.
- **Datos:** tipos en `src/types/index.ts`. Coerción numérica siempre vía `parseAmount` (`src/lib/money.ts`) — nunca escribas `NaN` al estado.

## Principio permanente de UX: menos trabajo para quien opera

**StoreOS existe para quitar trabajo operativo, no para trasladar a una pantalla los mismos pasos manuales.** Facilidad de uso, seguridad, integridad de dinero/inventario y pruebas son estándares de producto igualmente obligatorios en todas las tiendas. Diseña primero el recorrido de la persona operadora y después el código.

- **Menor fricción verificable:** minimiza clics/taps, desplazamientos, cambios de foco, navegación de ida y vuelta, recapturas y decisiones repetitivas. Busca menor esfuerzo total, no menos clics a costa de errores.
- **Captura una sola vez:** reutiliza datos conocidos, conserva contexto, recuerda asociaciones confirmadas, permite acciones en lote y propone valores razonables, sin inventar importes, existencias ni reglas. Toda propuesta sensible es revisable.
- **Flujos claros:** acción principal visible, lenguaje cotidiano, estados y errores comprensibles, teclado en escritorio y controles cómodos en móvil. Evita scroll horizontal, formularios extensos y confirmaciones redundantes.
- **Sin atajos peligrosos:** no sacrifiques accesibilidad, precisión, reversibilidad, auditabilidad ni permisos por ahorrar pasos. Dinero, inventario, cierres y privacidad conservan sus autorizaciones y confirmaciones explícitas.
- **Diseño antes de implementar:** define persona, tarea, frecuencia, caso habitual y excepciones; describe recorrido actual/propuesto y compara cuando sea posible taps/clics, scrolls, cambios de foco, recapturas y errores. No inventes métricas. Prefiere mejoras comprobables a rediseños especulativos.
- **Validación de uso:** una feature no está lista solo por compilar o pasar tests. Ejecuta el flujo real en dev/emuladores con datos sintéticos, móvil y escritorio cuando aplique.

### Principio transversal de composición visual: densidad útil, sin saturación (PO, 2026-11-10)

**Aprovecha el espacio disponible sin saturarlo ni desperdiciarlo.** Mostrar información y acciones pertinentes en la menor superficie *razonable* que permita comprenderlas, escanearlas y operarlas cómodamente. **Compacto no significa pequeño; limpio no significa vacío.** Es el estándar para **toda StoreOS**, administración y catálogo público, tiendas actuales y futuras, tanto en funcionalidades nuevas como en rediseños.

- **Filas y columnas para datos relacionados:** alinear importes, cantidades, estados y acciones a ejes visuales consistentes; la etiqueta va cerca del dato, sin separaciones arbitrarias. Preferir dos filas dentro de un mismo resumen antes que dos tarjetas, bloques o encabezados repetidos. Ejemplo #305: subtotal estimado a la izquierda + monto a la derecha; «¿Eres Iconic? Subtotal estimado» debajo + monto alineado, solo cuando el umbral lo permite.
- **Sin contenedores por inercia:** no añadir cards, recuadros, avisos, etiquetas o separadores que consuman altura sin mejorar jerarquía, reconocimiento o comprensión. Un aviso común puede servir a varias cifras; no repetir la misma aclaración en cada línea.
- **Cada fila aprovecha el ancho:** miniatura, identificación/variante, cantidad, estado y controles frecuentes alineados y agrupados cuando caben. Evitar fotografías colgadas debajo de los nombres, controles dispersos y formularios que crecen verticalmente sin motivo (ej. #310).
- **Mostrar lo necesario, no esconderlo tras más clics:** la información útil para tomar una decisión debe estar a la vista si cabe sin ruido; los detalles excepcionales pueden revelarse progresivamente. Ocultar por condición lo que deja de aplicar, sin reservarle una tarjeta vacía.
- **Responsive por recomposición:** usar anchos flexibles y prioridad de contenido. En móvil, si realmente no caben varias columnas, reorganizar de forma legible; jamás resolver la densidad con tipografía diminuta, objetivos táctiles reducidos, texto cortado, solapamientos o scroll horizontal. En escritorio, no desperdiciar ancho disponible ni estirar artificialmente cada campo.
- **Equilibrio evaluado, no píxeles arbitrarios:** comparar tarea real, información visible por pantalla, scroll necesario, facilidad de escaneo, alineación, lectura, errores y accesibilidad en ~390px y ~1280px, con pocos/muchos registros, nombres largos, variantes y estados excepcionales. No imponer cifras mágicas de padding, altura o número máximo de tarjetas.

**Revisión UX en Testing:** para toda feature visual nueva o rediseño, además del recorrido completo, Testing debe responder «¿qué espacio desperdicia esta UI?», «¿qué bloques o mensajes son redundantes?», «¿qué datos se podrían alinear en una fila?», «¿la compacidad sigue siendo legible, accesible y segura?». La fricción o el scroll evitables y significativos del recorrido principal son hallazgos de UX; no exigir rediseñar superficies fuera del alcance sin evidencia.

**Acabado de interfaz:** las acciones equivalentes comparten alineación, altura y variante visual. Las etiquetas explican la acción y la ayuda opcional aparece con cursor o teclado. El movimiento da feedback sin retrasar la tarea. La revisión UX verifica estos puntos según [la guía de diseño](docs/DESIGN.md#acciones-ayuda-y-movimiento).

### Estándar de entrega UX (mandato del PO, 2026-11-09 — obligatorio en todo StoreOS)

Nació del incidente 1.11.0 (Estrategia de precios/Reglas: técnicamente correcto, pruebas en verde, pero cientos de registros sin filtros ni selección masiva, descubierto al usarlo en vivo). Toda funcionalidad que entregue listas, configuración o trabajo sobre registros cumple esto **antes** de declararse lista:

1. **Diseñar tareas, no pantallas:** identifica quién usa la función, qué intenta lograr y el recorrido completo más natural. Componentes correctos por separado no bastan.
2. **Sin operaciones manuales repetitivas:** si la persona debe repetir la misma acción sobre muchos registros, evalúa acciones en lote, sugerencias, valores predeterminados y automatización segura. No se exige selección individual donde una selección contextual revisable resuelve.
3. **Navegación eficiente de colecciones:** conjuntos significativos de registros exigen búsqueda, filtros relevantes, ordenamiento, estados, selección múltiple o visualización progresiva. Volcar una colección entera en una lista interminable no es una interfaz terminada.
4. **Contexto conservado:** el paso siguiente conserva de dónde viene la persona (categoría, filtro, clienta); nunca la obligues a re-buscar lo que el sistema ya sabe.
5. **Acciones orientadas a resultados:** cada acción corresponde a una intención comprensible. Los estados vacíos dicen qué falta y ofrecen la acción apropiada; prevenir la confusión vale más que un error técnicamente correcto.
6. **Escalar con el negocio:** prueba con datos representativos — tienda nueva, pocos productos, cientos de registros. El e2e no se limita al escenario conveniente de 1–2 objetos.
7. **La tarea frecuente manda:** el uso habitual es fácil de descubrir y ejecutar; lo avanzado, excepcional y técnico no domina el recorrido principal.
8. **Seguridad antes que velocidad:** minimizar interacciones nunca justifica aplicar precios, mover inventario, cobrar o cambiar datos sensibles sin autorización. Se quita trabajo mecánico, no decisiones humanas.

### Evidencia UX en Testing

Testing ejecuta el recorrido afectado como persona operadora a partir del objetivo de la issue y con datos sintéticos representativos. En cambios de interfaz, usa el build de producción local en móvil (~390px) y escritorio (~1280px), con toque y teclado según corresponda. En cambios sin interfaz, evalúa el impacto indirecto o justifica que UX no aplica.

En el PR, registra brevemente objetivo, recorrido, volumen, resultado y fricción observada. Incluye interacciones relevantes, trabajo repetitivo, navegación, estados vacíos o errores cuando influyan en el resultado. La fricción significativa y evitable en una tarea frecuente bloquea la aprobación. El veredicto de Testing y el retorno a Development se rigen por [LOOPS.md](LOOPS.md).

## Convenciones (importantes)

- **🔴 CERO COSTOS — restricción dura.** El proyecto está en el plan Blaze **solo** porque Cloud Storage lo exige; **no se usa NADA que genere cobro**. Quédate siempre dentro del free tier. Límites no-cost que nos gobiernan:
  - **Firestore:** 1 GiB almacenado, 50K lecturas/día, 20K escrituras/día, 20K borrados/día, 10 GiB egress/mes.
  - **Storage:** 5 GB almacenados, 100 GB descargados/mes, 5K uploads/mes, 50K downloads/mes — **solo válido en regiones `us-central1`/`us-west1`/`us-east1`** (el bucket ya está en `us-east1`; no lo muevas).
  - **Auth:** email/password y Google son gratis. **Nunca auth telefónica** (cobra por SMS).
  - **Hosting:** 10 GB almacenado, 360 MB egress/día.
  - **Cloud Functions:** 2M invocaciones/mes gratis, pero evita Functions a menos que sea estrictamente necesario (cada una es una superficie de costo/latencia).
  - Prohibido: SQL Connect (trial de pago), App Hosting, cualquier servicio de Google Cloud que no sea Firestore/Storage/Functions- dentro-de-cuota.
  - Al diseñar una feature, estima su consumo (ej. `firestore.get()` en reglas = 2 reads por upload) y confirma que cabe en el free tier antes de implementar. Ante la duda, pregunta.
- **UI en español (México); código, tipos, identificadores y comentarios en inglés.**
- **Lenguaje simple, no empresarial.** Evita CRM, SKU, pipeline, fulfillment, gross margin, etc.
- **Mobile-first.** Tap targets ≥ ~40px, inputs a ≥16px (sin zoom en iOS).
- **Comportamiento sin sorpresas:** las decisiones visuales van por tokens del sistema de diseño, no por clases hardcodeadas. Si un color no se adapta al tema, lo estás haciendo mal — usa tokens (`bg-surface`, `text-on-surface`, `text-danger`, etc.).
- **Layout del panel:** un solo ancho — `Screen` sin `max-w`, las vistas fluyen a ancho completo; los formularios se auto-limitan (`max-w-5xl`); el ritmo y las columnas estándar viven en [`docs/DESIGN.md`](docs/DESIGN.md) (referencia: la vista Pedidos). El gate del design system prohíbe los anchos legacy (`max-w-3xl`/`max-w-6xl`) en features.
- **YAGNI / ponytail:** la solución más simple que funcione. Marca atajos deliberados con un comentario `ponytail:`. No agregues abstracciones no solicitadas.
- **Comprobación mínima:** toda lógica no trivial deja un test pequeño atrás (las trivialidades no necesitan test).
- **Garantías de seguridad G-P01–G-P08 (Espec 1):** aislamiento entre tiendas, `super_admin` sin PII de clientas por rol (plano de control `adminStores` separado del plano de datos), proyecciones públicas con allow-list, sin telemetría en el cliente. Ver `docs/superpowers/specs/2026-08-06-security-compliance-harness-design.md`. Las compuertas estáticas corren en `npm run test`; las de reglas en `npm run test:rules`; el egress runtime en `npm run e2e`. Ninguna es renunciable.

## Git / commits (preferencia del usuario)

- **Commits atómicos y regulares**, no un commit gigante. Un commit = un cambio lógico.
- Trabaja en una **branch** (no directamente en `main`) y abre PR.
- Mensajes tipo Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`).
- Haz commit/push solo cuando se te pida (o al cerrar un paso lógico).
- Sin trailer `Co-Authored-By` en los commits (decisión del PO, 2026-11-09: no mezclar atribuciones de agentes con correos ajenos). (Esta convención se mantiene idéntica en `AGENTS.md` y `CLAUDE.md` — ambos archivos deben estar a la par.)

### Cierre de cada entrega

- Verifica `git status --short --untracked-files=all` al empezar y antes de entregar. Conserva los cambios ajenos. Guarda los cambios de la tarea en commits de su rama y usa una carpeta fuera del árbol de código para capturas, pruebas temporales y otros archivos auxiliares.
- Si el PR sigue activo, conserva su worktree limpio. Si queda trabajo sin commit, registra en la issue o PR qué falta, quién lo retoma y la ruta del worktree.
- Tras integrar o cerrar el PR, retira el worktree con `git worktree remove` cuando hayas verificado que sus commits, cambios y archivos locales necesarios están a salvo. Para rutas que ya desaparecieron, revisa primero `git worktree prune --dry-run --verbose`.
- Indica en la entrega el estado del worktree: limpio y conservado, retirado o con trabajo pendiente documentado.

## Feedback y continuidad

Antes de preguntar o implementar, revisa instrucciones, issues, PRs y decisiones previas. Incorpora las correcciones explícitas del PO a los criterios de la issue y continúa el trabajo existente.

Development retoma En progreso y toma Por iniciar hasta llevar a Testing todo lo ejecutable de su objetivo. La espera de CI, revisión o release de una historia no detiene otras. Un diagnóstico o plan no completa una implementación. Los defectos técnicos conocidos se corrigen dentro del alcance o se retoman en la cola.

Solo justifican detener un item una decisión reservada al PO, una dependencia externa irresoluble dentro del alcance, otra sesión comprobablemente activa o un límite técnico efectivo. Registra evidencia y siguiente paso en la issue y continúa con los demás items. Antes de terminar, comprueba la cola del objetivo y distingue lo transferido a Testing de los bloqueos verificables.

## Out of scope (todavía)

Sin pagos/checkout/carrito, sin facturas, sin códigos de barras (la Clave/SKU de producto ya existe; proveedores y compras ya están implementados), sin ledger de inventario, sin analítica. El catálogo público cloud **ya está implementado** (`publicStores`/`publicProducts` en `firestore.rules`, lectura anónima; la proyección se mantiene al crear/editar tienda y productos, y con el botón "Republicar catálogo"). La subida de imágenes funciona pero requiere el grant IAM `roles/datastore.user` al Storage service agent (ver `docs/DEPLOYMENT.md` §4b) o las fotos fallan con 403.

## Estado del roadmap

1. ✅ Firebase Auth + Firestore + modelo de roles (super-admin + miembros por tienda).
2. ✅ Selector de tienda "¿Quién opera hoy?" + gestión completa de tiendas (crear/editar/cambiar tipo/invitar miembros/eliminar).
3. ✅ UI por rol (dueño vs. super-admin) + aislamiento de datos + listo para Vercel.

## Despliegue

Guía completa en `docs/DEPLOYMENT.md` (Firebase + Vercel + variables de entorno + reglas). `super_admin` solo por los correos de plataforma (`admin@store.os`, `imalvaroglez@gmail.com`).

### Ambientes y backends (cableado)

Desarrollo y Preview usan `store-os-dev`. Producción usa `store-os-f7cf8` y recibe releases vía CI, salvo la excepción Sev-1 documentada. El proyecto predeterminado de Firebase es dev. Los emuladores locales usan el mismo ID de dev y servicios en `127.0.0.1`.

| Ambiente | Backend Firebase | Cómo se cablea |
|---|---|---|
| Local (desarrollo conectado) | `store-os-dev` | `.env` local con las vars de dev (`VITE_FIREBASE_*`). Aquí validan los agentes ANTES de pushear. |
| Preview (Vercel, UAT/QA) | `store-os-dev` | GitHub environment `Preview` → 6 `VITE_FIREBASE_*` secrets de dev. |
| Producción (Vercel) | `store-os-f7cf8` | GitHub environment `Production` → 6 secrets de prod. Aislado: ventas reales. |

`scripts/check-env.cjs` hace cumplir el contrato: desarrollo local y Preview deben apuntar exactamente a `store-os-dev`; Production debe apuntar exactamente a `store-os-f7cf8`. Los datos de prueba viven en `store-os-dev` y se siembran con `node scripts/seed-dev.cjs` (Olivia + admin@store.os); **nunca** se siembra ni toca prod.

Los diseños detallados viven en `docs/superpowers/specs/`.
