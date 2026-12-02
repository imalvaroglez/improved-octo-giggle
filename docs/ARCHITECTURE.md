# Arquitectura — Store OS

Documento de referencia para entender cómo está construido Store OS. Para procesos y decisiones, ver los specs en `docs/superpowers/specs/`.

## Visión general

App de una sola página (SPA) renderizada con React + TypeScript + Vite y Tailwind sobre un sistema propio de tokens. Firebase Auth y Firestore son la fuente de verdad para toda la administración. `localStorage` se reserva para preferencias, carrito público y borradores asociados a una persona autenticada.

```
src/
  app/            # raíz: App, AppShell (responsive), StoreProvider (estado), router
  design-system/  # sistema de diseño (tokens + primitivos + gate) y theme/
  features/       # pantallas por dominio
  lib/            # utilidades puras (ids, money, dates, storage, selectors, whatsapp, labels, router)
  types/          # modelo de datos
```

## Modelo de datos (`src/types/index.ts`)

- **`Store`** — `id`, `name`, `slug`, `type: "on_demand" | "inventory_tiered"`, `whatsappPhone?`, timestamps. El `super_admin` puede leer y editar el documento completo de cualquier tienda; los miembros sólo el de sus tiendas.
- **`Product`** — `storeId`, `name`, `category`, `imageUrl?`, `isPublic`, y según el tipo de tienda:
  - on-demand: `price?` (precio único) + `cost?`.
  - inventory-tiered: `prices?: { retail?, wholesale?, reseller? }` + `quantityOnHand?` + `lowStockAt?`.
  - Además: `publicDescription?`, `privateNotes?`.
- **`Customer`** — `storeId`, `name`, `phone?`, `notes?`.
- **`Order`** — `storeId`, `customerId`, `productName` (+ `productId?`), `quantity`, `price`, `deposit`, `status` (7 valores), `cost?`, `priceTier?`, `promisedDate?`, `notes?`.
- **`AppState`** — `{ stores, activeStoreId, products, customers, orders }`. Es el estado de interfaz derivado de Firebase; no se persiste como un documento local completo.

**Reglas:**
- `price` es para tiendas on-demand; `prices` para inventory-tiered. No se fuerzan campos según el tipo.
- `quantityOnHand` solo aplica a inventory-tiered.

## Flujo de estado y persistencia

```
Firebase Auth → usuario autenticado → StoreProvider → Firestore
                                      └→ estado de interfaz en memoria
                                      └→ borradores autenticados en localStorage
Catálogo público → proyección pública de Firebase (lectura anónima)
```

- **`StoreProvider`** (`src/app/StoreProvider.tsx`) mantiene en memoria el estado de interfaz y lee/escribe datos administrativos mediante el adaptador Firestore de `src/app/firebase/`.
- **Acceso administrativo:** el panel exige Firebase Auth y Firestore. Sin sesión, con configuración inválida o ante errores de carga, muestra acceso o un error explícito; no consulta datos administrativos del navegador.
- **Persistencia del navegador:** carrito público por tienda, preferencias, tema y borradores de pedido vinculados a una cuenta autenticada. Al arrancar se retira únicamente la clave antigua `store_os_state_v1`; las demás claves se conservan.
- **Aislamiento entre tiendas:** las pantallas nunca filtran `state.products` directo; usan selectores (`productsForStore`, `ordersForStore`, etc. en `src/lib/selectors.ts`) que filtran por `storeId`.
- **Datos iniciales:** no se crean tiendas ficticias al abrir la app. El script `scripts/seed-dev.cjs` prepara datos de trabajo únicamente en `store-os-dev`.

## Registros confirmados y correcciones auditables

Los registros operativos confirmados se corrigen con una nueva operación vinculada al original. Aplica a compras, pedidos, inventario, puntos de venta, cobros y cierres mensuales. La regla protege la historia; no crea permisos ni autoriza por sí sola una corrección. Cada dominio define elegibilidad, aprobaciones, fechas y efectos.

