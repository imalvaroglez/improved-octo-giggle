import { test, expect } from "@playwright/test";
// All tests carry the @functions tag: the script runs them in a SEPARATE
// emulator session (see scripts/e2e-firebase.sh) so the Functions emulator
// never contends with the photo/preview e2e on CI runners.
import { mintUserToken, PROJECT, writeEmulatorDoc, writeEmulatorDocAsOwner, FIRESTORE_REST } from "./helpers";
let admin: Awaited<ReturnType<typeof mintUserToken>>;
test.beforeAll(async () => {
  admin = await mintUserToken();
});

// ── #583 correctPointCut: atomic corte correction ──────────────────────────
// Direct callable tests against the Functions emulator: the replacement is
// ONE transaction (restore + new plan + links), eligibility mirrors the
// annulment guard, and the intentId idempotency answers already-applied.
const CUT_BASE = `http://${process.env.FIREBASE_FUNCTIONS_EMULATOR_HOST || "127.0.0.1:5001"}/${PROJECT}/us-east1`;

async function callCut(name: string, body: unknown, token?: string) {
  return fetch(`${CUT_BASE}/${name}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ data: body }),
  });
}

// Typed-value decode for reading seeded/committed docs back.
function decodeValue(value: Record<string, unknown>): unknown {
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("booleanValue" in value) return value.booleanValue;
  if ("nullValue" in value) return null;
  if ("arrayValue" in value) return ((value.arrayValue as { values?: unknown[] }).values ?? []).map((v) => decodeValue(v as Record<string, unknown>));
  if ("mapValue" in value) {
    const fields = (value.mapValue as { fields?: Record<string, unknown> }).fields ?? {};
    return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodeValue(v as Record<string, unknown>)]));
  }
  return null;
}

async function readDoc(path: string, token: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${FIRESTORE_REST}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`read ${path}: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { fields?: Record<string, unknown> };
  return Object.fromEntries(Object.entries(body.fields ?? {}).map(([k, v]) => [k, decodeValue(v as Record<string, unknown>)]));
}

// points, pointEntries and pointOperations are callable-only (rules deny every
// client write), so the seed goes through the genuine paths: the product doc by
// REST, the point through savePointIdentity (#581), then
// stockPointFromWarehouse moves the warehouse pieces IN and creates the entry —
// the same world the operator lives in.
async function seed583Point(
  storeId: string,
  pointId: string,
  auth: { token: string; uid: string },
  qty = 10,
  piece = { markedPriceCents: 68000, unitCostCents: 30000 },
  pointQty = qty,
) {
  await writeEmulatorDoc("adminStores", storeId, { ownerUid: auth.uid, memberUids: [auth.uid] });
  const created = await callCut("savePointIdentity", { action: "create", storeId, pointId, name: "Mostrador centro" }, auth.token);
  if (!created.ok) throw new Error(`savePointIdentity failed: ${created.status} ${await created.text()}`);
  await writeEmulatorDoc("products", `prod_${storeId}`, {
    id: `prod_${storeId}`,
    storeId,
    name: "Cartera de piel",
    category: "other",
    isPublic: false,
    quantityOnHand: qty,
    cost: 300,
    createdAt: "2026-11-20T10:00:00.000Z",
    updatedAt: "2026-11-20T10:00:00.000Z",
  });
  const res = await callCut("stockPointFromWarehouse", {
    storeId,
    pointId,
    intentId: `stk_${storeId}`,
    physicalDate: "2026-11-20",
    lines: [{ productId: `prod_${storeId}`, qty: pointQty, ...piece }],
  }, auth.token);
  if (!res.ok) throw new Error(`stockPointFromWarehouse failed: ${res.status} ${await res.text()}`);
}

// The entry id is minted by the callable — recover it from the corte's own
// FIFO evidence (LIST is rule-denied; GET per doc is the members' path).
async function consumedQtyOf(corteId: string, token: string): Promise<number> {
  const corte = await readDoc(`pointOperations/${corteId}`, token);
  const allocations = (corte.saleAllocations as Array<{ allocations: Array<{ entryId: string; quantity: number }> }>)[0]?.allocations ?? [];
  const entryId = allocations[0]?.entryId;
  if (!entryId) throw new Error(`no allocation on ${corteId}`);
  const entry = await readDoc(`pointEntries/${entryId}`, token);
  return entry.consumedQty as number;
}

async function registerCut3(token: string, storeId: string, pointId: string, intent: string, observations?: string) {
  const res = await callCut("registerPointCut", {
    storeId,
    pointId,
    intentId: intent,
    effectiveDate: "2026-11-26",
    commissionRate: 0.2,
    ...(observations === undefined ? {} : { observations }),
    lines: [{ productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 3 }],
    writeOffs: [],
    expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: `pe_stk_${storeId}_0`, quantity: 3 }] }],
    expectedWriteOffAllocations: [],
  }, token);
  const body = await res.json();
  expect(res.ok, JSON.stringify(body)).toBe(true);
  return body.result as { corteId: string };
}

