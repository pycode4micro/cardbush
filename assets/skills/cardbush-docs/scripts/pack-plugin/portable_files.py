"""File and publication rules shared by single-plugin and planned builds."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory
from time import sleep

EXCLUDED = {'.git', '.venv', 'venv', 'node_modules', '__pycache__', '.pytest_cache',
            '.cardbush-dependencies', '.npm', 'build', 'tests', 'test', 'logs', 'storage'}
RUNTIME_HOME = Path.home() / '.cardbush' / 'runtimes'


def private_file(path: Path):
    name = path.name.lower()
    return (name.startswith('.env') and not name.endswith(('.example', '.sample', '.template'))
            or name.endswith(('.pyc', '.pfx', '.p12', '.key', '.sqlite', '.sqlite3', '.db'))
            or name.endswith('.local.json') or '.bak' in name
            or name in {'credentials.json', 'connections.json', 'direct_url.json', 'mcp-oauth.bin',
                        '.npmrc', '.pypirc', 'pip.ini', 'pip.conf', '.netrc', '_netrc'})


def copy_source(source: Path, target: Path):
    if source.is_symlink() or os.path.isjunction(source):
        raise ValueError(f'Source must not contain links: {source.name}')
    if private_file(source):
        return
    if source.is_dir():
        if source.name.lower() in EXCLUDED or source.name.lower().endswith('.egg-info'):
            return
        target.mkdir(parents=True, exist_ok=True)
        for child in source.iterdir():
            copy_source(child, target / child.name)
    else:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)


def package_path(root, name):
    if not isinstance(name, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]*', name) or name.endswith('.'):
        raise ValueError('Invalid plugin ID')
    path = root / name
    if path.is_reserved():
        raise ValueError('Reserved plugin ID')
    return path


def publish_directory(source: Path, target: Path):
    # Windows scanners can briefly hold a just-written tree open. Retry only
    # the atomic rename, never the build or a dependency install.
    backoff = iter((.04, .08, .16, .32, .64))
    while True:
        if os.path.lexists(target):
            raise FileExistsError(f'Choose a new output directory: {target}')
        try:
            source.rename(target)
            return
        except OSError as error:
            delay = next(backoff, None)
            if delay is None or getattr(error, 'winerror', None) not in (5, 32, 33):
                raise
            sleep(delay)


@contextmanager
def staging(source: Path, target: Path):
    if target.resolve().is_relative_to(RUNTIME_HOME.resolve()):
        raise ValueError('Output must be outside the managed runtime directory')
    if target.resolve().is_relative_to(source.resolve()):
        raise ValueError('Output must be outside the source tree')
    if os.path.lexists(target):
        raise FileExistsError(f'Choose a new output directory: {target}')
    target.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='.cb-pack-', dir=target.parent) as work:
        stage = Path(work) / 'staged'
        copy_source(source, stage)
        if not stage.is_dir():
            raise ValueError('Expected a plugin source directory')
        for name in ('portable-build.json', 'portable-runtime', 'portable-runtime.json'):
            if (stage / name).exists():
                raise ValueError(f'Build from source, found {name}')
        yield stage
        publish_directory(stage, target)


def read_json(file):
    return json.loads(file.read_text(encoding='utf-8-sig'))


def write_json(file, value):
    file.write_text(json.dumps(value, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def python_base(base: Path, target: Path):
    """Copy only the runtime. Its user and system site-packages are never inputs."""
    target.mkdir()
    for file in base.iterdir():
        if file.is_file() and (file.suffix.lower() == '.dll' or file.name in {'python.exe', 'LICENSE.txt'}):
            shutil.copy2(file, target / file.name)
    ignore = shutil.ignore_patterns('site-packages', '__pycache__', '*.pyc', 'test', 'tests', 'idlelib', 'tkinter', 'ensurepip')
    shutil.copytree(base / 'Lib', target / 'Lib', ignore=ignore)
    shutil.copytree(base / 'DLLs', target / 'DLLs', ignore=shutil.ignore_patterns('tcl*', 'tk*', '_tkinter*'))
    dll, = base.glob('python3??.dll')
    (target / (dll.stem + '._pth')).write_text(
        'Lib\nDLLs\nLib/site-packages\n..\n../src\nimport site\n', encoding='utf-8')
    destination = target / 'Lib/site-packages'
    destination.mkdir()
    return destination
