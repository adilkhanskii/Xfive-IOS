"""Open X5 purchases in more App Store territories, or put them back.

Зачем: пакеты кредитов и галочка продаются только в Казахстане, а приложение открыто шире.
  plan      показать, что изменится (ничего не пишет)
  apply     добавить страны; цена — автоматический пересчёт Apple от цены в тенге,
            кроме тех, что заданы руками через --prices
  rollback  вернуть страны из снимка, снятого до изменения
Старые Lite/Pro/Max не трогаем: приложение их больше не продаёт.
"""
import argparse
import json
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

from scripts.asc_audit_credit_prices import ReadOnlyAppStoreConnect
from scripts.asc_audit_storefronts import _pages, _ref, audit
from scripts.asc_configure_credit_store import BUNDLE_ID, AppStoreConnect

PACKS = tuple(f"com.x5studio.app.credits.{n}" for n in (1000, 2000, 5000))
BADGE = "com.x5studio.app.verified.monthly"
PRODUCTS = PACKS + (BADGE,)
PLAN_TYPE = "UPFRONT"  # обычная помесячная подписка; MONTHLY у Apple — рассрочка на год
CONFIRM = {"apply": "OPEN_STOREFRONTS", "rollback": "RESTORE_STOREFRONTS"}


def _territories(ids):
    return {"availableTerritories": {"data": [{"type": "territories", "id": i} for i in sorted(ids)]}}


def sold_in(product):
    """Territories where a new buyer can pay now; a subscription keeps them per plan."""
    return (product.get("plans") or {}).get(PLAN_TYPE, product)["territories"]


def new_territories(product):
    return bool((product.get("plans") or {}).get(PLAN_TYPE, product)["new_territories"])


def parse_prices(text):
    """'2000:UZB=3.99,RUS=399' -> {product: {territory: Decimal}}; packs separated by ';'."""
    result = {}
    for part in filter(None, text.split(";")):
        pack, _, rows = part.partition(":")
        product_id = f"com.x5studio.app.credits.{pack.strip()}"
        if product_id not in PACKS or not rows:
            raise ValueError(f"Unknown pack in --prices: {part}")
        result[product_id] = {
            territory.strip(): Decimal(price) for territory, price in (row.split("=") for row in rows.split(","))}
        if "KAZ" in result[product_id]:
            raise ValueError("The price in Kazakhstan is not changed here")
    return result


def plan(report, territories, manual=None):
    """What changes per product: [territory, price after]. Refuses anything unclear."""
    if report["errors"]:
        raise RuntimeError(f"Audit is incomplete: {report['errors']}")
    closed = sorted(set(territories) - set(report["app"]["available"]))
    if closed:
        raise RuntimeError(f"The app itself is not sold in: {closed}")
    result = {}
    for product_id in PRODUCTS:
        product = report["products"].get(product_id)
        if not product or product["state"] != "APPROVED":
            raise RuntimeError(f"{product_id} is missing or not approved")
        prices = product["prices"] if product_id in PACKS else {
            **product["equalized_from_kaz"], **product["prices"]}
        rows = []
        for territory in sorted(set(territories) - set(sold_in(product))):
            if territory not in prices:
                raise RuntimeError(f"{product_id}: Apple gives no price for {territory}")
            price, currency = prices[territory][:2]
            price = str((manual or {}).get(product_id, {}).get(territory, price))
            rows.append([territory, price, currency])
        result[product_id] = rows
    return result


def _resources(api):
    apps = api.request("GET", f"/v1/apps?filter[bundleId]={BUNDLE_ID}")["data"]
    if len(apps) != 1:
        raise RuntimeError("Expected exactly one X5 app")
    app_id = apps[0]["id"]
    rows = api.list_all(f"/v1/apps/{app_id}/inAppPurchasesV2?limit=200")
    for group in api.list_all(f"/v1/apps/{app_id}/subscriptionGroups?limit=200"):
        rows += api.list_all(f"/v1/subscriptionGroups/{group['id']}/subscriptions?limit=200")
    return {row["attributes"]["productId"]: row["id"] for row in rows}


def _set_pack(api, iap_id, territories, in_new):
    # У Apple «создать доступность» для разовой покупки и есть её замена целиком.
    api.request("POST", "/v1/inAppPurchaseAvailabilities", expected=(200, 201), payload={"data": {
        "type": "inAppPurchaseAvailabilities",
        "attributes": {"availableInNewTerritories": in_new},
        "relationships": {"inAppPurchase": {"data": {"type": "inAppPurchases", "id": iap_id}},
                          **_territories(territories)}}})


