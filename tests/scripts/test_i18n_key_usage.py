"""Regression checks for the "referenced i18n keys must exist" gate (stdlib only)."""
import unittest

from check_architecture import check_i18n_key_usage, check_i18n_key_usage_values

KNOWN = {"menu.print", "text_viewer.goto_toggle", "shortcuts.action_rotate", "home.recent.title"}


class I18nKeyUsageTests(unittest.TestCase):
    def test_current_frontend_references_only_known_keys(self) -> None:
        self.assertEqual(check_i18n_key_usage(), [])

    def test_known_keys_pass_in_every_call_form(self) -> None:
        source = (
            "const a = t('menu.print');\n"
            'const b = i18n.t("text_viewer.goto_toggle", { count: 1 });\n'
            "const c = cur.t(\n  'home.recent.title',\n);\n"
            "const rows = [{ keys: 'R', labelKey: 'shortcuts.action_rotate' }];\n"
        )
        self.assertEqual(check_i18n_key_usage_values({"src/a.tsx": source}, KNOWN), [])

    def test_missing_key_is_reported_with_file_and_line(self) -> None:
        source = "const ok = t('menu.print');\n\nconst bad = cur.t('text_viewer.goto_title');\n"
        errors = check_i18n_key_usage_values({"src/office/Sheet.tsx": source}, KNOWN)
        self.assertEqual(len(errors), 1, errors)
        self.assertIn("text_viewer.goto_title", errors[0])
        self.assertIn("src/office/Sheet.tsx:3", errors[0])

    def test_key_on_a_continuation_line_is_located_on_its_own_line(self) -> None:
        source = "const label = t(\n  'image_viewer.fullscreen_toggle',\n);\n"
        errors = check_i18n_key_usage_values({"src/Image.tsx": source}, KNOWN)
        self.assertEqual(len(errors), 1, errors)
        self.assertIn("src/Image.tsx:2", errors[0])

    def test_label_and_title_key_properties_are_checked(self) -> None:
        source = (
            "const rows = [\n"
            "  { keys: 'F5', labelKey: 'office_viewer.pptx_present' },\n"
            "  { id: 'g', titleKey: \"shortcuts.group_missing\" },\n"
            "  { id: 'p', propertiesLabelKey: 'menu.print' },\n"
            "];\n"
        )
        errors = check_i18n_key_usage_values({"src/Cheatsheet.tsx": source}, KNOWN)
        self.assertEqual(len(errors), 2, errors)
        self.assertTrue(any("office_viewer.pptx_present" in e and ":2" in e for e in errors), errors)
        self.assertTrue(any("shortcuts.group_missing" in e and ":3" in e for e in errors), errors)

    def test_dynamic_keys_and_unrelated_calls_are_ignored(self) -> None:
        source = (
            "const dynamic = t(`status.${kind}`);\n"
            "const viaVar = t(labelKey);\n"
            "it('renders.the.thing', () => {});\n"
            "const parts = name.split('a.b');\n"
            "const lazy = import('./Viewer.lazy');\n"
            "await prefsSet({ key: 'image.wheel_action', value: 'zoom' });\n"
            "const cacheKey = 'thumb.cache.v1';\n"
            "expect('x.y');\n"
        )
        self.assertEqual(check_i18n_key_usage_values({"src/misc.ts": source}, KNOWN), [])

    def test_same_key_is_reported_once_per_line_and_files_are_ordered(self) -> None:
        sources = {
            "src/b.tsx": "const x = t('nope.one') + t('nope.one');\n",
            "src/a.tsx": "const y = t('nope.two');\n",
        }
        errors = check_i18n_key_usage_values(sources, KNOWN)
        self.assertEqual(len(errors), 2, errors)
        self.assertIn("src/a.tsx:1", errors[0])
        self.assertIn("src/b.tsx:1", errors[1])


if __name__ == "__main__":
    unittest.main()


class ExtractVarsQuotingTests(unittest.TestCase):
    """QA-05: ICU single-quote quoting must not hide a placeholder from the gate."""

    def test_quoted_placeholder_is_not_a_variable(self) -> None:
        from check_architecture import extract_vars

        self.assertEqual(extract_vars("'{action}' {combo}"), {"combo"})

    def test_french_apostrophe_and_escaped_quote_keep_variables(self) -> None:
        from check_architecture import extract_vars

        self.assertEqual(extract_vars("l'utilisateur {name}"), {"name"})
        self.assertEqual(extract_vars("it''s {x}"), {"x"})
