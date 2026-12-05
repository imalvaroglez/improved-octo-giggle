# Revisión de un contador de piezas de un punto

Procedimiento de solo lectura para investigar el rechazo de una corrección o anulación. No se ajustan `consumedQty`, cortes, retiros ni existencias durante el diagnóstico.

## Acotar la consulta

1. Confirmar `storeId`, `pointId`, el `corteId` fuente y la operación intentada. No buscar por nombre de producto.
2. Leer `points/{pointId}` y comprobar que su `storeId` coincide.
3. Leer `pointOperations/{corteId}`. Debe ser un corte del mismo punto y tienda. Registrar su `status`, `effectiveDate`, `lines`, `writeOffs`, `saleAllocations` y `writeOffAllocations`.
4. Consultar `pointEntries` con ambos filtros `storeId == ...` y `pointId == ...`. Para cada entrada usada, anotar `id`, `productId`, `variantId` si existe, `quantity`, `consumedQty` y `entryDate`.
5. Consultar `pointOperations` por `pointId`; después limitar localmente el resultado al mismo `storeId`. No tratar una consulta por `pointId` sola como prueba de que los documentos pertenecen a la tienda.

## Contar las piezas por entrada

- En el corte fuente, sumar `saleAllocations[].allocations[].quantity` y `writeOffAllocations[].allocations[].quantity` por `entryId`. Las asignaciones de bajas también consumen piezas.
- En otros movimientos, contar solo cortes (`kind == "corte"`) cuyo `status != "anulado"`: sumar sus asignaciones de venta y baja por `entryId`. Contar retiros (`kind == "retiro"`) desde `entryAllocations[].quantity`. Las operaciones de pago, corrección y anulación no son consumos adicionales. No contar las asignaciones restauradas que aparecen en una operación `kind == "correccion"`.
- Una entrada es evidencia válida solo si la asignación refiere al mismo `entryId`, tienda, punto, producto y variante. No combinar entradas por nombre, talla, color o producto.
- `consumedQty` debe ser entero seguro, no negativo y no mayor que `quantity`. El contador debe respaldar las piezas del corte fuente y las asignaciones de los otros movimientos activos que siguen usando esa entrada.
- Para una corrección, las nuevas asignaciones conservan primero las entradas originales disponibles. Si aumentar el corte requiere piezas retenidas por otro movimiento, la operación debe rechazarse sin escrituras. La UI debe decir que la operación no se realizó y nombrar ventas, bajas o retiros posteriores. Reducir el corte conserva las asignaciones posteriores; una anulación solo es posible cuando las piezas que liberaría no quedan comprometidas.

## Distinguir los casos

- **Conflicto legítimo posterior:** el contador respalda las asignaciones vigentes, pero la corrección propuesta aumentaría el corte con piezas que esos movimientos posteriores necesitan. Registrar los movimientos afectados y sus cantidades por entrada. No llamarlo discrepancia del contador ni recomendar una reparación.
- **Discrepancia demostrable:** el contador no es válido o no respalda las asignaciones registradas. La operación debe quedar rechazada sin escrituras y requiere revisión de soporte.
- **Evidencia insuficiente:** faltan asignaciones, hay referencias a otra tienda/punto/entrada o el historial no permite comprobar la secuencia. No inferir cantidades ni proponer escrituras.

## Revisar el periodo y conservar evidencia

Consultar `closes` por `storeId` y revisar `period` (o el campo heredado `month`) del corte. La callable consulta esos documentos para impedir correcciones en periodos cerrados; no intentar resolver el bloqueo cambiando la fecha.

Registrar los IDs operativos mínimos, tienda/punto, entradas consultadas, estado del corte, cantidades comparadas, asignaciones posteriores y resultado de la operación. Omitir nombres de clientas. Conservar evidencia sin modificarla; si se confirma una discrepancia, preparar una propuesta auditable para autorización específica. Nunca pedir a la operadora que ajuste `consumedQty`.
