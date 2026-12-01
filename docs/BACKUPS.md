# Respaldos de producción: Mac → iCloud

Herramienta interna para Firestore, Firebase Auth y Storage. No cambia la app ni
instala tareas al hacer merge. Refs #182. Su aceptación operativa requiere una
copia real restaurada por el propio script, confirmación de subida a iCloud y
una ejecución programada.

## Papelera y alcance de aceptación

Toda retirada de archivos utiliza `trash` de macOS (`trash-put` en CI Linux),
no borrado permanente. Esto incluye retención, copias pendientes y temporales.
La Papelera puede conservar documentos, cuentas y claves temporales de verificación;
no se vacía automáticamente. La custodia y el vaciado quedan bajo control humano.
La retención limita archivos en la carpeta activa, no el espacio total de la Papelera.
Mantener FileVault y acceso protegido también para este material.

El runtime registra la restauración local. Mientras se integra el supervisor,
confirmar el archivo final con el estado de subida de Foundation y verificar
su SHA-256 desde la sesión de `launchd`. El comando `status` aún presenta
`cloudAvailability: not-verified` porque esa comprobación es externa al runtime.
El ensayo de recuperación mensual debe descargar la copia desde iCloud web o
un segundo dispositivo.

## Decisiones y límites

- Destino autorizado: `/Users/imalvaroglez/Library/Mobile Documents/com~apple~CloudDocs/Olivia/cio/backups`.
  Las barras invertidas del comando de terminal no forman parte de este nombre.
- Todos los días a las 21:00 `America/Mexico_City`; 30 últimas copias diarias
  y la última copia disponible de cada una de las 12 últimas semanas (lunes–domingo).
  Una misma copia puede satisfacer ambas retenciones. No se fabrican días omitidos.
- macOS puede negar mover a la Papelera archivos dentro de iCloud Drive a procesos
  sin Full Disk Access (NSCocoaErrorDomain 513); escribir y renombrar en el destino
  sí funcionan. Por decisión de 2026-11-08, el exceso de copias al superar la
  retención se retira manualmente desde Finder. Si la retención automática no
  puede retirar un archivo, el respaldo verificado sigue siendo válido: el run
  registra `lastRetentionError` (visible en `status` como `retentionError`) sin
  marcar la copia como fallida ni notificar. Los errores estructurales de
  retención (p. ej. `UNSAFE_RETENTION_ENTRY`) sí abortan el run.
- `launchd` comprueba al iniciar sesión y cada 15 minutos. El calendario local
  dispara también a las 21:00; el cálculo interno siempre usa Ciudad de México.
  Si cambia la zona del sistema, el intervalo ejecuta la tarea dentro de los
  siguientes 15 minutos. Dormida: se recupera al despertar; apagada o sin sesión:
  al volver a iniciar sesión. No despierta ni enciende la computadora.
- Preferencia de cero costos según decisión de Álvaro del 3 de noviembre de 2026.
  No se habilitan backups administrados, PITR ni nuevos servicios con cobro.
  Las lecturas/descargas normales consumen cuota; no se promete costo cero sin medir.
- Firestore usa `RunQuery` con selector de todos los descendientes, páginas
  por nombre y un `readTime` común. Incluye colecciones nuevas y descendientes
  de documentos ausentes. Se conservan valores REST tipados: int64, dobles,
  bytes, timestamps, referencias, arreglos, mapas y geopuntos. Los metadatos
  de creación y actualización administrados por Google se regeneran.
- Auth y Storage se capturan en sus propios intervalos, registrados en el
  manifiesto. Se recomienda el horario de poca actividad para reducir cambios
  concurrentes entre servicios.
- Storage captura objetos activos sin descompresión automática (incluidos gzip),
  verifica tamaño y fija generación al descargar y guarda sus
  metadatos completos. La restauración recupera contenido, nombre, tipo,
  cacheControl, disposition, encoding, language y metadatos personalizados.
  `customTime` también se restaura cuando está presente. Generaciones, fechas y otros campos administrados por Google se regeneran;
  no se respaldan versiones borradas, IAM, retenciones legales ni ACL de bucket.
- Auth conserva cuentas, UID, proveedores, claims y hashes, junto con parámetros
  SCRYPT. No incluye sesiones activas, credenciales OAuth de proveedores ni
  configuración de infraestructura externa. Configurar proveedores/dominios de
  Auth e IAM sigue siendo una tarea humana en una recuperación real.
