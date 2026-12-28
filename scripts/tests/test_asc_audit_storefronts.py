import unittest
from datetime import date
from pathlib import Path

from scripts.asc_audit_storefronts import audit

WORKFLOW = (
    Path(__file__).resolve().parents[2] / ".github/workflows/asc-release-audit.yml"
).read_text(encoding="utf-8")


def rel(**refs):
    return {name: {"data": {"id": value}} for name, value in refs.items()}


def point(kind, point_id, price):
    return {"type": kind, "id": point_id, "attributes": {"customerPrice": price}}


TERRITORIES = [
    {"type": "territories", "id": "KAZ", "attributes": {"currency": "KZT"}},
    {"type": "territories", "id": "UZB", "attributes": {"currency": "USD"}},
]
IAP, SUB = "inAppPurchasePricePoints", "subscriptionPricePoints"

RESPONSES = {
    "/v1/apps": {"data": [{"id": "app"}]},
    "/v1/apps/app/appAvailabilityV2": {"data": {
        "id": "av", "type": "appAvailabilities", "attributes": {"availableInNewTerritories": True}}},
    "/v2/appAvailabilities/av/territoryAvailabilities": {"data": [
        {"id": "1", "attributes": {"available": True}, "relationships": rel(territory="UZB")},
        {"id": "2", "attributes": {"available": False}, "relationships": rel(territory="CHN")}]},
    "/v1/apps/app/inAppPurchasesV2": {"data": [{"id": "iap", "attributes": {
        "productId": "pack", "inAppPurchaseType": "CONSUMABLE", "state": "APPROVED"}}]},
    "/v2/inAppPurchases/iap/inAppPurchaseAvailability": {"data": {
        "id": "ia", "attributes": {"availableInNewTerritories": False}}},
    "/v1/inAppPurchaseAvailabilities/ia/availableTerritories": {"data": [{"id": "KAZ"}]},
    "/v1/inAppPurchasePriceSchedules/iap/automaticPrices": {
        "data": [{"id": "a", "attributes": {},
                  "relationships": rel(inAppPurchasePricePoint="p1", territory="UZB")}],
        "included": TERRITORIES + [point(IAP, "p1", "1.99")]},
    "/v1/inAppPurchasePriceSchedules/iap/manualPrices": {
        "data": [
            {"id": "old", "attributes": {"endDate": "2026-08-01"},
             "relationships": rel(inAppPurchasePricePoint="p3", territory="KAZ")},
            {"id": "now", "attributes": {"startDate": "2026-08-01"},
             "relationships": rel(inAppPurchasePricePoint="p2", territory="KAZ")},
            {"id": "later", "attributes": {"startDate": "2027-02-01"},
             "relationships": rel(inAppPurchasePricePoint="p3", territory="KAZ")}],
        "included": TERRITORIES + [point(IAP, "p2", "1000"), point(IAP, "p3", "1500")]},
    "/v1/apps/app/subscriptionGroups": {"data": [{"id": "g"}]},
    "/v1/subscriptionGroups/g/subscriptions": {"data": [{"id": "sub", "attributes": {
        "productId": "badge", "state": "APPROVED"}}]},
    "/v1/subscriptions/sub/prices": {
        "data": [
            {"id": "s", "attributes": {"preserved": False},
             "relationships": rel(subscriptionPricePoint="s1", territory="KAZ")},
            {"id": "kept", "attributes": {"preserved": True},
             "relationships": rel(subscriptionPricePoint="s2", territory="KAZ")}],
        "included": TERRITORIES + [point(SUB, "s1", "1000"), point(SUB, "s2", "500")]},
    "/v1/subscriptions/sub/planAvailabilities": {"data": [{"id": "plan", "attributes": {
        "planType": "MONTHLY", "availableInNewTerritories": False}}]},
    "/v1/subscriptionPlanAvailabilities/plan/availableTerritories": {"data": [{"id": "KAZ"}]},
    "/v1/subscriptionPricePoints/s1/equalizations": {
        "data": [{"id": "e", "attributes": {"customerPrice": "1.99"},
                  "relationships": rel(territory="UZB")}],
        "included": TERRITORIES},
}


class FakeApple:
    broken = None

    def list_all(self, path):
        return self.request("GET", path)["data"]

    def request(self, method, path):
        assert method == "GET", method
        clean = path.split("?")[0]
        if clean == self.broken:
            raise RuntimeError("GET -> HTTP 403: denied")
        if clean == "/v1/subscriptions/sub/subscriptionAvailability":
            raise RuntimeError("GET -> HTTP 404: none")
        return RESPONSES[clean]


class StorefrontAuditTests(unittest.TestCase):
    def setUp(self):
        self.report = audit(FakeApple(), date(2026, 12, 28))

    def test_app_and_purchase_territories_are_separate(self):
        self.assertEqual(
            self.report["app"],
            {"new_territories": True, "available": ["UZB"], "closed": ["CHN"]})
        pack = self.report["products"]["pack"]
        self.assertEqual((pack["territories"], pack["new_territories"]), (["KAZ"], False))

    def test_only_the_price_active_today_is_current(self):
        pack = self.report["products"]["pack"]
        self.assertEqual(pack["prices"], {
            "KAZ": ["1000", "KZT", "manual"], "UZB": ["1.99", "USD", "automatic"]})
        self.assertEqual(pack["upcoming"], [["KAZ", "1500", "KZT", "2027-02-01"]])

    def test_subscription_ignores_price_kept_for_old_subscribers(self):
        badge = self.report["products"]["badge"]
        self.assertEqual(badge["territories"], [])
        self.assertEqual(badge["prices"], {"KAZ": ["1000", "KZT", "manual"]})
        self.assertEqual(badge["equalized_from_kaz"], {"UZB": ["1.99", "USD"]})

    def test_subscription_plans_and_a_failed_product_stay_visible(self):
        self.assertEqual(self.report["products"]["badge"]["plans"], {
            "MONTHLY": {"new_territories": False, "territories": ["KAZ"]}})
        self.assertEqual(self.report["errors"], [])
        api = FakeApple()
        api.broken = "/v1/subscriptions/sub/prices"
        report = audit(api, date(2026, 12, 28))
        self.assertEqual(report["products"]["pack"]["prices"]["KAZ"][0], "1000")
        self.assertEqual(report["products"]["badge"], {"type": "AUTO_RENEWABLE", "state": "APPROVED"})
        self.assertEqual(report["errors"], ["badge: GET -> HTTP 403: denied"])

    def test_workflow_option_runs_only_the_reader(self):
        self.assertIn("- audit_storefronts", WORKFLOW)
        block = WORKFLOW.split("- name: Read purchase territories and prices")[1].split("- name:")[0]
        self.assertIn("if: ${{ inputs.action == 'audit_storefronts' }}", block)
        self.assertIn("python -m scripts.asc_audit_storefronts", block)
        release = WORKFLOW.split("- name: Audit App Store Connect release state")[1][:120]
        self.assertIn("if: ${{ !contains(inputs.action, 'storefronts') }}", release)
        change = WORKFLOW.split("- name: Plan, open or restore purchase storefronts")[1].split("- name:")[0]
        self.assertIn("if: ${{ startsWith(inputs.action, 'storefronts_') }}", change)
        self.assertNotIn("${{", change.split("run:")[1])


if __name__ == "__main__":
    unittest.main()
