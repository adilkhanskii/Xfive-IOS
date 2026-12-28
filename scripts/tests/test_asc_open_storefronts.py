import copy
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import asc_open_storefronts as store

WANTED = ["UZB", "RUS"]
PRICE = {"KAZ": ["1000", "KZT"], "UZB": ["1.99", "USD"], "RUS": ["199", "RUB"], "USA": ["1.99", "USD"]}


class FakeStore:
    """Keeps territories and badge prices the way App Store Connect does."""

    def __init__(self, refuse_badge_removal=False):
        self.sold = {p: {"KAZ"} for p in store.PRODUCTS}
        self.badge_prices = {"KAZ"}
        self.manual = {p: {"KAZ": "1000"} for p in store.PACKS}
        self.refuse_badge_removal = refuse_badge_removal
        self.writes = []

    def report(self):
        products = {}
        for product_id, sold in self.sold.items():
            badge = product_id == store.BADGE
            row = {"state": "APPROVED", "new_territories": False, "territories": sorted(sold),
                   "prices": {t: [*v, "automatic"] for t, v in PRICE.items() if not badge or t in self.badge_prices}}
            for territory, price in self.manual.get(product_id, {}).items():
                row["prices"][territory] = [price, PRICE[territory][1], "manual"]
            if badge:
                row.update(equalized_from_kaz=PRICE, territories=["KAZ"], plans={
                    "UPFRONT": {"new_territories": False, "territories": sorted(sold)}})
            products[product_id] = row
        return copy.deepcopy({"errors": [], "app": {"available": sorted(PRICE)}, "products": products})

    def list_all(self, path):
        return self.request("GET", path)["data"]

    def request(self, method, path, expected=(200,), payload=None):
        clean = path.split("?")[0]
        if method == "GET" and clean.endswith("/pricePoints"):
            territory = path.split("filter[territory]=")[1].split("&")[0]
            return {"data": [{"id": f"{territory}@{price}", "attributes": {"customerPrice": price}}
                             for price in ("1000", "3.99", "399")]}
        if method == "GET":
            return self.read(clean)
        self.writes.append((method, clean))
        data = payload["data"]
        if clean == "/v1/inAppPurchasePriceSchedules":
            assert data["relationships"]["baseTerritory"]["data"]["id"] == "KAZ"
            points = [i["relationships"]["inAppPurchasePricePoint"]["data"]["id"] for i in payload["included"]]
            self.manual[data["relationships"]["inAppPurchase"]["data"]["id"]] = dict(p.split("@") for p in points)
            return {}
        if clean == "/v1/subscriptionPrices":
            territory = data["relationships"]["territory"]["data"]["id"]
            assert territory in self.sold[store.BADGE], "UNSUPPORTED_TERRITORY"
            assert data["relationships"]["subscriptionPricePoint"]["data"]["id"] == f"eq-{territory}"
            self.badge_prices.add(territory)
            return {}
        target = {t["id"] for t in data["relationships"]["availableTerritories"]["data"]}
        if clean == "/v1/inAppPurchaseAvailabilities":
            self.sold[data["relationships"]["inAppPurchase"]["data"]["id"]] = target
            return {}
        assert (method, clean) == ("PATCH", "/v1/subscriptionPlanAvailabilities/plan")
        if self.refuse_badge_removal and self.sold[store.BADGE] - target:
            raise RuntimeError("HTTP 409: AVAILABILITY_REMOVAL_NOT_ALLOWED")
        self.sold[store.BADGE] = target
        return {}

    def read(self, clean):
        def row(product_id):
            return {"id": product_id, "attributes": {"productId": product_id}}
        def refs(**names):
            return {k: {"data": {"id": v}} for k, v in names.items()}
        return {
            "/v1/apps": {"data": [{"id": "app"}]},
            "/v1/apps/app/inAppPurchasesV2": {"data": [row(p) for p in store.PACKS]},
            "/v1/apps/app/subscriptionGroups": {"data": [{"id": "g"}]},
            "/v1/subscriptionGroups/g/subscriptions": {"data": [row(store.BADGE)]},
            f"/v1/subscriptions/{store.BADGE}/planAvailabilities": {"data": [
                {"id": "plan", "attributes": {"planType": "UPFRONT"}}]},
            f"/v1/subscriptions/{store.BADGE}/prices": {"data": [{"attributes": {}, "relationships": refs(
                subscriptionPricePoint="base", territory="KAZ")}]},
            "/v1/subscriptionPricePoints/base/equalizations": {"data": [
                {"id": f"eq-{t}", "relationships": refs(territory=t)} for t in PRICE if t != "KAZ"]},
        }[clean]


