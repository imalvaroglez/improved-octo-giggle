# Compuertas contra regresiones recurrentes

Decisión del PO, 4-dic-2026. Las compuertas se aplican según el cambio; no añaden ejecuciones duplicadas a CI.

| Riesgo del cambio | Comprobación requerida | Alcance de ejecución |
| --- | --- | --- |
| Campo monetario de captura nuevo o corregido | **Mecánico:** prueba unitaria/componente enfocada. Teclear `26.25` carácter por carácter, valor negativo y `26.25.7`; inválido rechazado sin redondeo ni guardado silencioso. | PR enlaza nombre/archivo y resultado de prueba. No hay linter global que certifique todos los campos monetarios. |
| E2E que invoca `httpsCallable` | **Mecánico:** etiquetar `@functions`; `npm run e2e:firebase` excluye esos casos del proyecto normal y los ejecuta en el proyecto `foundation` con Functions. | CI `rules-and-e2e` o corrida enfocada registra el test/caso y resultado. Confirmar que no quede E2E callable sin etiqueta. Esto no implica que todos los proyectos E2E ejecuten Functions. |
| Derivado, huella o señal consumida desde varios lugares | **Mecánico:** prueba unitaria/integradora llama a la función canónica con scopes de al menos dos tiendas y verifica ambos consumidores. La revisión del diff confirma que ambos consumen esa fuente única. | PR enlaza prueba y líneas/funciones consumidoras; no existe detector estático que pruebe unicidad de derivaciones. |
| Escritura de documento compartido entre versiones | **Mecánico:** prueba del adaptador/transacción crea campos conocidos y desconocidos, ejecuta escritura de versión anterior y verifica que los desconocidos sobrevivan; alternativamente, prueba el rechazo explícito del conflicto. Rules/Functions solo cuando el límite lo requiere. | PR enlaza prueba y resultado. No existe un gate global que infiera compatibilidad de cada escritura. |

El autor registra qué filas aplican y enlaza la evidencia por SHA. Una regla que no aplica se omite con una frase que identifique el límite del cambio; una prueba no ejecutada no se describe como aprobada. Solo el ruteo de `@functions` está automatizado en el script E2E/CI existente; las otras filas exigen evidencia de pruebas enfocadas y revisión del diff, no son automatizaciones nuevas ni validaciones universales de CI. Estas obligaciones forman parte de la Definition of Done y no reemplazan Testing independiente, revisiones ni CI requerido.

Las observaciones de las dos tandas siguientes sirven para medir reincidencias, no para retrasar la adopción. Aprendizaje registrado como candidato editorial no aprobado; ninguna reflexión habilita publicación externa.
