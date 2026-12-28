"""Read where X5 and its purchases are sold and at what price. Never writes to Apple.

Зачем: покупки настраивались только на Казахстан, а приложение открыто шире.
Скрипт снимает полную картину «товар — страна — цена»; она же служит снимком для отката.
"""
import json
from datetime import datetime, timezone

from scripts.asc_app_availability import load_availability
from scripts.asc_audit_credit_prices import ReadOnlyAppStoreConnect
from scripts.asc_configure_credit_store import BUNDLE_ID

BASE_TERRITORY = "KAZ"
BEGIN = "STOREFRONT-JSON-BEGIN"
END = "STOREFRONT-JSON-END"


def _pages(api, path):
    data, included, seen = [], {}, set()
    while path:
        if path in seen:
            raise RuntimeError("Repeated Apple pagination cursor")
        seen.add(path)
        page = api.request("GET", path)
        data.extend(page.get("data", []))
        for item in page.get("included", []):
            included[(item["type"], item["id"])] = item
        path = page.get("links", {}).get("next")
    return data, included


def _ref(row, name):
    return ((row.get("relationships", {}).get(name, {}) or {}).get("data") or {}).get("id")


def price_rows(data, included, *, point_name, point_type, on_date, source):
    """Collapse Apple price rows to {territory: [price now, currency, source]}."""
    today, prices, upcoming = on_date.isoformat(), {}, []
    for row in data:
        attributes = row.get("attributes", {})
        # preserved — старая цена прежних подписчиков, новому покупателю её не показывают
        if attributes.get("preserved"):
            continue
        start, end = attributes.get("startDate"), attributes.get("endDate")
        point = included.get((point_type, _ref(row, point_name)))
        territory_id = _ref(row, "territory") or (point and _ref(point, "territory"))
        if point is None or not territory_id:
            raise RuntimeError(f"Price row without price point or territory ({source})")
        price = str(point.get("attributes", {}).get("customerPrice"))
        currency = included.get(("territories", territory_id), {}).get("attributes", {}).get("currency")
        if start and start > today:
            upcoming.append([territory_id, price, currency, start])
        elif not end or end > today:
            current = prices.get(territory_id)
            if current is None or (start or "") >= current[3]:
                prices[territory_id] = [price, currency, source, start or ""]
    return {key: value[:3] for key, value in sorted(prices.items())}, upcoming


def _availability(api, path, territories_path):
    try:
        current = api.request("GET", path).get("data")
    except RuntimeError as error:
        if "HTTP 404" not in str(error):
            raise
        current = None
    if not current:
        return {"new_territories": None, "territories": []}
    rows, _ = _pages(api, territories_path.format(id=current["id"]) + "?limit=200")
    return {
        "new_territories": current.get("attributes", {}).get("availableInNewTerritories"),
        "territories": sorted(row["id"] for row in rows),
    }


def audit_purchase(api, purchase, on_date):
    iap_id = purchase["id"]
    result = _availability(
        api, f"/v2/inAppPurchases/{iap_id}/inAppPurchaseAvailability",
        "/v1/inAppPurchaseAvailabilities/{id}/availableTerritories",
    )
    prices, upcoming = {}, []
    for source in ("automaticPrices", "manualPrices"):
        data, included = _pages(
            api, f"/v1/inAppPurchasePriceSchedules/{iap_id}/{source}"
            "?include=inAppPurchasePricePoint,territory&limit=200")
        found, later = price_rows(
            data, included, point_name="inAppPurchasePricePoint",
            point_type="inAppPurchasePricePoints", on_date=on_date, source=source[:-6])
        prices.update(found)
        upcoming += later
    return {**result, "prices": prices, "upcoming": upcoming}