function expectedSaleAllocation(storeId: string, quantity: number) {
  return [{ lineIndex: 0, allocations: [{ entryId: `pe_stk_${storeId}_0`, quantity }] }];
}

test("@functions #583 unauthenticated correction → unauthenticated", async () => {
  // Forma válida completa: la validación de argumentos pasa y el rechazo es
  // de autenticación, no un 400 temprano.
  const res = await callCut("correctPointCut", {
    storeId: "s583a",
    pointId: "s583a__mostrador",
    corteId: "x",
    intentId: "i",
    motive: "m",
    lines: [{ productId: "prod_x", markedPriceCents: 68000, soldQty: 2 }],
    writeOffs: [],
  });
  expect([401, 403]).toContain(res.status);
  const body = await res.json();
  expect(body.error?.status ?? body.error?.message).toMatch(/UNAUTHENTICATED|Inicia sesión/i);
});

test("@functions #583 corrige 3 → 2 en una transacción: entradas, vínculos y un solo corte vigente", async () => {
  const auth = admin!;
  const storeId = "s583_happy";
  const pointId = "s583_happy__mostrador";
  await seed583Point(storeId, pointId, auth);
  const cut = await registerCut3(auth.token, storeId, pointId, "i583happy");

  const res = await callCut("correctPointCut", {
    storeId,
    pointId,
    corteId: cut.corteId,
    intentId: "i583happy_corr",
    motive: "Eran 2 piezas, no 3",
    lines: [{ productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 2 }],
    writeOffs: [],
  }, auth.token);
  const body = await res.json();
  expect(res.ok).toBe(true);
  expect(body.result.corrected).toBe(true);
  expect(body.result.totals.netCents).toBe(108800); // 2×680 − 20%

  // Entrada: el consumo neto es 2 (restaura 3, aplica 2).
  // El consumo neto de la entrada queda en 2 (restaura 3, aplica 2).
  expect(await consumedQtyOf("corte_corr_i583happy_corr", auth.token)).toBe(2);

  // Original: anulado, vinculado al reemplazo, con fecha y comisión intactas.
  const original = await readDoc(`pointOperations/${cut.corteId}`, auth.token);
  expect(original.status).toBe("anulado");
  expect(original.replacedByCorteId).toBe("corte_corr_i583happy_corr");
  expect(original.effectiveDate).toBe("2026-11-26");
  expect(original.commissionRate).toBeCloseTo(0.2);

  // Reemplazo: corte normal, pendiente de cobro, vinculado al original.
  const replacement = await readDoc("pointOperations/corte_corr_i583happy_corr", auth.token);
  expect(replacement.kind).toBe("corte");
  expect(replacement.status).toBe("pendiente_de_cobro");
  expect(replacement.replacesCorteId).toBe(cut.corteId);
  expect((replacement.lines as Array<{ soldQty: number }>)[0].soldQty).toBe(2);

  // Evidencia de la corrección: motivo, responsable y vínculos.
  const corr = await readDoc("pointOperations/corr_i583happy_corr", auth.token);
  expect(corr.kind).toBe("correccion");
  expect(corr.motive).toBe("Eran 2 piezas, no 3");
  expect(corr.confirmedBy).toBe(auth.uid);
  expect(corr.corteId).toBe(cut.corteId);

  // Eslabón de dinero: el reemplazo es un corte normal — se cobra como tal.
  const pay = await callCut("registerPointCutPayment", {
    storeId,
    pointId,
    corteId: "corte_corr_i583happy_corr",
    intentId: "i583happy_pay",
    method: "transfer",
    date: "2026-11-27",
  }, auth.token);
  expect(pay.ok).toBe(true);
  const paid = (await pay.json()).result;
  expect(paid.registered).toBe(true);
  expect(paid.amountCents).toBe(108800);
  const cobrado = await readDoc("pointOperations/corte_corr_i583happy_corr", auth.token);
  expect(cobrado.status).toBe("cobrado");
});

