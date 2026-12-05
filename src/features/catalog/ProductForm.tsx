import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../../app/StoreProvider";
import {
  resizeImageFile,
  uploadGalleryImage,
} from "../../app/firebase/storage";
import {
  Button,
  Dialog,
  TextField,
  TextArea,
  CheckboxField,
  SelectField,
  MultiPhotoPicker,
  type GalleryTile,
} from "../../design-system";
import { parseAmount, formatMoney, sanitizeDecimalInput, sanitizeMoneyInput, sanitizeSignedIntegerInput, sanitizeIntegerInput } from "../../lib/money";
import { committedBreakdownForProduct, DEFAULT_LOW_STOCK_AT } from "../../lib/inventory";
import { defaultTier, suggestedPrice, tiersForStore } from "../../lib/pricing";
import { baseCostForTier, resolveRule, suggestedPriceFor, hasRules } from "../../lib/pricingRules";
import { variantEffectivePrice, variantHasOwnPrices } from "../../lib/variantPrice";
import { slugify, uniqueProductSlug, suggestSkuBase, uniqueProductSku } from "../../lib/catalog";
import { uid } from "../../lib/ids";
import { StaleProductError } from "../../lib/productMerge";
import { activeCategoriesForStore } from "../../lib/selectors";
import {
  MAX_PRODUCT_CATEGORIES,
  MAX_PRODUCT_IMAGES,
  type Product,
  type ProductImage as ProductImageType,
  type ProductVariant,
  type VariantSize,
} from "../../types";
import {
  colorPieces,
  combinationPublishError,
  combinationSaveError,
  combinationSku,
  resolveColorClave,
  resolveCombinationClave,
  sizeShelfError,
  storeClaves,
  suggestSizeSkuSuffix,
  suggestSkuSuffix,
  variantHasSizes,
  variantPublishError,
  variantSku as buildVariantSku,
  variantStock,
} from "../../lib/variants";

// Staged gallery image: a resized Blob chosen but not yet uploaded. Upload
// happens on submit so cancelling leaves no orphan in Storage.
type StagedImage = { id: string; blob: Blob; width: number; height: number; previewUrl: string };

