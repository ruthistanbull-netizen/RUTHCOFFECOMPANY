// Final APNs sanitation for RR.ONE only. SQL text can contain irreversible
// replacement characters. Preserve intact dynamic copy (including amounts),
// and substitute known, truthful copy when corrupt; never guess lost text.
type Brand = "ruth" | "rosta";
type Copy = { title: string; body: string };
const names: Record<Brand, string> = { ruth: "Ruth Istanbul", rosta: "ROSTA Coffee Co." };
const fallback: Record<string, Copy> = {
  order: { title: "Yeni sipari\u015f", body: "Yeni bir \u00f6denmi\u015f sipari\u015f var." },
  cart: { title: "Terk edilen sepet", body: "Sat\u0131n almaya d\u00f6n\u00fc\u015fmemi\u015f bir sepet var." },
  contact: { title: "Yeni ileti\u015fim mesaj\u0131", body: "\u0130leti\u015fim kutunu kontrol et." },
  appointment: { title: "Yeni randevu talebi", body: "Randevular\u0131n\u0131 kontrol et." },
  support: { title: "Canl\u0131 destek bildirimi", body: "Canl\u0131 destek kutunu kontrol et." },
  returnRequest: { title: "Yeni iade / de\u011fi\u015fim talebi", body: "Yeni iade veya de\u011fi\u015fim kayd\u0131n\u0131 incele." },
  review: { title: "Yeni \u00fcr\u00fcn de\u011ferlendirmesi", body: "Bir m\u00fc\u015fteri \u00fcr\u00fcn de\u011ferlendirmesi b\u0131rakt\u0131." },
  inventory: { title: "Stok uyar\u0131s\u0131", body: "Stok durumunu RR.ONE \u00fczerinden kontrol et." },
  payment: { title: "Finans hareketi kaydedildi", body: "\u00d6deme veya iade hareketini kontrol et." },
  reminder: { title: "Hat\u0131rlatma", body: "Vadesi gelen i\u015flemleri RR.ONE \u00fczerinden kontrol et." },
  health: { title: "Sistem bildirimi", body: "Sistem Sa\u011fl\u0131\u011f\u0131 b\u00f6l\u00fcm\u00fcn\u00fc kontrol et." },
  gmail: { title: "Yeni e-posta", body: "E-posta kutunu kontrol et." },
  runaMessage: { title: "Yeni Runa mesaj\u0131", body: "Runa mesaj kutunu kontrol et." },
  test: { title: "Bildirim testi", body: "RR.ONE bildirim testi." },
  shipping: { title: "Kargo bildirimi", body: "Kargo durumunu kontrol et." },
};
const potentiallyConversational = new Set(["gmail", "runaMessage"]);
function hasEncodingLoss(value: string, kind: string): boolean {
  if (value.includes("\ufffd")) return true;
  // Static operational copy never intentionally uses question marks.
  // For real conversation/email text, retain genuine sentence-final questions.
  if (potentiallyConversational.has(kind)) return /\p{L}\?\p{L}|(?:^|\s)\?\p{L}/u.test(value);
  return value.includes("?");
}
export function repairRRoneDeliveryCopy(brand: Brand, kind: string, copy: Copy): Copy {
  const safe = fallback[kind] || { title: "Yeni bildirim", body: "Ayr\u0131nt\u0131lar\u0131 RR.ONE \u00fczerinden kontrol et." };
  const namePrefix = kind === "health" || kind === "test" ? "" : names[brand] + " \u2014 ";
  // Order/cart/contact/appointment have fixed source copy. Recover both fields
  // as a unit when either has been damaged, keeping their event semantics.
  const fixed = ["order", "cart", "contact", "appointment", "returnRequest", "review"].includes(kind);
  const badTitle = !copy.title.trim() || hasEncodingLoss(copy.title, kind);
  const badBody = !copy.body.trim() || hasEncodingLoss(copy.body, kind);
  if (fixed && (badTitle || badBody)) return { title: namePrefix + safe.title, body: safe.body };
  return { title: badTitle ? namePrefix + safe.title : copy.title, body: badBody ? safe.body : copy.body };
}
export function suppressRRonePushKind(kind: string): boolean { return kind === "shipping"; }