test("@functions #583 reintento con el MISMO intentId → alreadyApplied sin duplicar", async () => {
  const auth = admin!;
  const storeId = "s583_retry";
  const pointId = "s583_retry__mostrador";
  await seed583Point(storeId, pointId, auth);
  const cut = await registerCut3(auth.token, storeId, pointId, "i583retry");
  const payload = {
    storeId,
    pointId,
    corteId: cut.corteId,
    intentId: "i583retry_corr",
    motive: "Respuesta perdida",
    lines: [{ productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 2 }],
    writeOffs: [],
  };
  const first = await callCut("correctPointCut", payload, auth.token);
  expect((await first.json()).result.corrected).toBe(true);
  // El reintento (misma intención) no duplica ni reescribe nada.
  const second = await callCut("correctPointCut", payload, auth.token);
  const body = (await second.json()).result;
  expect(body.corrected).toBe(false);
  expect(body.alreadyApplied).toBe(true);
  expect(body.corteId).toBe("corte_corr_i583retry_corr");
  expect(await consumedQtyOf("corte_corr_i583retry_corr", auth.token)).toBe(2);
});

test("@functions #604 corregir el mismo intentId con otra comisión no se acepta como ya aplicado", async () => {
  const auth = admin!;
  const storeId = "s604_corr_rate";
  const pointId = "s604_corr_rate__mostrador";
  await seed583Point(storeId, pointId, auth);
  const cut = await registerCut3(auth.token, storeId, pointId, "i604_corr_rate");
  const base = {
    storeId, pointId, corteId: cut.corteId, intentId: "i604_corr_rate_retry", motive: "Cantidad corregida",
    lines: [{ productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 2 }], writeOffs: [],
  };
  const first = await callCut("correctPointCut", { ...base, commissionRate: 0.199, commissionRateDecimal: "0.199" }, auth.token);
  expect(first.ok).toBe(true);
  const retry = await callCut("correctPointCut", { ...base, commissionRate: 0, commissionRateDecimal: "0.00" }, auth.token);
  expect(retry.status).toBe(409);
  expect((await retry.json()).error?.message).toMatch(/otro movimiento/i);
  const replacement = await readDoc("pointOperations/corte_corr_i604_corr_rate_retry", auth.token);
  expect(replacement.commissionRateDecimal).toBe("0.199");
  expect(replacement.totals).toMatchObject({ commissionCents: 27064, netCents: 108936 });
  expect(await consumedQtyOf("corte_corr_i604_corr_rate_retry", auth.token)).toBe(2);
});

test("@functions #604 reintento de corte con payload anterior sin tasa decimal conserva idempotencia", async () => {
  const auth = admin!;
  const storeId = "s604_legacy_payload";
  const pointId = "s604_legacy_payload__mostrador";
  await seed583Point(storeId, pointId, auth);
  const line = { productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 1 };
  const payload = {
    storeId, pointId, intentId: "i604_legacy_payload", effectiveDate: "2026-11-26", commissionRate: 0.2,
    lines: [line], writeOffs: [],
    expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: `pe_stk_${storeId}_0`, quantity: 1 }] }],
    expectedWriteOffAllocations: [],
  };
  const first = await callCut("registerPointCut", payload, auth.token);
  expect(first.ok).toBe(true);
  const saved = await readDoc("pointOperations/corte_i604_legacy_payload", auth.token);
  const legacy = JSON.parse(saved.intentPayload as string) as Record<string, unknown>;
  delete legacy.commissionRateDecimal;
  await writeEmulatorDocAsOwner("pointOperations", "corte_i604_legacy_payload", {
    ...saved,
    intentPayload: JSON.stringify(legacy),
  });
  const retry = await callCut("registerPointCut", payload, auth.token);
  expect(retry.ok).toBe(true);
  expect((await retry.json()).result.alreadyRegistered).toBe(true);
  expect(await consumedQtyOf("corte_i604_legacy_payload", auth.token)).toBe(1);
});