- **Conservar hechos:** no borrar ni reemplazar los hechos confirmados del original (identidad, líneas, cantidades, variantes, precios, costos, tasas, importes, responsable y fechas). Si el modelo marca el original como corregido, reemplazado o anulado, debe conservar su contenido factual y enlazar la nueva operación.
- **Registrar la corrección:** incluir referencia al original, motivo, responsable, fecha efectiva, fecha de registro del servidor y diferencias exactas antes/después. Los importes monetarios finales se expresan en centavos enteros. El costo unitario histórico conserva su precisión de origen durante su distribución entre las piezas de la entrada y se redondea en esa distribución conforme al contrato vigente de #524; no se redondea antes ni se sustituye por el costo actual del catálogo. Las existencias usan cantidades enteras.
- **Aplicar una sola vez:** escribir el evento de corrección y actualizar sus proyecciones (existencias, saldos, estados derivados) en una operación atómica. Revalidar permisos, tienda, elegibilidad y concurrencia; una intención repetida devuelve el resultado existente sin duplicar efectos. Un rechazo o pérdida de respuesta no deja cambios parciales.
- **Conservar invariantes:** las existencias no se duplican ni quedan negativas; los movimientos de mercancía conservan cantidades por tienda/producto/variante; los cambios monetarios concilian con pagos y cortes originales. No alterar operaciones posteriores independientes; bloquear si no se puede probar la independencia o la trazabilidad.
- **Respetar cierres y aislamiento:** no modificar periodos cerrados fuera de la política explícita del dominio. Toda lectura y escritura queda limitada a la tienda autorizada; nunca se publica información privada.

La evidencia original y el evento correctivo permiten reconstruir qué se confirmó, qué cambió, quién lo autorizó y cuándo tuvo efecto y quedó registrado. Las reglas de este apartado son transversales; no sustituyen el contrato ni las autorizaciones particulares de cada operación.

### Acceso de plataforma y aislamiento

- `super_admin` es un rol privilegiado de plataforma con acceso operativo global a las tiendas actuales y a sus datos de operación: productos, categorías, proveedores, compras, clientes, pedidos, inventario, costos, fotos y configuración de WhatsApp.
- `member` opera sólo las tiendas incluidas en `memberUids`; `ownerUid` conserva los controles específicos de dueña, como miembros, transferencia y eliminación.
- `adminStores` sigue siendo la fuente canónica para membresía y propiedad. No es una vista limitada del superadmin: es el plano de control que las reglas consultan, mientras `stores` contiene el documento de negocio que el superadmin necesita para operar.
- El acceso privado global del superadmin no cambia la proyección pública: `publicStores`, `publicCatalogs` y `publicProducts` siguen usando allow-lists y nunca exponen costos, notas privadas, inventario exacto ni membresías.
- La decisión completa y sus límites están en [`ADR 0003`](adr/0003-platform-super-admin-access.md).

## Sistema de diseño (`src/design-system/`)

Un solo barrel (`index.ts`) es la **única** superficie de importación de UI. Primitivos: `Button`/`IconButton`, `Card`, `Badge`, `Money`/`StatRow`, `ScreenHeader`, `EmptyState`, `Sheet`/`useEntitySheet`, `ProductImage`, `BottomNav`, `Sidebar`, `Screen`, `StoreSwitcher`, y la familia `FormField` (`TextField`/`TextArea`/`CheckboxField`/`SelectField`).

- **Tokens:** `tokens.ts` (tonos de estatus → clases), más variables CSS (`--paper`, `--ink`, `--terracotta`, `--surface`, `--on-surface`, `--danger`, `--success`, radios, sombras) definidas en `index.css` y el tema activo. Tailwind (`tailwind.config.js`) mapea sus colores a esas variables, así `bg-paper`/`text-on-surface`/etc. se adaptan al tema.
- **Gate de cumplimiento** (`design-system-gate.test.ts`): falla si `src/features/**` o `src/app/**` usan `<button>`/`<select>`/`<input>` crudos o importan primitivos de fuera del barrel. Es la regla "toda la UI pasa por el sistema de diseño, sin excepciones".

