import unittest

from check_architecture import RUNTIME_IMPORT_RE, check_static_boundaries


class Phase2Boundaries(unittest.TestCase):
    def test_transitive_static_path_and_ui_leaks(self):
        graph = {
            "App.tsx": {"utils/shared.ts"},
            "utils/shared.ts": {"App.tsx", "@codemirror/state", "components/canvas/Board.tsx"},
            "components/canvas/Board.tsx": {"services/editorClient.ts"},
            "components/editor/Editor.tsx": {"components/explorer/fileOps.ts"},
        }
        self.assertEqual(len(check_static_boundaries(graph)), 4)

    def test_lazy_and_type_only_imports_stay_allowed(self):
        source = """
            import type { State } from '@codemirror/state';
            const editor = lazy(() => import('./components/editor/Editor'));
            export { helper } from './shared';
            import './startup';
        """
        self.assertEqual(RUNTIME_IMPORT_RE.findall(source), ["./shared", "./startup"])