test("@functions #616 la corrección conserva una nota propia y rechaza más de 500 caracteres", async () => {
  const auth = admin!;
  const storeId = "s616_correction_note";
  const pointId = "s616_correction_note__mostrador";
  await seed583Point(storeId, pointId, auth);
  const cut = await registerCut3(auth.token, storeId, pointId, "i616_note_source", "Nota del corte original");
  const base = {
    storeId, pointId, corteId: cut.corteId, intentId: "i616_note_correction", motive: "Se capturó mal la cantidad",
    lines: [{ productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 2 }], writeOffs: [],
  };
  const tooLong = await callCut("correctPointCut", { ...base, observations: "x".repeat(501) }, auth.token);
  expect(tooLong.status).toBe(400);
  expect((await tooLong.json()).error?.message).toMatch(/500 caracteres/i);
  expect(await consumedQtyOf(cut.corteId, auth.token)).toBe(3);
  expect((await readDoc(`pointOperations/${cut.corteId}`, auth.token)).status).toBe("pendiente_de_cobro");

  const saved = await callCut("correctPointCut", { ...base, observations: "Revisión posterior" }, auth.token);
  expect(saved.ok).toBe(true);
  const changedRetry = await callCut("correctPointCut", { ...base, observations: "Otra observación" }, auth.token);
  expect(changedRetry.status).toBe(409);
  expect((await changedRetry.json()).error?.message).toMatch(/otro movimiento/i);
  const original = await readDoc(`pointOperations/${cut.corteId}`, auth.token);
  const replacement = await readDoc("pointOperations/corte_corr_i616_note_correction", auth.token);
  expect(original.observations).toBe("Nota del corte original");
  expect(original.status).toBe("anulado");
  expect(replacement.observations).toBe("Revisión posterior");
  expect(replacement.replacesCorteId).toBe(cut.corteId);

  const blank = await callCut("correctPointCut", {
    ...base, corteId: "corte_corr_i616_note_correction", intentId: "i616_note_blank", motive: "Sin nota adicional", observations: "  ",
  }, auth.token);
  expect(blank.ok).toBe(true);
  const blankReplacement = await readDoc("pointOperations/corte_corr_i616_note_blank", auth.token);
  expect(blankReplacement.observations).toBeUndefined();
});

test("@functions #583 corte cobrado → failed-precondition, nada cambia", async () => {
  const auth = admin!;
  const storeId = "s583_paid";
  const pointId = "s583_paid__mostrador";
  await seed583Point(storeId, pointId, auth);
  const cut = await registerCut3(auth.token, storeId, pointId, "i583paid");
  const pay = await callCut("registerPointCutPayment", {
    storeId,
    pointId,
    corteId: cut.corteId,
    intentId: "i583paid_pay",
    method: "cash",
    date: "2026-11-27",
  }, auth.token);
  expect(pay.ok).toBe(true);

  const res = await callCut("correctPointCut", {
    storeId,
    pointId,
    corteId: cut.corteId,
    intentId: "i583paid_corr",
    motive: "Tarde",
    lines: [{ productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 2 }],
    writeOffs: [],
  }, auth.token);
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error?.message).toMatch(/ya cobrado/i);
  expect(await consumedQtyOf(cut.corteId, auth.token)).toBe(3);
});

// Pieces still available on the entry a corte drew from (what the operator sees).
async function availableOf(corteId: string, token: string): Promise<number> {
  const corte = await readDoc(`pointOperations/${corteId}`, token);
  const entryId = (corte.saleAllocations as Array<{ allocations: Array<{ entryId: string }> }>)[0].allocations[0].entryId;
  const entry = await readDoc(`pointEntries/${entryId}`, token);
  return (entry.quantity as number) - (entry.consumedQty as number);
}

