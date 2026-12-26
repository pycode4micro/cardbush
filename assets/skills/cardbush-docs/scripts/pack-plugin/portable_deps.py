"""Materialize dependencies only in a fresh staging tree, using the selected runtime."""
import importlib.metadata as metadata
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import subprocess
from python_dependencies import dependency_plan
from urllib.parse import urlsplit

from portable_files import RUNTIME_HOME, publish_directory, python_base, read_json, write_json
from portable_sources import DependencyError


def managed_runtime(kind: str, root=None):
    # The standalone desktop Skill has no import path to the host's JS modules.
    # Read the same active selection as @cardbush/platform, never fall back to PATH.
    if root is None:
        arch = {'AMD64': 'x64', 'ARM64': 'arm64', 'X86': 'ia32'}[platform.machine().upper()]
        root = RUNTIME_HOME / ('win32-' + arch)
    directory = root / kind
    selected = directory / 'active'
    version = selected.read_text(encoding='utf-8').strip() if selected.is_file() else ''
    if not re.fullmatch(r'\d{1,3}\.\d{1,3}\.\d{1,3}', version):
        raise ValueError(f'Select a managed CardBush {kind} runtime first')
    executable = directory / version / (kind + '.exe')
    if not executable.is_file():
        raise ValueError(f'Missing managed {kind} {version}')
    return executable, version


def install(args, cwd, scratch, source):
    home = scratch / 'home'
    home.mkdir(exist_ok=True)
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        'WINDIR', 'SYSTEMROOT', 'COMSPEC', 'SYSTEMDRIVE', 'PROCESSOR_ARCHITECTURE',
        'NUMBER_OF_PROCESSORS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'}}
    env.update({key: str(home) for key in ('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR')})
    env.update(PATH=os.pathsep.join([str(Path(args[0]).parent), str(Path(os.environ['SystemRoot']) / 'System32')]),
               PIP_CONFIG_FILE=os.devnull, NPM_CONFIG_CACHE=str(home / 'npm-cache'),
               NPM_CONFIG_USERCONFIG=str(home / '.npmrc'), NPM_CONFIG_GLOBALCONFIG=str(home / 'npmrc'))
    try:
        result = subprocess.run(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, timeout=300, creationflags=subprocess.CREATE_NO_WINDOW)
    except subprocess.TimeoutExpired:
        raise DependencyError(source, 'dependency_install_timeout') from None
    if result.returncode:
        raise DependencyError(source, 'dependency_install_failed', result.stdout.decode('utf-8', 'replace'))


def python_runtime(stage, executable, source):
    extensions = read_json(stage / 'plugin.json').get('extensions', {})
    dependencies = extensions.get('com.cardbush', {}).get('dependencies', {})
    requirements = dependency_plan(stage, dependencies.get('python', {}).get('extras', []))['requirements']
    runtime = stage / 'portable-runtime'
    site = python_base(executable.parent, runtime)
    if requirements:
        install([executable, '-I', '-B', '-m', 'pip', '--isolated', 'install', '--no-input',
                 '--disable-pip-version-check', '--no-cache-dir', '--ignore-installed', '--no-compile', '--retries', '2',
                 '--only-binary=:all:', '--index-url', source.url, '--target', site, *requirements],
                stage.parent, stage.parent, source)
        # pip --target emits console wrappers bound to the build interpreter.
        # Only library imports are used by the packaged stdio entry.
        for directory in (site / 'bin', site / 'Scripts'):
            if directory.is_dir() and not (directory / '__init__.py').exists():
                shutil.rmtree(directory)
    packages = sorted((dist.metadata['Name'], dist.version) for dist in metadata.distributions(path=[str(site)]))
    manifest = [{'name': name, 'version': version} for name, version in packages]
    write_json(runtime / 'dependencies.json', manifest)
    return manifest


def node_runtime(stage, executable, source):
    project = stage / 'package.json'
    lock = stage / 'package-lock.json'
    config = read_json(project) if project.is_file() else {}
    runtime = stage / 'portable-runtime'
    runtime.mkdir()
    shutil.copy2(executable, runtime / 'node.exe')
    if (executable.parent / 'LICENSE').is_file():
        shutil.copy2(executable.parent / 'LICENSE', runtime / 'LICENSE')
    if not lock.is_file():
        if any(config.get(key) for key in ('dependencies', 'optionalDependencies', 'peerDependencies', 'workspaces')):
            raise ValueError('Production dependencies require package-lock.json')
        return []
    data = read_json(lock)
    packages = data.get('packages')
    if (not project.is_file() or data.get('lockfileVersion') not in (2, 3)
            or not isinstance(packages, dict) or '' not in packages or config.get('workspaces')):
        raise ValueError('Expected package.json and npm lockfile v2/v3 for a single project')
    for group in ('dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'):
        for spec in config.get(group, {}).values():
            if not isinstance(spec, str) or (re.search(r'[/\\:]|^\.', spec) and not spec.startswith('npm:')):
                raise ValueError('Expected named npm dependencies, without paths or URLs')
    for key, entry in packages.items():
        if not key:
            continue
        url = urlsplit(entry.get('resolved', ''))
        if (not key.startswith('node_modules/') or '..' in PurePosixPath(key).parts or '\\' in key or ':' in key
                or entry.get('link') or url.scheme != 'https' or not url.hostname or url.username is not None
                or url.query or url.fragment or not entry.get('integrity')):
            raise ValueError('Expected integrity-pinned HTTPS registry packages in package-lock.json')
    npm = executable.parent / 'node_modules/npm/bin/npm-cli.js'
    if not npm.is_file():
        raise ValueError('The selected Node runtime has no npm CLI')
    # A clean project prevents local .npmrc, parent workspaces and source node_modules from participating.
    project_dir = stage.parent / 'npm-project'
    project_dir.mkdir()
    shutil.copy2(project, project_dir / project.name)
    write_json(project_dir / lock.name, source.npm_lock(data))
    install([executable, npm, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier',
             '--fetch-retries=1', '--fetch-retry-mintimeout=1000', '--fetch-timeout=30000',
             '--no-bin-links', '--workspaces=false', '--registry', source.url, '--replace-registry-host=never',
             '--prefix', project_dir], project_dir, stage.parent, source)
    modules = project_dir / 'node_modules'
    for name in config.get('dependencies', {}):
        if name not in config.get('optionalDependencies', {}) and (
                'node_modules/' + name not in packages or not (modules / name / 'package.json').is_file()):
            raise ValueError(f'Missing production dependency: {name}')
    if modules.is_dir():
        (modules / '.package-lock.json').unlink(missing_ok=True)
        publish_directory(modules, stage / 'node_modules')
    return [{'path': key, 'version': entry.get('version')} for key, entry in sorted(packages.items())
            if key and (stage / key / 'package.json').is_file()]
