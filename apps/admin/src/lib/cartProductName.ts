/** Cart snapshots may contain a missing name, the literal placeholder
 * "Ürün", or a slug instead of the product title. Never let those values
 * mask a matching catalog name; preserve real historical snapshot titles. */
export function resolveCartProductName(
  stored: unknown,
  catalog: unknown,
  productSlug: unknown,
): string {
  const clean = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const slug = clean(productSlug);
  const normalized = (value: string) => value.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const meaningful = (value: string) => {
    const key = normalized(value);
    return Boolean(key && key !== "urun" && key !== "product" && key !== normalized(slug));
  };
  const saved = clean(stored);
  const current = clean(catalog);
  if (meaningful(saved)) return saved;
  if (meaningful(current)) return current;
  // If a product was deleted or can't be looked up, keep its identifier
  // visible rather than inventing a catalog name.
  return slug || "Ürün";
}