for (const action of ["reduce", "annul"] as const) {
  test(`@functions #594 ${action} preserves the two later cuts`, async () => {
    const auth = admin!;
    const storeId = `s594_${action}`;
    const pointId = `${storeId}__mostrador`;
    const productId = `prod_${storeId}`;
    await seed583Point(storeId, pointId, auth, 5);

    const cutIds = [];
    for (const [index, soldQty] of [2, 1, 1].entries()) {
      const result = await callCut("registerPointCut", {
        storeId, pointId, intentId: `s594_${action}_${index}`,
        effectiveDate: `2026-11-${25 + index}`, commissionRate: 0.2,
        lines: [{ productId, markedPriceCents: 68000, soldQty }], writeOffs: [],
        expectedSaleAllocations: expectedSaleAllocation(storeId, soldQty), expectedWriteOffAllocations: [],
      }, auth.token);
      expect(result.ok, await result.clone().text()).toBe(true);
      cutIds.push((await result.json()).result.corteId as string);
    }
    const laterPaths = cutIds.slice(1).map((id) => `pointOperations/${id}`);
    const before = await Promise.all(laterPaths.map((path) => readDoc(path, auth.token)));
    // Delivered five, sold 2 + 1 + 1: one piece left.
    expect(await availableOf(cutIds[0], auth.token)).toBe(1);
    const payload = { storeId, pointId, corteId: cutIds[0], intentId: `s594_${action}_edit`, motive: "Error de captura" };
    const call = action === "reduce" ? "correctPointCut" : "annulPointCut";
    const request = action === "reduce"
      ? { ...payload, lines: [{ productId, markedPriceCents: 68000, soldQty: 1 }], writeOffs: [] }
      : payload;
    // Reducing the first cut to one leaves two available (5 → 4 → 3 → 2);
    // annulling it leaves three.
    const expected = action === "reduce" ? 2 : 3;
    const response = await callCut(call, request, auth.token);
    const body = await response.json();
    expect(response.ok, JSON.stringify(body)).toBe(true);
    expect(body.result).toMatchObject(action === "reduce" ? { corrected: true } : { registered: true });
    expect(await availableOf(cutIds[0], auth.token)).toBe(expected);
    expect(await Promise.all(laterPaths.map((path) => readDoc(path, auth.token)))).toEqual(before);

    const retry = await callCut(call, request, auth.token);
    expect(retry.ok).toBe(true);
    expect(await availableOf(cutIds[0], auth.token)).toBe(expected);
  });
}

test("@functions #583 mes con cierre autorizado → failed-precondition", async () => {
  const auth = admin!;
  const storeId = "s583_sealed";
  const pointId = "s583_sealed__mostrador";
  await seed583Point(storeId, pointId, auth);
  const cut = await registerCut3(auth.token, storeId, pointId, "i583sealed");
  // Cierre autorizado del mes efectivo (owner siembra el periodo).
  const revision = await readDoc(`adminStores/${storeId}/pointCloseRevisions/2026-11`, auth.token);
  await writeEmulatorDoc("closes", "close583", {
    id: "close583", storeId, period: "2026-11", createdBy: auth.uid, pointRevision: revision.revision,
  });

  const res = await callCut("correctPointCut", {
    storeId,
    pointId,
    corteId: cut.corteId,
    intentId: "i583sealed_corr",
    motive: "Mes cerrado",
    lines: [{ productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 2 }],
    writeOffs: [],
  }, auth.token);
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error?.message).toMatch(/mes cerrado/i);
  expect(await consumedQtyOf(cut.corteId, auth.token)).toBe(3);
});

test("@functions #594 solo una revisión gana la carrera entre cierre y corrección", async () => {
  const auth = admin!;
  const storeId = "s594_close_race";
  const pointId = `${storeId}__mostrador`;
  await seed583Point(storeId, pointId, auth);
  const cut = await registerCut3(auth.token, storeId, pointId, "s594_close_race_cut");
  const version = await readDoc(`adminStores/${storeId}/pointCloseRevisions/2026-11`, auth.token);
  const [close, corrected] = await Promise.allSettled([
    writeEmulatorDoc("closes", "close594race", {
      id: "close594race", storeId, period: "2026-11", createdBy: auth.uid, pointRevision: version.revision,
    }),
    callCut("correctPointCut", {
      storeId, pointId, corteId: cut.corteId, intentId: "s594_close_race_correction",
      motive: "Ajuste de captura", lines: [{ productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 2 }], writeOffs: [],
    }, auth.token),
  ]);
  expect(corrected.status).toBe("fulfilled");
  if (corrected.status !== "fulfilled") throw corrected.reason;
  expect(corrected.value.ok).toBe(close.status === "rejected");
  expect(await consumedQtyOf(cut.corteId, auth.token)).toBe(corrected.value.ok ? 2 : 3);
});

test("@functions #583 stock insuficiente en la corrección → failed-precondition con la línea exacta", async () => {
  const auth = admin!;
  const storeId = "s583_short";
  const pointId = "s583_short__mostrador";
  await seed583Point(storeId, pointId, auth, 5);
  const cut = await registerCut3(auth.token, storeId, pointId, "i583short");

  const res = await callCut("correctPointCut", {
    storeId,
    pointId,
    corteId: cut.corteId,
    intentId: "i583short_corr",
    motive: "Demasiado",
    lines: [{ productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 6 }],
    writeOffs: [],
  }, auth.token);
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error?.message).toMatch(/faltan 1/i);
  expect(await consumedQtyOf(cut.corteId, auth.token)).toBe(3);
});