export function ProductForm({
  product,
  onDone,
  onFirstCapture,
}: {
  product: Product;
  onDone: () => void;
  /** #461 (UX misión): fired once when the operator captures anything, so the
   * host sheet can ask before discarding the editor's work. */
  onFirstCapture?: () => void;
}) {
  const { state, upsertProduct, activeStore, cloud } = useStore();
  const isTiered = activeStore?.type === "inventory_tiered";
  const [draft, setDraft] = useState<Product>(product);

  const [staged, setStaged] = useState<StagedImage[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  // SKU auto-suggest: once Fer edits the SKU by hand, stop regenerating from the
  // name. Starts true for an existing product (sku already set) → name edits
  // never touch its SKU (it may be on physical labels / history).
  const [skuManuallyEdited, setSkuManuallyEdited] = useState<boolean>(!!product.sku);

  // Revoke staged object-URLs on unmount.
  useEffect(() => {
    return () => {
      for (const s of staged) URL.revokeObjectURL(s.previewUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Numeric inputs as strings, coerced on submit (no NaN into state).
  const [cost, setCost] = useState(product.cost?.toString() ?? "");
  const [price, setPrice] = useState(product.price?.toString() ?? "");
  // Tier prices keyed by tier id (scalable-pricing: tiers are store-defined).
  const [tierPrices, setTierPrices] = useState<Record<string, string>>(
    () => Object.fromEntries(Object.entries(product.prices ?? {}).map(([k, v]) => [k, v?.toString() ?? ""]))
  );
  const [qty, setQty] = useState(product.quantityOnHand?.toString() ?? "");
  const [lowAt, setLowAt] = useState(product.lowStockAt?.toString() ?? "");
  // #124/#467: color variants can keep inherited design prices or own maps.
  const [variantsEnabled, setVariantsEnabled] = useState((product.variants?.length ?? 0) > 0);
  const [variants, setVariants] = useState<ProductVariant[]>(product.variants ?? []);
  // Keep editable money text separate from numeric domain values so React
  // rerenders do not erase a decimal point or trailing zero while typing.
  const [variantMoneyDrafts, setVariantMoneyDrafts] = useState<Record<string, string>>({});
  // Keep the operator's in-progress text, especially a trailing decimal point.
  // Parsing directly into `variants` on each keypress turns `26.` into `26`,
  // so the next digits become `2625` instead of `26.25`.
  const [variantCostDrafts, setVariantCostDrafts] = useState<Record<string, string>>({});
  const [variantStaged, setVariantStaged] = useState<Record<string, StagedImage[]>>({});
  const [variantPhotoError, setVariantPhotoError] = useState<string | null>(null);
  const [confirmDisableVariants, setConfirmDisableVariants] = useState(false);
  const [confirmEnableVariants, setConfirmEnableVariants] = useState(false);

  if (!activeStore) return null;
  // Capture the non-null store so async closures (submit/handleAdd) stay narrowed.
  const store = activeStore;
  // #461: pieces orders still hold of each talla of this design, and the
  // conservation rule of every color's shelf across this save — the same
  // derivation feeds the live notice, the save gate and "Comprometido" per talla.
  const committedLines = useMemo(
    () => committedBreakdownForProduct(state.orders, store?.id ?? "", product.id).rows.flatMap((row) => row.lines),
    [state.orders, store?.id, product.id]
  );
  const heldSizeIds = useMemo(
    () => new Set(committedLines.map((line) => line.variantSizeId).filter((id): id is string => !!id)),
    [committedLines]
  );
  const committedFor = (variantId: string, sizeId: string) =>
    committedLines.filter((line) => line.variantId === variantId && line.variantSizeId === sizeId).reduce((total, line) => total + line.quantity, 0);
  const shelfNotice = (variant: ProductVariant) => {
    // Evaluated while the color has tallas AND when it just lost the last one:
    // a talla with pieces held by orders cannot be removed either way.
    const loaded = product.variants?.find((candidate) => candidate.id === variant.id);
    return variant.sizes?.length || loaded?.sizes?.length
      ? sizeShelfError({
          color: variant.color.trim() || "color",
          before: loaded,
          after: variant,
          heldSizeIds,
        })
      : null;
  };
  const tiers = tiersForStore(store);
  const def = defaultTier(store);
  const categories = activeCategoriesForStore(state.categories, store.id);

  // Build the tile list shown in the picker: saved images + staged ones.
  const savedImages: ProductImageType[] = draft.images ?? [];
  const tiles: GalleryTile[] = [
    ...savedImages.map((img) => ({
      id: img.id,
      url: img.url,
      isPrimary: img.isPrimary,
    })),
    ...staged.map((s) => ({
      id: s.id,
      url: s.previewUrl,
      isPrimary: savedImages.length === 0 && staged[0]?.id === s.id && !savedImages.some((i) => i.isPrimary),
    })),
  ];

  async function handleAdd(file: File) {
    const total = savedImages.length + staged.length;
    if (total >= MAX_PRODUCT_IMAGES) {
      setPhotoError(`Máximo ${MAX_PRODUCT_IMAGES} fotos.`);
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setPhotoError("Cada foto debe pesar menos de 10 MB.");
      return;
    }
    setPhotoError(null);
    setBusyId("resize");
    try {
      const { blob, width, height } = await resizeImageFile(file);
      const id = uid("img");
      setStaged((prev) => [...prev, { id, blob, width, height, previewUrl: URL.createObjectURL(blob) }]);
    } catch {
      setPhotoError("No pudimos leer esa imagen, intenta con otra.");
    } finally {
      setBusyId(null);
    }
  }

  function handleRemove(id: string) {
    // Staged: revoke + drop. Saved: drop from draft (object deleted on submit).
    const s = staged.find((x) => x.id === id);
    if (s) {
      URL.revokeObjectURL(s.previewUrl);
      setStaged((prev) => prev.filter((x) => x.id !== id));
      return;
    }
    setDraft((d) => {
      const next = (d.images ?? []).filter((i) => i.id !== id);
      // Reassign primary if we removed the primary.
      if (!next.some((i) => i.isPrimary) && next.length > 0) next[0].isPrimary = true;
      return { ...d, images: next };
    });
  }

  function handleMakePrimary(id: string) {
    setDraft((d) => ({
      ...d,
      images: (d.images ?? []).map((i) => ({ ...i, isPrimary: i.id === id })),
    }));
    setStaged((prev) => prev); // no-op; primary for staged is positional
  }

  function handleMove(id: string, dir: -1 | 1) {
    setDraft((d) => {
      const imgs = [...(d.images ?? [])];
      const i = imgs.findIndex((x) => x.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= imgs.length) return d;
      [imgs[i], imgs[j]] = [imgs[j], imgs[i]];
      // Re-index order + keep exactly one primary (preserve the primary flag).
      return { ...d, images: imgs.map((img, idx) => ({ ...img, order: idx })) };
    });
  }

  function toggleCategory(catId: string) {
    setDraft((d) => {
      const current = d.categoryIds ?? [];
      if (current.includes(catId)) {
        return { ...d, categoryIds: current.filter((c) => c !== catId) };
      }
      if (current.length >= MAX_PRODUCT_CATEGORIES) return d; // cap enforced silently
      return { ...d, categoryIds: [...current, catId] };
    });
  }

  // ── #124: variant handlers ─────────────────────────────────────────────
  function addColor() {
    const now = new Date().toISOString();
    setVariants((vs) => [
      ...vs,
      { id: uid("var"), color: "", skuSuffix: "", cost: parseAmount(cost), createdAt: now, updatedAt: now },
    ]);
  }

  /**
   * #355: the first color of a conversion — the ficha's current identity.
   * Activating "se vende por color" on a simple product must seed the previous
   * finish as the first color, carrying its pieces, cost, alert threshold and
   * gallery (reviewable in the form before saving; never silently discarded).
   */
  function seedConversionVariant(): ProductVariant {
    const now = new Date().toISOString();
    const finishName = draft.finish?.trim() ?? "";
    const seededQty = parseAmount(qty);
    const seededLowAt = parseAmount(lowAt);
    return {
      id: uid("var"),
      color: finishName,
      skuSuffix: finishName ? suggestSkuSuffix(finishName) : "",
      cost: parseAmount(cost),
      ...(seededQty != null ? { quantityOnHand: Math.round(seededQty) } : {}),
      ...(seededLowAt != null ? { lowStockAt: Math.round(seededLowAt) } : {}),
      ...(draft.images && draft.images.length > 0 ? { photos: draft.images } : {}),
      createdAt: now,
      updatedAt: now,
    };
  }

  function patchVariant(id: string, patch: Partial<ProductVariant>) {
    setVariants((vs) => vs.map((v) => (v.id === id ? { ...v, ...patch, updatedAt: new Date().toISOString() } : v)));
  }

  // #461 corte 2: sizes under a color. Stock lives PER COMBINATION — the
  // color's own shelf becomes derived (never written) while sizes exist.
  function addSize(variantId: string) {
    const now = new Date().toISOString();
    patchVariant(variantId, {
      sizes: [
        ...(variants.find((v) => v.id === variantId)?.sizes ?? []),
        // Cost stays EMPTY on purpose (PO 22-nov, opción A): the color's cost
        // is only a SUGGESTION shown as placeholder — confirmation is Fer
        // typing it; a missing datum never becomes zero.
        { id: uid("talla"), size: "", skuSuffix: "", quantityOnHand: undefined, createdAt: now, updatedAt: now },
      ],
    });
  }
  function patchSize(variantId: string, sizeId: string, patch: Partial<VariantSize>) {
    const variant = variants.find((v) => v.id === variantId);
    if (!variant?.sizes) return;
    patchVariant(variantId, {
      sizes: variant.sizes.map((s) => (s.id === sizeId ? { ...s, ...patch, updatedAt: new Date().toISOString() } : s)),
    });
  }
  /** Same auto-suffix rule as colors: the suggested key follows the label
   * while untouched; an edited key is respected as-is. */
  function renameSize(variantId: string, sizeId: string, size: string) {
    const current = variants.find((v) => v.id === variantId)?.sizes?.find((s) => s.id === sizeId);
    if (!current) return;
    // The suffix follows the label only while it looks auto-suggested. A talla
    // with a clave of its own and NO suffix (inherited from a merged origin)
    // keeps that clave; a normal saved talla (suffix suggested from its label)
    // keeps following its label when it is corrected.
    const inheritedClave = !!current.sku && !current.skuSuffix;
    const wasAuto = !inheritedClave && (!current.skuSuffix || current.skuSuffix === suggestSizeSkuSuffix(current.size));
    patchSize(variantId, sizeId, { size, ...(wasAuto ? { skuSuffix: size ? suggestSizeSkuSuffix(size) : "" } : {}) });
  }
  function removeSize(variantId: string, sizeId: string) {
    const variant = variants.find((v) => v.id === variantId);
    if (!variant?.sizes) return;
    const sizes = variant.sizes.filter((s) => s.id !== sizeId);
    if (sizes.length > 0) {
      patchVariant(variantId, { sizes });
      return;
    }
    // Last talla removed: the color sells by color again and shows right away
    // what it will hold — its tallas plus any pieces still «sin talla».
    const pieces = colorPieces(variant);
    patchVariant(variantId, { sizes, quantityOnHand: pieces === null ? undefined : pieces });
  }

  /** Color rename keeps the clave suffix in sync while it still looks
   * auto-suggested (empty or the previous color's letter) — always editable. */
  function renameColor(variant: ProductVariant, color: string) {
    const wasAuto = !variant.skuSuffix || variant.skuSuffix === suggestSkuSuffix(variant.color);
    patchVariant(variant.id, { color, ...(wasAuto ? { skuSuffix: color ? suggestSkuSuffix(color) : "" } : {}) });
  }

  function removeColor(id: string) {
    setVariants((vs) => vs.filter((v) => v.id !== id));
    setVariantStaged((m) => {
      const next = { ...m };
      delete next[id];
      return next;
    });
  }

  async function handleVariantAdd(variantId: string, file: File) {
    const current = variants.find((v) => v.id === variantId);
    const total = (current?.photos?.length ?? 0) + (variantStaged[variantId]?.length ?? 0);
    if (total >= MAX_PRODUCT_IMAGES) {
      setVariantPhotoError(`Máximo ${MAX_PRODUCT_IMAGES} fotos por color.`);
      return;
    }
    setBusyId(`resize-${variantId}`);
    setVariantPhotoError(null);
    try {
      const resized = await resizeImageFile(file);
      const stagedImage: StagedImage = { id: uid("img"), blob: resized.blob, width: resized.width, height: resized.height, previewUrl: URL.createObjectURL(resized.blob) };
      setVariantStaged((m) => ({ ...m, [variantId]: [...(m[variantId] ?? []), stagedImage] }));
    } catch {
      setVariantPhotoError("No se pudo leer la foto. Prueba con otra.");
    } finally {
      setBusyId(null);
    }
  }

  function handleVariantRemovePhoto(variantId: string, photoId: string) {
    setVariantStaged((m) => ({ ...m, [variantId]: (m[variantId] ?? []).filter((s) => s.id !== photoId) }));
    patchVariant(variantId, {
      photos: (variants.find((v) => v.id === variantId)?.photos ?? []).filter((img) => img.id !== photoId),
    });
  }

  function handleVariantPrimary(variantId: string, photoId: string) {
    patchVariant(variantId, {
      photos: (variants.find((v) => v.id === variantId)?.photos ?? []).map((img) => ({ ...img, isPrimary: img.id === photoId })),
    });
  }

  function variantTiles(variantId: string): GalleryTile[] {
    const variant = variants.find((v) => v.id === variantId);
    const saved = variant?.photos ?? [];
    const stagedList = variantStaged[variantId] ?? [];
    return [
      ...saved.map((img) => ({ id: img.id, url: img.url, isPrimary: img.isPrimary })),
      ...stagedList.map((s) => ({ id: s.id, url: s.previewUrl, isPrimary: saved.length === 0 && stagedList[0]?.id === s.id })),
    ];
  }

  async function submit() {
    setValidationError(null);
    const fail = (msg: string) => {
      setValidationError(msg);
      setSaving(false);
    };
    if (!draft.name.trim() || saving) return;
    if (Object.values(variantMoneyDrafts).some((raw) => {
      const amount = parseAmount(raw);
      return raw.trim() !== "" && (amount == null || amount < 0);
    })) return fail("Los precios y costos no pueden ser negativos.");
    // #489: every save moves stock, even without new photos. Lock before
    // the first await so repeated taps cannot replay the same manual delta.
    setSaving(true);

    // Upload staged images first; block save on failure (no half-uploaded state).
    let uploaded: ProductImageType[] = [];
    if (cloud && staged.length > 0) {
      setSaving(true);
      try {
        uploaded = await Promise.all(
          staged.map(async (s, idx) => {
            const { url, storagePath } = await uploadGalleryImage(
              store.id,
              product.id,
              s.id,
              s.blob
            );
            return {
              id: s.id,
              url,
              storagePath,
              width: s.width,
              height: s.height,
              order: savedImages.length + idx,
              isPrimary: false,
            };
          })
        );
      } catch {
        setPhotoError("No se pudieron subir las fotos. Revisa tu conexión.");
        setSaving(false);
        return;
      }
    }

    // Merge saved + uploaded into the final gallery; ensure exactly one primary.
    const merged = reorderGallery([...savedImages, ...uploaded]);

    // #124: upload each color's staged photos (variant id in the object path),
    // then materialize the full variant array with claves.
    const capturedVariants = variants.map((variant) => {
      const prices = { ...(variant.prices ?? {}) };
      for (const tier of tiers) {
        const raw = variantMoneyDrafts[`${variant.id}:price:${tier.id}`];
        if (raw === undefined) continue;
        const amount = parseAmount(raw);
        if (raw.trim() === "" || amount === undefined) delete prices[tier.id];
        else prices[tier.id] = amount;
      }
      const sizes = variant.sizes?.map((size) => {
        const raw = variantMoneyDrafts[`${variant.id}:size:${size.id}:cost`];
        if (raw === undefined) return size;
        const amount = parseAmount(raw);
        return { ...size, cost: raw.trim() === "" || amount === undefined ? undefined : amount };
      });
      return {
        ...variant,
        ...(Object.prototype.hasOwnProperty.call(variantCostDrafts, variant.id)
          ? { cost: parseAmount(variantCostDrafts[variant.id]) }
          : {}),
        prices: Object.keys(prices).length ? prices : undefined,
        ...(sizes ? { sizes } : {}),
      };
    });
    let finalVariants: ProductVariant[] = capturedVariants;
    if (variantsEnabled && cloud) {
      const withPhotos: ProductVariant[] = [];
      for (const variant of capturedVariants) {
        const stagedList = variantStaged[variant.id] ?? [];
        let uploadedVariant: ProductImageType[] = [];
        if (stagedList.length > 0) {
          setSaving(true);
          try {
            uploadedVariant = await Promise.all(
              stagedList.map(async (s, idx) => {
                const { url, storagePath } = await uploadGalleryImage(store.id, product.id, `${variant.id}-${s.id}`, s.blob);
                return { id: s.id, url, storagePath, width: s.width, height: s.height, order: (variant.photos?.length ?? 0) + idx, isPrimary: false };
              })
            );
          } catch {
            setVariantPhotoError("No se pudieron subir las fotos del color. Revisa tu conexión.");
            setSaving(false);
            return;
          }
        }
        const gallery = reorderGallery([...(variant.photos ?? []), ...uploadedVariant]);
        withPhotos.push({ ...variant, photos: gallery });
      }
      finalVariants = withPhotos;
    }

    // #124 (misión UX): a variant design without its own gallery takes the
    // FIRST color's primary photo as cover — uploading extra photos of the
    // same piece must never be a publish requirement. Derived BEFORE the
    // publish gates below.
    if (variantsEnabled && merged.length === 0) {
      const cover = finalVariants
        .flatMap((v) => v.photos ?? [])
        .find((photo) => photo.isPrimary) ?? finalVariants.flatMap((v) => v.photos ?? [])[0];
      if (cover) merged.push(cover);
    }

    // PUBLISH VALIDATION: a published product needs a price and (when the store
    // has categories) a primary category. Drafts bypass validation. A photo is
    // encouraged but not hard-required — a product without one renders a
    // placeholder, and blocking save entirely fights the natural "add now,
    // photograph later" flow.
    const willPublish = (draft.status ?? "published") === "published";
    // A ficha absorbed by the assisted conversion stays out of sale for good:
    // republishing it would sell the same pieces (and clave) twice.
    if (willPublish && draft.mergedInto) {
      return fail("Esta ficha está fusionada en otra: sus piezas ya se venden desde la ficha unificada. Déjala en Borrador o Archivada.");
    }
    if (willPublish) {
      if (!draft.sku?.trim()) return fail("Para publicar, agrega una clave.");
      const def = defaultTier(activeStore);
      const designPrices = Object.fromEntries(Object.entries(tierPrices).map(([id, value]) => [id, parseAmount(value) ?? 0]));
      const hasPrice = isTiered
        ? variantsEnabled
          ? variants.length > 0 && variants.every((variant) => !!variantEffectivePrice(variant, def?.id ?? "", { ...draft, prices: designPrices }))
          : !!parseAmount(tierPrices[def?.id ?? ""])
        : !!parseAmount(price);
      if (!hasPrice) return fail("Para publicar, define un precio.");
      if ((draft.categoryIds ?? []).length === 0) return fail("Para publicar, elige al menos una categoría.");
      // #489 (PO decision, 18-nov): a legacy cover — a bare imageUrl from
      // pre-gallery data — is a valid cover in cloud too, so a published
      // piece can return from Borrador without re-uploading. Pieces with no
      // photo at all keep the gate.
      const hasCover = (merged.length > 0 && merged.some((image) => image.isPrimary)) || !!draft.imageUrl;
      const hasPhoto = cloud ? hasCover : !!draft.imageUrl || (variantsEnabled && merged.length > 0);
      if (!hasPhoto) return fail("Para publicar, agrega una foto de portada.");
      // #124: per-color publish gates (photo, clave, distinct names) on the
      // FINAL array (staged photos already uploaded into finalVariants).
      if (variantsEnabled) {
        if (finalVariants.length === 0) return fail("Activa colores solo cuando agregues al menos uno.");
        const variantError = variantPublishError({ sku: draft.sku, variants: finalVariants });
        if (variantError) return fail(variantError);
      }
    }
    if (variantsEnabled && variants.length === 0) {
      return fail("Agrega al menos un color o desactiva «Se vende por color».");
    }
    // #461 corte 2 (PO 22-nov, opción A): per-combination gates run on EVERY
    // save, not just publish — each color×size needs its clave and a
    // CONFIRMED acquisition cost (the color's cost is only a suggestion; a
    // confirmed zero is valid, undefined never becomes zero).
    if (variantsEnabled) {
      // Structural first (duplicate sizes, clave clashes), then the
      // per-combination data gate (confirmed cost).
      const sizesError = combinationPublishError({ sku: draft.sku, variants: finalVariants });
      if (sizesError) return fail(sizesError);
      for (const variant of finalVariants) {
        for (const size of variant.sizes ?? []) {
          const previous = (product.variants ?? []).find((candidate) => candidate.id === variant.id)
            ?.sizes?.find((candidate) => candidate.id === size.id);
          // Existing unknown costs stay unknown; only a new combination (or
          // an explicitly cleared known cost) requires a fresh confirmation.
          if (previous && previous.cost === undefined && size.cost === undefined) continue;
          const combinationError = combinationSaveError(variant.color.trim() || "color", variant, size, draft.sku);
          if (combinationError) return fail(combinationError);
        }
      }
      // #461 (dictamen QA 23-nov, crítico 3): every piece of each color stays
      // accounted for — activating tallas on a counted color, or distributing
      // pieces «sin talla», requires the exact split before anything is written.
      for (const variant of variants) {
        const shelfError = shelfNotice(variant);
        if (shelfError) return fail(shelfError);
      }
      for (const removed of (product.variants ?? []).filter((loaded) => !variants.some((next) => next.id === loaded.id))) {
        const held = (removed.sizes ?? []).find((size) => heldSizeIds.has(size.id));
        if (held) {
          return fail(`El color ${removed.color} tiene piezas apartadas en pedidos de su talla ${held.size}. Entrega o cancela esos pedidos antes de quitar el color.`);
        }
        // A color with pieces cannot just vanish: they would be lost. Zero it
        // first, or stop selling by color to return them to the design.
        const pieces = colorPieces(removed);
        if (pieces !== null && pieces !== 0) {
          const count = Math.abs(pieces);
          return fail(
            `El color ${removed.color} todavía tiene ${count} pieza${count === 1 ? "" : "s"}. Deja su existencia en 0 antes de quitarlo, o desactiva «Se vende por color» para devolver sus piezas al diseño.`
          );
        }
      }
    }

    // Assign a stable slug if missing (survives renames thereafter).
    const slug = draft.slug
      ? draft.slug
      : uniqueProductSlug(state.products, store.id, product.id, slugify(draft.name));

    // SKU: source-of-truth at save. Auto mode → re-resolve against the final set
    // (the only authoritative uniqueness check in this local-first model; there's
    // no backend sku transaction). Manual mode → respect Fer's value but reject a
    // collision with another product in this store.
    let sku = draft.sku?.trim() ?? "";
    if (!skuManuallyEdited && draft.name.trim()) {
      sku = uniqueProductSku(state.products, store.id, product.id, sku, sku);
    } else if (sku) {
      const clashes = state.products.some(
        (p) => p.id !== product.id && p.storeId === store.id && (p.sku ?? "").toUpperCase() === sku.toUpperCase()
      );
      if (clashes) return fail("Esa clave ya la usa otro producto. Elige otra.");
    }

    if (variantsEnabled) {
      const loadedVariants = product.variants ?? [];
      // Pass 1 — each color's clave: a suffix the operator edited re-derives it;
      // an untouched clave is kept (review 23-nov: an edited suffix used to be
      // ignored once the clave had been materialized).
      const withColorClaves = finalVariants.map((v) => {
        const loaded = loadedVariants.find((candidate) => candidate.id === v.id);
        return { ...v, color: v.color.trim(), sku: resolveColorClave(sku, loaded, v) ?? buildVariantSku(sku, v) };
      });
      // Pass 2 — each combination's clave from its color's FINAL clave; drop the
      // color-level shelf: with tallas it is derived, and a stale number there
      // would be a second, lying source of truth.
      finalVariants = withColorClaves.map((v) => {
        const loadedColor = loadedVariants.find((candidate) => candidate.id === v.id);
        if (!v.sizes?.length) return v;
        return {
          ...v,
          quantityOnHand: undefined,
          sizes: v.sizes.map((s) => {
            const loadedSize = loadedColor?.sizes?.find((candidate) => candidate.id === s.id);
            return {
              ...s,
              size: s.size.trim(),
              sku: resolveCombinationClave(sku, loadedColor, loadedSize, v, s) ?? combinationSku(sku, v, s),
            };
          }),
        };
      });
      // #124/M4 + #461: claves únicas — entre colores y tallas del diseño y
      // contra el resto de la tienda (las claves viajan en compras, tickets
      // y devoluciones).
      const claves = finalVariants.flatMap((v) => [
        (v.sku ?? "").toUpperCase(),
        ...(v.sizes ?? []).map((s) => (s.sku ?? "").toUpperCase()),
      ]);
      if (new Set(claves).size !== claves.length) return fail("Dos colores o tallas comparten la misma clave; dale a cada uno su sufijo.");
      // #461: also against the colors and tallas of every OTHER ficha — a
      // combination's clave may be a full custom one (it travels in purchases
      // and tickets), so repeating one already in use is ambiguous.
      const inUse = storeClaves(state.products, store.id, product.id);
      const clash = claves.find((clave) => clave && inUse.has(clave));
      if (clash) return fail(`La clave ${clash} ya la usa otra pieza, color o talla del catálogo. Elige otra.`);
    }
    const next: Product = {
      ...draft,
      name: draft.name.trim(),
      sku,
      slug,
      images: merged,
      imageUrl: merged.find((i) => i.isPrimary)?.url ?? merged[0]?.url,
      cost: parseAmount(cost),
      updatedAt: new Date().toISOString(),
      // #124: variant designs carry their stock per color; the product-level
      // field would be a second, lying source of truth.
      ...(variantsEnabled ? { variants: finalVariants, quantityOnHand: undefined } : { variants: undefined }),
    };

    if (isTiered) {
      next.prices = Object.fromEntries(
        Object.entries(tierPrices).map(([k, v]) => [k, parseAmount(v) ?? 0])
      );
      // #124: a variant design keeps NO product-level shelf — each color owns
      // its own; writing 0 here would be a second, lying source of truth.
      if (!variantsEnabled) next.quantityOnHand = parseAmount(qty) ?? 0;
      next.lowStockAt = parseAmount(lowAt);
      next.price = undefined;
    } else {
      next.price = parseAmount(price) ?? 0;
      next.prices = undefined;
      // #361 review: an on_demand edit must NEVER canonically delete stock
      // fields. A store that switched type keeps its captured shelves and
      // colors; deleting the properties (instead of undefined) leaves the
      // saveEntity tombstones untouched for them.
      delete next.quantityOnHand;
      delete next.variants;
    }
    try {
      // #373: the loaded entity is the BASELINE — the save merges untouched
      // stock/cost with the fresh doc instead of replaying this clone.
      await upsertProduct(next, product);
      onDone();
    } catch (error) {
      // #461: a talla or color that changed existence elsewhere stops the save
      // and says so — a generic "try again" would invite replaying the split.
      fail(error instanceof StaleProductError ? error.message : "No se pudo guardar. Intenta de nuevo.");
    }
  }

  // #461 (UX misión): report the FIRST divergence from the mounted state — no
  // event interception. A capture-phase listener that setState'd between a
  // checkbox's click and its change event reset the DOM and swallowed the
  // toggle (and Playwright's fill on controlled inputs); comparing state is
  // immune to both and catches every kind of capture.
  const capturedRef = useRef(false);
  const baselineRef = useRef<string | null>(null);
  if (baselineRef.current === null) {
    baselineRef.current = JSON.stringify({ draft, variants, staged, variantStaged, qty });
  }
  useEffect(() => {
    if (capturedRef.current) return;
    if (JSON.stringify({ draft, variants, staged, variantStaged, qty }) !== baselineRef.current) {
      capturedRef.current = true;
      onFirstCapture?.();
    }
  }, [draft, variants, staged, variantStaged, qty]);

  return (
    <div className="space-y-4">
      <TextField
        label="Nombre"
        placeholder="Ej. Anillo de plata 925"
        value={draft.name}
        onChange={(e) => {
          const name = e.target.value;
          // Auto-suggest the SKU live (base only; collisions resolve on blur/save).
          // Empty name does NOT clear the SKU so Fer can replace it calmly.
          if (!skuManuallyEdited && name.trim()) {
            setDraft({ ...draft, name, sku: suggestSkuBase(name, store.skuPrefix) });
          } else {
            setDraft({ ...draft, name });
          }
        }}
        onBlur={() => {
          if (!skuManuallyEdited && draft.name.trim()) {
            const resolved = uniqueProductSku(
              state.products, store.id, product.id,
              draft.sku ?? "", draft.sku
            );
            setDraft({ ...draft, sku: resolved });
          }
        }}
        autoFocus
      />
      <TextField
        label="Clave / SKU"
        hint="La generamos a partir del nombre. Puedes cambiarla si lo necesitas."
        placeholder="Ej. OLIV-ANILLO-DE-PLATA-925"
        value={draft.sku ?? ""}
        onChange={(e) => {
          setDraft({ ...draft, sku: e.target.value });
          setSkuManuallyEdited(true);
        }}
      />
      {skuManuallyEdited && draft.name.trim() && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            const resolved = uniqueProductSku(
              state.products, store.id, product.id,
              suggestSkuBase(draft.name, store.skuPrefix), undefined
            );
            setDraft({ ...draft, sku: resolved });
            setSkuManuallyEdited(false);
          }}
        >
          ↻ Generar desde el nombre
        </Button>
      )}

      {cloud ? (
        <MultiPhotoPicker
          tiles={tiles}
          max={MAX_PRODUCT_IMAGES}
          busy={busyId === "resize"}
          error={photoError ?? undefined}
          onAdd={handleAdd}
          onRemove={handleRemove}
          onMakePrimary={handleMakePrimary}
          onMove={handleMove}
        />
      ) : (
        <p className="text-xs text-on-surface-soft">
          La subida de fotos estará disponible al iniciar sesión.
        </p>
      )}

      {/* Categories: primary (first selected) + up to 2 secondary. */}
      <div>
        <span className="block text-xs font-semibold text-on-surface-soft uppercase tracking-wide mb-1.5">
          Categorías (máximo {MAX_PRODUCT_CATEGORIES})
        </span>
        {categories.length === 0 ? (
          <p className="text-xs text-on-surface-soft/70">
            Aún no hay categorías. Crea algunas en la pestaña Categorías.
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {categories.map((c) => {
              const selected = (draft.categoryIds ?? []).includes(c.id);
              const isPrimary = (draft.categoryIds ?? [])[0] === c.id;
              return (
                <CheckboxField
                  key={c.id}
                  label={(isPrimary ? "★ " : "") + c.name}
                  checked={selected}
                  onChange={() => toggleCategory(c.id)}
                />
              );
            })}
          </div>
        )}
        <span className="block text-xs text-on-surface-soft/70 mt-1">
          La primera que elijas es la categoría principal.
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <TextField
          label="Material"
          placeholder="Plata 925"
          value={draft.material ?? ""}
          onChange={(e) => setDraft({ ...draft, material: e.target.value || undefined })}
        />
        <TextField
          label="Color / acabado"
          placeholder="Dorado"
          value={draft.finish ?? ""}
          onChange={(e) => setDraft({ ...draft, finish: e.target.value || undefined })}
        />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <TextField
          label="Medidas"
          placeholder="50 cm"
          value={draft.dimensions ?? ""}
          onChange={(e) => setDraft({ ...draft, dimensions: e.target.value || undefined })}
        />
        <TextField
          label="Cuidados"
          placeholder="Evita el agua"
          value={draft.care ?? ""}
          onChange={(e) => setDraft({ ...draft, care: e.target.value || undefined })}
        />
      </div>

      <TextField
        label="Costo"
        inputMode="decimal"
        placeholder="0"
        value={cost}
        onChange={(e) => setCost(sanitizeDecimalInput(e.target.value))}
      />

      {isTiered ? (
        <>
          {!variantsEnabled && <>
          <div className={tiers.length > 2 ? "grid grid-cols-3 gap-2" : "grid grid-cols-2 gap-2"}>
            {tiers.map((t) => {
              const isDefault = t.id === def?.id;
              // #254: per-level rules win; the legacy single markup stays as
              // the default tier's fallback for stores without rules.
              let suggested: number | undefined;
              // An EMPTY saved config must behave as absent so the legacy
              // single-markup assistant keeps working (review finding 2).
              if (hasRules(store.pricingRules)) {
                const resolved = resolveRule(store.pricingRules, t.id, { id: product.id, categoryIds: draft.categoryIds });
                if (resolved) {
                  const base = baseCostForTier({ cost: parseAmount(cost) }, t.id, store.packaging);
                  suggested = suggestedPriceFor(resolved.rule, { baseCost: base, acquisitionCost: parseAmount(cost) }) ?? undefined;
                }
              } else if (isDefault) {
                suggested = suggestedPrice(parseAmount(cost), store.pricingRule);
              }
              return (
                <div key={t.id}>
                  <TextField
                    label={t.label + (isDefault ? " · público" : "")}
                    inputMode="decimal"
                    placeholder="0"
                    value={tierPrices[t.id] ?? ""}
                    onChange={(e) => setTierPrices((m) => ({ ...m, [t.id]: sanitizeDecimalInput(e.target.value) }))}
                    hint={suggested != null ? `Sugerido: ${formatMoney(suggested)}` : undefined}
                  />
                  {suggested != null && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-xs text-terracotta font-semibold"
                      onClick={() => setTierPrices((m) => ({ ...m, [t.id]: String(suggested) }))}
                    >
                      Usar sugerido
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
          {!variantsEnabled && <div className="grid grid-cols-2 gap-2">
            <TextField label="En existencia" inputMode="numeric" placeholder="0" value={qty} onChange={(e) => setQty(sanitizeSignedIntegerInput(e.target.value))} />
            <TextField
              label="Alerta en"
              inputMode="numeric"
              placeholder={String(DEFAULT_LOW_STOCK_AT)}
              hint={`Vacío avisa cuando queden ${DEFAULT_LOW_STOCK_AT} o menos.`}
              value={lowAt}
              onChange={(e) => setLowAt(sanitizeIntegerInput(e.target.value))}
            />
          </div>}
          </>}

          {/* #124: color varieties. Opt-in per design (transition B: existing */}
          {/* products are untouched unless Fer explicitly activates this). */}
          <div className="space-y-3 rounded-xl border border-edge bg-surface p-3">
            <CheckboxField
              label="Se vende por color (cada color con su propia existencia, costo y clave)"
              checked={variantsEnabled}
              onChange={(next) => {
                if (!next) {
                  // Pieces in tallas count too (review 23-nov): they used to be
                  // invisible here, and confirming dropped them to 0.
                  if (variants.some((v) => (colorPieces(v) ?? 0) !== 0)) {
                    setConfirmDisableVariants(true);
                    return;
                  }
                  setVariantsEnabled(false);
                  setVariants([]);
                  return;
                }
                // #355: enabling colors on a simple ficha CONVERTS it — the
                // previous finish becomes the first color with its pieces,
                // cost and photos (reviewable before saving). With pieces on
                // the design-level shelf, confirm first: it is real inventory
                // moving between shelves.
                if ((parseAmount(qty) ?? 0) > 0) {
                  setConfirmEnableVariants(true);
                  return;
                }
                setVariantsEnabled(true);
                setVariants([seedConversionVariant()]);
                setQty("");
              }}
            />
            {variantsEnabled ? (
              <div className="space-y-3">
                <p className="text-xs text-on-surface-soft">
                  Define el precio de cada nivel por color. Los colores anteriores conservan su precio actual; puedes
                  cambiarlo aquí. Su clave se sugiere sola (p. ej. {draft.sku || "CLAVE"}-D) y puedes editarla.
                </p>
                {variants.map((variant) => (
                  <div key={variant.id} className="space-y-2 rounded-lg border border-edge bg-paper p-3">
                    <div className="grid grid-cols-2 gap-2">
                      <TextField
                        label="Color"
                        placeholder="p. ej. Dorado"
                        value={variant.color}
                        onChange={(e) => renameColor(variant, e.target.value)}
                      />
                      <TextField
                        label={`Clave ${variant.skuSuffix ? `(${draft.sku ?? "CLAVE"}-${variant.skuSuffix})` : "(sufijo)"}`}
                        hint={variant.skuSuffix ? undefined : "Se sugiere con la inicial del color."}
                        placeholder="D"
                        value={variant.skuSuffix ?? ""}
                        onChange={(e) => patchVariant(variant.id, { skuSuffix: e.target.value.toUpperCase().slice(0, 4) })}
                      />
                    </div>
                    {isTiered && <div className={tiers.length > 2 ? "grid grid-cols-3 gap-2" : "grid grid-cols-2 gap-2"}>
                      {tiers.map((tier) => {
                        const isDefault = tier.id === def?.id;
                        const ownPrices = variantHasOwnPrices(variant);
                        const inherited = tierPrices[tier.id] ?? "";
                        const acquisitionCost = variant.cost ?? parseAmount(cost);
                        let suggested: number | undefined;
                        if (hasRules(store.pricingRules)) {
                          const resolved = resolveRule(store.pricingRules, tier.id, { id: product.id, categoryIds: draft.categoryIds });
                          if (resolved) {
                            const base = baseCostForTier({ cost: acquisitionCost }, tier.id, store.packaging);
                            suggested = suggestedPriceFor(resolved.rule, { baseCost: base, acquisitionCost }) ?? undefined;
                          }
                        } else if (isDefault) {
                          suggested = suggestedPrice(acquisitionCost, store.pricingRule);
                        }
                        const rawKey = `${variant.id}:price:${tier.id}`;
                        const value = variantMoneyDrafts[rawKey] ?? (ownPrices
                          ? variant.prices?.[tier.id]?.toString() ?? ""
                          : inherited);
                        return <div key={tier.id}>
                          <TextField
                            label={`${variant.color.trim() || "Color"} · ${tier.label}${isDefault ? " · público" : ""}`}
                            inputMode="decimal"
                            placeholder="0"
                            value={value}
                            onChange={(event) => {
                              const raw = sanitizeMoneyInput(event.target.value);
                              setVariantMoneyDrafts((drafts) => ({ ...drafts, [rawKey]: raw }));
                              const amount = parseAmount(raw);
                              if (raw.trim() === "") {
                                const prices = { ...(variant.prices ?? {}) };
                                delete prices[tier.id];
                                patchVariant(variant.id, { prices: Object.keys(prices).length ? prices : undefined });
                              } else if (amount != null && amount >= 0) {
                                const prices = ownPrices
                                  ? { ...variant.prices }
                                  : Object.fromEntries(Object.entries(tierPrices).map(([id, value]) => [id, parseAmount(value) ?? 0]));
                                prices[tier.id] = amount;
                                patchVariant(variant.id, { prices });
                              }
                            }}
                            hint={suggested != null
                              ? `Sugerido: ${formatMoney(suggested)}`
                              : !ownPrices && inherited ? `Actual: ${formatMoney(Number(inherited))}` : undefined}
                          />
                          {suggested != null && <Button
                            variant="ghost"
                            size="sm"
                            className="text-xs text-terracotta font-semibold"
                            onClick={() => {
                              const prices = ownPrices
                                ? { ...variant.prices }
                                : Object.fromEntries(Object.entries(tierPrices).map(([id, amount]) => [id, parseAmount(amount) ?? 0]));
                              prices[tier.id] = suggested;
                              patchVariant(variant.id, { prices });
                                setVariantMoneyDrafts((drafts) => ({ ...drafts, [rawKey]: String(suggested) }));
                            }}
                          >Usar sugerido</Button>}
                        </div>;
                      })}
                    </div>}
                    <div className="grid grid-cols-2 gap-2">
                      <TextField
                        label="Costo del color"
                        inputMode="decimal"
                        placeholder={cost || "0"}
                        value={variantCostDrafts[variant.id] ?? (variant.cost != null ? String(Math.round(variant.cost * 100) / 100) : "")}
                        onChange={(e) => {
                          const value = sanitizeMoneyInput(e.target.value).replace(/^-/, "");
                          setVariantCostDrafts((drafts) => ({ ...drafts, [variant.id]: value }));
                          patchVariant(variant.id, { cost: parseAmount(value) });
                        }}
                        hint="Hereda el costo del diseño; ajústalo si tu proveedor cobra distinto."
                      />
                      {variantHasSizes(variant) ? (
                        // #461: with sizes, the color's shelf is DERIVED from
                        // its combinations — read-only, never written.
                        <TextField
                          label="En existencia del color"
                          value={(variantStock(variant) ?? "").toString()}
                          disabled
                          hint="Suma de las tallas; se calcula sola."
                        />
                      ) : (
                        <TextField
                          label="En existencia"
                          inputMode="numeric"
                          placeholder="0"
                          value={variant.quantityOnHand?.toString() ?? ""}
                          onChange={(e) => {
                            const parsed = parseAmount(e.target.value);
                            patchVariant(variant.id, { quantityOnHand: parsed == null ? undefined : Math.round(parsed) });
                          }}
                        />
                      )}
                    </div>
                    {shelfNotice(variant) && (
                      <p role="status" className="text-xs text-on-surface-soft">
                        {shelfNotice(variant)}
                      </p>
                    )}
                    {/* #461 corte 2: sizes of this color. One row per sellable
                        combination — clave suggested/editable, CONFIRMED cost
                        (suggestion as placeholder, never pre-filled), and the
                        per-combination count with its derived figures. */}
                    {variant.sizes?.map((size) => {
                      const colorClave = buildVariantSku(draft.sku, variant) ?? draft.sku ?? "CLAVE";
                      // #461: pieces orders still hold of THIS combination.
                      const committed = committedFor(variant.id, size.id);
                      // The shelf is already NET of reservations (a sale lowers it):
                      // Disponible is the shelf and Físico adds what orders still hold.
                      const shelf = typeof size.quantityOnHand === "number" ? size.quantityOnHand : null;
                      const physical = shelf === null ? null : shelf + committed;
                      return (
                        <div key={size.id} className="space-y-1.5 rounded-lg border border-edge bg-surface px-3 py-2">
                          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                            <TextField
                              label="Talla"
                              placeholder="p. ej. 6"
                              value={size.size}
                              onChange={(e) => renameSize(variant.id, size.id, e.target.value)}
                            />
                            <TextField
                              label={`Clave de la talla (${colorClave}-${size.skuSuffix || "sufijo"})`}
                              placeholder="6"
                              value={size.skuSuffix ?? ""}
                              onChange={(e) => {
                                // The clave follows the suffix live, so validation and
                                // save see the same clave (review 23-nov).
                                const skuSuffix = e.target.value.toUpperCase().slice(0, 8);
                                patchSize(variant.id, size.id, { skuSuffix, sku: skuSuffix ? `${colorClave}-${skuSuffix}` : undefined });
                              }}
                            />
                            <TextField
                              label="Costo de la talla"
                              inputMode="decimal"
                              placeholder={variant.cost != null ? String(Math.round(variant.cost * 100) / 100) : cost || "0"}
                              value={variantMoneyDrafts[`${variant.id}:size:${size.id}:cost`] ?? (size.cost != null ? String(Math.round(size.cost * 100) / 100) : "")}
                              onChange={(e) => {
                                const key = `${variant.id}:size:${size.id}:cost`;
                                const raw = sanitizeMoneyInput(e.target.value);
                                setVariantMoneyDrafts((drafts) => ({ ...drafts, [key]: raw }));
                                const amount = parseAmount(raw);
                                if (raw.trim() === "") patchSize(variant.id, size.id, { cost: undefined });
                                else if (amount != null && amount >= 0) patchSize(variant.id, size.id, { cost: amount });
                              }}
                              hint="Sugerencia del color; confírmalo o ajústalo para guardar."
                            />
                            <TextField
                              label="Disponible"
                              inputMode="numeric"
                              placeholder="0"
                              value={size.quantityOnHand?.toString() ?? ""}
                              onChange={(e) => {
                                const parsed = parseAmount(e.target.value);
                                patchSize(variant.id, size.id, { quantityOnHand: parsed == null ? undefined : Math.round(parsed) });
                              }}
                              // UX misión #461: a count counts PHYSICAL pieces; this
                              // field is the sellable shelf. Say which is which.
                              hint="Piezas libres para vender. ¿Contaste físicas? Resta las comprometidas que ves abajo."
                            />
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-xs text-on-surface-soft">
                              Disponible {shelf ?? "—"} · Comprometido {committed}{physical == null ? "" : ` · Físico ${physical}`}
                            </p>
                            <Button size="sm" variant="ghost" onClick={() => removeSize(variant.id, size.id)}>
                              Quitar talla {size.size || "(sin talla)"}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                    <Button size="sm" variant="secondary" onClick={() => addSize(variant.id)}>
                      + Talla
                    </Button>
                    {cloud ? (
                      <MultiPhotoPicker
                        tiles={variantTiles(variant.id)}
                        max={MAX_PRODUCT_IMAGES}
                        busy={busyId === `resize-${variant.id}`}
                        error={variantPhotoError ?? undefined}
                        onAdd={(file) => void handleVariantAdd(variant.id, file)}
                        onRemove={(photoId) => handleVariantRemovePhoto(variant.id, photoId)}
                        onMakePrimary={(photoId) => handleVariantPrimary(variant.id, photoId)}
                        onMove={() => {/* order within a color's gallery is positional; reorder via primary */}}
                      />
                    ) : (
                      <p className="text-xs text-on-surface-soft">Las fotos por color requieren iniciar sesión.</p>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => removeColor(variant.id)}>
                      Quitar color {variant.color || "(sin nombre)"}
                    </Button>
                  </div>
                ))}
                <Button size="sm" variant="secondary" onClick={addColor}>
                  + Color
                </Button>
              </div>
            ) : (
              <p className="text-xs text-on-surface-soft">
                Actívalo para diseños que llegan en varios acabados: la venta pedirá el color exacto y la existencia
                se descuenta por color.
              </p>
            )}
          </div>
        </>
      ) : (
        <TextField
          label="Precio de venta"
          inputMode="decimal"
          placeholder="0"
          value={price}
          onChange={(e) => setPrice(sanitizeDecimalInput(e.target.value))}
        />
      )}

      <TextArea
        label="Descripción pública"
        hint="Se muestra en tu catálogo compartido."
        placeholder="Lo que verá tu clienta…"
        value={draft.publicDescription ?? ""}
        onChange={(e) => setDraft({ ...draft, publicDescription: e.target.value || undefined })}
      />
      <TextArea
        label="Notas privadas"
        hint="Solo tú ves esto."
        value={draft.privateNotes ?? ""}
        onChange={(e) => setDraft({ ...draft, privateNotes: e.target.value || undefined })}
      />

      <SelectField
        label="Estado de publicación"
        value={draft.status ?? "published"}
        onChange={(v) => setDraft({ ...draft, status: v as Product["status"] })}
        options={[
          { value: "published", label: "Publicado (visible en el catálogo)" },
          { value: "draft", label: "Borrador (no visible)" },
          { value: "archived", label: "Archivado (no visible)" },
        ]}
      />
      {isTiered ? (
        <p className="text-sm text-on-surface-soft">La disponibilidad se calcula con las existencias. Para retirar una pieza del catálogo, elige «Borrador» en Estado de publicación.</p>
      ) : <SelectField
        label="Disponibilidad"
        value={draft.availability ?? "available"}
        onChange={(v) => setDraft({ ...draft, availability: v as Product["availability"] })}
        options={[
          { value: "available", label: "Disponible" },
          { value: "low_stock", label: "Pocas piezas" },
          { value: "sold_out", label: "Agotado" },
        ]}
      />}

      <div className="grid grid-cols-3 gap-2">
        <CheckboxField
          label="Novedad"
          checked={draft.isNew ?? false}
          onChange={(v) => setDraft({ ...draft, isNew: v })}
        />
        <CheckboxField
          label="Destacado"
          checked={draft.isFeatured ?? false}
          onChange={(v) => setDraft({ ...draft, isFeatured: v })}
        />
        <CheckboxField
          label="Permite pedir info"
          checked={draft.canInquire ?? false}
          onChange={(v) => setDraft({ ...draft, canInquire: v })}
        />
      </div>

      {validationError && (
        <p className="text-sm text-danger font-semibold" role="alert">{validationError}</p>
      )}

      <Button full size="lg" onClick={submit} disabled={!draft.name.trim() || saving}>
        {saving ? "Guardando…" : "Guardar producto"}
      </Button>

      <Dialog
        open={confirmEnableVariants}
        title="¿Vender por color con existencias ya capturadas?"
        onClose={() => setConfirmEnableVariants(false)}
        footer={
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={() => setConfirmEnableVariants(false)}>
              Cancelar
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setConfirmEnableVariants(false);
                setVariantsEnabled(true);
                setVariants([seedConversionVariant()]);
                setQty("");
              }}
            >
              Vender por color
            </Button>
          </div>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Este producto tiene {parseAmount(qty) ?? 0} pieza(s) capturadas como pieza única. Al vender por color, esas
          piezas y su acabado actual{draft.finish?.trim() ? ` (${draft.finish.trim()})` : ""} pasan al primer color con
          sus fotos — revísalos antes de guardar y ajusta lo que haga falta.
        </p>
      </Dialog>

      <Dialog
        open={confirmDisableVariants}
        title="¿Dejar de vender por color?"
        onClose={() => setConfirmDisableVariants(false)}
        footer={
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" onClick={() => setConfirmDisableVariants(false)}>
              Cancelar
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => {
                setConfirmDisableVariants(false);
                setVariantsEnabled(false);
                // #361 review: symmetric conversion — the pieces return to the
                // design-level shelf (reviewable) instead of requiring a full
                // recapture. Untracked colors contribute 0; the field stays
                // empty only when NO color has a captured shelf.
                const held = variants.map(colorPieces);
                const tracked = held.some((pieces) => pieces !== null);
                const pieces = held.reduce<number>((sum, count) => sum + (count ?? 0), 0);
                setQty(tracked ? String(pieces) : "");
                setVariants([]);
                setVariantStaged({});
              }}
            >
              Dejar de vender por color
            </Button>
          </div>
        }
      >
        <p className="text-sm text-on-surface-soft">
          Hay colores con existencia. Al dejar de vender por color, las piezas de todos los colores regresan al
          estante único del producto (quedan anotadas en «En existencia» para que las revises antes de guardar).
        </p>
      </Dialog>
    </div>
  );
}

// Ensure exactly one primary image (the first if none is marked) and index order.
function reorderGallery(images: ProductImageType[]): ProductImageType[] {
  if (images.length === 0) return images;
  const hasPrimary = images.some((i) => i.isPrimary);
  return images.map((img, idx) => ({
    ...img,
    order: idx,
    isPrimary: hasPrimary ? img.isPrimary : idx === 0,
  }));
}