def _plans(api, sub_id):
    """Territories per billing plan: Apple moved subscription availability here."""
    plans = {}
    for plan in api.list_all(f"/v1/subscriptions/{sub_id}/planAvailabilities?limit=50"):
        rows, _ = _pages(
            api, f"/v1/subscriptionPlanAvailabilities/{plan['id']}/availableTerritories?limit=200")
        attributes = plan.get("attributes", {})
        plans[str(attributes.get("planType"))] = {
            "new_territories": attributes.get("availableInNewTerritories"),
            "territories": sorted(row["id"] for row in rows)}
    return plans


def audit_subscription(api, subscription, on_date):
    sub_id = subscription["id"]
    result = _availability(
        api, f"/v1/subscriptions/{sub_id}/subscriptionAvailability",
        "/v1/subscriptionAvailabilities/{id}/availableTerritories",
    )
    data, included = _pages(
        api, f"/v1/subscriptions/{sub_id}/prices?include=subscriptionPricePoint,territory&limit=200")
    prices, upcoming = price_rows(
        data, included, point_name="subscriptionPricePoint",
        point_type="subscriptionPricePoints", on_date=on_date, source="manual")
    # Что Apple сама поставит в других странах, если считать от цены в тенге.
    equalized = {}
    base = next((
        _ref(row, "subscriptionPricePoint") for row in data
        if _ref(row, "territory") == BASE_TERRITORY
        and (row.get("attributes", {}).get("startDate") or "") <= on_date.isoformat()
        and not row.get("attributes", {}).get("preserved")), None)
    if base:
        points, extra = _pages(
            api, f"/v1/subscriptionPricePoints/{base}/equalizations?include=territory&limit=200")
        for point in points:
            territory_id = _ref(point, "territory")
            currency = extra.get(("territories", territory_id), {}).get("attributes", {}).get("currency")
            equalized[territory_id] = [str(point["attributes"].get("customerPrice")), currency]
    return {**result, "plans": _plans(api, sub_id), "prices": prices, "upcoming": upcoming,
            "equalized_from_kaz": dict(sorted(equalized.items()))}


def audit(api, on_date=None):
    on_date = on_date or datetime.now(timezone.utc).date()
    apps = api.request("GET", f"/v1/apps?filter[bundleId]={BUNDLE_ID}").get("data", [])
    if len(apps) != 1:
        raise RuntimeError("Expected exactly one X5 app")
    app_id = apps[0]["id"]
    availability, territories = load_availability(api, app_id)
    report = {
        "checked_on": on_date.isoformat(),
        "app": {
            "new_territories": availability.get("attributes", {}).get("availableInNewTerritories"),
            "available": sorted(t.territory_id for t in territories if t.available),
            "closed": sorted(t.territory_id for t in territories if not t.available),
        },
        "products": {},
        "errors": [],
    }

    def add(resource, kind, reader):
        # Сбой на одном товаре не прячет остальные: его видно в errors, и запуск красный.
        attributes = resource["attributes"]
        try:
            details = reader(api, resource, on_date)
        except RuntimeError as error:
            details = {}
            report["errors"].append(f"{attributes['productId']}: {error}")
        report["products"][attributes["productId"]] = {
            "type": kind, "state": attributes.get("state"), **details}

    for purchase in api.list_all(f"/v1/apps/{app_id}/inAppPurchasesV2?limit=200"):
        add(purchase, purchase["attributes"].get("inAppPurchaseType"), audit_purchase)
    for group in api.list_all(f"/v1/apps/{app_id}/subscriptionGroups?limit=200"):
        for subscription in api.list_all(f"/v1/subscriptionGroups/{group['id']}/subscriptions?limit=200"):
            add(subscription, "AUTO_RENEWABLE", audit_subscription)
    return report


if __name__ == "__main__":
    result = audit(ReadOnlyAppStoreConnect())
    print(BEGIN)
    print(json.dumps(result, separators=(",", ":")))
    print(END)
    if result["errors"]:
        raise SystemExit(f"Not everything could be read: {len(result['errors'])} error(s)")