def _price_point(api, iap_id, territory, target):
    points = api.list_all(f"/v2/inAppPurchases/{iap_id}/pricePoints?filter[territory]={territory}&limit=200")
    exact = [p for p in points if Decimal(str(p["attributes"]["customerPrice"])) == Decimal(str(target))]
    if not exact:
        near = sorted((Decimal(str(p["attributes"]["customerPrice"])) for p in points),
                      key=lambda price: abs(price - Decimal(str(target))))[:4]
        raise RuntimeError(f"Apple has no price {target} in {territory}, nearest: {[str(n) for n in near]}")
    return exact[0]["id"]


def _set_pack_prices(api, iap_id, prices):
    """Replace the whole price schedule: listed territories by hand, the rest follow KZT."""
    refs, included = [], []
    for territory, target in sorted(prices.items()):
        point_id = _price_point(api, iap_id, territory, target)
        ref = {"type": "inAppPurchasePrices", "id": f"${{price-{territory}}}"}
        refs.append(ref)
        included.append({**ref, "attributes": {"startDate": None}, "relationships": {
            "inAppPurchaseV2": {"data": {"type": "inAppPurchases", "id": iap_id}},
            "inAppPurchasePricePoint": {"data": {"type": "inAppPurchasePricePoints", "id": point_id}}}})
    api.request("POST", "/v1/inAppPurchasePriceSchedules", expected=(200, 201), payload={"data": {
        "type": "inAppPurchasePriceSchedules",
        "relationships": {"inAppPurchase": {"data": {"type": "inAppPurchases", "id": iap_id}},
                          "baseTerritory": {"data": {"type": "territories", "id": "KAZ"}},
                          "manualPrices": {"data": refs}}}, "included": included})


def _manual_prices(product):
    return {t: Decimal(row[0]) for t, row in product["prices"].items() if row[2] == "manual"}


def _set_badge(api, sub_id, territories, in_new):
    plans = [p for p in api.list_all(f"/v1/subscriptions/{sub_id}/planAvailabilities?limit=50")
             if p["attributes"].get("planType") == PLAN_TYPE]
    data = {"type": "subscriptionPlanAvailabilities",
            "attributes": {"availableInNewTerritories": in_new},
            "relationships": _territories(territories)}
    if plans:
        data["id"] = plans[0]["id"]
        api.request("PATCH", f"/v1/subscriptionPlanAvailabilities/{data['id']}", payload={"data": data})
        return
    data["attributes"]["planType"] = PLAN_TYPE
    data["relationships"]["subscription"] = {"data": {"type": "subscriptions", "id": sub_id}}
    api.request("POST", "/v1/subscriptionPlanAvailabilities", expected=(200, 201), payload={"data": data})


def _price_badge(api, sub_id, wanted):
    """Set Apple's own KZT equivalent, only where the badge has no price yet."""
    data, _ = _pages(
        api, f"/v1/subscriptions/{sub_id}/prices?include=subscriptionPricePoint,territory&limit=200")
    today = datetime.now(timezone.utc).date().isoformat()
    base = next(_ref(row, "subscriptionPricePoint") for row in data
                if _ref(row, "territory") == "KAZ" and not row["attributes"].get("preserved")
                and (row["attributes"].get("startDate") or "") <= today)
    points, _ = _pages(
        api, f"/v1/subscriptionPricePoints/{base}/equalizations?include=territory&limit=200")
    for point in points:
        territory = _ref(point, "territory")
        if territory not in wanted:
            continue
        api.request("POST", "/v1/subscriptionPrices", expected=(200, 201), payload={"data": {
            "type": "subscriptionPrices",
            "attributes": {"startDate": None, "planType": PLAN_TYPE},
            "relationships": {
                "subscription": {"data": {"type": "subscriptions", "id": sub_id}},
                "territory": {"data": {"type": "territories", "id": territory}},
                "subscriptionPricePoint": {"data": {"type": "subscriptionPricePoints", "id": point["id"]}}}}})