// ── #599 comisión decimal exacta y tasa histórica editable ──────────────────
// The same callables over REST: the commission is the rate's EXACT decimal
// over the gross, rounded ONCE (1.24.4 read 25¢ × 58% as 14.499…8 → 14);
// zero is a valid rate; a correction may set the corte's historic rate, and
// without one it keeps its own — never the point's current suggestion.
const PIECE_25 = { markedPriceCents: 25, unitCostCents: 10 };

test("@functions #599 $0.25 al 58% → comisión $0.15 y neto $0.10; la tasa exacta queda guardada", async () => {
  const auth = admin!;
  const storeId = "s599_exact";
  const pointId = "s599_exact__mostrador";
  await seed583Point(storeId, pointId, auth, 4, PIECE_25);
  const line = { productId: `prod_${storeId}`, markedPriceCents: 25, soldQty: 1 };

  const res = await callCut("registerPointCut", {
    storeId, pointId, intentId: "i599exact", effectiveDate: "2026-12-10",
    commissionRate: 0.58, commissionRateDecimal: "0.58", lines: [line], writeOffs: [],
    expectedSaleAllocations: expectedSaleAllocation(storeId, 1), expectedWriteOffAllocations: [],
  }, auth.token);
  const body = await res.json();
  expect(res.ok).toBe(true);
  expect(body.result.totals).toMatchObject({ grossSaleCents: 25, commissionCents: 15, netCents: 10, soldCostCents: 10 });
  const corte = await readDoc(`pointOperations/${body.result.corteId}`, auth.token);
  expect(corte.commissionRateDecimal).toBe("0.58");
  expect(corte.status).toBe("pendiente_de_cobro");

  // La tasa histórica guardada sólo como número se lee como su decimal exacto.
  const numberOnly = await callCut("registerPointCut", {
    storeId, pointId, intentId: "i599number", effectiveDate: "2026-12-10",
    commissionRate: 0.58, lines: [line], writeOffs: [],
    expectedSaleAllocations: expectedSaleAllocation(storeId, 1), expectedWriteOffAllocations: [],
  }, auth.token);
  expect((await numberOnly.json()).result.totals).toMatchObject({ commissionCents: 15, netCents: 10 });
});

test("@functions #599 un solo redondeo sobre el bruto: dos piezas de 25¢ al 58% → 29¢, no 15 + 15", async () => {
  const auth = admin!;
  const storeId = "s599_once";
  const pointId = "s599_once__mostrador";
  await seed583Point(storeId, pointId, auth, 4, PIECE_25);
  const res = await callCut("registerPointCut", {
    storeId, pointId, intentId: "i599once", effectiveDate: "2026-12-10",
    commissionRate: 0.58, commissionRateDecimal: "0.58",
    lines: [{ productId: `prod_${storeId}`, markedPriceCents: 25, soldQty: 2 }], writeOffs: [],
    expectedSaleAllocations: expectedSaleAllocation(storeId, 2), expectedWriteOffAllocations: [],
  }, auth.token);
  const body = await res.json();
  expect(res.ok).toBe(true);
  expect(body.result.totals).toMatchObject({ grossSaleCents: 50, commissionCents: 29, netCents: 21 });
});

test("@functions #599 0% es una comisión válida: el neto es la venta completa", async () => {
  const auth = admin!;
  const storeId = "s599_zero";
  const pointId = "s599_zero__mostrador";
  await seed583Point(storeId, pointId, auth, 4, PIECE_25);
  const res = await callCut("registerPointCut", {
    storeId, pointId, intentId: "i599zero", effectiveDate: "2026-12-10",
    commissionRate: 0, commissionRateDecimal: "0.00",
    lines: [{ productId: `prod_${storeId}`, markedPriceCents: 25, soldQty: 1 }], writeOffs: [],
    expectedSaleAllocations: expectedSaleAllocation(storeId, 1), expectedWriteOffAllocations: [],
  }, auth.token);
  const body = await res.json();
  expect(res.ok).toBe(true);
  expect(body.result.totals).toMatchObject({ grossSaleCents: 25, commissionCents: 0, netCents: 25 });
});

