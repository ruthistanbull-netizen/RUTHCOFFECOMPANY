import assert from "node:assert/strict";
import test from "node:test";
import { resolveCartProductName } from "../src/lib/cartProductName.ts";

test("legacy native checkout draft placeholder resolves to the matching catalog name", () => {
  const slug = "ancient-plant-ring-brass";
  for (const stored of [undefined, null, "", "  ", "Ürün", "ÜRÜN", "urun", "Product", slug]) {
    assert.equal(resolveCartProductName(stored, "Ancient Plant Ring", slug), "Ancient Plant Ring");
  }
});
test("real snapshot names survive catalog renames", () => {
  assert.equal(resolveCartProductName("Original Ring", "Renamed Ring", "ring"), "Original Ring");
});
test("missing catalog uses the known slug without inventing a title", () => {
  assert.equal(resolveCartProductName("Ürün", undefined, "the-twin-ibis-ring"), "the-twin-ibis-ring");
  assert.equal(resolveCartProductName(null, null, null), "Ürün");
});
test("keeps exact catalog casing, diacritics and spaces", () => {
  assert.equal(resolveCartProductName(" Ürün ", "Şafak Yüzük – 925", "safak"), "Şafak Yüzük – 925");
});