export function formatRRoneOrderCopy(brand: Brand, payload: Record<string, unknown> = {}): Copy {
  const label = names[brand] + " \u2014 Yeni sipari\u015f";
  const rawName = typeof payload.customer_name === "string" ? payload.customer_name.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
  const name = rawName && !hasEncodingLoss(rawName, "order") ? Array.from(rawName).slice(0, 80).join("") : "M\u00fc\u015fteri";
  const rawAmount = payload.total_amount;
  const value = typeof rawAmount === "number" || (typeof rawAmount === "string" && rawAmount.trim() !== "") ? Number(rawAmount) : NaN;
  const rawCurrency = typeof payload.currency === "string" ? payload.currency.trim().toUpperCase() : "";
  const currency = /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : "TRY";
  if (!Number.isFinite(value) || value < 0) return { title: label, body: rawName && name !== "M\u00fc\u015fteri" ? name + " yeni bir sipari\u015f verdi." : fallback.order.body };
  try {
    const amount = new Intl.NumberFormat("tr-TR", { style: "currency", currency, currencyDisplay: "narrowSymbol", minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 }).format(value);
    return { title: label, body: name + " " + amount + " tutar\u0131nda al\u0131\u015fveri\u015f yapt\u0131." };
  } catch {
    return { title: label, body: fallback.order.body };
  }
}

/** Rebuild monetary reminders from the unchanged queue data, without guessing missing amounts. */
export function formatRRoneFinanceReminder(brand: Brand, eventKey: string, target: string, copy: Copy, payload: Record<string, unknown> = {}): Copy | null {
  if (!/^\/finance\/payables(?:[/?#]|$)/.test(target)) return null;
  const safeText = (value: unknown) => typeof value === "string" && !hasEncodingLoss(value, "reminder")
    ? Array.from(value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()).slice(0, 100).join("") : "";
  const label = names[brand] + " \u2014 ";
  if (eventKey.startsWith("overdue:")) {
    // SQL stores the original item in the title, elapsed days and amount in body.
    // Digits and currency are intact even when Turkish letters became '?'/U+FFFD.
    const item = safeText(copy.title.match(/:\s*(.+)$/)?.[1]);
    const days = copy.body.match(/\b([0-9]{1,6})\s+g[üu?\ufffd]nd[üu?\ufffd]r\b/i)?.[1];
    const money = copy.body.match(/Kalan tutar:\s*([0-9]+(?:[.,][0-9]+)*)\s*(TRY|TL|[A-Z]{3}|₺)(?=[.\s]|$)/i);
    const moneyText = money ? money[1] + " " + (/^(TRY|TL|₺)$/i.test(money[2]) ? "TL" : money[2].toUpperCase()) : "";
    return {
      title: label + "Geciken \u00f6deme" + (item ? ": " + item : ""),
      body: [days ? days + " g\u00fcnd\u00fcr gecikiyor." : "\u00d6demenin vadesi ge\u00e7ti.",
        moneyText ? "Kalan tutar: " + moneyText + "." : "Finans \u2192 \u00d6denecekler b\u00f6l\u00fcm\u00fcn\u00fc kontrol et."].join(" "),
    };
  }
  const fallbackCopy = repairRRoneDeliveryCopy(brand, "reminder", copy);
  const item = safeText(payload.title) || "Gider";
  const rawAmount = payload.amount;
  const value = typeof rawAmount === "number" || (typeof rawAmount === "string" && rawAmount.trim()) ? Number(rawAmount) : NaN;
  const currency = typeof payload.currency === "string" && /^[A-Z]{3}$/i.test(payload.currency.trim()) ? payload.currency.trim().toUpperCase() : "";
  if (safeText(payload.finance_entry_id) && Number.isFinite(value) && value >= 0 && currency) {
    const number = new Intl.NumberFormat("tr-TR", {minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2}).format(value);
    return {title: label + "\u00d6deme g\u00fcn\u00fc", body: item + " \u00b7 " + number + " " + (currency === "TRY" ? "TL" : currency) + " \u00f6denmeyi bekliyor."};
  }
  return {title: label + "\u00d6deme g\u00fcn\u00fc",body: fallbackCopy.body};
}