test("@functions #599 una tasa fuera de 0 a 100 o un texto decimal que no coincide → invalid-argument, nada escrito", async () => {
  const auth = admin!;
  const storeId = "s599_bad";
  const pointId = "s599_bad__mostrador";
  await seed583Point(storeId, pointId, auth, 4, PIECE_25);
  const line = { productId: `prod_${storeId}`, markedPriceCents: 25, soldQty: 1 };
  const rejected: Array<[Record<string, unknown>, RegExp]> = [
    [{ commissionRate: 1.2 }, /comisión/i],
    [{ commissionRate: -0.1 }, /comisión/i],
    [{ commissionRate: 0.58, commissionRateDecimal: "0.59" }, /porcentaje/i],
    [{ commissionRate: 0.2, commissionRateDecimal: "58%" }, /porcentaje/i],
  ];
  for (const [index, [commission, reason]] of rejected.entries()) {
    const res = await callCut("registerPointCut", {
      storeId, pointId, intentId: `i599bad_${index}`, effectiveDate: "2026-12-10", ...commission, lines: [line], writeOffs: [],
    }, auth.token);
    expect(res.status).toBe(400);
    expect((await res.json()).error?.message).toMatch(reason);
    const missing = await fetch(`${FIRESTORE_REST}/pointOperations/corte_i599bad_${index}`, { headers: { Authorization: `Bearer ${auth.token}` } });
    expect(missing.status).toBe(404);
  }
  // Las piezas siguen en el punto: nada se consumió.
  const corte = await callCut("registerPointCut", {
    storeId, pointId, intentId: "i599bad_ok", effectiveDate: "2026-12-10",
    commissionRate: 0.58, commissionRateDecimal: "0.58", lines: [line], writeOffs: [],
    expectedSaleAllocations: expectedSaleAllocation(storeId, 1), expectedWriteOffAllocations: [],
  }, auth.token);
  expect((await corte.json()).result.totals).toMatchObject({ commissionCents: 15 });
});

