"""Offline checks for the same builder that ships with the product manual."""
from pathlib import Path
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

BUILDER = Path(__file__).resolve().parents[2] / 'assets/skills/cardbush-docs/scripts/pack-plugin'
sys.path.insert(0, str(BUILDER))
from portable_files import publish_directory, read_json, write_json
from portable_deps import managed_runtime, install
from portable_sources import DependencyError, package_source
from build_plugins import build


class PortableBuildTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.source = self.root / 'source tree'
        self.source.mkdir()
        self.output = self.root / 'new plugins'
        self.plugin = self.output / 'sample'
        self.runtime = self.root / 'managed'
        self.schema = 'https://agent-plugins.org/schemas/1.0.0/'
        self.manifest = {'$schema': self.schema + 'plugin.schema.json', 'name': 'sample', 'version': '1.0.0'}
        write_json(self.source / 'plugin.json', self.manifest)
        self.entry('python')
        for name in ('python.exe', 'python312.dll', 'node.exe', 'node_modules/npm/bin/npm-cli.js',
                     'Lib/os.py', 'Lib/site-packages/unrelated.py', 'DLLs/sqlite3.dll'):
            file = self.runtime / name
            file.parent.mkdir(exist_ok=True, parents=True)
            file.write_text('fixture')
        with patch('portable_deps.managed_runtime', lambda kind: (self.runtime / (kind + '.exe'), '3.12.16')):
            self.package = runpy.run_path(str(BUILDER / '__main__.py'))['package']

    def entry(self, kind):
        script = 'server.py' if kind == 'python' else 'server.js'
        (self.source / script).write_text('entry')
        entry = {'type': 'stdio', 'command': kind, 'args': [script], 'env': {'SETTING': 'value'}, 'startup_timeout_sec': 42}
        write_json(self.source / 'mcp.json', {'$schema': self.schema + 'mcp.schema.json', 'mcpServers': {'test': entry}})
        write_json(self.source / '.mcp.json', {'mcpServers': {'test': entry}})

    def node_project(self):
        self.entry('node')
        write_json(self.source / 'package.json', {'dependencies': {'sample-lib': '1.0.0'}})
        self.dep = {'version': '1.0.0', 'resolved': 'https://registry.npmjs.org/sample-lib.tgz', 'integrity': 'sha512-example'}
        self.lock = {'lockfileVersion': 3, 'packages': {'': {}, 'node_modules/sample-lib': self.dep}}
        write_json(self.source / 'package-lock.json', self.lock)

    def test_runtime_selection_never_falls_back_to_path(self):
        folder = self.root / 'python'
        folder.mkdir()
        for value in ('', '..', '../managed', '3.12.16'):
            (folder / 'active').write_text(value)
            with self.assertRaises(ValueError):
                managed_runtime('python', self.root)
        selected = folder / '3.12.16/python.exe'
        selected.parent.mkdir()
        selected.touch()
        self.assertEqual(managed_runtime('python', self.root), (selected, '3.12.16'))

    def test_source_and_shared_modules_untouched(self):
        for name in ('.npmrc', '.env', '.cardbush-dependencies/runtime.json', 'node_modules/stale.js',
                     '.VENV/data', 'logs/log', '.pypirc', 'token.key', 'pip.ini'):
            file = self.source / name
            file.parent.mkdir(exist_ok=True)
            file.write_text('private')
        old = (self.source / 'mcp.json').read_bytes()
        with patch('portable_deps.install', side_effect=AssertionError('stdlib only')):
            self.package(self.source, self.output)
        self.assertEqual(old, (self.source / 'mcp.json').read_bytes())
        self.assertEqual((self.runtime / 'Lib/site-packages/unrelated.py').read_text(), 'fixture')
        self.assertFalse(any(file.read_bytes() == b'private' for file in self.plugin.rglob('*') if file.is_file()))
        self.assertFalse((self.plugin / 'portable-runtime/Lib/site-packages/unrelated.py').exists())
        for name in ('.mcp.json', 'mcp.json'):
            server = read_json(self.plugin / name)['mcpServers']['test']
            self.assertEqual(server['command'], '${PLUGIN_ROOT}/portable-runtime/python.exe')
            self.assertIn('-s', server['args'])
            self.assertEqual(server['startup_timeout_sec'], 42)
            self.assertEqual(server['env']['SETTING'], 'value')

    def test_private_install_and_static_project_precedence(self):
        (self.source / 'requirements.txt').write_text('example>=1,<3 # only this\n')
        for n, expected in enumerate(('example>=1,<3', 'demo[api]==1.1')):
            if n:
                (self.source / 'pyproject.toml').write_text('[project]\ndependencies=["demo[api]==1.1"]')
            with patch('portable_deps.install') as run:
                self.package(self.source, self.output / str(n))
            args = run.call_args.args[0]
            self.assertEqual(args[0], self.runtime / 'python.exe')
            self.assertIn('--ignore-installed', args)
            self.assertIn('--only-binary=:all:', args)
            self.assertTrue(args[args.index('--target') + 1].is_relative_to(self.output))
            self.assertEqual(args[-1], expected)

    def test_declared_extras_only_and_no_manifest_commands(self):
        dependencies = {'python': {'extras': ['speech']}}
        self.manifest['extensions'] = {'com.cardbush': {'dependencies': dependencies}}
        write_json(self.source / 'plugin.json', self.manifest)
        (self.source / 'pyproject.toml').write_text(
            '[project]\ndependencies=["base==1"]\n[project.optional-dependencies]\n'
            'speech=["voice==2"]\ntest=["pytest"]\nbad=["--target shared"]')
        with patch('portable_deps.install') as run:
            self.package(self.source, self.output)
        self.assertEqual(run.call_args.args[0][-2:], ['base==1', 'voice==2'])
        for index, extras in enumerate((['bad'], ['missing'], ['speech', 'speech'], ['../test'], 'test')):
            with self.subTest(extras=extras), patch('portable_deps.install', side_effect=AssertionError('unsafe pip')):
                dependencies['python']['extras'] = extras
                write_json(self.source / 'plugin.json', self.manifest)
                with self.assertRaises(ValueError):
                    self.package(self.source, self.output / str(index))

    def test_reject_pip_options_direct_references_and_paths(self):
        for spec in ('-r ../private', '--target C:/shared', 'file:///other', 'lib @ https://host/', 'git+ssh://host'):
            with self.subTest(spec=spec), patch('portable_deps.install', side_effect=AssertionError('unsafe pip')):
                (self.source / 'requirements.txt').write_text(spec)
                with self.assertRaises(ValueError):
                    self.package(self.source, self.output)
                self.assertEqual(list(self.output.iterdir()), [])

    def test_npm_only_copies_clean_production_tree(self):
        self.node_project()
        (self.source / '.npmrc').write_text('private')

        def npm(args, cwd, scratch, source):
            self.assertEqual(args[0], self.runtime / 'node.exe')
            for value in ('ci', '--ignore-scripts', '--omit=dev', '--no-bin-links'):
                self.assertIn(value, args)
            self.assertSetEqual({p.name for p in cwd.iterdir()}, {'package.json', 'package-lock.json'})
            module = cwd / 'node_modules/sample-lib'
            module.mkdir(parents=True)
            write_json(module / 'package.json', {'name': 'sample-lib'})

        with patch('portable_deps.install', npm):
            result = self.package(self.source, self.output)
        self.assertEqual(result['dependencies'], 1)
        self.assertTrue((self.plugin / 'node_modules/sample-lib/package.json').is_file())
        self.assertFalse((self.source / 'node_modules').exists())
        self.assertFalse((self.plugin / '.npmrc').exists())

    def test_unsafe_or_missing_node_locks(self):
        self.node_project()
        lock = self.source / 'package-lock.json'
        lock.unlink()
        with self.assertRaises(ValueError):
            self.package(self.source, self.output)
        for item in ({'link': True}, {'integrity': ''}, {'resolved': 'file:../source'},
                     {'resolved': 'https://account:pass@host/pkg'}, {'resolved': 'git+https://host/repo'}):
            with self.subTest(item=item), patch('portable_deps.install', side_effect=AssertionError('unsafe npm')):
                self.lock['packages']['node_modules/sample-lib'] = {**self.dep, **item}
                write_json(lock, self.lock)
                with self.assertRaises(ValueError):
                    self.package(self.source, self.output)
                self.assertFalse(self.plugin.exists())

    def test_clean_environment_for_installers(self):
        with patch.dict(os.environ, {'SystemRoot': 'C:/Windows', 'NODE_OPTIONS': 'bad', 'PYTHONPATH': 'bad',
                                    'NPM_TOKEN': 'bad', 'PIP_INDEX_URL': 'bad'}), \
                patch('subprocess.CREATE_NO_WINDOW', 0, create=True), patch('subprocess.run') as run:
            run.return_value.returncode = 0
            install([self.runtime / 'python.exe', '-V'], self.root, self.root, package_source('python', 'https://test.invalid/simple'))
        env = run.call_args.kwargs['env']
        self.assertNotIn('bad', env.values())
        self.assertTrue(Path(env['NPM_CONFIG_CACHE']).is_relative_to(self.root))
        self.assertEqual(env['PIP_CONFIG_FILE'], os.devnull)
        self.assertTrue(Path(env['USERPROFILE']).is_relative_to(self.root))

    def test_explicit_mirror_wins_without_modifying_installer_configuration(self):
        (self.source / 'requirements.txt').write_text('example>=1')
        with patch.dict(os.environ, {'PIP_INDEX_URL': 'https://env.test/simple',
                                    'NPM_CONFIG_REGISTRY': 'https://registry.test/npm/'}):
            self.assertEqual(package_source('python').url, 'https://env.test/simple')
            self.assertEqual(package_source('node').url, 'https://registry.test/npm/')
            with patch('portable_deps.install') as run:
                result = self.package(self.source, self.output, 'https://chosen.test/simple')
            args = run.call_args.args[0]
            self.assertEqual(args[args.index('--index-url') + 1], 'https://chosen.test/simple')
            self.assertNotIn('--extra-index-url', args)
            self.assertEqual(os.environ['PIP_INDEX_URL'], 'https://env.test/simple')
        self.assertEqual(result['source'], {'selectedBy': 'option', 'host': 'chosen.test'})
        self.assertNotIn('chosen.test', (self.plugin / 'portable-build.json').read_text())

    def test_registry_lock_preserves_integrity_and_private_pins(self):
        self.node_project()
        registry = package_source('node', 'https://mirror.test/path/npm')
        translated = registry.npm_lock(self.lock)['packages']['node_modules/sample-lib']
        self.assertEqual(translated['resolved'], 'https://mirror.test/path/npm/sample-lib.tgz')
        self.assertEqual(translated['integrity'], self.dep['integrity'])
        self.assertEqual(self.dep['resolved'], 'https://registry.npmjs.org/sample-lib.tgz')
        self.dep['resolved'] = 'https://private.test/package.tgz'
        with self.assertRaisesRegex(ValueError, 'Custom registry pin'):
            registry.npm_lock(self.lock)

    def test_unsafe_sources_and_failure_credential_redaction(self):
        for url in ('http://example.test', 'file:///bad', 'https://user:secret@example.test',
                    'https://example.test/?key=secret', 'https://example.test/#secret', 'bad', 'https://[secret'):
            with self.assertRaisesRegex(ValueError, 'trusted HTTPS') as error:
                package_source('python', url)
            self.assertNotIn('secret', str(error.exception))
        source = package_source('node', 'https://safe.test')
        with patch.dict(os.environ, {'SystemRoot': 'C:/Windows'}), \
                patch('subprocess.CREATE_NO_WINDOW', 0, create=True), patch('subprocess.run') as run:
            run.return_value.returncode = 1
            run.return_value.stdout = b'Failed https://user:secret@proxy.invalid/a.tgz?sig=secret'
            with self.assertRaises(DependencyError) as failure:
                install([self.runtime / 'node.exe'], self.root, self.root, source)
            self.assertNotIn('secret', str(failure.exception.detail))
            self.assertEqual(failure.exception.detail['stage'], 'dependencies')
            self.assertEqual(failure.exception.detail['source']['host'], 'safe.test')
            run.assert_called_once()

    def test_missing_entry_or_wrong_manifest_fails_before_downloading(self):
        (self.source / 'server.py').unlink()
        with patch('portable_deps.install', side_effect=AssertionError('unexpected download')):
            with self.assertRaisesRegex(ValueError, 'Missing plugin entry'):
                self.package(self.source, self.output)
            self.entry('node')
            write_json(self.source / '.mcp.json', {'mcpServers': {'unrelated': {}}})
            with self.assertRaisesRegex(ValueError, 'Mismatched'):
                self.package(self.source, self.output)
        self.assertFalse(self.plugin.exists())

    def test_transient_windows_lock_retries_only_publication(self):
        locked = PermissionError('busy')
        locked.winerror = 5
        (self.source / 'requirements.txt').write_text('sample==1')
        rename = Path.rename
        attempts = []

        def flaky(source, target):
            attempts.append(target)
            if len(attempts) < 3:
                raise locked
            return rename(source, target)

        with patch.object(Path, 'rename', flaky), patch('portable_files.sleep'), patch('portable_deps.install') as run:
            self.package(self.source, self.output)
        self.assertEqual(attempts, [self.plugin] * 3)
        self.assertTrue(self.plugin.exists())
        run.assert_called_once()

    def test_persistent_lock_or_concurrent_publication_stops_safely(self):
        locked = PermissionError('busy')
        locked.winerror = 32
        with patch.object(Path, 'rename', side_effect=locked) as rename, patch('portable_files.sleep') as sleep:
            with self.assertRaises(PermissionError):
                publish_directory(self.source, self.output)
            self.assertEqual(rename.call_count, 6)
            rename.reset_mock()
            sleep.side_effect = lambda _: self.output.mkdir()
            with self.assertRaises(FileExistsError):
                publish_directory(self.source, self.output)
            rename.assert_called_once()
        self.assertTrue(self.source.is_dir())
        self.assertTrue(self.output.is_dir())

    def test_output_inside_shared_environment_is_blocked(self):
        with patch('portable_files.RUNTIME_HOME', self.runtime):
            with self.assertRaisesRegex(ValueError, 'managed runtime'):
                self.package(self.source, self.runtime / 'python')
        self.assertFalse((self.runtime / 'python').exists())

    def test_invalid_lock_or_dependency_not_downloaded(self):
        self.node_project()
        with patch('portable_deps.install', side_effect=AssertionError('unsafe npm')):
            for version in (1, 4, None):
                write_json(self.source / 'package-lock.json', {**self.lock, 'lockfileVersion': version})
                with self.assertRaises(ValueError):
                    self.package(self.source, self.output)
            write_json(self.source / 'package-lock.json', self.lock)
            for spec in ('file:../private', 'git+ssh://host/repo', '../outside', 'https://user:pass@host/'):
                write_json(self.source / 'package.json', {'dependencies': {'sample-lib': spec}})
                with self.assertRaises(ValueError):
                    self.package(self.source, self.output)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_incomplete_node_tree_is_not_published(self):
        self.node_project()
        with patch('portable_deps.install'):
            with self.assertRaisesRegex(ValueError, 'Missing production'):
                self.package(self.source, self.output)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_console_wrappers_do_not_point_back_to_managed_python(self):
        (self.source / 'requirements.txt').write_text('example==1')

        def pip(args, cwd, scratch, source):
            site = args[args.index('--target') + 1]
            (site / 'bin').mkdir()
            (site / 'bin/entry.exe').write_text(str(self.runtime))
            (site / 'example.py').write_text('pass')

        with patch('portable_deps.install', pip):
            self.package(self.source, self.output)
        site = self.plugin / 'portable-runtime/Lib/site-packages'
        self.assertFalse((site / 'bin/entry.exe').exists())
        self.assertTrue((site / 'example.py').exists())

    def test_rollback_after_failed_install_and_no_stale_build_reuse(self):
        (self.source / 'requirements.txt').write_text('some-package')
        with patch('portable_deps.install', side_effect=subprocess.TimeoutExpired('pip', 3)):
            with self.assertRaises(subprocess.TimeoutExpired):
                self.package(self.source, self.output)
        self.assertEqual(list(self.output.iterdir()), [])
        self.plugin.mkdir()
        (self.plugin / 'portable-build.json').write_text('old')
        with self.assertRaises(FileExistsError):
            self.package(self.source, self.output)
        self.assertEqual((self.plugin / 'portable-build.json').read_text(), 'old')

    def test_reject_self_copy_escape_and_extra_files_outside_package(self):
        with self.assertRaises(ValueError):
            self.package(self.source, self.source / 'nested')
        self.assertFalse((self.source / 'nested').exists())
        for name in ('../escape', '.', '/absolute', 'C:/external', 'name.'):
            with self.subTest(name=name):
                write_json(self.source / 'plugin.json', {**self.manifest, 'name': name})
                with self.assertRaises(ValueError):
                    self.package(self.source, self.output)
        with self.assertRaisesRegex(ValueError, 'Extra files'):
            build({'output': str(self.output), 'launcher': str(self.runtime / 'python.exe'), 'plugins': [{
                'id': 'safe', 'source': str(self.source), 'kind': 'node',
                'extra': [{'source': str(self.runtime / 'python.exe'), 'destination': '../../escape'}]}]})
        self.assertFalse((self.output / 'escape').exists())