class OpenStorefrontsTests(unittest.TestCase):
    def run_main(self, fake, *argv, snapshot=None):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "snapshot.json"
            path.write_text(json.dumps(snapshot or FakeStore().report()))
            with patch.object(store, "audit", lambda _api: fake.report()), \
                    patch.object(store, "AppStoreConnect", lambda: fake), \
                    patch.object(store, "ReadOnlyAppStoreConnect", lambda: fake), \
                    patch("sys.argv", ["x", "--territories", ",".join(WANTED), "--snapshot", str(path), *argv]), \
                    patch("builtins.print"):
                store.main()

    def test_plan_is_the_default_and_writes_nothing(self):
        fake = FakeStore()
        self.run_main(fake)
        self.assertEqual(fake.writes, [])
        self.assertEqual(store.plan(fake.report(), WANTED)[store.BADGE],
                         [["RUS", "199", "RUB"], ["UZB", "1.99", "USD"]])

    def test_plan_checks_that_apple_has_the_manual_price(self):
        fake = FakeStore()
        self.run_main(fake, "--prices", "2000:UZB=3.99,RUS=399")
        with self.assertRaisesRegex(RuntimeError, "no price 4.01 in UZB, nearest: .'3.99'"):
            self.run_main(fake, "--prices", "2000:UZB=4.01")
        self.assertEqual(fake.writes, [])

    def test_changes_need_the_exact_confirmation(self):
        fake = FakeStore()
        for argv in (["--action", "apply"], ["--action", "rollback", "--confirmation", "OPEN_STOREFRONTS"]):
            with self.assertRaises(SystemExit):
                self.run_main(fake, *argv)
        self.assertEqual(fake.writes, [])

    def test_apply_then_rollback_returns_the_snapshot(self):
        fake = FakeStore()
        self.run_main(fake, "--action", "apply", "--confirmation", "OPEN_STOREFRONTS")
        self.assertEqual(set(map(frozenset, fake.sold.values())), {frozenset({"KAZ", "UZB", "RUS"})})
        self.assertEqual(fake.badge_prices, {"KAZ", "UZB", "RUS"})
        self.run_main(fake, "--action", "rollback", "--confirmation", "RESTORE_STOREFRONTS")
        self.assertEqual(set(map(frozenset, fake.sold.values())), {frozenset({"KAZ"})})

    def test_manual_price_is_set_before_opening_and_rolled_back(self):
        fake, pack = FakeStore(), store.PACKS[1]
        self.run_main(fake, "--action", "apply", "--confirmation", "OPEN_STOREFRONTS",
                      "--prices", "2000:UZB=3.99,RUS=399")
        self.assertEqual(fake.writes[0], ("POST", "/v1/inAppPurchasePriceSchedules"))
        self.assertEqual(fake.manual[pack], {"KAZ": "1000", "UZB": "3.99", "RUS": "399"})
        self.assertEqual(fake.manual[store.PACKS[0]], {"KAZ": "1000"})
        self.run_main(fake, "--action", "rollback", "--confirmation", "RESTORE_STOREFRONTS")
        self.assertEqual(fake.manual[pack], {"KAZ": "1000"})
        self.assertEqual(fake.sold[pack], {"KAZ"})

    def test_unknown_price_or_kazakhstan_is_refused_before_opening(self):
        fake = FakeStore()
        with self.assertRaisesRegex(RuntimeError, "no price 4.01"):
            self.run_main(fake, "--action", "apply", "--confirmation", "OPEN_STOREFRONTS",
                          "--prices", "2000:UZB=4.01")
        with self.assertRaisesRegex(ValueError, "Kazakhstan"):
            store.parse_prices("2000:KAZ=1")
        self.assertEqual(fake.writes, [])

    def test_refused_badge_removal_still_restores_packs_and_fails_loudly(self):
        fake = FakeStore(refuse_badge_removal=True)
        self.run_main(fake, "--action", "apply", "--confirmation", "OPEN_STOREFRONTS")
        with self.assertRaisesRegex(RuntimeError, "Restore by hand"):
            self.run_main(fake, "--action", "rollback", "--confirmation", "RESTORE_STOREFRONTS")
        self.assertEqual({p: fake.sold[p] for p in store.PACKS}, {p: {"KAZ"} for p in store.PACKS})

    def test_stale_snapshot_and_closed_app_stop_before_writing(self):
        fake = FakeStore()
        fake.sold[store.PACKS[0]] = {"KAZ", "USA"}
        with self.assertRaisesRegex(SystemExit, "stale"):
            self.run_main(fake, "--action", "apply", "--confirmation", "OPEN_STOREFRONTS")
        with self.assertRaisesRegex(RuntimeError, "not sold in"):
            store.plan(fake.report(), ["CHN"])
        self.assertEqual(fake.writes, [])


if __name__ == "__main__":
    unittest.main()
