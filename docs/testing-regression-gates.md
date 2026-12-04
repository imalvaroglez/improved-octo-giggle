# Compuertas contra regresiones recurrentes

Decisión del PO, 4-dic-2026. Las compuertas se aplican según el cambio; no añaden ejecuciones duplicadas a CI.

| Riesgo del cambio | Comprobación requerida | Alcance de ejecución |
| --- | --- | --- |
| Campo monetario de captura nuevo o corregido | Mantener el borrador de teclado como texto crudo y parsear una vez al guardar/confirmar. Prueba de entrada tecla por tecla para `26.25`, valor negativo y `26.25.7`; el inválido se rechaza sin redondeo o guardado silencioso. | Prueba unitaria/componente enfocada y regresión del flujo tocado. No repetirla en cada suite E2E. |
| E2E que invoca `httpsCallable` | Etiquetar el caso `@functions` y ejecutarlo en el proyecto/sesión con Functions disponibles. Las pruebas de UI que solo validan preparación o confirmación, sin invocar el callable, permanecen en la sesión E2E normal. | Solo el proyecto E2E Functions y el CI requerido por el diff. |
| Derivado, huella o señal consumida desde varios lugares | Una función canónica con scope explícito alimenta ambos consumidores. Probar el caso multitienda/cruzado que detecta alcance divergente. | Prueba unitaria/integradora de la función; añadir recorrido E2E solo cuando cambie la tarea visible. |
| Escritura de documento compartido entre versiones | Preservar campos desconocidos o rechazar el conflicto de forma explícita. Prueba write-old/read-new y que una versión anterior no borra campos nuevos. | Prueba enfocada del adaptador o transacción afectada; Rules/Functions según el límite real. |

El autor registra qué filas aplican y enlaza las pruebas ejecutadas en el PR. Una regla que no aplica se omite con una frase que identifique el límite del cambio; una prueba no ejecutada no se describe como aprobada. Estas comprobaciones forman parte de la Definition of Done del autor y no reemplazan Testing independiente, revisiones ni CI requerido.

Las observaciones de las dos tandas siguientes sirven para medir reincidencias, no para retrasar la adopción. Aprendizaje registrado como candidato editorial no aprobado; ninguna reflexión habilita publicación externa.
