# Revisión de un contador de piezas de un punto

Este procedimiento es de solo lectura. Se usa cuando Store OS informa que el contador de piezas no coincide con los movimientos registrados. No se corrigen contadores ni movimientos durante el diagnóstico.

## Reunir evidencia mínima

1. Confirmar la tienda y el punto de venta afectados. Registrar los IDs de la entrada y del corte que se intentó corregir o anular.
2. Consultar la cantidad de la entrada, su `consumedQty` y las asignaciones por `entryId` de los cortes vigentes y retiros confirmados relacionados.
3. Comparar las asignaciones vigentes con el contador de esa entrada. Revisar también las fechas y el estado de cada movimiento; no agrupar por nombre de producto o variante.

## Clasificar sin modificar datos

- **Conflicto posterior legítimo:** el contador respalda las piezas asignadas a movimientos vigentes posteriores. La operación se rechaza para conservar esas piezas; explicar que el corte solo puede reducirse según la limitación vigente. No ofrecer una reparación.
- **Discrepancia demostrable:** el contador no respalda las asignaciones vigentes, o no es un entero válido dentro de la cantidad de la entrada. La operación debe quedar rechazada sin escrituras y requiere revisión de soporte.
- **Evidencia insuficiente:** faltan asignaciones o historial necesario para relacionar las piezas con una entrada. No inferir la cantidad a partir de existencias agregadas, nombres o referencias incompletas; escalar sin proponer cambios.

## Registrar y escalar

Anotar la clasificación, los IDs operativos mínimos, los valores comparados y la operación que se rechazó. No incluir nombres de clientas ni datos ajenos a la tienda afectada. Si se confirma una discrepancia, preparar una propuesta de reparación auditable para autorización específica; no ejecutarla desde este procedimiento.

En todos los casos, conservar cortes, retiros, asignaciones e historial tal como están. No escribir directamente en Firestore ni pedir a la operadora que ajuste `consumedQty`.