- iCloud sincroniza también borrados. El estado local **no demuestra** que exista
  copia remota. Esta instalación no certifica sincronización con APIs privadas de Apple.
- Sólo se restaura en emuladores locales vacíos. No existe comando para restaurar
  producción. No usar datos reales para pruebas en dev remoto ni publicarlos en Git.

## Opciones administradas para Firestore

| Opción | Ventaja | Consumo y alcance |
| --- | --- | --- |
| Consulta paginada con un `readTime` | Captura completa con consistencia dentro de Firestore y una lectura por documento en páginas no vacías | Consume la cuota compartida de lecturas. El timestamp debe quedar dentro de la ventana reciente documentada. |
| Managed Export | Exporta la base completa a Cloud Storage sin depender de la Mac durante la captura de Firestore | Se cobra una lectura por documento exportado y una escritura por documento importado. Añade almacenamiento y transferencia del bucket. El timestamp de una exportación histórica requiere PITR. |
| Managed Backups | Programación administrada y restauración de Firestore a otra base | Cobra almacenamiento por GiB-mes y restauración por GiB. El almacenamiento de copias carece de cuota gratuita. |
| Point-in-Time Recovery | Permite recuperar un punto reciente dentro de siete días | Cobra almacenamiento de PITR por GiB-mes desde que se habilita. Lecturas, exportaciones y restauración tienen cargos propios. |