def apply(api, report, territories, manual=None):
    manual = manual or {}
    changes, ids = plan(report, territories, manual), _resources(api)
    # Сначала цена, потом страна: иначе кто-то успеет купить по старой цене.
    for product_id, prices in manual.items():
        _set_pack_prices(api, ids[product_id], {**_manual_prices(report["products"][product_id]), **prices})
        print(f"{product_id}: prices {sorted((t, str(p)) for t, p in prices.items())}")
    for product_id, rows in changes.items():
        if not rows:
            continue
        product = report["products"][product_id]
        target = set(sold_in(product)) | {row[0] for row in rows}
        if product_id == BADGE:
            _set_badge(api, ids[product_id], target, new_territories(product))
            # Сначала страна, потом цена: наоборот Apple отвечает UNSUPPORTED_TERRITORY.
            _price_badge(api, ids[product_id],
                         {row[0] for row in rows if row[0] not in product["prices"]})
        else:
            _set_pack(api, ids[product_id], target, new_territories(product))
        print(f"{product_id}: opened {[row[0] for row in rows]}")
    return changes


def rollback(api, report, snapshot):
    ids, failed = _resources(api), []
    for product_id in PRODUCTS:
        before, now = snapshot["products"][product_id], report["products"][product_id]
        setter = _set_badge if product_id == BADGE else _set_pack
        try:
            if sold_in(before) != sold_in(now):
                setter(api, ids[product_id], sold_in(before), new_territories(before))
                print(f"{product_id}: restored {sold_in(before)}")
            if product_id in PACKS and _manual_prices(before) != _manual_prices(now):
                _set_pack_prices(api, ids[product_id], _manual_prices(before))
                print(f"{product_id}: prices restored")
        except RuntimeError as error:
            # Apple может запретить убирать страну у подписки: остальное всё равно возвращаем.
            failed.append(f"{product_id}: {error}")
    if failed:
        raise RuntimeError("Restore by hand in App Store Connect: " + "; ".join(failed))


def check(report, expected, prices):
    for product_id, wanted in prices.items():
        actual = {t: Decimal(report["products"][product_id]["prices"][t][0]) for t in wanted}
        if actual != wanted:
            raise RuntimeError(f"{product_id}: expected prices {wanted}, Apple shows {actual}")
    for product_id, territories in expected.items():
        actual = sold_in(report["products"][product_id])
        if sorted(territories) != actual:
            raise RuntimeError(f"{product_id}: expected {sorted(territories)}, Apple shows {actual}")
        missing = [t for t in territories if t not in report["products"][product_id]["prices"]]
        if missing:
            raise RuntimeError(f"{product_id}: no price in {missing}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--action", choices=("plan", "apply", "rollback"), default="plan")
    parser.add_argument("--territories", default="UZB,KGZ,TJK,RUS")
    parser.add_argument("--prices", default="", help="2000:UZB=3.99,RUS=399")
    parser.add_argument("--snapshot", default="scripts/storefront_snapshot.json")
    parser.add_argument("--confirmation", default="")
    args = parser.parse_args()
    territories = [t.strip() for t in args.territories.split(",") if t.strip()]
    manual = parse_prices(args.prices)
    if args.action != "plan" and args.confirmation != CONFIRM[args.action]:
        raise SystemExit(f"Refusing to change the store without {CONFIRM[args.action]}")
    snapshot = json.loads(Path(args.snapshot).read_text(encoding="utf-8"))
    report = audit(ReadOnlyAppStoreConnect())
    if args.action == "plan":
        print(json.dumps(plan(report, territories, manual), indent=2))
        # План обещает только те цены, которые у Apple действительно есть.
        reader = ReadOnlyAppStoreConnect()
        ids = _resources(reader)
        for product_id, prices in manual.items():
            for territory, price in sorted(prices.items()):
                _price_point(reader, ids[product_id], territory, price)
                print(f"{product_id}: Apple has {price} in {territory}")
        return
    if args.action == "apply":
        # Снимок обязан совпадать с тем, что в магазине сейчас, иначе откат вернёт не то.
        saved = {p: sold_in(snapshot["products"][p]) for p in PRODUCTS}
        for product_id, before in saved.items():
            if before != sold_in(report["products"][product_id]):
                raise SystemExit(f"{product_id}: snapshot is stale, take a new one first")
        apply(AppStoreConnect(), report, territories, manual)
        expected = {p: set(before) | set(territories) for p, before in saved.items()}
        # Казахстан проверяем всегда: его цены меняться не должны.
        prices = {p: {"KAZ": Decimal(snapshot["products"][p]["prices"]["KAZ"][0]), **manual.get(p, {})}
                  for p in PRODUCTS}
    else:
        rollback(AppStoreConnect(), report, snapshot)
        expected = {p: sold_in(snapshot["products"][p]) for p in PRODUCTS}
        prices = {p: _manual_prices(snapshot["products"][p]) for p in PACKS}
    check(audit(ReadOnlyAppStoreConnect()), expected, prices)
    print("Verified against App Store Connect.")


if __name__ == "__main__":
    main()
