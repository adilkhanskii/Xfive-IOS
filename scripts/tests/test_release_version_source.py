from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[2]


class ReleaseVersionSourceTests(unittest.TestCase):
    def test_app_store_replacement_is_manual_only_for_testflight_builds(self):
        workflows = (
            "asc-release-prepare.yml",
            "asc-release-submit.yml",
            "asc-release-replace-submit.yml",
        )
        for name in workflows:
            with self.subTest(workflow=name):
                workflow = (
                    ROOT / ".github" / "workflows" / name
                ).read_text(encoding="utf-8")
                trigger_block = workflow.split("jobs:", 1)[0]

                self.assertIn("workflow_dispatch:", trigger_block)
                self.assertNotIn(
                    "\n  push:",
                    trigger_block,
                    "A TestFlight source push must never alter App Store review.",
                )

    def test_testflight_runtime_advances_without_arming_app_store_submission(self):
        project = (ROOT / "project.yml").read_text(encoding="utf-8")
        fastfile = (ROOT / "fastlane" / "Fastfile").read_text(encoding="utf-8")
        review_notes = (
            ROOT / "fastlane" / "metadata" / "review_information" / "notes.txt"
        ).read_text(encoding="utf-8")
        submit_workflow = (
            ROOT / ".github" / "workflows" / "asc-release-submit.yml"
        ).read_text(encoding="utf-8")
        prepare_workflow = (
            ROOT / ".github" / "workflows" / "asc-release-prepare.yml"
        ).read_text(encoding="utf-8")

        marketing_version = re.search(
            r'MARKETING_VERSION:\s*"([^"]+)"', project
        ).group(1)
        runtime_build_number = re.search(
            r'CURRENT_PROJECT_VERSION:\s*"([^"]+)"', project
        ).group(1)
        fastlane_version = re.search(
            r'APP_VERSION\s*=\s*"([^"]+)"', fastfile
        ).group(1)

        self.assertEqual(marketing_version, "1.1.23")
        # 13.11: TestFlight 1.1.22 (273) — автосообщение в задании + ссылки в чате.
        # Цель App Store-ревью (fastlane, asc-*.yml) тогда оставалась 1.1.21 (272).
        # 14.11: TestFlight 1.1.22 (274) — на странице задания только число откликов.
        # 15.11: клиент «можешь выставлять в апстор» — 1.1.21 (272) в продаже → ревью 1.1.22 (274).
        review_version = "1.1.23"
        # 09.10.2026: в App Store живая 1.1.10; ревью идёт как 1.1.15 сборка 251 из release/ios.
        # Сборка в TestFlight и цель ревью снова один и тот же номер.
        # 07.10.2026: тестовые TestFlight-сборки ушли вперёд (245 — фикс модуля
        # курса + чат + город в профиле; 246 — то же + Bunny Stream для видео
        # уроков, одна общая сборка; 247 — фикс двойной галереи обложки урока;
        # 08.10: 248 — ползунок голосовых + порядок курсов; 249 — то же +
        # перетаскивание карточек курсов в каталоге);
        # 09.10 вечер: TestFlight 252 (вторая пачка правок Адильхана); App Store-ревью пока остаётся на 251.
        # 10.10: TestFlight 253 (галочка: задания первым; запрет записи экрана в курсах).
        # 10.10 вечером: TestFlight 257 (обложка видео меняется, галерея на корне экрана, размеры Nano Banana, без поиска).
        # 12.10: TestFlight 258 (голосовые: таймер, отмена свайпом, длина сразу; «Удалить у всех»).
        # 22.10: 1.1.14 (259) в продаже → 1.1.15 (261): видео портфолио сжимается до 47 МБ + поддержка WhatsApp/X5 (Адильхан 22.10).
        # 23.10: TestFlight 262 («Связаться с разработчиком» — сразу чат, понятная почта);
        # на проверке Apple остаётся 261 (очередь не теряем), поэтому ниже цель ревью — 261.
        # 26.10: 1.1.16 (263) в продаже → 1.1.17 (265); сборка и цель ревью — одно число.
        # 28.10: 1.1.17 (265) в продаже → 1.1.18 (266): премиум-озвучка + главная.
        # 30.10: 1.1.18 (266) в продаже → 1.1.19 (267): голос по описанию сохраняется.
        # 01.11: 1.1.19 (267) в продаже → 1.1.20 (268): несколько стран/городов/категорий, бонус новым.
        # 01.11: TestFlight 269 (поле ввода в чате: скругление 18, до 5 строк, кнопки снизу);
        # на проверке Apple остаётся 268 (очередь не теряем), поэтому ниже цель ревью — 268.
        # 01.11: TestFlight 270 (управление бонусом новым: пауза, подарок, лимит); ревью — 268.
        # 03.11: 1.1.20 (270) в продаже → 1.1.21 (271): Meta SDK (ATT) + начисление кредитов владельцем.
        # 20.11: TestFlight 1.1.23 (275) — кнопка «Пожаловаться» под результатами ИИ;
        # цель ревью пока 1.1.22 (274), меняем при отправке в Apple.
        # 11.12: 1.1.23 (276) — голос и видео принимают ссылки Bunny CDN (этап 2б);
        # 275 в Apple не отправлялась; 11.12 Диас «выход довести» — ревью 1.1.23 (276).
        self.assertEqual(runtime_build_number, "276")
        self.assertEqual(fastlane_version, review_version)
        self.assertIn(
            f"Version {review_version} build 276",
            review_notes,
        )
        self.assertIn(
            f'EXPECTED_VERSION: "{review_version}"',
            submit_workflow,
        )
        self.assertIn(
            'EXPECTED_BUILD: "276"',
            submit_workflow,
        )
        self.assertIn(
            f'VERSION: "{review_version}"',
            prepare_workflow,
        )
        self.assertIn(
            'BUILD_NUMBER: "276"',
            prepare_workflow,
        )

    def test_app_store_review_notes_fit_apple_limit(self):
        notes = (
            ROOT / "fastlane" / "metadata" / "review_information" / "notes.txt"
        ).read_bytes()

        self.assertLessEqual(len(notes), 4000)

    def test_store_metadata_discloses_portfolio_moderation_provider(self):
        description = (
            ROOT / "fastlane" / "metadata" / "en-US" / "description.txt"
        ).read_text(encoding="utf-8")
        notes = (
            ROOT / "fastlane" / "metadata" / "review_information" / "notes.txt"
        ).read_text(encoding="utf-8")
        privacy = (ROOT / "site" / "privacy.html").read_text(encoding="utf-8")

        self.assertIn("OpenAI", description)
        self.assertIn("OpenAI", notes)
        self.assertIn("OpenAI", privacy)
        self.assertIn("portfolio", description.lower())
        self.assertIn("moderation", description.lower())

    def test_submission_declares_user_generated_third_party_content(self):
        fastfile = (ROOT / "fastlane" / "Fastfile").read_text(encoding="utf-8")

        self.assertIn(
            "content_rights_contains_third_party_content: true",
            fastfile,
        )
        self.assertIn("content_rights_has_rights: true", fastfile)


if __name__ == "__main__":
    unittest.main()