## Sistema de temas (`src/design-system/theme/`)

Cada tema (`paper`, `maximalist`, `luxury`) es una **personalidad completa**: colores, tipografía, radios, sombras y **movimiento**. `ThemeProvider` inyecta los tokens del tema activo en `<html data-theme="…">` (más fuentes y keyframes); al cambiar de tema, todo se restyla automáticamente porque los primitivos leen de variables.

- Persiste por usuaria en el perfil de Firestore; `localStorage` puede conservar una copia de la preferencia para una carga inmediata, nunca habilita administración sin sesión.
- Respeta `prefers-reduced-motion` (amortigua animaciones).
- **Paper Ledger** es el default y reproduce exactamente el look original (baseline de regresión).

## Routing

Router de historia mínimo y sin dependencias (`src/lib/router.ts` + hook `useRoute` en `src/app/router.ts`). `navigate(path)` hace `pushState` + `popstate` sintético.

- `/catalogo/:slug` → catálogo público (vista completa, sin shell, sin datos privados).
- Cualquier otra ruta → admin shell: navegación de cuatro áreas (#454) — Ventas (`/pedidos`, `/clientes`, `/productos/ranking`), Inventario y catálogo (`/productos`, `/productos/categorias|reglas|estrategia`), Compras y abastecimiento (`/productos/compras`, `/productos/empaques`), Administración (`/productos/gastos`, `/productos/cierre|reparto|simulador`) — más `/usuarios` (solo super_admin) y `/tienda/configuracion`. `/catalogo-admin` y `/inventario` son redirecciones de rutas heredadas.
- `appType: "spa"` en Vite para fallback a `index.html` en recargas de rutas profundas.

## Layout responsive (`src/app/AppShell.tsx`)

- **Móvil (`< md`):** header superior (switcher de tienda + ajustes) + contenido scrollable + bottom nav.
- **Escritorio (`≥ md`):** `Sidebar` fija (marca, switcher, navegación, ajustes) + contenido con cuadrículas multi-columna.
- `navItems.ts` es la fuente única de navegación, compartida por `BottomNav` y `Sidebar`.
- `Sheet` es responsive: bottom-sheet en móvil, modal centrado en escritorio.

## Pruebas

- **Unit (`vitest`):** `lib/money` (formato, profit, parseo), `lib/selectors` (aislamiento por tienda, filtrado del catálogo público), render de primitivos, inyección de temas, y el **gate** del sistema de diseño.
- **E2E (`playwright`), dos proyectos:** móvil (390×844) y escritorio (1280×800). Cubren el flujo completo (crear tienda/producto/cliente/pedido, avanzar estatus, persistencia, catálogo público) + responsividad + cambio de temas.

## Límites entre capas

- **Autenticación:** `AuthProvider` observa la sesión de Firebase y protege las rutas privadas.
- **Datos cloud:** `firestoreData.ts` contiene las lecturas y escrituras; las reglas de Firestore aplican el aislamiento por tienda. Los puntos de venta físicos (#524) viven en `points` (configuración por tienda) y su evidencia en `pointEntries`/`pointOperations`: legibles por miembros, escritas sólo por el callable autenticado.
- **Estado de interfaz:** `StoreProvider` coordina los cambios visibles y las operaciones administrativas de Firestore. La persistencia administrativa local fue erradicada (spec 2026-10-30-eradicate-local-mode): al arrancar se retira la clave legada `store_os_state_v1` y nunca se vuelve a escribir estado administrativo en el navegador.
- **Temas:** cada tema es un archivo en `src/design-system/theme/` que implementa el mismo tipo `Theme`.