test("@functions #599 la tasa histórica es editable: corregir fija otra tasa y el original conserva la suya", async () => {
  const auth = admin!;
  const storeId = "s599_rate";
  const pointId = "s599_rate__mostrador";
  await seed583Point(storeId, pointId, auth);
  const cut = await registerCut3(auth.token, storeId, pointId, "i599rate");

  // La sugerencia del punto cambia mientras tanto. Escritura de configuración
  // del miembro (las reglas reservan nombre y activación al servidor): sólo
  // aplica hacia adelante.
  const suggested = await fetch(
    `${FIRESTORE_REST}/points/${pointId}?updateMask.fieldPaths=commissionRate&updateMask.fieldPaths=commissionRateDecimal`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({ fields: { commissionRate: { doubleValue: 0.58 }, commissionRateDecimal: { stringValue: "0.58" } } }),
    }
  );
  expect(suggested.ok).toBe(true);

  const lines = [{ productId: `prod_${storeId}`, markedPriceCents: 68000, soldQty: 2 }];

  // Sin tasa enviada: el reemplazo conserva la del corte (20%), no la sugerencia nueva.
  const keep = await callCut("correctPointCut", { storeId, pointId, corteId: cut.corteId, intentId: "i599rate_keep", motive: "Eran 2 piezas", lines, writeOffs: [] }, auth.token);
  expect(keep.ok).toBe(true);
  expect((await keep.json()).result.totals).toMatchObject({ grossSaleCents: 136000, commissionCents: 27200, netCents: 108800 });
  const kept = await readDoc("pointOperations/corte_corr_i599rate_keep", auth.token);
  expect(kept.commissionRate).toBeCloseTo(0.2);

  // Con tasa enviada: el reemplazo la usa y guarda su texto exacto.
  const changed = await callCut("correctPointCut", {
    storeId, pointId, corteId: "corte_corr_i599rate_keep", intentId: "i599rate_new", motive: "Comisión acordada al 58",
    commissionRate: 0.58, commissionRateDecimal: "0.58", lines, writeOffs: [],
  }, auth.token);
  expect(changed.ok).toBe(true);
  expect((await changed.json()).result.totals).toMatchObject({ grossSaleCents: 136000, commissionCents: 78880, netCents: 57120 });
  const replacement = await readDoc("pointOperations/corte_corr_i599rate_new", auth.token);
  expect(replacement.commissionRateDecimal).toBe("0.58");
  expect(replacement.status).toBe("pendiente_de_cobro");
  // El corte que reemplazó conserva su propia tasa y queda consultable.
  const original = await readDoc("pointOperations/corte_corr_i599rate_keep", auth.token);
  expect(original.status).toBe("anulado");
  expect(original.replacedByCorteId).toBe("corte_corr_i599rate_new");
  expect(original.commissionRate).toBeCloseTo(0.2);
  expect(original.totals).toMatchObject({ commissionCents: 27200 });

  // Una tasa inválida en la corrección no cambia nada.
  const invalid = await callCut("correctPointCut", {
    storeId, pointId, corteId: "corte_corr_i599rate_new", intentId: "i599rate_bad", motive: "Prueba",
    commissionRate: 1.5, lines, writeOffs: [],
  }, auth.token);
  expect(invalid.status).toBe(400);
  expect((await invalid.json()).error?.message).toMatch(/comisión/i);
  expect(await consumedQtyOf("corte_corr_i599rate_new", auth.token)).toBe(2);
});
test("@functions #600 amplia el primer corte con una entrada libre sin mover los posteriores", async () => {
  const auth = admin!;
  const storeId = "s600_expansion";
  const pointId = `${storeId}__mostrador`;
  const productId = `prod_${storeId}`;
  await seed583Point(storeId, pointId, auth, 5, undefined, 4);
  const original = await registerCut3(auth.token, storeId, pointId, "s600_original");
  const next = await callCut("registerPointCut", {
    storeId, pointId, intentId: "s600_later", effectiveDate: "2026-11-27", commissionRate: 0.2,
    lines: [{ productId, markedPriceCents: 68000, soldQty: 1 }], writeOffs: [],
    expectedSaleAllocations: [{ lineIndex: 0, allocations: [{ entryId: `pe_stk_${storeId}_0`, quantity: 1 }] }],
    expectedWriteOffAllocations: [],
  }, auth.token);
  expect(next.ok).toBe(true);
  const laterId = (await next.json()).result.corteId;
  const path = `pointOperations/${laterId}`;
  const evidence = await readDoc(path, auth.token);
  const addedStock = await callCut("stockPointFromWarehouse", {
    storeId, pointId, intentId: "s600_extra_stock", physicalDate: "2026-11-26",
    lines: [{ productId, qty: 1, markedPriceCents: 68000, unitCostCents: 30000 }],
  }, auth.token);
  expect(addedStock.ok, await addedStock.clone().text()).toBe(true);
  const correction = {
    storeId, pointId, corteId: original.corteId, intentId: "s600_increase", motive: "Faltó una venta",
    lines: [{ productId, markedPriceCents: 68000, soldQty: 4 }], writeOffs: [],
  };
  for (const [intentId, soldQty] of [["s600_zero", 0], ["s600_negative", -1], ["s600_fraction", 3.5]] as const) {
    const invalid = await callCut("correctPointCut", {
      ...correction, intentId, lines: [{ productId, markedPriceCents: 68000, soldQty }],
    }, auth.token);
    expect(invalid.ok).toBe(false);
    expect(await invalid.text()).toMatch(/cantidad vendida/i);
    expect(await consumedQtyOf(original.corteId, auth.token)).toBe(4);
    expect(await readDoc(path, auth.token)).toEqual(evidence);
  }
  const response = await callCut("correctPointCut", correction, auth.token);
  expect(response.ok, await response.clone().text()).toBe(true);
  expect(await consumedQtyOf(original.corteId, auth.token)).toBe(4);
  expect(await readDoc(path, auth.token)).toEqual(evidence);
  const result = (await response.json()).result;
  expect(result.totals).toMatchObject({ grossSaleCents: 272000, commissionCents: 54400, netCents: 217600 });
  const replacement = result.corteId;
  const replacementDoc = await readDoc(`pointOperations/${replacement}`, auth.token);
  expect(replacementDoc.saleAllocations).toEqual([{
    lineIndex: 0,
    allocations: [
      { entryId: `pe_stk_${storeId}_0`, quantity: 3 },
      { entryId: "pe_s600_extra_stock_0", quantity: 1 },
    ],
  }]);
  const attempt = await callCut("correctPointCut", {
    ...correction, corteId: replacement, intentId: "s600_conflict",
    lines: [{ productId, markedPriceCents: 68000, soldQty: 5 }],
  }, auth.token);
  expect(attempt.ok).toBe(false);
  expect(await attempt.text()).toMatch(/falta|disponible/i);
  expect(await consumedQtyOf(original.corteId, auth.token)).toBe(4);
  expect((await readDoc("pointEntries/pe_s600_extra_stock_0", auth.token)).consumedQty).toBe(1);
  expect(await readDoc(path, auth.token)).toEqual(evidence);
});