Los servicios administrados cubren Firestore. Auth, los archivos de Storage,
el cifrado para iCloud y la verificación siguen requiriendo su propio proceso.
Para este sistema se adopta la consulta paginada dentro del presupuesto vigente.
La decisión se revisa cuando el consumo proyectado se acerque al límite.
[Precios de Firestore](https://cloud.google.com/firestore/pricing)
y [exportación administrada](https://cloud.google.com/firestore/native/docs/manage-data/export-import).

## Preparación humana después de integrar el PR

1. Actualizar `main` y verificar el commit aprobado. Instalar Node 22+, Firebase CLI,
   Java 21 y `age` desde sus distribuidores oficiales (`brew install age`). Comprobar
   que iCloud Drive funciona y que queda espacio local suficiente para datos,
   archivo comprimido y copia cifrada. El temporal vive fuera de iCloud con modo 0700.
   Activar FileVault: borrar temporales no garantiza borrado físico en APFS/SSD.
2. En Firebase/Google Cloud, verificar el nombre real del bucket de producción,
   consumo compartido y configuración de backups/PITR desde la consola. El
   ejemplo usa `firebasestorage.app`. También se admite `appspot.com` para el
   mismo proyecto si ése es el bucket real.
3. Una persona crea la cuenta `store-os-backup-reader` en `store-os-f7cf8`.
   Crear un rol personalizado usando `scripts/backups/reader-role.json` y asignarlo
   **sólo a esa cuenta en ese proyecto**. Para Storage asignar `roles/storage.objectViewer`
   únicamente al bucket indicado. El rol permite leer configuración de backups,
   documentos, cuentas y material de contraseña; no crear/modificar/borrar datos,
   administrar IAM ni ejecutar exportaciones. No reutilizar la cuenta de CI.
   Revisar estas concesiones antes de aplicarlas; el agente no las aplica.
4. Crear el directorio local e introducir allí la credencial dedicada por un canal
   seguro; no pegar el JSON en chat, issues ni historial de comandos:

   ```sh
   mkdir -p "$HOME/Library/Application Support/Store OS Backups"
   chmod 700 "$HOME/Library/Application Support/Store OS Backups"
   chmod 600 "$HOME/Library/Application Support/Store OS Backups/credentials.json"
   ```

   La cuenta de servicio debe pertenecer a producción. La credencial no puede
   vivir en iCloud, en el repositorio ni en un enlace hacia esos destinos.
   El equipo debe permanecer protegido y la cuenta sólo tener lectura.
5. Una persona genera un par de claves `age` en un temporal privado local y guarda
   **la identidad privada en su gestor de contraseñas**. Comprobar que puede
   recuperarla desde otro dispositivo. No compartirla en chat ni guardarla junto
   a los respaldos. Conservar sólo el destinatario público en la configuración;
   enviar a la Papelera el temporal privado después de la prueba de recuperación. La tarea
   automática nunca recibe la identidad privada de recuperación. Genera una
   identidad adicional temporal por ejecución para comprobar el archivo y la
   envía a la Papelera al terminar; la clave permanente sigue bajo tu custodia.
6. Copiar `scripts/backups/config.example.json` al directorio local como `config.json`
   (0600). Sustituir bucket, destinatario y rutas absolutas de `age` y `firebase`. Revisar
   `productionReadApproved` y ponerlo en `true` **únicamente** tras autorizar la
   lectura real con la identidad dedicada. Dejar límites y hash de revisión sin
   aprobar hasta completar el preflight. No guardar esta configuración en Git.
7. Desde el commit integrado, ejecutar:

   ```sh
   node scripts/backups/install.mjs --install-after-merge
   ```

   Instala código y dependencias fijadas por `package-lock.json` en
   `~/Library/Application Support/Store OS Backups/runtime`, más el plist en
   `~/Library/LaunchAgents/mx.store-os.backups.plist`. No activa `launchd`, no
   instala credenciales, no genera claves, no conecta a producción y no depende
   de la supervivencia del worktree. Conserva dependencias de desarrollo porque
   `firebase-admin` ya vive en ese grupo del lock; ignora scripts de instalación.
8. Recuperar una vez la identidad privada desde el gestor a un temporal privado
   fuera de Git/iCloud y comprobar que corresponde al destinatario configurado:

   ```sh
   node "$HOME/Library/Application Support/Store OS Backups/runtime/scripts/backups/cli.mjs" check-key --identity /ruta/privada/identity.txt
   ```

   Guarda únicamente `recovery-key-proof.json` (destinatario público, proyecto y
   fecha), nunca la identidad ni su ubicación. Eliminar el temporal privado
   después. Cambiar el destinatario exige repetir esta comprobación. `run`
   se niega a leer producción sin esta prueba inicial; no acepta `--identity`.

## Custodia en el Llavero de macOS

La configuración local también puede guardar la identidad de recuperación en
el Llavero de macOS como contraseña genérica con servicio
`Store OS backup recovery age` y cuenta `store-os-f7cf8`. Esto es distinto de
confirmar una entrada en la app Contraseñas o sincronización entre dispositivos.
El agente programado no consulta este elemento ni recibe la clave permanente.
Para una recuperación manual, crear primero un directorio privado fuera de
Git/iCloud y recuperar allí la clave, sin imprimirla:

```sh
umask 077
security find-generic-password -s 'Store OS backup recovery age' -a store-os-f7cf8 -w > /ruta/privada/identity.txt
```

Comprobar `check-key` y usar `verify`/`restore` con ese archivo. Al terminar,
enviar el archivo y su directorio temporal a la Papelera con `trash`.
Si se pierde esta Mac sin otra copia de la clave, los archivos cifrados podrían
quedar inaccesibles. La persona custodio debe conservar una vía independiente
de recuperación de la clave; la disponibilidad entre dispositivos no se certifica.

## Preflight y primer respaldo

Los siguientes comandos se ejecutan por una persona después del merge y la
configuración anterior. No usar variables de emuladores en la sesión productiva.

```sh
node "$HOME/Library/Application Support/Store OS Backups/runtime/scripts/backups/cli.mjs" preflight
```

El preflight genera un reporte local de la política aprobable. Consume **cero**
lecturas de Firebase. Define `maxFirestoreReads` (hasta 2,000 por intento),
`maxDailyFirestoreReads` (hasta 10,000 en el día de cuota de California)
y el límite vigente `maxStorageBytes`. El antiguo `maxDocuments` ya no aplica.
Copia `approvalSha256` a `reviewedPreflightSha256` después de verificar proyecto,
destino, identidad y límites. Cualquier cambio en esa política exige volver a
generar y revisar el reporte local. Tras actualizar desde el preflight anterior,
detén primero el runtime anterior y conserva el estado y las reservas. Si el
registro aún usa la contabilidad anterior, la captura queda bloqueada hasta
conciliarlo. Para recuperar el mismo día, reúne las reservas previas, todos
los preflights, listados y lecturas de descubrimiento de la ventana de cuota.
Si la evidencia es incompleta, espera al siguiente día de cuota con el
runtime anterior detenido. En ambos casos, sólo después de documentar la
conciliación, migra `readBudgetDate` a la fecha vigente de California,
`readBudgetTimeZone` a `America/Los_Angeles` y `reservedReads` al consumo
conservador conciliado. Conserva el resto del estado y su copia previa.
Una instalación nueva inicializa el registro con el consumo comprobado.
El agente vuelve a contabilizar automáticamente cada día a partir de ese corte.

El runtime reserva el tope completo antes de conectarse, incluso si la captura
falla o el proceso se interrumpe. Las páginas limitan el máximo por solicitud,
una página vacía cuenta al menos una lectura, y una página exactamente llena al
agotar el presupuesto requiere detenerse sin publicar. Evita iniciar solicitudes
de documentos cerca del reinicio diario de California. `status` muestra lo
reservado y el uso medido en el último respaldo válido. Estos límites son del
proceso de respaldo. Revisa el consumo de la app y las demás operaciones en la
consola. Cloud Monitoring llega con retraso y algunos paneles de uso omiten
lecturas facturables. [Facturación](https://firebase.google.com/docs/firestore/pricing)
y [métricas](https://firebase.google.com/docs/firestore/monitor-usage).

```sh
node "$HOME/Library/Application Support/Store OS Backups/runtime/scripts/backups/cli.mjs" status
```

En una instalación nueva, inicializa una sola vez con `run` sin argumentos.
Después, `launchd` inicia el ciclo programado con ese comando. En una
instalación existente, usa el modo manual para recuperarte antes del ciclo:

```sh
node "$HOME/Library/Application Support/Store OS Backups/runtime/scripts/backups/cli.mjs" run --manual
```

Este modo requiere un runtime que incluya `--manual` y una copia programada
previa verificada. Si no existe, falla con `INITIAL_SCHEDULE_REQUIRED`: inicializar
primero mediante `run` normal. Esto mantiene compatibilidad con el runtime
programado anterior. Omite únicamente la
comprobación de que el ciclo diario ya se cumplió; conserva presupuesto,
bloqueo, cifrado, prueba de recuperación y límites. Conserva todas las copias
durante la ejecución manual. Esta versión conserva todas las copias productivas
también en el ciclo programado. La poda automática de producción vuelve cuando
exista comprobación independiente de subida e integridad. Registra la copia
como manual sin adelantar `lastScheduledDate`: la ejecución nocturna sigue
pendiente. No borrar el estado ni alterar el reloj para forzar una copia.

Cada `run` exige completar este ciclo antes de anunciar éxito:

1. Capturar Firestore, Auth y archivos con manifiesto y hashes.
2. Generar una identidad de verificación descartable y cifrar **un solo archivo**
   para el destinatario permanente y el temporal.
3. Copiarlo a iCloud como `.partial`; releer y descifrar esa copia exacta, validar
   archivos/hashes y compararla con el manifiesto original de la captura.
4. Restaurar Firestore, Auth y Storage en emuladores propios, vacíos y temporales,
   con proyecto `store-os-dev`. Comparar documentos/tipos, cuentas/perfiles/fechas,
   proveedores/claims, hashes y sales de contraseña productivos, y contenido y
   metadatos de cada archivo. La verificación no vuelve a consultar producción.
5. Cerrar esos emuladores y enviar a la Papelera temporal, datos descifrados y clave temporal.
   Publicar el nombre final `backup-<fecha UTC>.tar.gz.age`, guardar el comprobante
   ligado al SHA-256 de ese archivo y sólo entonces registrar éxito local.

Si descifrar, comparar o restaurar falla —incluidos puertos ocupados, falta de
Java/Firebase o un verificador que termina sin comprobante— no se publica un
nuevo respaldo válido, no avanza `lastSuccess`/el ciclo satisfecho y no se ejecuta
retención. Se conservan la copia anterior y su comprobante. Nunca se sustituye la
restauración por un simple hash ni hay opción para omitirla.

El comprobante local incluye fecha, hash del cifrado y del manifiesto de origen,
conteos, verificación de la clave pública de recuperación y resultados de
restauración. No contiene datos personales ni claves privadas. Los éxitos de
versiones anteriores sin comprobante no cuentan como respaldos verificados.

Los puertos propios son Firestore 18080, Auth 19099, Storage 19199, hub 14400,
logging 14500 y websocket 19150, siempre en 127.0.0.1. El directorio temporal y
el archivo de coordinación del hub están aislados de los emuladores de desarrollo
8080/9099/9199. Si están ocupados, falla; no reutiliza ni borra servidores ajenos.
La restauración tiene un límite de tres minutos. Un supervisor separado sigue
activo si muere el proceso principal: cierra los procesos propios (incluidos
hijos separados), fuerza su terminación si no responden y envía datos y claves a la Papelera
antes de permitir publicación. El traslado de todo el espacio privado a la Papelera es
una condición de éxito. Los temporales abandonados por una caída del sistema se
envían a la Papelera al siguiente arranque antes de preflight, presupuesto y runtime; FileVault
sigue siendo necesario mientras el equipo está apagado. El borrado físico de temporales
no está garantizado en SSD/APFS: mantener FileVault y acceso al equipo protegido.

Sólo el cifrado pasa por iCloud; el archivo `.partial` nunca cuenta como éxito.
Con la retención activada, sólo se envían a la Papelera nombres registrados por esta instalación, después de
crear una copia nueva restaurada correctamente. Archivos ajenos nunca se podan.
No borrar `state.json`: contiene el inventario y el comprobante de la última copia.

La limpieza de arranque omite consultas de procesos si no hay temporales `capture-*`.
Las consultas de procesos tienen un plazo máximo de cinco segundos para tolerar
la ejecución en segundo plano; si se agota, se informa `PROCESS_INSPECTION_TIMEOUT`
y se conservan los temporales cuya propiedad no pudo determinarse. El supervisor
dispone de hasta quince segundos para iniciar.

La exclusión mutua reserva el puerto local 43827 mientras corre la tarea. Al
terminar, morir el proceso o reiniciar la Mac, el sistema libera el puerto. El
archivo `run.lock` es sólo diagnóstico: se reemplaza al obtener exclusividad.
Si otro programa ocupa ese puerto, la tarea no corre y el estado avisa cuando
el respaldo supera 26 horas.

Si una captura agota el presupuesto o excede el techo vigente de Storage,
conserva las copias anteriores y suspende los reintentos de captura.
Consulta `status` y revisa el consumo y la causa antes de reanudar. El
crecimiento del conteo por sí solo no activa suspensión. Al agotarse el
presupuesto diario se omiten intentos hasta el siguiente día de cuota.

## Suspensión por fallo de verificación

Si la fase de verificación de una captura falla (el comprobante de restauración no
coincide con lo capturado), el run registra un código seguro y específico —p. ej.
`VERIFICATION_COUNTS_MISMATCH`, `VERIFICATION_MANIFEST_MISMATCH`,
`VERIFICATION_RECEIPT_REQUIRED`— sin datos personales, rutas ni contenido de
Firestore, y suspende las capturas programadas. Sin esa suspensión, cada ciclo de
15 minutos repetiría la captura completa y agotaría el presupuesto diario de
lecturas. `status` lo expone como `suspended: true`, `verificationSuspended: true`
y `verificationFailure` con el código; la copia verificada anterior sigue siendo
válida mientras no venza.

Para reanudar, revisa el código en `status`. Tras una actualización o cambio
de política, genera y aprueba primero el nuevo preflight local. Con el
preflight vigente, puedes ejecutar una captura manual explícita
(`run --manual`). Si el intento omite la captura por presupuesto o suspensión,
la CLI indica la causa y termina con un código de error. El tope de lecturas por día también aplica al modo
manual; una recuperación manual exitosa limpia la suspensión (`suspended: false`)
y una fallida la conserva hasta revisión. Los avisos de macOS —respaldo vencido y
presupuesto agotado— se envían como máximo una vez cada 24 horas por tipo de aviso,
aunque alternen.

## Recuperación comprobable

1. Descargar un archivo `.age` desde iCloud web o un segundo dispositivo; no usar
   la misma ruta sincronizada como prueba. Comparar SHA-256 con el estado local.
   Conservar evidencia sanitizada de fecha, archivo, tamaño y hash. `status`
   seguirá indicando `cloudAvailability: not-verified`; la verificación externa
   es un registro humano, no una suposición automática.
2. Recuperar la identidad privada del gestor en un temporal protegido **fuera de
   iCloud y Git**. Crear configuración de prueba local separada con proyecto
   `store-os-dev`, bucket `store-os-dev.firebasestorage.app`, `home` temporal,
   `destination` temporal y ruta de `age`; no necesita credenciales productivas.
3. Desde el directorio `~/Library/Application Support/Store OS Backups/runtime`
   (incluye configuración y reglas para recuperación), iniciar emuladores vacíos; validar sólo localhost. Nunca usar un emulador
   compartido con otra tarea. Usar estos valores exactos en la sesión:

   ```sh
   export FIRESTORE_EMULATOR_HOST=127.0.0.1:8080
   export FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099
   export FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199
   firebase emulators:start --project store-os-dev --config firebase.emulator.json --only auth,firestore,storage
   ```

4. En otra terminal con las mismas variables, desde el runtime instalado:

   ```sh
   node scripts/backups/cli.mjs verify --config /ruta/privada/emulator-config.json --archive /ruta/privada/copia.age --identity /ruta/privada/identity.txt
   node scripts/backups/cli.mjs restore --config /ruta/privada/emulator-config.json --archive /ruta/privada/copia.age --identity /ruta/privada/identity.txt
   ```

   `verify` ahora también restaura en emuladores temporales propios y devuelve
   su comprobante; no altera los emuladores de desarrollo. `restore` es la
   restauración manual al destino local vacío indicado. Ambos verifican conjunto
   de archivos y hashes antes de escribir. Rechaza destinos
   remotos, proyecto productivo, emuladores incompletos o no vacíos. Remapea sólo
   referencias Firestore a `store-os-dev`, preservando UID y membresías. Comprueba
   documentos y tipos, cuentas/proveedores/claims y bytes/metadatos de fotos.
   Un fallo puede dejar restauración parcial **en emuladores**; descartarlos y
   reiniciar vacíos. No implica rollback ni escrituras en producción.
5. Comprobar relaciones de la tienda, pedidos, clientas y acceso con la app contra
   emuladores; no cambiar membresías para aparentar éxito. El emulador de Auth
   **no certifica** hashes SCRYPT reales: se conserva el material completo, pero
   `authPasswordLoginVerified` será `false`. La prueba sintética sí comprueba su
   propio inicio de sesión. Una recuperación real de cuentas exige un ensayo
   humano específico autorizado; no se declara verificada por el emulador.
6. Detener emuladores y enviar sus temporales y la identidad privada de prueba a la Papelera.
   Mantener sólo reporte sin PII y archivos cifrados. Repetir mensualmente y antes
   de cambios de esquema importantes.

## Activación, observación y mantenimiento

Tras verificar el primer respaldo local:

```sh
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/mx.store-os.backups.plist"
launchctl print "gui/$(id -u)/mx.store-os.backups"
```

Guardar evidencia de la **primera ejecución programada** correcta, con fecha,
conteos y comprobación de su archivo. Hasta entonces, #182 no tiene aceptación
operativa. Autorizar notificaciones de la terminal si macOS las bloquea.

`status` muestra antigüedad, tamaño, bloqueo, comprobante y error sanitizado.
`archiveError`, `captureError` y `suspensionReason` mantienen visibles
incidencias simultáneas. `lastScheduledDate`, `scheduleDue` y
`nextScheduled` permiten verificar el ciclo de las 21:00 después de un
respaldo manual. Comprueba que el archivo conserva el SHA-256 que se restauró. El código
`ARCHIVE_INTEGRITY_FAILED` indica una discrepancia comprobada.
`ARCHIVE_ACCESS_DENIED` indica permisos de lectura o publicación. Prueba desde la
sesión de `launchd` y revisa el acceso a la carpeta iCloud Drive en macOS.
`ARCHIVE_NOT_FOUND` indica que el archivo ya no está en la ruta esperada. Las comprobaciones periódicas de
`launchd` usan el comprobante y la existencia del archivo, sin descargar ni
recalcular archivos grandes cada 15 minutos. La verificación completa de cada
nuevo archivo sigue siendo obligatoria. Fallas o antigüedad >26 horas generan aviso local, limitado a uno por
tipo al día. Si la Mac está apagada, la herramienta tampoco puede alertar: revisar
estado al volver. Logs del agente contienen sólo estados sanitizados; rotarlos
periódicamente cuando crezcan. La tarea omite silenciosamente ejecuciones sin
respaldo pendiente.

Tras una interrupción, el puerto se libera automáticamente y la siguiente ejecución recupera el trabajo.
Si existe un marcador `run.lock` antiguo, revisar el PID registrado. `unlock`
sólo lo retira si ese proceso ya no existe. Nunca quitarlo mientras haya una tarea
activa. La siguiente ejecución limpia temporales `capture-*` de esa instalación.
Borrado seguro físico no garantizado. Una copia incompleta `.partial` que quede
tras apagado se puede retirar manualmente después de comprobar que no hay tarea
activa; no se cuenta como copia válida.

Para actualizar: desactivar con `launchctl bootout`, comprobar que terminó el
proceso y que no hay bloqueo; conservar config, credencial, estado y copias;
retirar el runtime antiguo y el plist, instalar desde el nuevo commit integrado,
repetir pruebas y activar. Al cargar el agente, un ciclo atrasado puede
iniciar de inmediato y reservar lecturas adicionales antes de las 21:00.
`status` muestra si ese ciclo sigue pendiente. Durante la recuperación confirma
`preserveArchives: true` en la configuración antes de cargar el agente. No actualizar código mientras se ejecuta un respaldo.
Para desinstalar: bootout y retirar sólo plist/runtime. Las copias y claves no
se eliminan automáticamente. Rotar credenciales y recuperar la clave del gestor
son tareas humanas.

## Pruebas del desarrollo

```sh
npm run test:backup
npm run test:backup:emulator
npm run typecheck
npm run test
npm run build
```

Además del ensayo de 504 documentos y objetos gzip, la aceptación ejecuta los
comandos reales `preflight`, `run`, `verify` y `restore` con dos tiendas y 1,004
cuentas sintéticas (paginación de Auth, contraseña, proveedor Google y cuenta
deshabilitada). Compara datos y archivos con la fuente, comprueba saldo/existencias,
inicio de sesión y aislamiento entre tiendas. Cada `run` abre y restaura
automáticamente la copia cifrada en emuladores aislados; se prueba que el fallo
del verificador conserva el respaldo previo y que un proceso sin comprobante
no puede anunciar éxito. La clave permanente se retira de su ubicación durante
la ejecución para demostrar que la tarea no depende de ella. Se mata además
un `run` durante descifrado real y se comprueba que el supervisor envía a la Papelera claves,
datos privados y la copia pendiente, conservando el respaldo anterior. Los
procesos colgados y descendientes separados que ignoran SIGTERM se prueban con
terminación forzada. La verificación rechaza pérdidas de factores MFA y comprueba
hashes y sales con material SCRYPT sintético de formato productivo. Rechaza clave equivocada, cifrado
truncado, datos alterados con cifrado válido y destino ocupado, verificando que
los rechazos no creen datos ni cambien la recuperación anterior.

El ensayo completo usa sólo datos sintéticos en los emuladores de `store-os-dev`;
no accede a producción ni a iCloud. CI instala `age` y ejecuta el mismo ciclo.

Referencias: [tipos y documentos REST](https://firebase.google.com/docs/firestore/reference/rest/v1/projects.databases.documents),
[exportar usuarios y hashes](https://firebase.google.com/docs/auth/admin/manage-users),
[configuración de hash](https://docs.cloud.google.com/identity-platform/docs/reference/rest/v2/Config),
[cuotas](https://firebase.google.com/docs/firestore/quotas),
[programación macOS](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/ScheduledJobs.html).

## Caché local de Storage (#648)

El respaldo enumera los objetos activos de GCS por páginas, con sus metadatos,
una sola vez por intento de captura. El volumen completo enumerado sigue sujeto a
`maxStorageBytes` antes de descargar, incluso si todo puede salir de la caché.
Cada GET solicita la generación exacta y verifica tamaño y CRC32C contra lo
enumerado. Conserva los bytes almacenados, incluido gzip. Si GCS ya no sirve
esa generación, ese intento falla y las copias anteriores siguen disponibles.
Si el objeto se elimina, un listado posterior lo excluye de la siguiente copia.
Los cambios de metadatos se reflejan siempre a partir del listado actual.
[API JSON de GCS](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/get)
y [manejo de gzip](https://docs.cloud.google.com/storage/docs/transcoding).

La caché guarda bytes sin cifrar en el directorio privado del respaldo local,
fuera de iCloud. Usa permisos 0700 para el directorio y 0600 para las entradas.
La clave deriva de bucket, nombre exacto y generación. Antes de reutilizar bytes
se comprueban tamaño y SHA-256. Las entradas se publican con renombrado atómico
y las copias capturadas contienen sus propios archivos regulares. Conservar
FileVault y prever espacio local adicional para la caché, la captura completa y
los temporales. Cada restauración usa sólo el archivo de respaldo.

Después de publicar y registrar una copia verificada, se envían a la Papelera
sólo las entradas obsoletas que la caché reconoce como propias. Los archivos
desconocidos, enlaces y entradas cuya cabecera de propiedad ya es irreconocible
se dejan intactos. Una entrada con esa cabecera dañada puede requerir descarga
cada vez hasta que se retire de forma manual. Un fallo al reciclar se muestra
como `storageCacheCleanupError`. Los archivos históricos quedan fuera de esta
operación. Una captura interrumpida puede dejar entradas completas aprovechables
para el siguiente intento y conserva las generaciones anteriores en la caché.

### Lecturas y bytes observados

En `status`, `lastStorageAttempt` registra los tiempos del tramo de captura y
los contadores del intento más reciente que llegó a Storage. `listRequests`
cuenta cada LIST despachado, incluso páginas vacías o fallidas. `getRequests`
cuenta cada GET de contenido despachado, incluso un 404. La suma da las
operaciones de Storage iniciadas por el capturador. `downloadedObjects` cuenta
los GET con tamaño y CRC32C verificados. `downloadedBytes` suma los bytes de
contenido que la lectura entregó al capturador, incluidos los de una descarga
parcial. No incluye cuerpos de error, JSON del listado, encabezados, bytes que
quedaron en tránsito ni operaciones de Auth o Firestore. `cacheHits` se registra
al completar la captura de Storage. Una terminación abrupta puede perder las
cifras del intento en curso. La consola de GCS sigue siendo la referencia de
cuota y facturación.

El capturador hace una solicitud por página y como máximo un GET de contenido
por objeto del listado. `retries` vale cero dentro del intento. Si falla una
solicitud, la política existente determina si se inicia otro intento desde un
listado nuevo. Se conserva el límite aprobado del volumen total y no se añade
un presupuesto para descargas de Storage. Para dimensionar la cuota, prever
una carga fría completa, los LIST de cada captura, fallas parciales, nuevas
generaciones y el tráfico normal del proyecto.

### Prueba sintética sin puertos

```sh
node --test scripts/backups/storage-*.test.mjs
```

La prueba de integración enumera dos páginas con hasta cuatro objetos. Mide
con reloj monotónico desde el primer LIST hasta la captura y la comprobación del
manifiesto local, o hasta el fallo manejado. El destino de restauración es
sintético y en memoria. Ejemplo de una ejecución, con tiempos ilustrativos.

| Escenario | LIST | GET | Operaciones | GET verificados | Bytes | Reintentos | ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Fría | 2 | 4 | 6 | 4 | 45 | 0 | 17,1 |
| Caliente, mismos objetos | 2 | 0 | 2 | 0 | 0 | 0 | 8,7 |
| Caliente, mezcla interrumpida | 2 | 2 | 4 | 1 | 6 | 0 | 4,7 |
| Mezcla tras reanudar | 2 | 2 | 4 | 2 | 9 | 0 | 11,0 |

La mezcla agrega, modifica y elimina objetos, cambia metadatos de un objeto gzip,
daña localmente otros bytes e interrumpe un GET después de 2 bytes. Se verifica
la restauración de ambas capturas completas después de retirar la caché. Tras
integrar #647, queda por ejecutar la restauración de ambas capturas con
emuladores vacíos y la verificación real del archivo cifrado.

`gcloud storage rsync` compara y sincroniza contenido. Admite
`--checksums-only` y `--do-not-decompress`, pero su árbol local no proporciona
el manifiesto de generaciones y metadatos de estas copias. Mapear nombres GCS
directamente al sistema de archivos también plantea colisiones para nombres que
ahí se interpretan como directorios o se normalizan. El módulo usa GET por
generación y nombres de archivo derivados de SHA-256. La comparación se realizó
contra la referencia del comando, sin invocarlo.
[Referencia de gcloud storage rsync](https://docs.cloud.google.com/sdk/gcloud/reference/storage/rsync).

### Integración sobre #647

Conservar el preflight local y el presupuesto de Firestore de #647. Obtener el
inventario mediante `storageInventory` una vez por intento. Abrir la caché bajo
el bloqueo existente y pasar el inventario y la caché a `capture`. Registrar
`client.storage.usage` en lugar de estimar descargas con el número y tamaño de
objetos listados. Ejecutar `storageCheckpoint` después de que se grabe el estado
de éxito verificado. Mantener la retención y el destino del runtime integrado.
